import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BotdeskError,
  nowIso,
  type BackendKind,
  type BackendsResponse,
  type Computer,
  type ComputerCapabilities,
  type ComputerEvent,
  type ComputerRecord,
  type ComputerSnapshot,
  type ComputerState,
  type Frame,
  type HumanInputEvent,
  type Id,
  type NetworkPolicy,
  type ScreenController,
  type ScreenInfo,
  type ScreenKind,
  type ScreenState,
  type Unsubscribe,
} from '@botdesk/shared';
import type { AcquireScreenOptions, ComputerDescriptor, RunContext, ScreenLease } from '@botdesk/agent';
import { BACKENDS } from '../../config';
import type { HubContext } from '../../context';
import { AbortedError, KeyedQueue, errorText } from '../../util/async';
import { computerStartMessage } from './startError';
import { safeAudit } from '../audit';
import type { BotsServiceImpl } from '../bots';
import { SERVICE_KEYS, type AuditService, type ComputerService, type ScreenInputTap } from '../types';
import { unavailableMessage } from './backends';
import { BackendRegistry, createComputer, defaultBackendRegistry } from './factory';
import { FrameFanout } from './frames';
import { LeasedComputer, type LeaseHooks } from './leased';

export const COMPUTERS_COLLECTION = 'computers';
const SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_FPS = 5;
const MAX_FPS = 15;
const DEFAULT_QUALITY = 60;
const MIN_QUALITY = 20;
const MAX_QUALITY = 90;
/** Runs on `stop`/`recover`/`reset`/backend change receive this so they can end the bot runs that were using the computer. */
export type InterruptListener = (userId: Id, botIds: Id[], reason: string) => void | Promise<void>;

interface Lease {
  token: symbol;
  runId: Id;
  botId: Id;
  signal: AbortSignal;
}

export interface ViewerSink {
  onFrame(frame: Frame): void;
  onControl(controller: ScreenController): void;
  onEnded(): void;
}

export interface ViewerHandle {
  screen: ScreenState;
  /** Change the requested frame rate / JPEG quality (clamped). */
  update(options: { fps?: number; quality?: number }): void;
  detach(): void;
}

interface ScreenEntry {
  id: Id;
  key: string;
  botId: Id;
  kind: ScreenKind;
  label: string;
  width: number;
  height: number;
  url?: string;
  title?: string;
  /** The vendor's own viewer of this screen (a hosted browser's live view). */
  embedUrl?: string;
  controller: ScreenController;
  task?: ScreenState['task'];
  lease?: Lease;
  fanout: FrameFanout;
  viewers: Set<ViewerSink>;
  releaseWaiters: Set<() => void>;
  controlWaiters: Set<() => void>;
}

interface UserComputer {
  userId: Id;
  record: ComputerRecord;
  computer?: Computer;
  creating?: Promise<Computer>;
  offEvents?: Unsubscribe;
  /** True while the manager itself stops or restarts the computer, so adapter state events do not fight it. */
  transitioning: boolean;
  screens: Map<Id, ScreenEntry>;
  byKey: Map<string, ScreenEntry>;
  viewers: number;
  lastActive: number;
}

export interface ComputerManagerOptions {
  registry?: BackendRegistry;
  now?: () => number;
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const safeSegment = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_');
const computerIdFor = (userId: Id): string => `cmp_${safeSegment(userId).replace(/^usr_/, '')}`;
const isLocalBackend = (backend: BackendKind): boolean => backend === 'local-chromium' || backend === 'local-linux-desktop';

function recordCapabilities(c: ComputerCapabilities): NonNullable<ComputerRecord['capabilities']> {
  return {
    pixel: c.pixel,
    semantic: c.semantic,
    shell: c.shell,
    files: c.files,
    desktopApps: c.desktopApps,
    takeover: c.takeover,
    state: c.state,
  };
}

/**
 * The per-user computer manager. One computer per user, started lazily and suspended when idle; one Screen per bot
 * (browser) plus one shared desktop on backends that have one. Everything about who may use a screen lives here:
 * exclusive leases, the human/agent/idle controller, the running task, live-view fan-out and take-over input.
 */
export class ComputerManager implements ComputerService {
  readonly registry: BackendRegistry;
  readonly #users = new Map<Id, UserComputer>();
  readonly #lifecycle = new KeyedQueue();
  readonly #screenLocks = new KeyedQueue();
  readonly #interrupts = new Set<InterruptListener>();
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(
    private readonly hub: HubContext,
    private readonly bots: BotsServiceImpl,
    options: ComputerManagerOptions = {},
  ) {
    this.registry = options.registry ?? new BackendRegistry(defaultBackendRegistry);
    this.#now = options.now ?? Date.now;
  }

  /** Starts the idle sweeper (skipped in test mode, where tests call `sweepIdle` themselves). */
  start(): void {
    if (this.hub.config.testMode || this.#timer) return;
    this.#timer = setInterval(() => void this.sweepIdle(), SWEEP_INTERVAL_MS);
    this.#timer.unref?.();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const uc of this.#users.values()) {
      this.#dropScreens(uc, false);
      uc.offEvents?.();
      uc.offEvents = undefined;
      const computer = uc.computer;
      uc.computer = undefined;
      if (computer) {
        await Promise.race([
          computer.stop().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref?.()),
        ]);
      }
    }
  }

  onInterrupt(listener: InterruptListener): () => void {
    this.#interrupts.add(listener);
    return () => this.#interrupts.delete(listener);
  }

  // -- REST surface ------------------------------------------------------------------------------------------------

  async snapshot(userId: Id): Promise<ComputerSnapshot> {
    const uc = await this.#uc(userId);
    if (uc.computer && uc.record.state === 'running') {
      const status = await uc.computer.status().catch(() => undefined);
      if (status) {
        if (status.embed) {
          // The viewer token is short-lived and never stored or sent: the web client only gets what identifies the viewer.
          const { kind, url, computerUrl, computerId } = status.embed;
          uc.record.embed = { kind, url, ...(computerUrl ? { computerUrl } : {}), ...(computerId ? { computerId } : {}) };
        } else delete uc.record.embed;
        if (status.detail) uc.record.detail = status.detail;
      }
    }
    return this.#snapshotOf(uc);
  }

  async startComputer(userId: Id): Promise<ComputerSnapshot> {
    const uc = await this.#uc(userId);
    await this.#ensureRunning(uc);
    uc.lastActive = this.#now();
    void this.#audit(userId, 'computer.start', { backend: uc.record.backend });
    return this.#snapshotOf(uc);
  }

  async stopComputer(userId: Id, options: { suspend?: boolean } = {}): Promise<ComputerSnapshot> {
    const uc = await this.#uc(userId);
    await this.#interrupt(uc, 'The computer was stopped.');
    await this.#halt(uc, options.suspend ? 'suspended' : 'stopped', options.suspend === true);
    void this.#audit(userId, options.suspend ? 'computer.suspend' : 'computer.stop', { backend: uc.record.backend });
    return this.#snapshotOf(uc);
  }

  /** Rebuilds the computer from its last durable copy (running work is interrupted). */
  async recover(userId: Id): Promise<ComputerSnapshot> {
    const uc = await this.#uc(userId);
    await this.#interrupt(uc, 'The computer is being recovered.');
    await this.#discard(uc);
    await this.#ensureRunning(uc);
    void this.#audit(userId, 'computer.recover', { backend: uc.record.backend });
    return this.#snapshotOf(uc);
  }

  /**
   * A fresh computer from the last saved data. On `local-chromium` that means a new browser profile (cookies and
   * sessions are dropped); the workspace files are kept.
   */
  async reset(userId: Id): Promise<ComputerSnapshot> {
    const uc = await this.#uc(userId);
    await this.#interrupt(uc, 'The computer is being reset.');
    await this.#discard(uc);
    if (uc.record.backend === 'local-chromium') {
      await rm(join(this.#dataDir(userId), 'profile'), { recursive: true, force: true, maxRetries: 3 });
    }
    await this.#ensureRunning(uc);
    void this.#audit(userId, 'computer.reset', { backend: uc.record.backend });
    return this.#snapshotOf(uc);
  }

  /** Saves the policy in the user's settings and pushes it to the running computer. */
  async setNetworkPolicy(userId: Id, policy: NetworkPolicy): Promise<NetworkPolicy> {
    await this.hub.users.updateSettings(userId, { networkPolicy: policy });
    return this.applyNetworkPolicy(userId, policy);
  }

  /** Pushes a policy that is already saved in the settings (`PATCH /api/settings` calls this). */
  async applyNetworkPolicy(userId: Id, policy: NetworkPolicy): Promise<NetworkPolicy> {
    const uc = await this.#uc(userId);
    uc.record.networkPolicy = { mode: policy.mode, hosts: [...policy.hosts], blockPrivateRanges: policy.blockPrivateRanges };
    // A computer that is not running takes the saved policy when it starts.
    if (uc.computer?.setNetworkPolicy && uc.record.state === 'running') await uc.computer.setNetworkPolicy(uc.record.networkPolicy);
    this.#emitComputer(uc);
    void this.#audit(userId, 'computer.network_policy', { mode: policy.mode, hosts: policy.hosts.length, blockPrivateRanges: policy.blockPrivateRanges });
    return uc.record.networkPolicy;
  }

  /** Which backends this hub can run (the others need settings on the hub), and the default a saved choice falls back to. */
  backends(): BackendsResponse {
    const { config } = this.hub;
    return { default: config.backend, backends: BACKENDS.map((kind) => this.registry.status(kind, config)) };
  }

  /** Throws `computer_unavailable` unless the backend is wired in this build and its settings are in place. */
  assertBackendUsable(backend: BackendKind): void {
    if (!this.registry.has(backend)) {
      throw new BotdeskError('computer_unavailable', `The ${backend} backend is not wired in this build.`, 503);
    }
    const status = this.registry.status(backend, this.hub.config);
    if (!status.available) throw new BotdeskError('computer_unavailable', unavailableMessage(status), 503);
  }

  async setBackend(userId: Id, backend: BackendKind): Promise<ComputerSnapshot> {
    this.assertBackendUsable(backend);
    const uc = await this.#uc(userId);
    const switching = uc.record.backend !== backend;
    if (switching) {
      await this.#interrupt(uc, 'The computer backend is being changed.');
      await this.#discard(uc);
      this.#resetRecord(uc, backend);
    }
    // A saved default this hub cannot run is replaced even when the computer already uses `backend` (it fell back to it).
    if (switching || (await this.hub.users.getSettings(userId)).defaultBackend !== backend) {
      await this.hub.users.updateSettings(userId, { defaultBackend: backend });
      this.#persist(uc);
      this.#emitComputer(uc);
      void this.#audit(userId, 'computer.backend', { backend });
    }
    return this.#snapshotOf(uc);
  }

  // -- agent ports -------------------------------------------------------------------------------------------------

  /** The computer's capabilities WITHOUT starting it; null when the backend is not wired. */
  async describe(userId: Id): Promise<ComputerDescriptor | null> {
    const uc = await this.#uc(userId);
    if (!this.registry.has(uc.record.backend)) return null;
    try {
      const computer = await this.#instance(uc);
      return {
        backend: computer.backend,
        capabilities: computer.capabilities,
        executesLocally: isLocalBackend(computer.backend),
      };
    } catch {
      return null;
    }
  }

  async acquireScreen(ctx: RunContext, options: AcquireScreenOptions = {}): Promise<ScreenLease> {
    const kind: ScreenKind = options.kind ?? 'browser';
    const uc = await this.#uc(ctx.userId);
    const computer = await this.#ensureRunning(uc);
    if (kind === 'desktop' && !computer.capabilities.desktopApps) {
      throw new BotdeskError('computer_unavailable', 'This computer has no desktop for non-browser apps.', 503);
    }
    const bot = await this.bots.get(ctx.userId, ctx.botId);
    const entry = await this.#openScreen(uc, computer, {
      botId: ctx.botId,
      kind,
      label: kind === 'desktop' ? 'Desktop' : (bot?.name ?? 'Bot'),
      ...(options.url ? { url: options.url } : {}),
    });
    const lease = await this.#lease(uc, entry, ctx, options.waitMs ?? 0);
    const hooks: LeaseHooks = {
      isHumanControlled: (screenId) => uc.screens.get(screenId)?.controller === 'human',
      waitForHumanRelease: (screenId, signal) => this.#waitForControl(uc, screenId, signal),
      touch: () => {
        uc.lastActive = this.#now();
      },
    };
    let released = false;
    return {
      screenId: entry.id,
      computer: new LeasedComputer(computer, entry.id, ctx.signal, hooks),
      release: () => {
        if (released) return;
        released = true;
        this.#release(uc, entry, lease);
      },
    };
  }

  // -- ComputerService (other services) ----------------------------------------------------------------------------

  async ensureScreen(userId: Id, botId: Id, options: { kind?: ScreenKind; url?: string } = {}): Promise<ScreenState> {
    const bot = await this.bots.require(userId, botId);
    const uc = await this.#uc(userId);
    const computer = await this.#ensureRunning(uc);
    const kind = options.kind ?? 'browser';
    if (kind === 'desktop' && !computer.capabilities.desktopApps) {
      throw new BotdeskError('computer_unavailable', 'This computer has no desktop for non-browser apps.', 503);
    }
    const entry = await this.#openScreen(uc, computer, {
      botId,
      kind,
      label: kind === 'desktop' ? 'Desktop' : bot.name,
      ...(options.url ? { url: options.url } : {}),
    });
    uc.lastActive = this.#now();
    return this.#stateOf(uc, entry);
  }

  async getScreen(userId: Id, screenId: Id): Promise<ScreenState | undefined> {
    const uc = this.#users.get(userId);
    const entry = uc?.screens.get(screenId);
    return uc && entry ? this.#stateOf(uc, entry) : undefined;
  }

  controllerOf(userId: Id, screenId: Id): ScreenController | undefined {
    return this.#users.get(userId)?.screens.get(screenId)?.controller;
  }

  rawComputer(userId: Id): Computer | undefined {
    return this.#users.get(userId)?.computer;
  }

  /** True while a run holds the screen. */
  hasLease(userId: Id, screenId: Id): boolean {
    const lease = this.#users.get(userId)?.screens.get(screenId)?.lease;
    return lease !== undefined && !lease.signal.aborted;
  }

  /** Switches who drives a screen (the take-over service uses this). The adapter is told too, so it enforces it. */
  async setController(userId: Id, screenId: Id, controller: ScreenController): Promise<ScreenState> {
    const { uc, entry } = this.#require(userId, screenId);
    this.#setController(uc, entry, controller);
    uc.lastActive = this.#now();
    return this.#stateOf(uc, entry);
  }

  /** Records (or clears) the computer-use task running on a screen. */
  setTask(userId: Id, screenId: Id, task: ScreenState['task'] | undefined): void {
    const found = this.#users.get(userId);
    const entry = found?.screens.get(screenId);
    if (!found || !entry) return;
    if (task) entry.task = task;
    else delete entry.task;
    this.#emitScreen(found, entry);
  }

  /** Closes a deleted bot's own browser screens (the shared desktop is left alone). */
  async closeBotScreens(userId: Id, botId: Id): Promise<void> {
    const uc = this.#users.get(userId);
    if (!uc) return;
    for (const entry of [...uc.screens.values()]) {
      if (entry.botId !== botId || entry.kind === 'desktop') continue;
      this.#removeScreen(uc, entry.id);
      await uc.computer?.closeScreen(entry.id).catch(() => undefined);
    }
  }

  // -- live view and take-over input -------------------------------------------------------------------------------

  /** Attaches a viewer to a screen. Every viewer of a screen shares one frame subscription. */
  async attachViewer(
    userId: Id,
    screenId: Id,
    options: { fps?: number; quality?: number },
    sink: ViewerSink,
  ): Promise<ViewerHandle | undefined> {
    const uc = this.#users.get(userId);
    const entry = uc?.screens.get(screenId);
    if (!uc || !entry || !uc.computer) return undefined;
    const params = {
      fps: clamp(Math.round(options.fps ?? DEFAULT_FPS), 1, MAX_FPS),
      quality: clamp(Math.round(options.quality ?? DEFAULT_QUALITY), MIN_QUALITY, MAX_QUALITY),
    };
    const frameSink = {
      fps: params.fps,
      quality: params.quality,
      send: (frame: Frame) => sink.onFrame(frame),
    };
    entry.viewers.add(sink);
    uc.viewers += 1;
    uc.lastActive = this.#now();
    const remove = entry.fanout.add(frameSink);
    let detached = false;
    return {
      screen: await this.#stateOf(uc, entry),
      update: (next) => {
        if (next.fps !== undefined) frameSink.fps = clamp(Math.round(next.fps), 1, MAX_FPS);
        if (next.quality !== undefined) frameSink.quality = clamp(Math.round(next.quality), MIN_QUALITY, MAX_QUALITY);
        entry.fanout.refresh();
      },
      detach: () => {
        if (detached) return;
        detached = true;
        remove();
        entry.viewers.delete(sink);
        uc.viewers = Math.max(0, uc.viewers - 1);
        uc.lastActive = this.#now();
      },
    };
  }

  /**
   * Forwards one human input event to the screen, but only while the human controls it. Returns whether it was applied.
   * The adapter checks again on its side.
   */
  async humanInput(userId: Id, screenId: Id, event: HumanInputEvent): Promise<boolean> {
    const uc = this.#users.get(userId);
    const entry = uc?.screens.get(screenId);
    if (!uc?.computer || !entry || entry.controller !== 'human') return false;
    uc.lastActive = this.#now();
    await uc.computer.handleInput(screenId, event);
    const tap = this.hub.services.get(SERVICE_KEYS.inputTap) as ScreenInputTap | undefined;
    if (tap) {
      try {
        tap.onHumanInput({ userId, screenId, event, computer: uc.computer });
      } catch {
        // The tap is advisory and must never break take-over.
      }
    }
    return true;
  }

  // -- idle suspension ---------------------------------------------------------------------------------------------

  /** Suspends computers nobody has used for `idleSuspendMinutes`. Returns the user ids that were suspended. */
  async sweepIdle(now: number = this.#now()): Promise<Id[]> {
    const idleMs = this.hub.config.computer.idleSuspendMinutes * 60_000;
    if (idleMs <= 0 || this.#closed) return [];
    const suspended: Id[] = [];
    for (const uc of this.#users.values()) {
      if (uc.record.state !== 'running' || !uc.computer) continue;
      const busy =
        uc.viewers > 0 ||
        [...uc.screens.values()].some((s) => s.controller === 'human' || (s.lease && !s.lease.signal.aborted));
      if (busy || now - uc.lastActive < idleMs) continue;
      try {
        await this.#halt(uc, 'suspended', true);
        void this.#audit(uc.userId, 'computer.idle_suspend', { backend: uc.record.backend });
        suspended.push(uc.userId);
      } catch (error) {
        this.hub.log.warn({ err: errorText(error) }, 'idle suspend failed');
      }
    }
    return suspended;
  }

  // -- internals: records and instances -----------------------------------------------------------------------------

  async #uc(userId: Id): Promise<UserComputer> {
    const settings = await this.hub.users.getSettings(userId);
    const backend = this.#backendFor(settings.defaultBackend);
    let uc = this.#users.get(userId);
    if (!uc) {
      const id = computerIdFor(userId);
      const stored = await this.hub.store.get<ComputerRecord>(COMPUTERS_COLLECTION, id);
      uc = this.#users.get(userId); // another caller may have created it while we waited
      if (!uc) {
        const record: ComputerRecord = stored ?? {
          id,
          userId,
          backend,
          state: 'stopped',
          networkPolicy: settings.networkPolicy,
        };
        // Nothing runs after a process restart, whatever was stored, and what the computer reported then no longer applies.
        record.state = record.state === 'suspended' ? 'suspended' : 'stopped';
        delete record.startedAt;
        delete record.detail;
        uc = { userId, record, transitioning: false, screens: new Map(), byKey: new Map(), viewers: 0, lastActive: this.#now() };
        this.#users.set(userId, uc);
      }
    }
    uc.record.networkPolicy = settings.networkPolicy;
    // The settings are the source of truth for the backend until a computer instance exists.
    if (!uc.computer && !uc.creating && uc.record.backend !== backend) {
      this.#resetRecord(uc, backend);
      this.#persist(uc);
    }
    return uc;
  }

  /**
   * The backend a computer without an instance uses: the saved default, or the hub's own when this hub cannot run the saved
   * one (its settings were never there, or were removed), so a user is never stuck on a backend that cannot start.
   */
  #backendFor(saved: BackendKind): BackendKind {
    const { config } = this.hub;
    if (this.registry.status(saved, config).available) return saved;
    return this.registry.status(config.backend, config).available ? config.backend : saved;
  }

  /** The record of a computer that now belongs to `backend`: nothing about the previous one applies. */
  #resetRecord(uc: UserComputer, backend: BackendKind): void {
    uc.record.backend = backend;
    uc.record.state = 'stopped';
    delete uc.record.detail;
    delete uc.record.startedAt;
    delete uc.record.capabilities;
    delete uc.record.embed;
  }

  #dataDir(userId: Id): string {
    return join(this.hub.config.home, 'computers', safeSegment(userId));
  }

  /** Builds (but does not start) the backend object. */
  #instance(uc: UserComputer): Promise<Computer> {
    if (uc.computer) return Promise.resolve(uc.computer);
    uc.creating ??= (async () => {
      try {
        const computer = await createComputer(
          uc.record.backend,
          {
            hub: this.hub,
            userId: uc.userId,
            computerId: uc.record.id,
            dataDir: this.#dataDir(uc.userId),
            networkPolicy: uc.record.networkPolicy,
          },
          this.registry,
        );
        uc.computer = computer;
        uc.record.capabilities = recordCapabilities(computer.capabilities);
        uc.offEvents = computer.on((event) => this.#onEvent(uc, event));
        return computer;
      } finally {
        uc.creating = undefined;
      }
    })();
    return uc.creating;
  }

  /** Starts the computer if it is not running (serialized per user). */
  #ensureRunning(uc: UserComputer): Promise<Computer> {
    return this.#lifecycle.run(uc.userId, async () => {
      if (this.#closed) throw new BotdeskError('computer_unavailable', 'The hub is shutting down.', 503);
      let computer: Computer;
      try {
        computer = await this.#instance(uc);
      } catch (error) {
        // e.g. a backend that is not wired in this build: say so in the computer's status.
        const message = computerStartMessage(error);
        this.#setState(uc, 'error', message);
        throw error instanceof BotdeskError ? error : new BotdeskError('computer_unavailable', `The computer could not be started: ${message}`, 503);
      }
      const status = await computer.status().catch(() => undefined);
      if (status?.state === 'running') {
        if (uc.record.state !== 'running') this.#setState(uc, 'running');
        return computer;
      }
      this.#setState(uc, 'starting');
      uc.transitioning = true;
      try {
        await computer.start();
        try {
          // Hosted computers start with the host's default policy: the user's saved one applies before any screen opens.
          await computer.setNetworkPolicy?.(uc.record.networkPolicy);
        } catch (error) {
          // Never leave a computer running without the user's network policy.
          await computer.stop().catch(() => undefined);
          throw error;
        }
      } catch (error) {
        const message = computerStartMessage(error);
        this.#setState(uc, 'error', message);
        throw error instanceof BotdeskError
          ? error
          : new BotdeskError('computer_unavailable', `The computer could not be started: ${message}`, 503);
      } finally {
        uc.transitioning = false;
      }
      uc.lastActive = this.#now();
      this.#setState(uc, 'running');
      return computer;
    });
  }

  /** Stops the computer and drops its screens; it can be started again later. */
  #halt(uc: UserComputer, state: ComputerState, suspend: boolean): Promise<void> {
    return this.#lifecycle.run(uc.userId, async () => {
      uc.transitioning = true;
      try {
        this.#dropScreens(uc, true);
        if (uc.computer) await uc.computer.stop({ suspend });
      } finally {
        uc.transitioning = false;
      }
      this.#setState(uc, state);
    });
  }

  /** Stops and forgets the backend object (recover / reset / backend change build a new one). */
  #discard(uc: UserComputer): Promise<void> {
    return this.#lifecycle.run(uc.userId, async () => {
      uc.transitioning = true;
      try {
        this.#dropScreens(uc, true);
        const computer = uc.computer;
        uc.offEvents?.();
        uc.offEvents = undefined;
        uc.computer = undefined;
        if (computer) await computer.stop().catch(() => undefined);
      } finally {
        uc.transitioning = false;
      }
      this.#setState(uc, 'stopped');
    });
  }

  async #interrupt(uc: UserComputer, reason: string): Promise<void> {
    const botIds = [...new Set([...uc.screens.values()].filter((s) => s.lease).map((s) => (s.lease as Lease).botId))];
    if (botIds.length === 0) return;
    for (const listener of this.#interrupts) {
      try {
        await listener(uc.userId, botIds, reason);
      } catch (error) {
        this.hub.log.warn({ err: errorText(error) }, 'computer interrupt hook failed');
      }
    }
  }

  #setState(uc: UserComputer, state: ComputerState, detail?: string): void {
    uc.record.state = state;
    if (detail) uc.record.detail = detail;
    else delete uc.record.detail;
    if (state === 'running') uc.record.startedAt = nowIso();
    else if (state === 'stopped' || state === 'suspended') delete uc.record.startedAt;
    this.#persist(uc);
    this.#emitComputer(uc);
  }

  #persist(uc: UserComputer): void {
    if (this.#closed) return;
    const { embed: _embed, ...record } = uc.record;
    void this.hub.store.put(COMPUTERS_COLLECTION, record).catch(() => undefined);
  }

  #onEvent(uc: UserComputer, event: ComputerEvent): void {
    switch (event.type) {
      case 'screen-closed':
        this.#removeScreen(uc, event.screenId);
        break;
      case 'navigated': {
        const entry = uc.screens.get(event.screenId);
        if (!entry) break;
        entry.url = event.url;
        if (event.title !== undefined) entry.title = event.title;
        this.#emitScreen(uc, entry);
        break;
      }
      case 'state':
        if (uc.transitioning) break;
        if (event.state === 'error') {
          this.#dropScreens(uc, true);
          this.#setState(uc, 'error', event.detail ?? 'The computer reported an error.');
        } else if (event.state === 'stopped' && uc.record.state === 'running') {
          this.#dropScreens(uc, true);
          this.#setState(uc, 'stopped');
        }
        break;
      default:
        break;
    }
  }

  // -- internals: screens --------------------------------------------------------------------------------------------

  #openScreen(
    uc: UserComputer,
    computer: Computer,
    wanted: { botId: Id; kind: ScreenKind; label: string; url?: string },
  ): Promise<ScreenEntry> {
    const key = wanted.kind === 'desktop' ? 'desktop' : `${wanted.botId}:browser`;
    return this.#screenLocks.run(`${uc.userId}:${key}`, async () => {
      const existing = uc.byKey.get(key);
      if (existing) {
        const live = await computer.listScreens().then(
          (screens) => screens.some((s) => s.id === existing.id),
          () => true,
        );
        if (live) return existing;
        this.#removeScreen(uc, existing.id);
      }
      const info = await computer.openScreen({
        botId: wanted.botId,
        label: wanted.label,
        kind: wanted.kind,
        ...(wanted.url ? { url: wanted.url } : {}),
      });
      return this.#addScreen(uc, computer, info, key, wanted);
    });
  }

  #addScreen(
    uc: UserComputer,
    computer: Computer,
    info: ScreenInfo,
    key: string,
    wanted: { botId: Id; kind: ScreenKind; label: string },
  ): ScreenEntry {
    const entry: ScreenEntry = {
      id: info.id,
      key,
      botId: wanted.botId,
      kind: info.kind ?? wanted.kind,
      label: wanted.label,
      width: info.width,
      height: info.height,
      ...(info.url ? { url: info.url } : {}),
      ...(info.title ? { title: info.title } : {}),
      ...(info.embedUrl ? { embedUrl: info.embedUrl } : {}),
      controller: 'idle',
      fanout: new FrameFanout((onFrame, options) => computer.subscribeFrames(info.id, onFrame, options), this.#now),
      viewers: new Set(),
      releaseWaiters: new Set(),
      controlWaiters: new Set(),
    };
    uc.screens.set(entry.id, entry);
    uc.byKey.set(key, entry);
    this.#emitScreen(uc, entry);
    return entry;
  }

  #removeScreen(uc: UserComputer, screenId: Id, announce = true): void {
    const entry = uc.screens.get(screenId);
    if (!entry) return;
    uc.screens.delete(screenId);
    if (uc.byKey.get(entry.key) === entry) uc.byKey.delete(entry.key);
    entry.fanout.close();
    for (const viewer of [...entry.viewers]) {
      try {
        viewer.onEnded();
      } catch {
        // a failing viewer must not stop the cleanup
      }
    }
    entry.viewers.clear();
    for (const wake of [...entry.controlWaiters]) wake();
    for (const wake of [...entry.releaseWaiters]) wake();
    if (announce) this.hub.bus.publish(uc.userId, { type: 'screen.closed', screenId });
  }

  #dropScreens(uc: UserComputer, announce: boolean): void {
    for (const id of [...uc.screens.keys()]) this.#removeScreen(uc, id, announce);
  }

  #require(userId: Id, screenId: Id): { uc: UserComputer; entry: ScreenEntry } {
    const uc = this.#users.get(userId);
    const entry = uc?.screens.get(screenId);
    if (!uc || !entry) throw new BotdeskError('not_found', 'Screen not found', 404);
    return { uc, entry };
  }

  #setController(uc: UserComputer, entry: ScreenEntry, controller: ScreenController): void {
    if (entry.controller === controller) return;
    entry.controller = controller;
    try {
      uc.computer?.setController(entry.id, controller);
    } catch {
      // The screen vanished underneath us; the removal event cleans up.
    }
    if (controller !== 'human') for (const wake of [...entry.controlWaiters]) wake();
    for (const viewer of [...entry.viewers]) {
      try {
        viewer.onControl(controller);
      } catch {
        // ignore a failing viewer
      }
    }
    this.#emitScreen(uc, entry);
  }

  async #lease(uc: UserComputer, entry: ScreenEntry, ctx: RunContext, waitMs: number): Promise<Lease> {
    const deadline = this.#now() + Math.max(0, waitMs);
    for (;;) {
      if (uc.screens.get(entry.id) !== entry) {
        throw new BotdeskError('computer_unavailable', 'The screen was closed.', 503);
      }
      const held = entry.lease;
      // A lease whose run was aborted (Stop now, or redirected by a newer message) is taken over right away.
      if (!held || held.signal.aborted || held.runId === ctx.runId) break;
      const remaining = deadline - this.#now();
      if (remaining <= 0) {
        throw new BotdeskError('conflict', 'This screen is busy with another task.', 409);
      }
      await this.#waitForRelease(entry, remaining, ctx.signal);
    }
    const lease: Lease = { token: Symbol('lease'), runId: ctx.runId, botId: ctx.botId, signal: ctx.signal };
    entry.lease = lease;
    entry.botId = ctx.botId;
    uc.lastActive = this.#now();
    // A human who already holds the screen keeps it; the leased computer waits until it is handed back.
    if (entry.controller !== 'human') this.#setController(uc, entry, 'agent');
    else this.#emitScreen(uc, entry);
    return lease;
  }

  #release(uc: UserComputer, entry: ScreenEntry, lease: Lease): void {
    if (entry.lease?.token !== lease.token) return;
    delete entry.lease;
    delete entry.task;
    uc.lastActive = this.#now();
    if (entry.controller === 'agent') this.#setController(uc, entry, 'idle');
    else this.#emitScreen(uc, entry);
    for (const wake of [...entry.releaseWaiters]) wake();
  }

  #waitForRelease(entry: ScreenEntry, ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new AbortedError());
        return;
      }
      const cleanup = (): void => {
        clearTimeout(timer);
        entry.releaseWaiters.delete(wake);
        signal.removeEventListener('abort', onAbort);
      };
      const wake = (): void => {
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(new AbortedError());
      };
      const timer = setTimeout(wake, ms);
      timer.unref?.();
      entry.releaseWaiters.add(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #waitForControl(uc: UserComputer, screenId: Id, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry = uc.screens.get(screenId);
      if (signal.aborted) {
        reject(new AbortedError());
        return;
      }
      if (!entry || entry.controller !== 'human') {
        resolve();
        return;
      }
      const cleanup = (): void => {
        entry.controlWaiters.delete(wake);
        signal.removeEventListener('abort', onAbort);
      };
      const wake = (): void => {
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(new AbortedError());
      };
      entry.controlWaiters.add(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // -- internals: views and events ----------------------------------------------------------------------------------

  #stateOf(uc: UserComputer, entry: ScreenEntry): ScreenState {
    return {
      id: entry.id,
      computerId: uc.record.id,
      botId: entry.botId,
      label: entry.label,
      kind: entry.kind,
      width: entry.width,
      height: entry.height,
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.embedUrl ? { embedUrl: entry.embedUrl } : {}),
      controller: entry.controller,
      ...(entry.task ? { task: entry.task } : {}),
    };
  }

  #snapshotOf(uc: UserComputer): ComputerSnapshot {
    return {
      computer: {
        ...uc.record,
        networkPolicy: { ...uc.record.networkPolicy, hosts: [...uc.record.networkPolicy.hosts] },
        ...(uc.record.state === 'running' ? { lastActiveAt: new Date(uc.lastActive).toISOString() } : {}),
      },
      screens: [...uc.screens.values()].map((entry) => this.#stateOf(uc, entry)),
    };
  }

  #emitComputer(uc: UserComputer): void {
    if (this.#closed) return;
    const { computer, screens } = this.#snapshotOf(uc);
    this.hub.bus.publish(uc.userId, { type: 'computer.state', computer, screens });
  }

  #emitScreen(uc: UserComputer, entry: ScreenEntry): void {
    if (this.#closed) return;
    this.hub.bus.publish(uc.userId, { type: 'screen.updated', screen: this.#stateOf(uc, entry) });
  }

  #audit(userId: Id, kind: string, detail: Record<string, unknown>): Promise<void> {
    return safeAudit(this.hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined, userId, kind, detail);
  }
}
