/**
 * `LocalChromiumComputer`: the in-process browser computer. One persistent Chromium profile, one Playwright
 * `Page` per screen (plus extra tabs), pixel and semantic perception, secure fill, live view and human take-over.
 *
 * Semantic mode uses `page.ariaSnapshot({ mode: 'ai' })` (public API since Playwright 1.5x; verified on 1.65.1):
 * interactive nodes carry `[ref=eN]` tags (`[ref=f1eN]` inside iframes) that are stable while the element lives,
 * and `page.locator('aria-ref=eN')` resolves them against the latest snapshot of the element's frame.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Dialog, Download, FileChooser, Page } from 'playwright';
import { BotdeskError, DEFAULT_NETWORK_POLICY, DEFAULT_SCREEN_SIZE, newId } from '@botdesk/shared';
import type {
  ActResult,
  Computer,
  ComputerAction,
  ComputerCapabilities,
  ComputerEvent,
  ComputerState,
  ComputerStatus,
  ExtractOptions,
  ExtractResult,
  FileEntry,
  Frame,
  HumanInputEvent,
  NetworkPolicy,
  OpenScreenOptions,
  ScreenController,
  ScreenInfo,
  ScreenshotOptions,
  SecretFillRequest,
  SecretFillResult,
  SemanticAction,
  SemanticResult,
  SemanticSnapshot,
  TargetDescription,
  Unsubscribe,
} from '@botdesk/shared';
import { describeAtPoint } from './describe-at';
import { extractMarkdown } from './extract';
import { isModifierKey, normalizeKey, normalizeKeys, parseKeyChord } from './keys';
import { attachRedirectGuard, installNetworkPolicy } from './network-guard';
import type { NetworkGuardHooks } from './network-guard';
import { NetworkPolicyEnforcer } from './network-policy';
import { fillSecretIntoPage, isPlaywrightDebugLoggingEnabled, isValidRef } from './secret-fill';
import { ScreenFeed } from './screencast';
import type { FrameOptions } from './screencast';
import { ActivityTracker, settlePage } from './settle';
import { clampSnapshot, limitDepth, redactSecretValues } from './snapshot';
import {
  ActionError,
  clamp,
  describeError,
  mapButton,
  normalizeNavigationUrl,
  sanitizeFileName,
  sleep,
  withTimeout,
} from './util';
import { WorkspaceFs } from './workspace-fs';

export interface LocalChromiumOptions {
  /** Computer id (stable per user). */
  id: string;
  /** Holds `profile/` (the persistent Chromium profile) and `workspace/` (files and downloads). */
  dataDir: string;
  /** Default true. Headed mode shows a real window; see the README for its limits. */
  headless?: boolean;
  /** Default screen size, 1280x800 unless given. */
  viewport?: { width: number; height: number };
  /** Defaults to `DEFAULT_NETWORK_POLICY`: allow-all with private ranges blocked. */
  networkPolicy?: NetworkPolicy;
  /** Extra Chromium switches, e.g. `--host-resolver-rules=...` in tests or `--no-sandbox` in containers. */
  launchArgs?: string[];
  /** Hosts (exact, subdomain, `*.example.com`) exempt from the private-range check. For tests and local fixtures. */
  allowPrivateHosts?: string[];
  /** What to do with JavaScript `confirm()`/`prompt()` dialogs. Default `accept`; alerts and beforeunload are always accepted. */
  dialogPolicy?: 'accept' | 'dismiss';
  /** Upper bound on open screens. Default 20. */
  maxScreens?: number;
  /**
   * Browser channel: `chromium` (full Chromium in the new headless mode), `chrome`, `msedge`, ... Default: Playwright's
   * headless shell for headless runs and Chromium for headed runs. Full browsers use out-of-process iframes.
   */
  channel?: string;
  /**
   * Runs just before the browser process starts, on every start (also after a restart). For per-host preparation the engine
   * cannot know about, such as trusting a CA the platform installed. A failure here fails the start; implementations that are
   * only best-effort should catch their own errors.
   */
  beforeLaunch?: () => Promise<void>;
}

interface TabRuntime {
  page: Page;
  tracker: ActivityTracker;
  /** Opened by a page in this screen (window.open / target=_blank) rather than by the adapter. */
  popup: boolean;
  chooser?: { value: FileChooser; at: number };
  lastNavigated?: { url: string; title: string };
}

interface ScreenRuntime {
  id: string;
  botId?: string;
  label: string;
  width: number;
  height: number;
  controller: ScreenController;
  tabs: TabRuntime[];
  active: TabRuntime;
  frameSeq: number;
  feed: ScreenFeed;
  /** Serializes mutating operations (act, semantic, fillSecret, handleInput) per screen. */
  queue: Promise<void>;
  finished: boolean;
}

const HUMAN_CONTROL_ERROR = 'screen_controlled_by_human';
const DEFAULT_MAX_SCREENS = 20;
const MAX_TABS_PER_SCREEN = 10;
const ACTION_TIMEOUT_MS = 20_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 15_000;
const MAX_TYPE_CHARS = 5_000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_STATE_BYTES = 50 * 1024 * 1024;
const FILE_CHOOSER_TTL_MS = 30_000;
const DEFAULT_SNAPSHOT_MAX_CHARS = 40_000;
const LAUNCH_ARGS = [
  '--disable-smooth-scrolling',
  // Pages must not be able to probe or reach the local network over WebRTC/UDP.
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];
const MUTATING_ACTIONS = new Set<ComputerAction['type']>(['click', 'double_click', 'drag', 'scroll', 'type', 'keypress']);

const noop = (): void => undefined;

/** A missing Playwright package is a setup problem: say how to fix it instead of showing an internal file path. */
export function launchFailureMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ERR_MODULE_NOT_FOUND' && /package ['"]playwright(-core)?['"]/.test(describeError(error))) {
    return 'Playwright is not installed where the hub can load it. Run "npm ci" in the BotDesk folder and restart the hub.';
  }
  return describeError(error);
}

async function safeTitle(page: Page): Promise<string> {
  try {
    return await Promise.race([page.title(), sleep(800).then(() => '')]);
  } catch {
    return '';
  }
}

export class LocalChromiumComputer implements Computer {
  readonly id: string;
  readonly backend = 'local-chromium' as const;
  readonly capabilities: ComputerCapabilities = {
    pixel: true,
    semantic: true,
    shell: false,
    files: true,
    desktopApps: false,
    multiScreen: true,
    frameStreaming: 'push',
    takeover: 'forward-input',
    state: 'persistent',
    serverSideSecrets: false,
  };

  private readonly dataDir: string;
  private readonly profileDir: string;
  private readonly headless: boolean;
  private readonly viewport: { width: number; height: number };
  private readonly launchArgs: string[];
  private readonly allowPrivateHosts: string[];
  private readonly dialogPolicy: 'accept' | 'dismiss';
  private readonly maxScreens: number;
  private readonly channel: string | undefined;
  private readonly beforeLaunch: (() => Promise<void>) | undefined;
  private readonly files: WorkspaceFs;
  private readonly guardHooks: NetworkGuardHooks;

  private networkPolicy: NetworkPolicy;
  private enforcer: NetworkPolicyEnforcer;
  private context: BrowserContext | null = null;
  private state: ComputerState = 'stopped';
  private detail: string | undefined;
  private startedAt: string | undefined;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private screenCounter = 0;
  private lastBlocked: { reason: string; at: number } | undefined;
  private readonly screens = new Map<string, ScreenRuntime>();
  private readonly listeners = new Set<(event: ComputerEvent) => void>();
  private readonly ownPages = new WeakSet<Page>();
  private readonly guards = new WeakMap<Page, Promise<void>>();

  constructor(options: LocalChromiumOptions) {
    if (!options.id) throw new BotdeskError('bad_request', 'A computer id is required.', 400);
    this.id = options.id;
    this.dataDir = path.resolve(options.dataDir);
    this.profileDir = path.join(this.dataDir, 'profile');
    this.files = new WorkspaceFs(path.join(this.dataDir, 'workspace'));
    this.headless = options.headless ?? true;
    this.viewport = {
      width: clamp(Math.round(options.viewport?.width ?? DEFAULT_SCREEN_SIZE.width), 200, 7680),
      height: clamp(Math.round(options.viewport?.height ?? DEFAULT_SCREEN_SIZE.height), 200, 4320),
    };
    this.launchArgs = [...(options.launchArgs ?? [])];
    this.allowPrivateHosts = [...(options.allowPrivateHosts ?? [])];
    this.dialogPolicy = options.dialogPolicy ?? 'accept';
    this.maxScreens = options.maxScreens ?? DEFAULT_MAX_SCREENS;
    this.channel = options.channel;
    this.beforeLaunch = options.beforeLaunch;
    this.networkPolicy = options.networkPolicy ?? DEFAULT_NETWORK_POLICY;
    this.enforcer = new NetworkPolicyEnforcer(this.networkPolicy, { allowPrivateHosts: this.allowPrivateHosts });
    this.guardHooks = {
      enforcer: () => this.enforcer,
      onBlocked: (info) => {
        this.lastBlocked = { reason: info.reason, at: Date.now() };
      },
    };
  }

  // -------------------------------------------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.context && this.state === 'running') return;
    if (this.starting) return this.starting;
    this.starting = this.launch().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async launch(): Promise<void> {
    this.setState('starting');
    let launched: BrowserContext | undefined;
    try {
      await this.files.init();
      await fs.mkdir(this.profileDir, { recursive: true });
      await this.beforeLaunch?.();
      const { chromium } = await import('playwright');
      const context = await chromium.launchPersistentContext(this.profileDir, {
        headless: this.headless,
        ...(this.channel ? { channel: this.channel } : {}),
        viewport: this.viewport,
        deviceScaleFactor: 1,
        acceptDownloads: true,
        args: [...LAUNCH_ARGS, ...this.launchArgs],
      });
      launched = context;
      context.setDefaultTimeout(ACTION_TIMEOUT_MS);
      context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      context.on('close', () => this.onContextClosed(context));
      this.context = context;
      await installNetworkPolicy(context, this.guardHooks);
      context.on('page', (page) => {
        void this.onContextPage(page);
      });
      // The initial blank page stays open as a keeper so a headed window never closes with its last screen.
      const keeper = context.pages()[0] ?? (await context.newPage());
      this.ownPages.add(keeper);
      await this.ensureGuard(keeper);
      this.startedAt = new Date().toISOString();
      this.detail = undefined;
      this.setState('running');
    } catch (error) {
      const message = launchFailureMessage(error);
      this.context = null; // so the close handler below ignores the half-started browser
      if (launched) await withTimeout(launched.close(), 10_000, 'Closing the browser timed out.').catch(noop);
      this.setState('error', message);
      throw new BotdeskError('computer_unavailable', `The browser could not be started: ${message}`, 503);
    }
  }

  async stop(_opts?: { suspend?: boolean }): Promise<void> {
    if (this.starting) await this.starting.catch(noop);
    const context = this.context;
    if (!context) {
      if (this.state !== 'stopped') this.setState('stopped');
      return;
    }
    this.stopping = true;
    try {
      await withTimeout(context.close(), 15_000, 'Closing the browser timed out.').catch(noop);
    } finally {
      this.context = null;
      await this.dropScreens();
      this.stopping = false;
      this.startedAt = undefined;
      this.setState('stopped');
    }
  }

  async status(): Promise<ComputerStatus> {
    const status: ComputerStatus = { state: this.state, backend: this.backend, screens: this.screens.size };
    if (this.startedAt) status.startedAt = this.startedAt;
    if (this.detail) status.detail = this.detail;
    try {
      const stat = await fs.statfs(this.dataDir);
      if (stat.blocks > 0) status.diskUsedPct = Math.round((1 - stat.bavail / stat.blocks) * 1000) / 10;
    } catch {
      /* the data directory does not exist yet */
    }
    return status;
  }

  on(listener: (event: ComputerEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ComputerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* a faulty listener must not break the computer */
      }
    }
  }

  private setState(state: ComputerState, detail?: string): void {
    this.state = state;
    this.detail = detail;
    this.emit(detail === undefined ? { type: 'state', state } : { type: 'state', state, detail });
  }

  private onContextClosed(context: BrowserContext): void {
    if (this.context !== context && !this.stopping) return;
    this.context = null;
    void this.dropScreens();
    if (!this.stopping) this.setState('error', 'The browser closed unexpectedly. Call start() to relaunch it.');
  }

  private async dropScreens(): Promise<void> {
    for (const screen of [...this.screens.values()]) await this.finishScreen(screen);
  }

  private requireContext(): BrowserContext {
    if (!this.context) throw new BotdeskError('computer_unavailable', 'The computer is not running. Call start() first.', 503);
    return this.context;
  }

  // -------------------------------------------------------------------------------------------------------------
  // screens and tabs
  // -------------------------------------------------------------------------------------------------------------

  async openScreen(opts: OpenScreenOptions = {}): Promise<ScreenInfo> {
    await this.start();
    const context = this.requireContext();
    if (this.screens.size >= this.maxScreens) {
      throw new BotdeskError('limit_exceeded', `At most ${this.maxScreens} screens can be open at once.`, 429);
    }
    const width = clamp(Math.round(opts.width ?? this.viewport.width), 200, 7680);
    const height = clamp(Math.round(opts.height ?? this.viewport.height), 200, 4320);
    const page = await context.newPage();
    this.ownPages.add(page);
    try {
      await this.ensureGuard(page);
      await page.setViewportSize({ width, height });
    } catch (error) {
      await page.close().catch(noop);
      throw new BotdeskError('computer_unavailable', `A screen could not be opened: ${describeError(error)}`, 503);
    }
    const screen = this.createScreen(context, page, { botId: opts.botId, label: opts.label, width, height });
    this.emit({ type: 'screen-opened', screen: await this.infoOf(screen) });
    if (opts.url) {
      try {
        await this.gotoUrl(page, opts.url);
      } catch {
        /* the screen stays open; the page shows the failure */
      }
    }
    return this.infoOf(screen);
  }

  async closeScreen(screenId: string): Promise<void> {
    const screen = this.screens.get(screenId);
    if (!screen) return;
    await this.finishScreen(screen);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    return Promise.all([...this.screens.values()].map((screen) => this.infoOf(screen)));
  }

  async pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    const screen = this.requireScreen(screenId);
    return { url: screen.active.page.url(), title: await safeTitle(screen.active.page) };
  }

  /** Whether a live-view screencast is currently running for the screen (false once the last subscriber left). */
  isStreaming(screenId: string): boolean {
    return this.screens.get(screenId)?.feed.active ?? false;
  }

  getController(screenId: string): ScreenController {
    return this.requireScreen(screenId).controller;
  }

  setController(screenId: string, controller: ScreenController): void {
    if (controller !== 'agent' && controller !== 'human' && controller !== 'idle') {
      throw new BotdeskError('bad_request', `Unknown controller "${String(controller)}".`, 400);
    }
    this.requireScreen(screenId).controller = controller;
  }

  private requireScreen(screenId: string): ScreenRuntime {
    const screen = this.screens.get(screenId);
    if (!screen) throw new BotdeskError('not_found', `Screen ${screenId} was not found.`, 404);
    return screen;
  }

  private createScreen(
    context: BrowserContext,
    page: Page,
    init: { botId?: string; label?: string; width: number; height: number },
  ): ScreenRuntime {
    this.screenCounter += 1;
    const id = newId('scr');
    const first: TabRuntime = { page, tracker: new ActivityTracker(page), popup: false };
    const screen: ScreenRuntime = {
      id,
      botId: init.botId,
      label: init.label ?? `Screen ${this.screenCounter}`,
      width: init.width,
      height: init.height,
      controller: 'idle',
      tabs: [first],
      active: first,
      frameSeq: 0,
      feed: new ScreenFeed({
        screenId: id,
        context,
        getPage: () => (screen.finished ? undefined : screen.active.page),
        size: () => ({ width: screen.width, height: screen.height }),
        nextSeq: () => ++screen.frameSeq,
      }),
      queue: Promise.resolve(),
      finished: false,
    };
    this.wireTab(screen, first);
    this.screens.set(id, screen);
    return screen;
  }

  private registerTab(screen: ScreenRuntime, page: Page, popup: boolean): TabRuntime {
    const tab: TabRuntime = { page, tracker: new ActivityTracker(page), popup };
    screen.tabs.push(tab);
    this.wireTab(screen, tab);
    return tab;
  }

  private wireTab(screen: ScreenRuntime, tab: TabRuntime): void {
    const page = tab.page;
    page.on('close', () => {
      void this.onTabClosed(screen, tab);
    });
    page.on('crash', () => {
      void page.close().catch(noop);
    });
    page.on('dialog', (dialog) => {
      void this.onDialog(screen, dialog);
    });
    page.on('download', (download) => {
      void this.onDownload(screen, download);
    });
    page.on('filechooser', (chooser) => {
      tab.chooser = { value: chooser, at: Date.now() };
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) void this.onNavigated(screen, tab);
    });
    page.on('domcontentloaded', () => {
      void this.onNavigated(screen, tab);
    });
  }

  private async onContextPage(page: Page): Promise<void> {
    void this.ensureGuard(page);
    if (this.ownPages.has(page)) return;
    let opener: Page | null = null;
    try {
      opener = await page.opener();
    } catch {
      opener = null;
    }
    const screen = opener ? [...this.screens.values()].find((s) => s.tabs.some((t) => t.page === opener)) : undefined;
    if (!screen || screen.finished) return;
    if (screen.tabs.length >= MAX_TABS_PER_SCREEN) {
      void page.close().catch(noop);
      return;
    }
    this.ownPages.add(page);
    void page.setViewportSize({ width: screen.width, height: screen.height }).catch(noop);
    this.activate(screen, this.registerTab(screen, page, true));
  }

  private ensureGuard(page: Page): Promise<void> {
    let guard = this.guards.get(page);
    if (!guard) {
      const context = this.context;
      guard = context ? attachRedirectGuard(context, page, this.guardHooks).catch(noop) : Promise.resolve();
      this.guards.set(page, guard);
    }
    return guard;
  }

  private activate(screen: ScreenRuntime, tab: TabRuntime): void {
    if (screen.active === tab) return;
    screen.active = tab;
    if (!this.headless) void tab.page.bringToFront().catch(noop);
    void screen.feed.retarget();
    void this.onNavigated(screen, tab, true);
  }

  private async onTabClosed(screen: ScreenRuntime, tab: TabRuntime): Promise<void> {
    const index = screen.tabs.indexOf(tab);
    if (index < 0) return;
    screen.tabs.splice(index, 1);
    tab.tracker.dispose();
    if (screen.tabs.length === 0) {
      await this.finishScreen(screen);
      return;
    }
    if (screen.active === tab) {
      const next = screen.tabs[Math.min(index, screen.tabs.length - 1)];
      if (next) this.activate(screen, next);
    }
  }

  private async finishScreen(screen: ScreenRuntime): Promise<void> {
    if (screen.finished) return;
    screen.finished = true;
    this.screens.delete(screen.id);
    await screen.feed.dispose();
    for (const tab of [...screen.tabs]) {
      tab.tracker.dispose();
      await tab.page.close().catch(noop);
    }
    screen.tabs.length = 0;
    this.emit({ type: 'screen-closed', screenId: screen.id });
  }

  private async infoOf(screen: ScreenRuntime): Promise<ScreenInfo> {
    const page = screen.active.page;
    const info: ScreenInfo = {
      id: screen.id,
      label: screen.label,
      width: screen.width,
      height: screen.height,
      url: page.url(),
      title: await safeTitle(page),
      controller: screen.controller,
    };
    if (screen.botId !== undefined) info.botId = screen.botId;
    return info;
  }

  private async locationOf(screen: ScreenRuntime): Promise<{ url: string; title: string }> {
    return { url: screen.active.page.url(), title: await safeTitle(screen.active.page) };
  }

  private async onNavigated(screen: ScreenRuntime, tab: TabRuntime, force = false): Promise<void> {
    if (screen.finished || screen.active !== tab) return;
    const url = tab.page.url();
    const title = await safeTitle(tab.page);
    if (!force && tab.lastNavigated?.url === url && tab.lastNavigated.title === title) return;
    tab.lastNavigated = { url, title };
    this.emit({ type: 'navigated', screenId: screen.id, url, ...(title ? { title } : {}) });
  }

  private async onDialog(screen: ScreenRuntime, dialog: Dialog): Promise<void> {
    const kind = dialog.type();
    this.emit({ type: 'dialog', screenId: screen.id, kind, message: dialog.message().slice(0, 1000) });
    try {
      if (this.dialogPolicy === 'dismiss' && (kind === 'confirm' || kind === 'prompt')) await dialog.dismiss();
      else await dialog.accept(kind === 'prompt' ? dialog.defaultValue() : undefined);
    } catch {
      /* the page navigated away or the dialog was already handled */
    }
  }

  private async onDownload(screen: ScreenRuntime, download: Download): Promise<void> {
    try {
      const name = await this.files.uniqueName('downloads', sanitizeFileName(download.suggestedFilename()));
      await download.saveAs(path.join(this.files.root, 'downloads', name));
      this.emit({ type: 'download', screenId: screen.id, name, path: `downloads/${name}` });
    } catch (error) {
      this.emit({ type: 'state', state: this.state, detail: `A download could not be saved: ${describeError(error)}` });
    }
  }

  private enqueue<T>(screen: ScreenRuntime, task: () => Promise<T>): Promise<T> {
    const run = screen.queue.then(task, task);
    screen.queue = run.then(noop, noop);
    return run;
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixel mode
  // -------------------------------------------------------------------------------------------------------------

  async screenshot(screenId: string, opts: ScreenshotOptions = {}): Promise<Frame> {
    const screen = this.requireScreen(screenId);
    const format = opts.format ?? 'png';
    try {
      const buffer = await screen.active.page.screenshot({
        type: format,
        ...(format === 'jpeg' ? { quality: clamp(Math.round(opts.quality ?? 80), 1, 100) } : {}),
        caret: 'initial',
        animations: 'allow',
        timeout: 15_000,
      });
      return {
        screenId,
        mime: format === 'png' ? 'image/png' : 'image/jpeg',
        data: new Uint8Array(buffer),
        width: screen.width,
        height: screen.height,
        ts: Date.now(),
        seq: ++screen.frameSeq,
      };
    } catch (error) {
      throw new BotdeskError('computer_unavailable', `The screenshot failed: ${describeError(error)}`, 503);
    }
  }

  async act(screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    if (!Array.isArray(actions)) return { ok: false, error: 'actions must be an array' };
    return this.enqueue(screen, async () => {
      for (let index = 0; index < actions.length; index++) {
        const action = actions[index];
        if (screen.controller === 'human') {
          return { ok: false, failedIndex: index, error: HUMAN_CONTROL_ERROR, ...(await this.locationOf(screen)) };
        }
        try {
          if (!action) throw new ActionError('The action is empty.');
          await withTimeout(
            this.performAction(screen, action),
            action.type === 'wait' ? MAX_WAIT_MS + 5_000 : ACTION_TIMEOUT_MS,
            `The ${action.type} action timed out.`,
          );
          if (MUTATING_ACTIONS.has(action.type)) await settlePage(screen.active.page, screen.active.tracker);
        } catch (error) {
          return { ok: false, failedIndex: index, error: describeError(error), ...(await this.locationOf(screen)) };
        }
      }
      return { ok: true, ...(await this.locationOf(screen)) };
    });
  }

  private point(screen: ScreenRuntime, p: { x: number; y: number }): { x: number; y: number } {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new ActionError('Coordinates must be finite numbers.');
    if (p.x < 0 || p.y < 0 || p.x > screen.width || p.y > screen.height) {
      throw new ActionError(`The point (${Math.round(p.x)}, ${Math.round(p.y)}) is outside the ${screen.width}x${screen.height} screen.`);
    }
    return p;
  }

  private async performAction(screen: ScreenRuntime, action: ComputerAction): Promise<void> {
    const page = screen.active.page;
    switch (action.type) {
      case 'screenshot':
        return;
      case 'wait':
        await sleep(clamp(Number.isFinite(action.ms) ? (action.ms as number) : 1000, 0, MAX_WAIT_MS));
        return;
      case 'move': {
        const p = this.point(screen, action);
        await page.mouse.move(p.x, p.y);
        return;
      }
      case 'click':
      case 'double_click': {
        const p = this.point(screen, action);
        const target = mapButton(action.button);
        if (target.kind === 'history') {
          await this.goHistory(screen, target.direction);
          return;
        }
        await this.withHeldKeys(page, action.keys, async () => {
          if (action.type === 'double_click') await page.mouse.dblclick(p.x, p.y, { button: target.button });
          else await page.mouse.click(p.x, p.y, { button: target.button });
        });
        return;
      }
      case 'drag': {
        if (!Array.isArray(action.path) || action.path.length < 2) throw new ActionError('A drag needs a path of at least two points.');
        const points = action.path.map((p) => this.point(screen, p));
        const [first, ...rest] = points;
        if (!first) return;
        await page.mouse.move(first.x, first.y);
        await page.mouse.down();
        try {
          for (const p of rest) await page.mouse.move(p.x, p.y, { steps: 4 });
        } finally {
          await page.mouse.up();
        }
        return;
      }
      case 'scroll': {
        const p = this.point(screen, action);
        if (!Number.isFinite(action.scrollX) || !Number.isFinite(action.scrollY)) throw new ActionError('Scroll distances must be finite numbers.');
        await page.mouse.move(p.x, p.y);
        await page.mouse.wheel(clamp(action.scrollX, -20_000, 20_000), clamp(action.scrollY, -20_000, 20_000));
        // Let the compositor apply the scroll before the next screenshot.
        await Promise.race([page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))), sleep(300)]).catch(noop);
        return;
      }
      case 'type':
        await this.typeText(page, action.text);
        return;
      case 'keypress':
        await this.pressKeys(page, action.keys);
        return;
      default:
        throw new ActionError(`Unsupported action type "${String((action as { type?: unknown }).type)}".`);
    }
  }

  private async withHeldKeys(page: Page, keys: string[] | undefined, run: () => Promise<void>): Promise<void> {
    const held: string[] = [];
    try {
      for (const key of normalizeKeys(keys ?? [])) {
        await page.keyboard.down(key);
        held.push(key);
      }
      await run();
    } finally {
      for (const key of held.reverse()) await page.keyboard.up(key).catch(noop);
    }
  }

  private async typeText(page: Page, text: string): Promise<void> {
    if (typeof text !== 'string') throw new ActionError('The text to type must be a string.');
    if (text.length > MAX_TYPE_CHARS) throw new ActionError(`Type at most ${MAX_TYPE_CHARS} characters per action.`);
    const normalized = text.replace(/\r\n?/g, '\n');
    // Printable ASCII, newline and tab are typed key by key; everything else is inserted as text.
    for (const run of normalized.match(/[\x20-\x7e\n\t]+|[^\x20-\x7e\n\t]+/g) ?? []) {
      if (/^[\x20-\x7e\n\t]/.test(run)) await page.keyboard.type(run);
      else await page.keyboard.insertText(run);
    }
  }

  private async pressKeys(page: Page, keys: string[]): Promise<void> {
    if (!Array.isArray(keys) || keys.length === 0) throw new ActionError('A keypress needs at least one key.');
    const normalized = normalizeKeys(keys);
    const down: string[] = [];
    try {
      for (const key of normalized) {
        await page.keyboard.down(key);
        down.push(key);
      }
    } finally {
      for (const key of down.reverse()) await page.keyboard.up(key).catch(noop);
    }
  }

  async describeAt(screenId: string, x: number, y: number): Promise<TargetDescription | null> {
    const screen = this.requireScreen(screenId);
    try {
      return await withTimeout(describeAtPoint(screen.active.page, x, y), 5_000, 'describeAt timed out.');
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // navigation helpers
  // -------------------------------------------------------------------------------------------------------------

  private async gotoUrl(page: Page, rawUrl: string): Promise<void> {
    const url = normalizeNavigationUrl(rawUrl);
    const verdict = await this.enforcer.check(url);
    if (!verdict.allowed) throw new ActionError(verdict.reason ?? 'Blocked by network policy.');
    for (let attempt = 0; ; attempt++) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/Download is starting/i.test(message)) return;
        // Chromium can still be committing the error page of a previous failed navigation.
        if (attempt < 2 && /interrupted by another navigation/i.test(message)) {
          await sleep(150 * (attempt + 1));
          continue;
        }
        if (/ERR_BLOCKED_BY_CLIENT/.test(message)) {
          const recent = this.lastBlocked && Date.now() - this.lastBlocked.at < 5_000 ? this.lastBlocked.reason : undefined;
          throw new ActionError(recent ?? 'The request was blocked by the network policy.');
        }
        throw new ActionError(`Navigation failed: ${describeError(error).replace(/^.*?(net::\w+)/, '$1')}`);
      }
    }
  }

  private async goHistory(screen: ScreenRuntime, direction: 'back' | 'forward'): Promise<void> {
    const tab = screen.active;
    const before = tab.page.url();
    const options = { waitUntil: 'domcontentloaded' as const, timeout: 10_000 };
    await (direction === 'back' ? tab.page.goBack(options) : tab.page.goForward(options));
    if (tab.page.url() !== before) return;
    // Like a mobile browser: "back" from a fresh popup tab closes it and returns to the previous tab.
    if (direction === 'back' && tab.popup && screen.tabs.length > 1) {
      await tab.page.close();
      return;
    }
    throw new ActionError(`There is no page to go ${direction} to.`);
  }

  // -------------------------------------------------------------------------------------------------------------
  // semantic mode
  // -------------------------------------------------------------------------------------------------------------

  async snapshot(screenId: string, opts: { depth?: number; maxChars?: number } = {}): Promise<SemanticSnapshot> {
    const screen = this.requireScreen(screenId);
    const page = screen.active.page;
    try {
      const raw = await page.ariaSnapshot({ mode: 'ai', timeout: 10_000 });
      const redacted = await redactSecretValues(page, raw);
      const limited = limitDepth(redacted, opts.depth);
      const clamped = clampSnapshot(limited.text, Math.max(200, opts.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS));
      return {
        url: page.url(),
        title: await safeTitle(page),
        text: clamped.text,
        truncated: limited.dropped || clamped.truncated,
      };
    } catch (error) {
      throw new BotdeskError('computer_unavailable', `The snapshot failed: ${describeError(error)}`, 503);
    }
  }

  async extract(screenId: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
    const screen = this.requireScreen(screenId);
    const page = screen.active.page;
    try {
      const html = await page.content();
      return extractMarkdown({ html, url: page.url(), selector: opts.selector, maxChars: opts.maxChars });
    } catch (error) {
      throw new BotdeskError('computer_unavailable', `The extraction failed: ${describeError(error)}`, 503);
    }
  }

  async semantic(screenId: string, action: SemanticAction): Promise<SemanticResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    return this.enqueue(screen, async () => {
      if (screen.controller === 'human') return { ok: false, error: HUMAN_CONTROL_ERROR, ...(await this.locationOf(screen)) };
      try {
        const extra = await withTimeout(this.performSemantic(screen, action), NAVIGATION_TIMEOUT_MS + 5_000, 'The action timed out.');
        return { ok: true, ...(await this.locationOf(screen)), ...extra };
      } catch (error) {
        return { ok: false, error: describeError(error), ...(await this.locationOf(screen)) };
      }
    });
  }

  private refLocator(page: Page, ref: string): ReturnType<Page['locator']> {
    if (typeof ref !== 'string' || !isValidRef(ref)) throw new ActionError(`"${String(ref)}" is not a valid element ref. Use a [ref=...] value from a snapshot.`);
    return page.locator(`aria-ref=${ref}`);
  }

  private async resolveRef(page: Page, ref: string): Promise<ReturnType<Page['locator']>> {
    const locator = this.refLocator(page, ref);
    if ((await locator.count()) === 0) {
      throw new ActionError(`Element ref ${ref} was not found. Take a new snapshot and use a ref from it.`);
    }
    return locator;
  }

  private async tabList(screen: ScreenRuntime): Promise<NonNullable<SemanticResult['tabs']>> {
    return Promise.all(
      screen.tabs.map(async (tab, index) => ({
        index,
        url: tab.page.url(),
        title: await safeTitle(tab.page),
        active: tab === screen.active,
      })),
    );
  }

  private async performSemantic(screen: ScreenRuntime, action: SemanticAction): Promise<Partial<SemanticResult>> {
    const page = screen.active.page;
    const settle = (): Promise<void> => settlePage(screen.active.page, screen.active.tracker, { maxMs: 1500, quietMs: 120 });
    switch (action.type) {
      case 'navigate':
        await this.gotoUrl(page, action.url);
        return {};
      case 'back':
        await this.goHistory(screen, 'back');
        return {};
      case 'click': {
        const locator = await this.resolveRef(page, action.ref);
        const target = mapButton(action.button);
        if (target.kind === 'history') {
          await this.goHistory(screen, target.direction);
          return {};
        }
        if (action.doubleClick) await locator.dblclick({ button: target.button, timeout: 5_000 });
        else await locator.click({ button: target.button, timeout: 5_000 });
        await settle();
        return {};
      }
      case 'type': {
        const locator = await this.resolveRef(page, action.ref);
        if (typeof action.text !== 'string') throw new ActionError('The text to type must be a string.');
        try {
          await locator.fill(action.text, { timeout: 5_000 });
        } catch (error) {
          if (!/not an <input>|not editable|contenteditable|Element is not/i.test(error instanceof Error ? error.message : '')) throw error;
          await locator.click({ timeout: 5_000 });
          await this.typeText(page, action.text);
        }
        if (action.submit) await page.keyboard.press('Enter');
        await settle();
        return {};
      }
      case 'press_key': {
        const keys = normalizeKeys(parseKeyChord(action.key));
        if (keys.length === 0) throw new ActionError('A key is required.');
        await this.pressKeys(page, keys);
        await settle();
        return {};
      }
      case 'select': {
        const locator = await this.resolveRef(page, action.ref);
        if (!Array.isArray(action.values) || action.values.length === 0) throw new ActionError('Provide at least one value to select.');
        await locator.selectOption(action.values, { timeout: 5_000 });
        await settle();
        return {};
      }
      case 'hover': {
        const locator = await this.resolveRef(page, action.ref);
        await locator.hover({ timeout: 5_000 });
        return {};
      }
      case 'wait_for': {
        const timeout = clamp(action.ms ?? 10_000, 100, 30_000);
        if (action.text === undefined && action.textGone === undefined) {
          await sleep(clamp(action.ms ?? 1000, 0, 30_000));
          return {};
        }
        try {
          if (action.text !== undefined) {
            await page.waitForFunction((t) => (document.body?.innerText ?? '').includes(t), action.text, { timeout });
          }
          if (action.textGone !== undefined) {
            await page.waitForFunction((t) => !(document.body?.innerText ?? '').includes(t), action.textGone, { timeout });
          }
        } catch {
          throw new ActionError(
            action.text !== undefined
              ? `Timed out waiting for the text "${action.text.slice(0, 80)}" to appear.`
              : `Timed out waiting for the text "${(action.textGone ?? '').slice(0, 80)}" to disappear.`,
          );
        }
        return {};
      }
      case 'tabs':
        return this.performTabs(screen, action);
      case 'upload':
        await this.performUpload(screen, action);
        await settle();
        return {};
      default:
        throw new ActionError(`Unsupported semantic action "${String((action as { type?: unknown }).type)}".`);
    }
  }

  private async performTabs(screen: ScreenRuntime, action: Extract<SemanticAction, { type: 'tabs' }>): Promise<Partial<SemanticResult>> {
    switch (action.action) {
      case 'list':
        break;
      case 'new': {
        if (screen.tabs.length >= MAX_TABS_PER_SCREEN) throw new ActionError(`A screen can have at most ${MAX_TABS_PER_SCREEN} tabs.`);
        const context = this.requireContext();
        const page = await context.newPage();
        this.ownPages.add(page);
        await this.ensureGuard(page);
        await page.setViewportSize({ width: screen.width, height: screen.height });
        this.activate(screen, this.registerTab(screen, page, false));
        if (action.url) await this.gotoUrl(page, action.url);
        break;
      }
      case 'select': {
        const tab = this.tabAt(screen, action.index);
        this.activate(screen, tab);
        break;
      }
      case 'close': {
        const tab = action.index === undefined ? screen.active : this.tabAt(screen, action.index);
        if (screen.tabs.length === 1) throw new ActionError('The last tab of a screen cannot be closed. Close the screen instead.');
        await tab.page.close();
        break;
      }
      default:
        throw new ActionError(`Unsupported tabs action "${String((action as { action?: unknown }).action)}".`);
    }
    return { tabs: await this.tabList(screen) };
  }

  private tabAt(screen: ScreenRuntime, index: number | undefined): TabRuntime {
    const tab = index === undefined ? undefined : screen.tabs[index];
    if (!tab) throw new ActionError(`There is no tab with index ${String(index)}. Tabs are numbered from 0.`);
    return tab;
  }

  private async performUpload(screen: ScreenRuntime, action: Extract<SemanticAction, { type: 'upload' }>): Promise<void> {
    const page = screen.active.page;
    if (!Array.isArray(action.files) || action.files.length === 0) throw new ActionError('Provide at least one file to upload.');
    let total = 0;
    const payload = action.files.map((file) => {
      const buffer = Buffer.from(file.dataBase64, 'base64');
      total += buffer.length;
      return { name: sanitizeFileName(file.name), mimeType: file.mime || 'application/octet-stream', buffer };
    });
    if (total > MAX_UPLOAD_BYTES) throw new ActionError(`Uploads are limited to ${MAX_UPLOAD_BYTES} bytes in total.`);

    if (action.ref === undefined) {
      const pending = screen.active.chooser;
      if (!pending || Date.now() - pending.at > FILE_CHOOSER_TTL_MS) {
        throw new ActionError('No file chooser is open. Click the upload control first, or pass the ref of a file input.');
      }
      screen.active.chooser = undefined;
      await pending.value.setFiles(payload);
      return;
    }
    const locator = await this.resolveRef(page, action.ref);
    const isFileInput = await locator.evaluate((el) => el instanceof HTMLInputElement && el.type === 'file', undefined, { timeout: 3_000 });
    if (isFileInput) {
      await locator.setInputFiles(payload, { timeout: 5_000 });
      return;
    }
    // A button or label that opens the chooser.
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 5_000 }), locator.click({ timeout: 5_000 })]);
    await chooser.setFiles(payload);
  }

  // -------------------------------------------------------------------------------------------------------------
  // secrets
  // -------------------------------------------------------------------------------------------------------------

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, reason: 'target_not_found', message: 'screen_not_found' };
    if (isPlaywrightDebugLoggingEnabled()) {
      return {
        ok: false,
        reason: 'unsupported',
        message: 'Playwright API debug logging (DEBUG=pw:api) is enabled; secrets are not typed while call arguments can be logged.',
      };
    }
    return this.enqueue(screen, async () => {
      if (screen.controller === 'human') return { ok: false, reason: 'unsupported', message: HUMAN_CONTROL_ERROR };
      let result: SecretFillResult;
      try {
        result = await fillSecretIntoPage(screen.active.page, req);
      } catch {
        // Deliberately drops the error: its text could echo what was being typed.
        return { ok: false, reason: 'unsupported', message: 'The secret could not be entered.' };
      }
      if (result.ok && req.submit) await settlePage(screen.active.page, screen.active.tracker);
      return result;
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // live view and take-over
  // -------------------------------------------------------------------------------------------------------------

  subscribeFrames(screenId: string, onFrame: (frame: Frame) => void, opts?: FrameOptions): Unsubscribe {
    return this.requireScreen(screenId).feed.subscribe(onFrame, opts);
  }

  async handleInput(screenId: string, event: HumanInputEvent): Promise<void> {
    const screen = this.screens.get(screenId);
    if (!screen || screen.controller !== 'human') return;
    await this.enqueue(screen, async () => {
      if (screen.controller !== 'human') return;
      try {
        await withTimeout(this.applyInput(screen, event), ACTION_TIMEOUT_MS, 'The input timed out.');
      } catch {
        /* input to a page that is gone or busy is dropped */
      }
    });
  }

  private async applyInput(screen: ScreenRuntime, event: HumanInputEvent): Promise<void> {
    const page = screen.active.page;
    switch (event.type) {
      case 'mouse': {
        if (!Number.isFinite(event.x) || !Number.isFinite(event.y)) return;
        const { x, y } = event;
        const target = mapButton(event.button);
        if (target.kind === 'history') {
          if (event.action === 'click' || event.action === 'up') await this.goHistory(screen, target.direction).catch(noop);
          return;
        }
        switch (event.action) {
          case 'move':
            await page.mouse.move(x, y);
            return;
          case 'down':
            await page.mouse.move(x, y);
            await page.mouse.down({ button: target.button });
            return;
          case 'up':
            await page.mouse.move(x, y);
            await page.mouse.up({ button: target.button });
            return;
          case 'click':
            await page.mouse.click(x, y, { button: target.button });
            return;
          case 'dblclick':
            await page.mouse.dblclick(x, y, { button: target.button });
            return;
          case 'contextmenu':
            await page.mouse.click(x, y, { button: 'right' });
            return;
          case 'wheel':
            await page.mouse.move(x, y);
            await page.mouse.wheel(clamp(event.deltaX ?? 0, -20_000, 20_000), clamp(event.deltaY ?? 0, -20_000, 20_000));
            return;
        }
        return;
      }
      case 'key': {
        const key = normalizeKey(event.key);
        if (event.action === 'down') await page.keyboard.down(key);
        else if (event.action === 'up') await page.keyboard.up(key);
        else {
          const modifiers = normalizeKeys(event.modifiers ?? []).filter(isModifierKey);
          const held: string[] = [];
          try {
            for (const m of modifiers) {
              await page.keyboard.down(m);
              held.push(m);
            }
            await page.keyboard.press(key);
          } finally {
            for (const m of held.reverse()) await page.keyboard.up(m).catch(noop);
          }
        }
        return;
      }
      case 'text':
        if (typeof event.text === 'string' && event.text.length > 0) await page.keyboard.insertText(event.text.slice(0, MAX_TYPE_CHARS));
        return;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // files
  // -------------------------------------------------------------------------------------------------------------

  async readFile(filePath: string): Promise<Uint8Array> {
    await this.files.init();
    return this.files.read(filePath);
  }

  async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    await this.files.init();
    return this.files.write(filePath, data);
  }

  async listFiles(dir: string): Promise<FileEntry[]> {
    await this.files.init();
    return this.files.list(dir);
  }

  // -------------------------------------------------------------------------------------------------------------
  // durability and policy
  // -------------------------------------------------------------------------------------------------------------

  /** Cookies and localStorage as `storageState` JSON bytes. */
  async exportState(): Promise<Uint8Array> {
    await this.start();
    const state = await this.requireContext().storageState();
    return new TextEncoder().encode(JSON.stringify(state));
  }

  /** Replaces the browser's cookies and storage with a state produced by `exportState`. */
  async importState(data: Uint8Array): Promise<void> {
    if (data.byteLength > MAX_STATE_BYTES) throw new BotdeskError('bad_request', 'The state is too large.', 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(data));
    } catch {
      throw new BotdeskError('bad_request', 'The state is not valid JSON.', 400);
    }
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { cookies?: unknown }).cookies)) {
      throw new BotdeskError('bad_request', 'The state must contain a "cookies" array.', 400);
    }
    const candidate = parsed as { cookies: unknown[]; origins?: unknown };
    const state = { cookies: candidate.cookies, origins: Array.isArray(candidate.origins) ? candidate.origins : [] };
    await this.start();
    try {
      await this.requireContext().setStorageState(state as Parameters<BrowserContext['setStorageState']>[0]);
    } catch (error) {
      throw new BotdeskError('bad_request', `The state could not be applied: ${describeError(error)}`, 400);
    }
  }

  /** Swaps the network policy live. Requests already in flight and open WebSockets are not affected. */
  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    this.networkPolicy = { mode: policy.mode, hosts: [...policy.hosts], blockPrivateRanges: policy.blockPrivateRanges };
    this.enforcer = new NetworkPolicyEnforcer(this.networkPolicy, { allowPrivateHosts: this.allowPrivateHosts });
  }

  getNetworkPolicy(): NetworkPolicy {
    return { ...this.networkPolicy, hosts: [...this.networkPolicy.hosts] };
  }
}
