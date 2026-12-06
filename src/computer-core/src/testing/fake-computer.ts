/**
 * `FakeComputer`: an in-memory `Computer` for other packages' tests. No browser, no timers unless frames are
 * subscribed, fully scriptable, and it records every call.
 *
 * It models the behaviors callers rely on: screens with a settable URL/title, controller semantics (a human
 * controller pauses `act`/`semantic`/`fillSecret` and gates `handleInput`), domain-bound `fillSecret` (values are
 * never recorded), frame subscriptions that tick, an in-memory workspace, and state export/import.
 */
import { BotdeskError, DEFAULT_NETWORK_POLICY, DEFAULT_SCREEN_SIZE, Secret, newId } from '@botdesk/shared';
import type {
  ActResult,
  BackendKind,
  Computer,
  ComputerAction,
  ComputerCapabilities,
  ComputerEvent,
  ComputerState,
  ComputerStatus,
  ExecOptions,
  ExecResult,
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
  SecretKind,
  SemanticAction,
  SemanticResult,
  SemanticSnapshot,
  TargetDescription,
  Unsubscribe,
} from '@botdesk/shared';
import { isDomainAllowed, originOf } from '../domain-binding';
import { fakeJpeg, fakePng } from './images';

/** What the fake pretends is focused: `auto` accepts any kind of secret, the others constrain `fillSecret`. */
export type FakeFocusedField = 'auto' | 'password' | 'text' | 'none';

export interface FakeComputerOptions {
  id?: string;
  /** Default `mock`. */
  backend?: BackendKind;
  capabilities?: Partial<ComputerCapabilities>;
  /** URL and title that new screens start on. */
  startUrl?: string;
  startTitle?: string;
  screenSize?: { width: number; height: number };
  /** Tick `subscribeFrames` subscribers on a timer (default true). Set false and call `tickFrames()` for full control. */
  autoTick?: boolean;
  /** Also keep the revealed value of every `fillSecret` in `revealedSecrets()`. Off by default: values are never recorded. */
  captureSecretValues?: boolean;
  /** Gives the fake a shell (`capabilities.shell` becomes true). */
  exec?: (command: string, opts?: ExecOptions) => ExecResult | Promise<ExecResult>;
}

export interface FakeCall {
  method: string;
  screenId?: string;
  /** Arguments as received. `fillSecret` requests have their value replaced by `valueLength`. */
  args: unknown[];
  at: number;
  /** True when the call was refused because a human controls the screen. */
  blocked?: boolean;
}

export interface RecordedSecretFill {
  screenId: string;
  kind: SecretKind;
  allowedDomains: string[];
  ref?: string;
  clearFirst?: boolean;
  submit?: boolean;
  secretName?: string;
  /** Characters in the secret; the secret itself is never stored. */
  valueLength: number;
  /** True when the caller passed a `Secret` instance (and not a plain string). */
  valueIsSecret: boolean;
  result: SecretFillResult;
}

interface FrameSubscriber {
  onFrame: (frame: Frame) => void;
  fps: number;
  timer?: ReturnType<typeof setInterval>;
}

interface FakeScreen {
  info: ScreenInfo;
  history: { url: string; title: string }[];
  historyIndex: number;
  focused: FakeFocusedField;
  subscribers: Set<FrameSubscriber>;
  seq: number;
  snapshot?: string | ((info: ScreenInfo) => string);
  extract?: ExtractResult | ((opts: ExtractOptions | undefined, info: ScreenInfo) => ExtractResult);
  targets: Map<string, TargetDescription | null>;
  knownRefs?: Set<string>;
}

type ActHandler = (screenId: string, actions: ComputerAction[]) => ActResult | undefined;
type DescribeHandler = (screenId: string, x: number, y: number) => TargetDescription | null | undefined;

const DEFAULT_CAPABILITIES: ComputerCapabilities = {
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

const EMPTY_STATE = '{"cookies":[],"origins":[]}';

export class FakeComputer implements Computer {
  readonly id: string;
  readonly backend: BackendKind;
  readonly capabilities: ComputerCapabilities;
  exec?: (command: string, opts?: ExecOptions) => Promise<ExecResult>;

  /** Every call in order. */
  readonly calls: FakeCall[] = [];
  /** `act` batches that were executed (not refused). */
  readonly actions: { screenId: string; actions: ComputerAction[] }[] = [];
  /** `semantic` actions that were executed (not refused). */
  readonly semanticActions: { screenId: string; action: SemanticAction }[] = [];
  /** `fillSecret` requests with values stripped, and what the fake answered. */
  readonly secretFills: RecordedSecretFill[] = [];
  /** `handleInput` events, with whether they were honored. */
  readonly inputs: { screenId: string; event: HumanInputEvent; accepted: boolean }[] = [];
  /** Commands passed to `exec`. */
  readonly commands: string[] = [];
  networkPolicy: NetworkPolicy = DEFAULT_NETWORK_POLICY;

  private state: ComputerState = 'stopped';
  private startedAt: string | undefined;
  private readonly screens = new Map<string, FakeScreen>();
  private readonly listeners = new Set<(event: ComputerEvent) => void>();
  private readonly files = new Map<string, Uint8Array>();
  private readonly actQueue: ActResult[] = [];
  private actHandler: ActHandler | undefined;
  private readonly semanticQueue: SemanticResult[] = [];
  private describeHandler: DescribeHandler | undefined;
  private readonly failures = new Map<string, Error[]>();
  private readonly revealed: { screenId: string; kind: SecretKind; value: string }[] = [];
  private stateBytes: Uint8Array = new TextEncoder().encode(EMPTY_STATE);
  private readonly options: Required<Pick<FakeComputerOptions, 'startUrl' | 'startTitle' | 'autoTick' | 'captureSecretValues'>> & {
    screenSize: { width: number; height: number };
  };

  constructor(options: FakeComputerOptions = {}) {
    this.id = options.id ?? 'fake-computer';
    this.backend = options.backend ?? 'mock';
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...(options.exec ? { shell: true } : {}), ...options.capabilities };
    this.options = {
      startUrl: options.startUrl ?? 'about:blank',
      startTitle: options.startTitle ?? '',
      autoTick: options.autoTick ?? true,
      captureSecretValues: options.captureSecretValues ?? false,
      screenSize: options.screenSize ?? { ...DEFAULT_SCREEN_SIZE },
    };
    const exec = options.exec;
    if (exec) {
      this.exec = async (command, opts) => {
        this.record('exec', undefined, [command, opts]);
        this.commands.push(command);
        await this.maybeFail('exec');
        return exec(command, opts);
      };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // scripting
  // -------------------------------------------------------------------------------------------------------------

  /** Results returned by the next `act` calls, in order. Afterwards `act` succeeds. */
  queueActResult(...results: ActResult[]): this {
    this.actQueue.push(...results);
    return this;
  }

  /** Decides `act` results dynamically; return undefined to fall back to the queue/default. */
  onAct(handler: ActHandler | undefined): this {
    this.actHandler = handler;
    return this;
  }

  /** Results returned by the next `semantic` calls, in order. Afterwards a default success is returned. */
  queueSemanticResult(...results: SemanticResult[]): this {
    this.semanticQueue.push(...results);
    return this;
  }

  /** Makes the next call to `method` reject with `error`. */
  failNext(method: string, error: Error = new Error(`${method} failed (scripted)`)): this {
    this.failures.set(method, [...(this.failures.get(method) ?? []), error]);
    return this;
  }

  /** Sets the URL (and optionally title) a screen shows, as if the page had navigated. */
  navigate(screenId: string, url: string, title?: string): this {
    const screen = this.requireScreen(screenId);
    const entry = { url, title: title ?? screen.info.title ?? '' };
    screen.history.splice(screen.historyIndex + 1);
    screen.history.push(entry);
    screen.historyIndex = screen.history.length - 1;
    this.applyLocation(screen, entry);
    return this;
  }

  setTitle(screenId: string, title: string): this {
    this.requireScreen(screenId).info.title = title;
    return this;
  }

  setFocusedField(screenId: string, field: FakeFocusedField): this {
    this.requireScreen(screenId).focused = field;
    return this;
  }

  /** Only these refs exist on the page; others make `fillSecret` answer `target_not_found`. Undefined = all refs exist. */
  setKnownRefs(screenId: string, refs: string[] | undefined): this {
    this.requireScreen(screenId).knownRefs = refs ? new Set(refs) : undefined;
    return this;
  }

  setSnapshot(screenId: string, snapshot: string | ((info: ScreenInfo) => string)): this {
    this.requireScreen(screenId).snapshot = snapshot;
    return this;
  }

  setExtract(screenId: string, extract: ExtractResult | ((opts: ExtractOptions | undefined, info: ScreenInfo) => ExtractResult)): this {
    this.requireScreen(screenId).extract = extract;
    return this;
  }

  /** What `describeAt(screenId, x, y)` answers for exactly that point. */
  setTarget(screenId: string, x: number, y: number, target: TargetDescription | null): this {
    this.requireScreen(screenId).targets.set(`${x},${y}`, target);
    return this;
  }

  /** Decides `describeAt` dynamically; return undefined to fall back to `setTarget`/the default. */
  onDescribeAt(handler: DescribeHandler | undefined): this {
    this.describeHandler = handler;
    return this;
  }

  /** Emits an event to listeners (for example a `download` or `dialog`). */
  emit(event: ComputerEvent): this {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* listeners must not break the fake */
      }
    }
    return this;
  }

  /** Pushes one frame to every subscriber of the screen (or of all screens). */
  tickFrames(screenId?: string): this {
    for (const [id, screen] of this.screens) {
      if (screenId !== undefined && id !== screenId) continue;
      for (const subscriber of screen.subscribers) this.deliverFrame(screen, subscriber);
    }
    return this;
  }

  /** Number of frame subscribers on a screen. */
  subscriberCount(screenId: string): number {
    return this.screens.get(screenId)?.subscribers.size ?? 0;
  }

  /** Whether the screen has frame subscribers (mirrors `LocalChromiumComputer.isStreaming`). */
  isStreaming(screenId: string): boolean {
    return this.subscriberCount(screenId) > 0;
  }

  /** Revealed secret values, only when constructed with `captureSecretValues: true`. */
  revealedSecrets(): { screenId: string; kind: SecretKind; value: string }[] {
    return [...this.revealed];
  }

  callsTo(method: string): FakeCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  getController(screenId: string): ScreenController {
    return this.requireScreen(screenId).info.controller;
  }

  // -------------------------------------------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    this.record('start');
    await this.maybeFail('start');
    if (this.state === 'running') return;
    this.state = 'running';
    this.startedAt = new Date().toISOString();
    this.emit({ type: 'state', state: 'running' });
  }

  async stop(opts?: { suspend?: boolean }): Promise<void> {
    this.record('stop', undefined, [opts]);
    await this.maybeFail('stop');
    for (const id of [...this.screens.keys()]) this.removeScreen(id);
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.startedAt = undefined;
    this.emit({ type: 'state', state: 'stopped' });
  }

  async status(): Promise<ComputerStatus> {
    this.record('status');
    await this.maybeFail('status');
    return {
      state: this.state,
      backend: this.backend,
      screens: this.screens.size,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
    };
  }

  on(listener: (event: ComputerEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------------------------------------------
  // screens
  // -------------------------------------------------------------------------------------------------------------

  async openScreen(opts: OpenScreenOptions = {}): Promise<ScreenInfo> {
    this.record('openScreen', undefined, [opts]);
    await this.maybeFail('openScreen');
    if (this.state !== 'running') await this.start();
    const url = opts.url ?? this.options.startUrl;
    const info: ScreenInfo = {
      id: newId('scr'),
      label: opts.label ?? `Screen ${this.screens.size + 1}`,
      width: opts.width ?? this.options.screenSize.width,
      height: opts.height ?? this.options.screenSize.height,
      url,
      title: opts.url ? '' : this.options.startTitle,
      controller: 'idle',
    };
    if (opts.botId !== undefined) info.botId = opts.botId;
    const screen: FakeScreen = {
      info,
      history: [{ url, title: info.title ?? '' }],
      historyIndex: 0,
      focused: 'auto',
      subscribers: new Set(),
      seq: 0,
      targets: new Map(),
    };
    this.screens.set(info.id, screen);
    this.emit({ type: 'screen-opened', screen: { ...info } });
    if (opts.url) this.emit({ type: 'navigated', screenId: info.id, url });
    return { ...info };
  }

  async closeScreen(screenId: string): Promise<void> {
    this.record('closeScreen', screenId);
    await this.maybeFail('closeScreen');
    this.removeScreen(screenId);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    this.record('listScreens');
    await this.maybeFail('listScreens');
    return [...this.screens.values()].map((s) => ({ ...s.info }));
  }

  async pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    this.record('pageInfo', screenId);
    await this.maybeFail('pageInfo');
    const { info } = this.requireScreen(screenId);
    return { url: info.url ?? '', title: info.title ?? '' };
  }

  setController(screenId: string, controller: ScreenController): void {
    this.record('setController', screenId, [controller]);
    this.requireScreen(screenId).info.controller = controller;
  }

  private removeScreen(screenId: string): void {
    const screen = this.screens.get(screenId);
    if (!screen) return;
    for (const subscriber of screen.subscribers) if (subscriber.timer) clearInterval(subscriber.timer);
    screen.subscribers.clear();
    this.screens.delete(screenId);
    this.emit({ type: 'screen-closed', screenId });
  }

  private requireScreen(screenId: string): FakeScreen {
    const screen = this.screens.get(screenId);
    if (!screen) throw new BotdeskError('not_found', `Screen ${screenId} was not found.`, 404);
    return screen;
  }

  private applyLocation(screen: FakeScreen, location: { url: string; title: string }): void {
    screen.info.url = location.url;
    screen.info.title = location.title;
    this.emit({ type: 'navigated', screenId: screen.info.id, url: location.url, ...(location.title ? { title: location.title } : {}) });
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixel mode
  // -------------------------------------------------------------------------------------------------------------

  async screenshot(screenId: string, opts: ScreenshotOptions = {}): Promise<Frame> {
    this.record('screenshot', screenId, [opts]);
    await this.maybeFail('screenshot');
    const screen = this.requireScreen(screenId);
    return this.makeFrame(screen, opts.format ?? 'png');
  }

  async act(screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    const call = this.record('act', screenId, [actions]);
    await this.maybeFail('act');
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    if (screen.info.controller === 'human') {
      call.blocked = true;
      return { ok: false, failedIndex: 0, error: 'screen_controlled_by_human', ...this.location(screen) };
    }
    this.actions.push({ screenId, actions: structuredClone(actions) });
    const scripted = this.actHandler?.(screenId, actions) ?? this.actQueue.shift();
    return { ...this.location(screen), ...(scripted ?? { ok: true }) };
  }

  async describeAt(screenId: string, x: number, y: number): Promise<TargetDescription | null> {
    this.record('describeAt', screenId, [x, y]);
    await this.maybeFail('describeAt');
    const screen = this.requireScreen(screenId);
    const dynamic = this.describeHandler?.(screenId, x, y);
    if (dynamic !== undefined) return dynamic;
    const scripted = screen.targets.get(`${x},${y}`);
    if (scripted !== undefined) return scripted;
    const url = screen.info.url ?? '';
    return { origin: originOf(url), url, tag: 'body' };
  }

  // -------------------------------------------------------------------------------------------------------------
  // semantic mode
  // -------------------------------------------------------------------------------------------------------------

  async snapshot(screenId: string, opts?: { depth?: number; maxChars?: number }): Promise<SemanticSnapshot> {
    this.record('snapshot', screenId, [opts]);
    await this.maybeFail('snapshot');
    const screen = this.requireScreen(screenId);
    const { url, title } = this.location(screen);
    const configured = screen.snapshot;
    const text =
      typeof configured === 'function' ? configured(screen.info) : (configured ?? `- document "${title}" [ref=e1]`);
    const max = opts?.maxChars;
    const truncated = max !== undefined && text.length > max;
    return { url, title, text: truncated ? text.slice(0, max) : text, truncated };
  }

  async semantic(screenId: string, action: SemanticAction): Promise<SemanticResult> {
    const call = this.record('semantic', screenId, [action]);
    await this.maybeFail('semantic');
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    if (screen.info.controller === 'human') {
      call.blocked = true;
      return { ok: false, error: 'screen_controlled_by_human', ...this.location(screen) };
    }
    this.semanticActions.push({ screenId, action: structuredClone(action) });
    const scripted = this.semanticQueue.shift();
    if (scripted) return { ...this.location(screen), ...scripted };

    switch (action.type) {
      case 'navigate':
        this.navigate(screenId, action.url, '');
        break;
      case 'back': {
        if (screen.historyIndex === 0) return { ok: false, error: 'There is no page to go back to.', ...this.location(screen) };
        screen.historyIndex -= 1;
        const entry = screen.history[screen.historyIndex];
        if (entry) this.applyLocation(screen, entry);
        break;
      }
      case 'tabs':
        return {
          ok: true,
          ...this.location(screen),
          tabs: [{ index: 0, ...this.location(screen), active: true }],
        };
      default:
        break;
    }
    return { ok: true, ...this.location(screen) };
  }

  async extract(screenId: string, opts?: ExtractOptions): Promise<ExtractResult> {
    this.record('extract', screenId, [opts]);
    await this.maybeFail('extract');
    const screen = this.requireScreen(screenId);
    const configured = screen.extract;
    if (typeof configured === 'function') return configured(opts, screen.info);
    if (configured) return configured;
    const { url, title } = this.location(screen);
    return { url, title, markdown: '', links: [], truncated: false };
  }

  private location(screen: FakeScreen): { url: string; title: string } {
    return { url: screen.info.url ?? '', title: screen.info.title ?? '' };
  }

  // -------------------------------------------------------------------------------------------------------------
  // secrets
  // -------------------------------------------------------------------------------------------------------------

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    const call = this.record('fillSecret', screenId, [
      {
        kind: req.kind,
        allowedDomains: req.allowedDomains,
        ref: req.ref,
        clearFirst: req.clearFirst,
        submit: req.submit,
        secretName: req.secretName,
        valueLength: req.value?.length,
      },
    ]);
    await this.maybeFail('fillSecret');
    const screen = this.screens.get(screenId);
    const finish = (result: SecretFillResult): SecretFillResult => {
      this.secretFills.push({
        screenId,
        kind: req.kind,
        allowedDomains: [...req.allowedDomains],
        ref: req.ref,
        clearFirst: req.clearFirst,
        submit: req.submit,
        secretName: req.secretName,
        valueLength: req.value?.length ?? 0,
        valueIsSecret: req.value instanceof Secret,
        result,
      });
      if (result.ok && this.options.captureSecretValues && req.value) {
        const value = req.value instanceof Secret ? req.value.reveal() : String(req.value);
        this.revealed.push({ screenId, kind: req.kind, value });
      }
      return result;
    };

    if (!screen) return { ok: false, reason: 'target_not_found', message: 'screen_not_found' };
    if (screen.info.controller === 'human') {
      call.blocked = true;
      return finish({ ok: false, reason: 'unsupported', message: 'screen_controlled_by_human' });
    }
    const url = screen.info.url ?? '';
    const origin = originOf(url);
    if (req.ref !== undefined && screen.knownRefs && !screen.knownRefs.has(req.ref)) {
      return finish({ ok: false, reason: 'target_not_found', message: 'The element reference was not found.' });
    }
    if (req.ref === undefined && screen.focused === 'none') {
      return finish({ ok: false, reason: 'no_focused_input', message: 'No input field is focused.' });
    }
    if (!isDomainAllowed(url, req.allowedDomains)) {
      return finish({ ok: false, reason: 'domain_mismatch', origin, message: 'The page is not on a domain this secret may be used on.' });
    }
    if (req.kind === 'password' && screen.focused === 'text') {
      return finish({ ok: false, reason: 'not_password_field', origin, message: 'The target is not a password field.' });
    }
    return finish({ ok: true, origin });
  }

  // -------------------------------------------------------------------------------------------------------------
  // live view and take-over
  // -------------------------------------------------------------------------------------------------------------

  subscribeFrames(screenId: string, onFrame: (frame: Frame) => void, opts?: { fps?: number; quality?: number }): Unsubscribe {
    this.record('subscribeFrames', screenId, [opts]);
    const screen = this.requireScreen(screenId);
    const subscriber: FrameSubscriber = { onFrame, fps: Math.min(30, Math.max(1, opts?.fps ?? 5)) };
    screen.subscribers.add(subscriber);
    queueMicrotask(() => {
      if (screen.subscribers.has(subscriber)) this.deliverFrame(screen, subscriber);
    });
    if (this.options.autoTick) {
      subscriber.timer = setInterval(() => this.deliverFrame(screen, subscriber), 1000 / subscriber.fps);
      subscriber.timer.unref?.();
    }
    return () => {
      if (subscriber.timer) clearInterval(subscriber.timer);
      screen.subscribers.delete(subscriber);
    };
  }

  async handleInput(screenId: string, event: HumanInputEvent): Promise<void> {
    const call = this.record('handleInput', screenId, [event]);
    await this.maybeFail('handleInput');
    const screen = this.screens.get(screenId);
    const accepted = screen?.info.controller === 'human';
    if (!accepted) call.blocked = true;
    this.inputs.push({ screenId, event: structuredClone(event), accepted });
  }

  private deliverFrame(screen: FakeScreen, subscriber: FrameSubscriber): void {
    try {
      subscriber.onFrame(this.makeFrame(screen, 'jpeg'));
    } catch {
      /* a faulty subscriber must not break the fake */
    }
  }

  private makeFrame(screen: FakeScreen, format: 'png' | 'jpeg'): Frame {
    screen.seq += 1;
    const label = `fake:${screen.info.id}:${screen.seq}:${screen.info.url ?? ''}`;
    return {
      screenId: screen.info.id,
      mime: format === 'png' ? 'image/png' : 'image/jpeg',
      data: format === 'png' ? fakePng(label) : fakeJpeg(label),
      width: screen.info.width,
      height: screen.info.height,
      ts: Date.now(),
      seq: screen.seq,
    };
  }

  // -------------------------------------------------------------------------------------------------------------
  // files, state, policy
  // -------------------------------------------------------------------------------------------------------------

  async readFile(path: string): Promise<Uint8Array> {
    this.record('readFile', undefined, [path]);
    await this.maybeFail('readFile');
    const data = this.files.get(this.normalizePath(path));
    if (!data) throw new BotdeskError('not_found', `"${path}" was not found.`, 404);
    return new Uint8Array(data);
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    this.record('writeFile', undefined, [path, data.byteLength]);
    await this.maybeFail('writeFile');
    const normalized = this.normalizePath(path);
    if (!normalized) throw new BotdeskError('bad_request', 'A file path is required.', 400);
    this.files.set(normalized, new Uint8Array(data));
  }

  async listFiles(dir: string): Promise<FileEntry[]> {
    this.record('listFiles', undefined, [dir]);
    await this.maybeFail('listFiles');
    const base = this.normalizePath(dir);
    const prefix = base === '' ? '' : `${base}/`;
    const entries = new Map<string, FileEntry>();
    for (const [path, data] of this.files) {
      if (!path.startsWith(prefix)) continue;
      const [name = '', ...rest] = path.slice(prefix.length).split('/');
      if (!name) continue;
      const isDir = rest.length > 0;
      if (!entries.has(name)) {
        entries.set(name, { name, path: `${prefix}${name}`, size: isDir ? 0 : data.byteLength, isDir, mtime: new Date(0).toISOString() });
      }
    }
    return [...entries.values()].sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  }

  async exportState(): Promise<Uint8Array> {
    this.record('exportState');
    await this.maybeFail('exportState');
    return new Uint8Array(this.stateBytes);
  }

  async importState(data: Uint8Array): Promise<void> {
    this.record('importState', undefined, [data.byteLength]);
    await this.maybeFail('importState');
    this.stateBytes = new Uint8Array(data);
  }

  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    this.record('setNetworkPolicy', undefined, [policy]);
    await this.maybeFail('setNetworkPolicy');
    this.networkPolicy = { ...policy, hosts: [...policy.hosts] };
  }

  private normalizePath(path: string): string {
    if (/^([a-zA-Z]:)?[\\/]/.test(path) || path.split(/[\\/]/).includes('..')) {
      throw new BotdeskError('forbidden', `Path "${path}" is outside the workspace.`, 403);
    }
    return path
      .split(/[\\/]/)
      .filter((part) => part !== '' && part !== '.')
      .join('/');
  }

  // -------------------------------------------------------------------------------------------------------------
  // bookkeeping
  // -------------------------------------------------------------------------------------------------------------

  private record(method: string, screenId?: string, args: unknown[] = []): FakeCall {
    const call: FakeCall = { method, args, at: Date.now() };
    if (screenId !== undefined) call.screenId = screenId;
    this.calls.push(call);
    return call;
  }

  private async maybeFail(method: string): Promise<void> {
    const queue = this.failures.get(method);
    const error = queue?.shift();
    if (queue && queue.length === 0) this.failures.delete(method);
    if (error) throw error;
  }
}
