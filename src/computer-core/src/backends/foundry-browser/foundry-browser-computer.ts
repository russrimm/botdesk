/**
 * `FoundryBrowserComputer`: a `Computer` backed by an Azure Playwright Workspaces remote MCP server (the managed,
 * isolated browser behind the Foundry "Browser automation" tool).
 *
 * Shape
 *  - Semantic only (accessibility snapshot + refs). `act()` reports `pixel_mode_unsupported`; `screenshot()` exists for
 *    thumbnails and the polled live view. Each screen is one browser session (`create_browser_session` ...
 *    `close_browser_session`); calls for one session are serialized. Take-over is the vendor's embedded live view
 *    (`status().embed`), so `handleInput` does nothing; `setController` still gates mutating calls.
 *  - Sessions never reconnect after connection loss or idle cleanup (15 min): a session that the service reports as gone is
 *    dropped and `screen-closed` is emitted.
 *  - Secret fills are domain-bound and prefer the workspace's server-side secret store (see `fill-secret.ts`).
 *
 * Everything that talks to the service goes through the `PlaywrightMcpClient` interface. Nothing here has been exercised
 * against the live service: the documented API is implemented and tested against an in-process fake. (unvalidated)
 */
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
import { NetworkPolicyEnforcer } from '../../network-policy';
import { MCP_DEFAULT_SCOPE, buildEndpoint } from './endpoint';
import { McpCallError, describeFailure, isRetryable, parseToolError } from './errors';
import { extractPage } from './extract';
import { fillSecretIntoPage } from './fill-secret';
import { FrameFeed } from './frame-feed';
import { createSdkClient, mapSdkError } from './mcp-client';
import { FIELD_PROBE_FUNCTION, PAGE_INFO_FUNCTION, pageFunctionMarker } from './page-functions';
import { imageOf, parseCreatedSession, parseEvaluateResult, parseTabs } from './results';
import type { TabInfo } from './results';
import { runSemantic } from './semantic';
import { ActionRejected } from './session';
import type { BrowserSession, SessionCallOptions } from './session';
import { clampSnapshot, parseSnapshotResult, redactRefs, valueRefs } from './snapshot';
import type {
  BackendLogger,
  FoundryBrowserOptions,
  PlaywrightMcpClient,
  PlaywrightMcpClientFactory,
  ToolResult,
} from './types';
import { backoffMs, clamp, imageSize, isRecord, sleep } from './util';

const HUMAN_CONTROL_ERROR = 'screen_controlled_by_human';
const PIXEL_UNSUPPORTED = 'pixel_mode_unsupported';
const DEFAULT_MAX_SCREENS = 8;
const DEFAULT_REQUEST_TIMEOUT_MS = 225_000;
const DEFAULT_SNAPSHOT_MAX_CHARS = 40_000;
const MAX_VALUE_PROBES = 12;
const CLOSE_PARALLELISM = 4;
const noop = (): void => undefined;

interface ScreenRuntime {
  info: ScreenInfo;
  sessionId: string;
  liveViewUrl: string | undefined;
  /** Serializes calls: one session processes one call at a time. */
  queue: Promise<void>;
  /** Queued or running tasks. */
  pending: number;
  closed: boolean;
  seq: number;
  feed: FrameFeed;
  /** Created on first use. */
  session: BrowserSession | undefined;
  lastNavigated: { url: string; title: string } | undefined;
}

function toBotdeskError(error: unknown, what: string): BotdeskError {
  if (error instanceof BotdeskError) return error;
  if (error instanceof ActionRejected) return new BotdeskError('bad_request', error.message, 400);
  if (error instanceof McpCallError) {
    const message = `${what} failed: ${describeFailure(error)}`;
    switch (error.kind) {
      case 'unauthorized':
        return new BotdeskError('unauthorized', message, 401);
      case 'forbidden':
        return new BotdeskError('forbidden', message, 403);
      case 'rate_limited':
        return new BotdeskError('rate_limited', message, 429);
      case 'quota':
        return new BotdeskError('limit_exceeded', message, 429);
      default:
        return new BotdeskError('computer_unavailable', message, 503);
    }
  }
  return new BotdeskError('internal', `${what} failed.`, 500);
}

function failureText(error: unknown): string {
  if (error instanceof ActionRejected || error instanceof BotdeskError) return error.message;
  if (error instanceof McpCallError) return describeFailure(error);
  return 'The action failed.';
}

export class FoundryBrowserComputer implements Computer {
  readonly id: string;
  readonly backend = 'foundry-browser' as const;
  readonly capabilities: ComputerCapabilities = {
    pixel: false,
    semantic: true,
    shell: false,
    files: false,
    desktopApps: false,
    multiScreen: true,
    frameStreaming: 'poll',
    takeover: 'embed',
    state: 'ephemeral',
    serverSideSecrets: true,
  };

  private readonly options: FoundryBrowserOptions;
  private readonly endpoint: URL;
  private readonly log: BackendLogger;
  private readonly viewport: { width: number; height: number };
  private readonly maxScreens: number;
  private readonly requestTimeoutMs: number;
  private readonly retry: { attempts: number; baseDelayMs: number; maxDelayMs: number };
  private readonly frames: { defaultFps: number; maxFps: number };
  private readonly secretNames: Set<string>;
  private readonly clientFactory: PlaywrightMcpClientFactory;

  private enforcer: NetworkPolicyEnforcer;
  private client: PlaywrightMcpClient | undefined;
  private reconnecting: Promise<void> | undefined;
  private tools: Set<string> | undefined;
  private state: ComputerState = 'stopped';
  private detail: string | undefined;
  private startedAt: string | undefined;
  private starting: Promise<void> | undefined;
  private opening = 0;
  private screenCounter = 0;
  private readonly screens = new Map<string, ScreenRuntime>();
  private readonly listeners = new Set<(event: ComputerEvent) => void>();

  constructor(options: FoundryBrowserOptions) {
    if (!options.id) throw new BotdeskError('bad_request', 'A computer id is required.', 400);
    this.options = options;
    this.id = options.id;
    this.endpoint = buildEndpoint(options);
    this.log = options.logger ?? noop;
    this.viewport = {
      width: clamp(Math.round(options.viewport?.width ?? DEFAULT_SCREEN_SIZE.width), 200, 7680),
      height: clamp(Math.round(options.viewport?.height ?? DEFAULT_SCREEN_SIZE.height), 200, 4320),
    };
    this.maxScreens = options.maxScreens ?? DEFAULT_MAX_SCREENS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.retry = {
      attempts: Math.max(1, options.retry?.attempts ?? 3),
      baseDelayMs: options.retry?.baseDelayMs ?? 250,
      maxDelayMs: options.retry?.maxDelayMs ?? 4000,
    };
    this.frames = {
      maxFps: options.frames?.maxFps ?? 2,
      defaultFps: Math.min(options.frames?.defaultFps ?? 1, options.frames?.maxFps ?? 2),
    };
    this.secretNames = new Set(options.secretNames ?? []);
    this.clientFactory = options.clientFactory ?? createSdkClient;
    this.enforcer = new NetworkPolicyEnforcer(options.networkPolicy ?? DEFAULT_NETWORK_POLICY, options.networkPolicyOptions);
  }

  // -------------------------------------------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.state === 'running' && this.client) return;
    this.starting ??= this.connect().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private createClient(): PlaywrightMcpClient {
    const { auth, secretStoreId } = this.options;
    const headers: Record<string, string> = {};
    if (auth.kind === 'token') headers['x-api-key'] = auth.token.reveal();
    if (secretStoreId) headers['x-ms-secret-store-id'] = secretStoreId;
    let authorization: (() => Promise<string | undefined>) | undefined;
    if (auth.kind === 'entra') {
      const scope = auth.scope ?? MCP_DEFAULT_SCOPE;
      let credential = auth.credential;
      authorization = async () => {
        credential ??= new (await import('@azure/identity')).DefaultAzureCredential();
        const token = await credential.getToken(scope);
        if (!token?.token) throw new Error('The credential returned no token.');
        return `Bearer ${token.token}`;
      };
    }
    return this.clientFactory({
      endpoint: this.endpoint,
      headers,
      ...(authorization ? { authorization } : {}),
      requestTimeoutMs: this.requestTimeoutMs,
      logger: this.log,
    });
  }

  private async connect(): Promise<void> {
    this.setState('starting');
    const client = this.createClient();
    try {
      await client.connect();
      // Listing tools is informational: it lets calls to a tool the workspace does not offer (for example `browser_evaluate`,
      // which is often turned off) fail fast. The list is trusted only when it uses the documented tool names.
      const names = await client.listTools().catch(() => undefined);
      this.tools = names?.includes('create_browser_session') ? new Set(names) : undefined;
    } catch (error) {
      await client.close().catch(noop);
      const failure = toBotdeskError(error, 'Connecting to the Playwright workspace');
      this.setState('error', failure.message);
      throw failure.code === 'unauthorized' || failure.code === 'forbidden'
        ? failure
        : new BotdeskError('computer_unavailable', failure.message, 503);
    }
    this.client = client;
    this.startedAt = new Date().toISOString();
    this.setState('running');
  }

  async stop(_opts?: { suspend?: boolean }): Promise<void> {
    if (this.starting) await this.starting.catch(noop);
    const screens = [...this.screens.values()];
    // Sessions are billed capacity: close every one, a few at a time, and never let a failure stop the shutdown.
    for (let i = 0; i < screens.length; i += CLOSE_PARALLELISM) {
      await Promise.all(screens.slice(i, i + CLOSE_PARALLELISM).map((screen) => this.finishScreen(screen, true).catch(noop)));
    }
    const client = this.client;
    this.client = undefined;
    this.tools = undefined;
    await client?.close().catch(noop);
    this.startedAt = undefined;
    if (this.state !== 'stopped') this.setState('stopped');
  }

  async status(): Promise<ComputerStatus> {
    const status: ComputerStatus = { state: this.state, backend: this.backend, screens: this.screens.size };
    if (this.startedAt) status.startedAt = this.startedAt;
    if (this.detail) status.detail = this.detail;
    const live = [...this.screens.values()].reverse().find((screen) => screen.liveViewUrl);
    if (live?.liveViewUrl) status.embed = { kind: 'iframe', url: live.liveViewUrl };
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

  // -------------------------------------------------------------------------------------------------------------
  // service calls
  // -------------------------------------------------------------------------------------------------------------

  private requireClient(tool: string): PlaywrightMcpClient {
    if (!this.client) throw new McpCallError('The computer is not running. Call start() first.', { kind: 'unavailable', tool, executed: 'no' });
    return this.client;
  }

  /** Replaces a client whose MCP session is gone (the server answered 404). Concurrent callers share one reconnect. */
  private reconnect(stale: PlaywrightMcpClient): Promise<void> {
    if (this.client !== stale) return Promise.resolve();
    this.reconnecting ??= (async () => {
      this.log('info', 'The MCP session was lost; reconnecting');
      const fresh = this.createClient();
      await stale.close().catch(noop);
      await fresh.connect();
      this.client = fresh;
    })().finally(() => {
      this.reconnecting = undefined;
    });
    return this.reconnecting;
  }

  /**
   * Calls a tool with backoff for transient failures. Only calls that are known not to have run, or that are idempotent
   * observations, are repeated: a timed-out click is never retried blindly (the docs warn it can have had an effect).
   */
  private async rawCall(tool: string, args: Record<string, unknown>, options: SessionCallOptions = {}): Promise<ToolResult> {
    if (this.tools && !this.tools.has(tool)) {
      throw new McpCallError(`The Playwright workspace does not offer ${tool}.`, { kind: 'rejected', tool, code: 'UnsupportedOperation', executed: 'no' });
    }
    const idempotent = options.idempotent === true;
    for (let attempt = 0; ; attempt++) {
      const client = this.requireClient(tool);
      try {
        const result = await client.callTool(tool, args, { timeoutMs: options.timeoutMs ?? this.requestTimeoutMs });
        if (result.isError) throw parseToolError(tool, result);
        return result;
      } catch (thrown) {
        const error = thrown instanceof McpCallError ? thrown : mapSdkError(tool, thrown);
        const more = attempt < this.retry.attempts - 1;
        if (error.kind === 'transport_session_lost' && more) {
          await this.reconnect(client);
          continue;
        }
        if (more && isRetryable(error, idempotent)) {
          this.log('debug', 'Retrying a transient failure', { tool, kind: error.kind, code: error.code, attempt: attempt + 1 });
          await sleep(backoffMs(attempt, this.retry.baseDelayMs, this.retry.maxDelayMs));
          continue;
        }
        throw error;
      }
    }
  }

  private async callTool(screen: ScreenRuntime, tool: string, args: Record<string, unknown>, options: SessionCallOptions): Promise<ToolResult> {
    if (screen.closed) throw new McpCallError('The browser session was closed.', { kind: 'session_gone', tool, executed: 'no' });
    try {
      return await this.rawCall(tool, { browserSessionId: screen.sessionId, ...args }, options);
    } catch (error) {
      if (error instanceof McpCallError && error.kind === 'session_gone') await this.finishScreen(screen, false);
      throw error;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // screens
  // -------------------------------------------------------------------------------------------------------------

  async openScreen(opts: OpenScreenOptions = {}): Promise<ScreenInfo> {
    if (opts.kind === 'desktop') {
      throw new BotdeskError('bad_request', 'The Playwright Workspaces back-end offers browser screens only.', 400);
    }
    await this.start();
    if (this.screens.size + this.opening >= this.maxScreens) {
      throw new BotdeskError('limit_exceeded', `At most ${this.maxScreens} screens can be open at once.`, 429);
    }
    this.opening += 1;
    let created: ReturnType<typeof parseCreatedSession>;
    try {
      created = parseCreatedSession(await this.rawCall('create_browser_session', {}, { idempotent: true }));
    } catch (error) {
      throw toBotdeskError(error, 'Opening a browser session');
    } finally {
      this.opening -= 1;
    }
    if (!created) throw new BotdeskError('computer_unavailable', 'The service did not return a browser session id.', 503);

    this.screenCounter += 1;
    const info: ScreenInfo = {
      id: newId('scr'),
      label: opts.label ?? `Screen ${this.screenCounter}`,
      kind: 'browser',
      width: clamp(Math.round(opts.width ?? this.viewport.width), 200, 7680),
      height: clamp(Math.round(opts.height ?? this.viewport.height), 200, 4320),
      controller: 'idle',
    };
    if (opts.botId !== undefined) info.botId = opts.botId;
    // Each browser session has its own live view; the Hub shows the one of the screen being watched.
    if (created.liveViewUrl) info.embedUrl = created.liveViewUrl;
    const screen: ScreenRuntime = {
      info,
      sessionId: created.browserSessionId,
      liveViewUrl: created.liveViewUrl,
      queue: Promise.resolve(),
      pending: 0,
      closed: false,
      seq: 0,
      feed: new FrameFeed({
        capture: () => this.captureForFeed(screen),
        alive: () => !screen.closed,
        defaultFps: this.frames.defaultFps,
        maxFps: this.frames.maxFps,
        onError: (error) => this.log('debug', 'Live view capture failed', { reason: error instanceof McpCallError ? error.kind : 'unknown' }),
      }),
      session: undefined,
      lastNavigated: undefined,
    };
    this.screens.set(info.id, screen);
    this.emit({ type: 'screen-opened', screen: { ...info } });
    if (opts.url) {
      // The screen stays open when the first navigation fails; the page (or the next call) shows why.
      await this.semantic(info.id, { type: 'navigate', url: opts.url }).catch(noop);
    }
    return { ...screen.info };
  }

  async closeScreen(screenId: string): Promise<void> {
    const screen = this.screens.get(screenId);
    if (screen) await this.finishScreen(screen, true);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    return [...this.screens.values()].map((screen) => ({ ...screen.info }));
  }

  async pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    const screen = this.requireScreen(screenId);
    try {
      return await this.run(screen, async (session) => {
        try {
          return await session.readLocation();
        } catch (error) {
          if (error instanceof McpCallError && error.kind === 'session_gone') throw error;
          return session.cachedLocation();
        }
      });
    } catch (error) {
      throw toBotdeskError(error, 'Reading the page address');
    }
  }

  /** The vendor live view (iframe) of one screen: protect it like a credential. */
  liveViewUrl(screenId: string): string | undefined {
    return this.screens.get(screenId)?.liveViewUrl;
  }

  /** Whether a live-view polling loop is running for the screen. */
  isStreaming(screenId: string): boolean {
    return this.screens.get(screenId)?.feed.active ?? false;
  }

  getController(screenId: string): ScreenController {
    return this.requireScreen(screenId).info.controller;
  }

  setController(screenId: string, controller: ScreenController): void {
    if (controller !== 'agent' && controller !== 'human' && controller !== 'idle') {
      throw new BotdeskError('bad_request', `Unknown controller "${String(controller)}".`, 400);
    }
    this.requireScreen(screenId).info.controller = controller;
  }

  private requireScreen(screenId: string): ScreenRuntime {
    const screen = this.screens.get(screenId);
    if (!screen) throw new BotdeskError('not_found', `Screen ${screenId} was not found.`, 404);
    return screen;
  }

  private async finishScreen(screen: ScreenRuntime, closeRemote: boolean): Promise<void> {
    if (screen.closed) return;
    screen.closed = true;
    this.screens.delete(screen.info.id);
    screen.feed.dispose();
    this.emit({ type: 'screen-closed', screenId: screen.info.id });
    if (!closeRemote || !this.client) return;
    try {
      await this.rawCall('close_browser_session', { browserSessionId: screen.sessionId }, { idempotent: true });
    } catch (error) {
      // An already-expired session is the common case; either way the capacity is released or about to be.
      this.log('debug', 'Closing a browser session failed', { reason: error instanceof McpCallError ? (error.code ?? error.kind) : 'unknown' });
    }
  }

  /** Runs `task` after the screen's earlier calls; the service handles one call per session at a time. */
  private run<T>(screen: ScreenRuntime, task: (session: BrowserSession) => Promise<T>): Promise<T> {
    screen.pending += 1;
    const execute = async (): Promise<T> => {
      try {
        if (screen.closed) throw new BotdeskError('not_found', `Screen ${screen.info.id} was not found.`, 404);
        return await task(this.sessionOf(screen));
      } finally {
        screen.pending -= 1;
      }
    };
    const result = screen.queue.then(execute, execute);
    screen.queue = result.then(noop, noop);
    return result;
  }

  private sessionOf(screen: ScreenRuntime): BrowserSession {
    return (screen.session ??= this.sessionFor(screen));
  }

  private sessionFor(screen: ScreenRuntime): BrowserSession {
    const setLocation = (url: string | undefined, title: string | undefined): void => {
      if (url === undefined) return;
      screen.info.url = url;
      screen.info.title = title ?? '';
      const last = screen.lastNavigated;
      if (last?.url === url && last.title === (title ?? '')) return;
      screen.lastNavigated = { url, title: title ?? '' };
      this.emit({ type: 'navigated', screenId: screen.info.id, url, ...(title ? { title } : {}) });
    };
    const call = (tool: string, args: Record<string, unknown> = {}, options: SessionCallOptions = {}): Promise<ToolResult> =>
      this.callTool(screen, tool, args, options);
    return {
      screenId: screen.info.id,
      call,
      evaluate: async (source, target) => {
        // Defense in depth: only the Hub-authored page functions may reach `browser_evaluate`.
        if (!pageFunctionMarker(source)) throw new ActionRejected('Only Hub-authored page functions can be evaluated.');
        const result = await call('browser_evaluate', { function: source, ...(target !== undefined ? { target } : {}) }, { idempotent: true });
        return parseEvaluateResult(result);
      },
      cachedLocation: () => ({ url: screen.info.url ?? '', title: screen.info.title ?? '' }),
      readLocation: async () => {
        try {
          const tabs = parseTabs(await call('browser_tabs', { action: 'list' }, { idempotent: true }));
          const active = tabs?.find((tab) => tab.active) ?? (tabs?.length === 1 ? tabs[0] : undefined);
          if (active) {
            setLocation(active.url, active.title);
            return { url: active.url, title: active.title };
          }
        } catch (error) {
          if (error instanceof McpCallError && error.kind === 'session_gone') throw error;
        }
        const value = parseEvaluateResult(await call('browser_evaluate', { function: PAGE_INFO_FUNCTION }, { idempotent: true }));
        if (isRecord(value) && typeof value['url'] === 'string') {
          const title = typeof value['title'] === 'string' ? value['title'] : '';
          setLocation(value['url'], title);
          return { url: value['url'], title };
        }
        throw new McpCallError('The page address could not be read.', { kind: 'unavailable', tool: 'browser_tabs', executed: 'no' });
      },
      setLocation,
      listTabs: async (): Promise<TabInfo[] | undefined> => parseTabs(await call('browser_tabs', { action: 'list' }, { idempotent: true })),
    };
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixel mode (not offered by the managed browser) and screenshots (thumbnails, live view)
  // -------------------------------------------------------------------------------------------------------------

  async act(screenId: string, _actions: ComputerAction[]): Promise<ActResult> {
    if (!this.screens.has(screenId)) return { ok: false, error: 'screen_not_found' };
    return { ok: false, error: PIXEL_UNSUPPORTED };
  }

  /** No coordinate hit-testing: the managed browser addresses elements by ref, not by position. */
  async describeAt(_screenId: string, _x: number, _y: number): Promise<TargetDescription | null> {
    return null;
  }

  async screenshot(screenId: string, opts: ScreenshotOptions = {}): Promise<Frame> {
    const screen = this.requireScreen(screenId);
    try {
      return await this.run(screen, () => this.captureFrame(screen, opts));
    } catch (error) {
      throw toBotdeskError(error, 'The screenshot');
    }
  }

  private async captureFrame(screen: ScreenRuntime, opts: ScreenshotOptions): Promise<Frame> {
    const take = (type: 'png' | 'jpeg'): Promise<ToolResult> =>
      this.callTool(screen, 'browser_take_screenshot', { type, fullPage: false, scale: 'css' }, { idempotent: true });
    const wanted = opts.format === 'jpeg' ? 'jpeg' : 'png';
    let result: ToolResult;
    try {
      result = await take(wanted);
    } catch (error) {
      // "Use JPEG ... if a screenshot is too large" (inline screenshots are capped at 768 KiB).
      if (wanted === 'png' && error instanceof McpCallError && error.code === 'OutputTooLarge') result = await take('jpeg');
      else throw error;
    }
    const image = imageOf(result);
    if (!image) throw new BotdeskError('computer_unavailable', 'The browser returned no screenshot.', 503);
    const size = imageSize(image.data);
    if (size) {
      screen.info.width = size.width;
      screen.info.height = size.height;
    }
    screen.seq += 1;
    return {
      screenId: screen.info.id,
      mime: image.mime,
      data: image.data,
      width: size?.width ?? screen.info.width,
      height: size?.height ?? screen.info.height,
      ts: Date.now(),
      seq: screen.seq,
    };
  }

  private async captureForFeed(screen: ScreenRuntime): Promise<Frame | undefined> {
    // A tool call is in flight: the next tick will do. Polling never queues behind a long action.
    if (screen.pending > 0 || screen.closed) return undefined;
    return this.run(screen, () => this.captureFrame(screen, { format: 'jpeg' }));
  }

  subscribeFrames(screenId: string, onFrame: (frame: Frame) => void, opts?: { fps?: number; quality?: number }): Unsubscribe {
    return this.requireScreen(screenId).feed.subscribe(onFrame, opts?.fps);
  }

  /** Take-over is the embedded live view; input does not flow through the Hub. */
  async handleInput(_screenId: string, _event: HumanInputEvent): Promise<void> {
    return undefined;
  }

  // -------------------------------------------------------------------------------------------------------------
  // semantic mode
  // -------------------------------------------------------------------------------------------------------------

  async snapshot(screenId: string, opts: { depth?: number; maxChars?: number } = {}): Promise<SemanticSnapshot> {
    const screen = this.requireScreen(screenId);
    try {
      return await this.run(screen, async (session) => {
        const args: Record<string, unknown> = {};
        if (opts.depth !== undefined && Number.isFinite(opts.depth)) args['depth'] = clamp(Math.round(opts.depth), 1, 100);
        const parsed = parseSnapshotResult(await session.call('browser_snapshot', args, { idempotent: true }));
        const sensitive = await this.classifyValueRefs(session, parsed.text);
        const clamped = clampSnapshot(redactRefs(parsed.text, sensitive), Math.max(200, opts.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS));
        let location = parsed.url !== undefined ? { url: parsed.url, title: parsed.title ?? '' } : undefined;
        if (!location) {
          try {
            location = await session.readLocation();
          } catch (error) {
            if (error instanceof McpCallError && error.kind === 'session_gone') throw error;
            location = session.cachedLocation();
          }
        }
        session.setLocation(location.url, location.title);
        return { url: location.url, title: location.title, text: clamped.text, truncated: parsed.truncated || clamped.truncated };
      });
    } catch (error) {
      throw toBotdeskError(error, 'The snapshot');
    }
  }

  /**
   * Which value-bearing fields of a snapshot are sensitive? Asked of the page through a Hub-side probe, one field at a time
   * (a session handles one call at a time). Fails closed: unknown means sensitive.
   */
  private async classifyValueRefs(session: BrowserSession, text: string): Promise<Set<string>> {
    const sensitive = new Set<string>();
    const refs = valueRefs(text);
    for (const [index, ref] of refs.entries()) {
      if (index >= MAX_VALUE_PROBES) {
        sensitive.add(ref);
        continue;
      }
      try {
        const probe = await session.evaluate(FIELD_PROBE_FUNCTION, ref);
        if (!isRecord(probe) || probe['ok'] !== true || probe['sensitive'] !== false) sensitive.add(ref);
      } catch (error) {
        if (error instanceof McpCallError && error.kind === 'session_gone') throw error;
        sensitive.add(ref);
      }
    }
    return sensitive;
  }

  async semantic(screenId: string, action: SemanticAction): Promise<SemanticResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    const location = (): { url: string; title: string } => ({ url: screen.info.url ?? '', title: screen.info.title ?? '' });
    if (screen.info.controller === 'human') return { ok: false, error: HUMAN_CONTROL_ERROR, ...location() };
    try {
      return await this.run(screen, async (session) => {
        if (screen.info.controller === 'human') return { ok: false, error: HUMAN_CONTROL_ERROR, ...location() };
        try {
          const outcome = await runSemantic(
            {
              session,
              gate: (url) => this.gate(url),
              dialogPolicy: this.options.dialogPolicy ?? 'accept',
              isSecretName: (text) => this.secretNames.has(text.trim()),
              emitDialog: (kind, message) => this.emit({ type: 'dialog', screenId, kind, message }),
            },
            action,
          );
          if (!outcome.skipLocationRefresh) {
            try {
              await session.readLocation();
            } catch (error) {
              if (error instanceof McpCallError && error.kind === 'session_gone') throw error;
            }
          }
          return { ok: true, ...location(), ...(outcome.tabs ? { tabs: outcome.tabs } : {}) };
        } catch (error) {
          return { ok: false, error: failureText(error), ...location() };
        }
      });
    } catch (error) {
      if (error instanceof BotdeskError && error.code === 'not_found') return { ok: false, error: 'screen_not_found' };
      return { ok: false, error: failureText(error), ...location() };
    }
  }

  private async gate(url: string): Promise<void> {
    const verdict = await this.enforcer.check(url);
    if (!verdict.allowed) throw new ActionRejected(verdict.reason ?? 'Blocked by network policy.');
  }

  /**
   * Reads the page text and links. HUB-SIDE: uses `browser_evaluate` with a Hub-authored function (never with caller code);
   * falls back to the accessibility snapshot. The result is untrusted page content for the model.
   */
  async extract(screenId: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
    const screen = this.requireScreen(screenId);
    try {
      return await this.run(screen, (session) => extractPage(session, opts));
    } catch (error) {
      throw toBotdeskError(error, 'The extraction');
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // secrets
  // -------------------------------------------------------------------------------------------------------------

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, reason: 'target_not_found', message: 'screen_not_found' };
    if (screen.info.controller === 'human') return { ok: false, reason: 'unsupported', message: HUMAN_CONTROL_ERROR };
    if (req.secretName) this.secretNames.add(req.secretName);
    try {
      return await this.run(screen, async (session) => {
        if (screen.info.controller === 'human') return { ok: false, reason: 'unsupported', message: HUMAN_CONTROL_ERROR } satisfies SecretFillResult;
        return fillSecretIntoPage({ session, hasSecretStore: Boolean(this.options.secretStoreId), logger: this.log }, req);
      });
    } catch {
      // Deliberately drops the error: its text could echo what was being typed.
      return { ok: false, reason: 'unsupported', message: 'The secret could not be entered.' };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // policy
  // -------------------------------------------------------------------------------------------------------------

  /** Replaces the Hub-side navigation gate. The remote browser's own egress is not changed. */
  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    this.enforcer = this.enforcer.withPolicy(policy);
  }
}
