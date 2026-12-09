/**
 * `W365Computer`: a `Computer` backed by Windows 365 for Agents (a Cloud PC checked out of an agent pool).
 *
 * Shape
 *  - `start()` = Checkout (`POST /api/pools/{poolId}/sessions`, idempotent with `x-ms-sessionId`) + the MCP handshake;
 *    `stop()` = Checkin (`DELETE /api/sessions/{sessionId}`), always attempted. Idle sessions are evicted after 30 minutes,
 *    so a `get_screen_size` heartbeat keeps the session alive; a `404` means it is gone and a new Cloud PC is acquired.
 *  - One desktop: every screen shares it (`multiScreen: false`), so all calls go through one lock. `browser` screens use the
 *    Edge DOM tools (semantic mode) and also support pixel mode; the single `desktop` screen is pixel mode only.
 *  - Human supervision is the vendor `ScreenShareViewer` against `screenshareUrl`, exposed as `status().embed`.
 *  - State is ephemeral: the Cloud PC is reset on release.
 *  - Two routes reach the same tools. The session API route (above) is for registered partner applications. The gateway route
 *    (`options.gateway`) calls the Computer-Use MCP server on the Agent 365 Tooling Gateway instead: `start()` = connect +
 *    `StartSession`, `stop()` = `EndSession` + close. It has no screen-share URL, so `capabilities.takeover` is `none`.
 *    See `gateway.ts`.
 *
 * Everything that talks to the service goes through `W365SessionApi` and `McpPostClient`. The gateway route has been exercised
 * against the live service (desktop, shell and Edge tools; see `gateway.ts`); the session API route has not: it is implemented
 * from the documented APIs and tested against an in-process fake. (unvalidated)
 */
import { randomUUID } from 'node:crypto';
import { BotdeskError, DEFAULT_SCREEN_SIZE, newId } from '@botdesk/shared';
import type {
  ActResult,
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
  MouseButton,
  OpenScreenOptions,
  ScreenController,
  ScreenInfo,
  ScreenKind,
  ScreenshotOptions,
  SecretFillRequest,
  SecretFillResult,
  SemanticAction,
  SemanticResult,
  SemanticSnapshot,
  TargetDescription,
  Unsubscribe,
} from '@botdesk/shared';
import { assertSessionApiBase, resolveComputer } from './endpoints';
import type { ResolvedComputer } from './endpoints';
import { ActionRejected, W365Error, failureText, isRetryable, toBotdeskError } from './errors';
import { extractPage, readLocation, runSemantic, takeSnapshot } from './edge';
import {
  MAX_LIST_ENTRIES,
  READ_CHUNK_BYTES,
  WRITE_CHUNK_BYTES,
  assertFilePath,
  listScript,
  parseList,
  parseReadChunk,
  parseWriteChunk,
  readChunkScript,
  writeChunkScript,
} from './files';
import { fillSecretIntoPage, pressEnter } from './fill-secret';
import { FrameFeed } from './frame-feed';
import { GatewayMcpClient, assertGatewayUrl, bindGatewaySession, endGatewaySession, isGatewaySessionTool, startGatewaySession } from './gateway';
import { MAX_NOTCHES_PER_CALL, desktopKeys, notchSteps, pixelsToNotches } from './input';
import { HttpMcpPostClient } from './mcp-post';
import { imageOf, isEdgeStarting, parseScreenSize, parseShellResult, pythonOutput, toolFailure } from './results';
import { HttpSessionApi } from './session-api';
import { ToolCatalog } from './tool-catalog';
import type { EdgeContext } from './edge';
import type { BackendLogger, McpPostClient, McpToolInfo, ToolResult, W365GatewayOptions, W365Options, W365SessionApi } from './types';
import { backoffMs, clamp, imageSize, sleep } from './util';

const HUMAN_CONTROL_ERROR = 'screen_controlled_by_human';
const DEFAULT_MAX_SCREENS = 10;
const MAX_HEARTBEAT_MS = 20 * 60_000;
const DEFAULT_HEARTBEAT_MS = 15 * 60_000;
const MAX_WAIT_MS = 15_000;
/** Longest ending a lost session may hold up a start or a stop (gateway route). One attempt, no retries. */
const END_SESSION_CAP_MS = 15_000;
const MAX_TYPE_CHARS = 20_000;
const MAX_SHELL_TIMEOUT_MS = 30_000;
const CORNER_FAILSAFE_PX = 5;
const RESET_MESSAGE = 'The Cloud PC session was lost and a new Cloud PC was acquired. The desktop was reset: take a new screenshot and start again.';
const noop = (): void => undefined;
const MUTATING_ACTIONS = new Set<ComputerAction['type']>(['click', 'double_click', 'drag', 'scroll', 'type', 'keypress']);

interface CallOptions {
  /** Observations may be repeated after ambiguous failures and after a session is replaced; actions may not. */
  idempotent?: boolean;
  timeoutMs?: number;
}

interface ScreenRuntime {
  info: ScreenInfo;
  kind: ScreenKind;
  closed: boolean;
  seq: number;
  feed: FrameFeed;
  /** Latest `browser_snapshot` id: the ref tools need it. */
  snapshotId: string | undefined;
  lastNavigated: { url: string; title: string } | undefined;
}

interface ActiveSession {
  sessionId: string;
  /** Session API route only: the Cloud PC's endpoint and id. The gateway route has neither. */
  computerUrl: string | undefined;
  computerId: string | undefined;
  screenshareUrl: string | undefined;
}

interface SessionApiRoute {
  kind: 'session-api';
  sessionApiBase: string;
  api: W365SessionApi;
}

interface GatewayRoute {
  kind: 'gateway';
  url: string;
  startTimeoutMs: number;
  /** `StartSession` arguments: `{}` unless a browser mode is asked for. */
  startArgs: Record<string, unknown>;
  invalidateToken: ((rejected: string) => void) | undefined;
}

type Route = SessionApiRoute | GatewayRoute;

/** The `StartSession` arguments for a browser mode: `chromium` unless told otherwise, nothing for `default`. */
function startArguments(browserMode: W365GatewayOptions['browserMode']): Record<string, unknown> {
  const mode = browserMode ?? 'chromium';
  return mode === 'default' ? {} : { sessionProperties: { browserMode: mode } };
}

function mapDesktopButton(button: MouseButton | undefined): 'Left' | 'Right' | 'Middle' | 'Backward' | 'Forward' {
  switch (button) {
    case 'right':
      return 'Right';
    case 'middle':
      return 'Middle';
    case 'back':
      return 'Backward';
    case 'forward':
      return 'Forward';
    default:
      return 'Left';
  }
}

export class W365Computer implements Computer {
  readonly id: string;
  readonly backend = 'w365-agents' as const;
  readonly capabilities: ComputerCapabilities;

  private readonly options: W365Options;
  private readonly route: Route;
  private readonly log: BackendLogger;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly settleMs: number;
  private readonly pixelsPerNotch: number;
  private readonly maxFileBytes: number;
  private readonly maxScreens: number;
  private readonly maxReacquires: number;
  private readonly retry: { attempts: number; baseDelayMs: number; maxDelayMs: number };
  private readonly frames: { defaultFps: number; maxFps: number };

  private session: ActiveSession | undefined;
  private mcp: McpPostClient | undefined;
  private catalog = new ToolCatalog();
  private desktop: { width: number; height: number };
  private state: ComputerState = 'stopped';
  private detail: string | undefined;
  private startedAt: string | undefined;
  private starting: Promise<void> | undefined;
  private reacquiring: Promise<void> | undefined;
  private reacquireStreak = 0;
  private stopping = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private lastActivityAt = 0;
  /** Edge is launched by the first browser tool call; address reads must not launch it. */
  private edgeStarted = false;
  /** An Edge tool has answered in this session. Until one does, the start-up errors of the Edge automation are retried. */
  private edgeReady = false;
  private edgeFirstCallAt: number | undefined;
  private readonly edgeWarmupMs: number;
  private readonly edgeWarmupPollMs: number;
  private screenCounter = 0;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private readonly screens = new Map<string, ScreenRuntime>();
  private readonly listeners = new Set<(event: ComputerEvent) => void>();

  constructor(options: W365Options) {
    if (!options.id) throw new BotdeskError('bad_request', 'A computer id is required.', 400);
    if (!options.gateway && !options.poolId) throw new BotdeskError('bad_request', 'A Cloud PC agent pool id is required.', 400);
    if (typeof options.getToken !== 'function') throw new BotdeskError('bad_request', 'A token provider (getToken) is required.', 400);
    this.options = options;
    this.id = options.id;
    this.log = options.logger ?? noop;
    this.capabilities = {
      pixel: true,
      semantic: true,
      shell: true,
      files: true,
      desktopApps: true,
      multiScreen: false,
      frameStreaming: 'poll',
      // The gateway route has no screen-share URL to embed.
      takeover: options.gateway ? 'none' : 'embed',
      state: 'ephemeral',
      serverSideSecrets: false,
    };
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.heartbeatMs = clamp(options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, 1, MAX_HEARTBEAT_MS);
    this.settleMs = Math.max(0, options.settleMs ?? 400);
    this.pixelsPerNotch = Math.max(1, options.pixelsPerNotch ?? 100);
    this.maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
    this.maxScreens = options.maxScreens ?? DEFAULT_MAX_SCREENS;
    this.maxReacquires = options.maxReacquires ?? 2;
    this.edgeWarmupMs = Math.max(0, options.edgeWarmupMs ?? 240_000);
    this.edgeWarmupPollMs = Math.max(0, options.edgeWarmupPollMs ?? 3000);
    this.retry = {
      attempts: Math.max(1, options.retry?.attempts ?? 3),
      baseDelayMs: options.retry?.baseDelayMs ?? 500,
      maxDelayMs: options.retry?.maxDelayMs ?? 5000,
    };
    this.frames = { maxFps: options.frames?.maxFps ?? 2, defaultFps: Math.min(options.frames?.defaultFps ?? 1, options.frames?.maxFps ?? 2) };
    this.desktop = {
      width: clamp(Math.round(options.viewport?.width ?? DEFAULT_SCREEN_SIZE.width), 200, 7680),
      height: clamp(Math.round(options.viewport?.height ?? DEFAULT_SCREEN_SIZE.height), 200, 4320),
    };
    if (options.gateway) {
      this.route = {
        kind: 'gateway',
        url: assertGatewayUrl(options.gateway.url),
        startTimeoutMs: options.gateway.startTimeoutMs ?? 45_000,
        startArgs: startArguments(options.gateway.browserMode),
        invalidateToken: options.gateway.invalidateToken,
      };
    } else {
      const sessionApiBase = assertSessionApiBase(options.sessionApiBase ?? '');
      const sessionApiConfig = {
        base: sessionApiBase,
        poolId: options.poolId ?? '',
        apiVersion: options.sessionApiVersion ?? '2.0',
        getToken: options.getToken,
        sessionKind: options.sessionKind,
        headers: options.headers ?? {},
        timeoutMs: options.checkoutTimeoutMs ?? 45_000,
        logger: this.log,
      };
      const api = options.sessionApiFactory ? options.sessionApiFactory(sessionApiConfig) : new HttpSessionApi(sessionApiConfig);
      this.route = { kind: 'session-api', sessionApiBase, api };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.state === 'running' && this.session) return;
    this.starting ??= this.startNew().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startNew(): Promise<void> {
    this.stopping = false;
    this.reacquireStreak = 0;
    this.setState('starting');
    try {
      await this.acquire();
    } catch (error) {
      const failure = this.failure(error, 'Acquiring a Cloud PC');
      this.setState('error', failure.message);
      throw failure.code === 'unauthorized' || failure.code === 'forbidden' ? failure : new BotdeskError('computer_unavailable', failure.message, 503);
    }
    this.startedAt = new Date().toISOString();
    this.setState('running');
    this.startHeartbeat();
  }

  /**
   * The error that public methods throw. On the gateway route a refused credential is the hub's own (its managed identity, the agent
   * identity, the grant), never the signed-in user's, so it is `computer_unavailable`: the web app reads an HTTP 401 as "signed out".
   * The session API route keeps its established mapping.
   */
  private failure(error: unknown, what: string): BotdeskError {
    const failure = toBotdeskError(error, what);
    return this.route.kind === 'gateway' && (failure.code === 'unauthorized' || failure.code === 'forbidden')
      ? new BotdeskError('computer_unavailable', failure.message, 503)
      : failure;
  }

  /**
   * Retries transient failures. Checkout is safe to repeat (same idempotency key) and so is a checkin. `StartSession` has no
   * idempotency key, so it passes `idempotent = false`: only failures known to precede the operation are repeated.
   */
  private async withRetry<T>(label: string, operation: () => Promise<T>, idempotent = true): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (thrown) {
        const error = thrown instanceof W365Error ? thrown : undefined;
        if (!error || attempt >= this.retry.attempts - 1 || !isRetryable(error, idempotent)) throw thrown;
        this.log('debug', 'Retrying a transient failure', { operation: label, kind: error.kind, attempt: attempt + 1 });
        await sleep(backoffMs(attempt, this.retry.baseDelayMs, this.retry.maxDelayMs));
      }
    }
  }

  /**
   * Starts a Cloud PC session by the configured route, then reads the tool catalog and the desktop size. `staleSessionId` is the
   * session that was just lost (gateway route): it is ended from the new connection before a new session starts.
   */
  private acquire(staleSessionId?: string): Promise<void> {
    return this.route.kind === 'gateway' ? this.acquireViaGateway(this.route, staleSessionId) : this.acquireViaSessionApi(this.route);
  }

  /** Checkout + MCP handshake + tool catalog + desktop size. */
  private async acquireViaSessionApi(route: SessionApiRoute): Promise<void> {
    const idempotencyKey = randomUUID();
    const checkout = await this.withRetry('checkout', () => route.api.checkout({ idempotencyKey }));
    let resolved: ResolvedComputer;
    let mcp: McpPostClient;
    let catalog: ToolCatalog;
    try {
      resolved = resolveComputer(checkout, {
        sessionApiBase: route.sessionApiBase,
        mcpApiVersion: this.options.mcpApiVersion ?? '1.0',
        ...(this.options.endpointOverrides ? { overrides: this.options.endpointOverrides } : {}),
        ...(this.options.allowedComputerHosts ? { allowedHosts: this.options.allowedComputerHosts } : {}),
      });
      const mcpConfig = {
        url: resolved.mcpUrl,
        computerId: resolved.computerId,
        getToken: this.options.getToken,
        timeoutMs: this.requestTimeoutMs,
        deviceReadyTimeoutMs: this.options.deviceReadyTimeoutMs ?? 30_000,
        deviceReadyPollMs: this.options.deviceReadyPollMs ?? 2000,
        logger: this.log,
      };
      mcp = this.options.mcpClientFactory ? this.options.mcpClientFactory(mcpConfig) : new HttpMcpPostClient(mcpConfig);
      await mcp.initialize();
      // The live catalog decides parameter names that the documentation sources spell differently.
      catalog = new ToolCatalog(await mcp.listTools().catch(() => []));
    } catch (error) {
      // The Cloud PC is billed until it is checked in or evicted: give it back instead of leaking it.
      await this.release(checkout.sessionId);
      throw error;
    }
    if (this.stopping) {
      await this.release(checkout.sessionId);
      throw new W365Error('The Cloud PC was stopped.', { kind: 'session_lost', executed: 'no' });
    }
    await this.activate(mcp, catalog, { sessionId: checkout.sessionId, computerUrl: resolved.computerUrl, computerId: resolved.computerId, screenshareUrl: resolved.screenshareUrl });
  }

  private gatewayClient(route: GatewayRoute): GatewayMcpClient {
    return new GatewayMcpClient({
      url: route.url,
      getToken: this.options.getToken,
      ...(route.invalidateToken ? { invalidateToken: route.invalidateToken } : {}),
      timeoutMs: this.requestTimeoutMs,
      logger: this.log,
    });
  }

  /**
   * Gateway route: connect to the Computer-Use MCP server, `StartSession`, read the tool catalog and the desktop size. The gateway's
   * tools say to pass the session id to every remote tool call, so the client that serves the session is bound to it. (unvalidated:
   * the remote tools, which only exist once a session does)
   */
  private async acquireViaGateway(route: GatewayRoute, staleSessionId?: string): Promise<void> {
    const mcp = this.gatewayClient(route);
    let sessionId: string | undefined;
    let tools: McpToolInfo[];
    let catalog: ToolCatalog;
    try {
      await mcp.initialize();
      if (staleSessionId !== undefined) {
        // A lost connection cannot end its own session, but `EndSession` takes the session id: end it from this one, before a new
        // session starts. Best effort and bounded (the user is waiting): an unknown or already ended session is fine.
        await this.within(END_SESSION_CAP_MS, () => endGatewaySession(mcp, staleSessionId, this.requestTimeoutMs)).catch((error: unknown) =>
          this.log('debug', 'The lost session could not be ended; it is evicted when idle', { reason: error instanceof W365Error ? error.kind : 'unknown' }),
        );
      }
      sessionId = (await this.withRetry('start session', () => startGatewaySession(mcp, route.startTimeoutMs, route.startArgs), false)).sessionId;
      // The live gateway lists only its own session tools, and the Cloud PC tools are callable by name without being listed: a list
      // with no Cloud PC tool in it says nothing about them, so the documented tool names are assumed.
      tools = (await mcp.listTools().catch(() => [])).filter((tool) => !isGatewaySessionTool(tool.name));
      catalog = new ToolCatalog(tools);
      if (catalog.known && !catalog.has('take_screenshot')) {
        this.log('warn', 'The Computer-Use MCP server does not list take_screenshot; its tool names may differ from the documentation');
      }
    } catch (error) {
      // A Cloud PC that did start is billed until it is ended or evicted: give it back instead of leaking it.
      await this.release(sessionId, mcp);
      throw error;
    }
    if (this.stopping) {
      await this.release(sessionId, mcp);
      throw new W365Error('The Cloud PC was stopped.', { kind: 'session_lost', executed: 'no' });
    }
    await this.activate(bindGatewaySession(mcp, sessionId, tools), catalog, { sessionId, computerUrl: undefined, computerId: undefined, screenshareUrl: undefined });
  }

  /** Makes a started session current and reads the desktop size. */
  private async activate(mcp: McpPostClient, catalog: ToolCatalog, session: ActiveSession): Promise<void> {
    this.mcp = mcp;
    this.catalog = catalog;
    this.session = session;
    this.lastActivityAt = Date.now();
    try {
      const size = parseScreenSize(await mcp.callTool('get_screen_size', {}, { timeoutMs: this.requestTimeoutMs }));
      if (size) this.setDesktopSize(size);
    } catch {
      /* the advisory size stays until the first screenshot */
    }
  }

  /**
   * Best-effort end of a session that never throws and never logs more than the failure kind. Session API route: Checkin. Gateway
   * route: `EndSession`, then the MCP connection is closed (also when the session id is unknown, because `StartSession` failed).
   */
  private async release(sessionId: string | undefined, mcp?: McpPostClient): Promise<void> {
    const route = this.route;
    try {
      if (sessionId !== undefined) {
        if (route.kind === 'gateway') {
          if (mcp) await this.endGatewaySessionOn(route, mcp, sessionId);
        } else {
          await this.withRetry('checkin', () => route.api.checkin({ sessionId }));
        }
      }
    } catch (error) {
      this.log('warn', route.kind === 'gateway' ? 'EndSession failed; the Cloud PC will be evicted when idle' : 'Checkin failed; the Cloud PC will be evicted when idle', {
        reason: error instanceof W365Error ? error.kind : 'unknown',
      });
    }
    await mcp?.close?.();
  }

  /** `EndSession` on the session's own connection; when that connection is gone (its MCP session expired unnoticed), on a new one. */
  private async endGatewaySessionOn(route: GatewayRoute, mcp: McpPostClient, sessionId: string): Promise<void> {
    try {
      await this.withRetry('end session', () => endGatewaySession(mcp, sessionId, this.requestTimeoutMs));
    } catch (error) {
      if (!(error instanceof W365Error) || error.kind !== 'session_lost') throw error;
      const fresh = this.gatewayClient(route);
      try {
        await this.within(END_SESSION_CAP_MS, async () => {
          await fresh.initialize();
          await endGatewaySession(fresh, sessionId, this.requestTimeoutMs);
        });
      } finally {
        await fresh.close();
      }
    }
  }

  /** Runs `task` and gives up after `ms`. The task is abandoned, not cancelled: the caller closes what it was using. */
  private within<T>(ms: number, task: () => Promise<T>): Promise<T> {
    const deadline = sleep(ms).then((): never => {
      throw new W365Error('The operation timed out.', { kind: 'timeout', executed: 'maybe' });
    });
    // The loser of the race must never surface as an unhandled rejection.
    deadline.catch(() => undefined);
    return Promise.race([task(), deadline]);
  }

  async stop(_opts?: { suspend?: boolean }): Promise<void> {
    if (this.starting) await this.starting.catch(noop);
    this.stopping = true;
    this.stopHeartbeat();
    for (const screen of [...this.screens.values()]) this.finishScreen(screen);
    const session = this.session;
    const mcp = this.mcp;
    this.session = undefined;
    this.mcp = undefined;
    this.resetEdge();
    if (session) await this.release(session.sessionId, mcp);
    this.startedAt = undefined;
    if (this.state !== 'stopped') this.setState('stopped');
  }

  async status(): Promise<ComputerStatus> {
    const status: ComputerStatus = { state: this.state, backend: this.backend, screens: this.screens.size };
    if (this.startedAt) status.startedAt = this.startedAt;
    if (this.detail) status.detail = this.detail;
    const url = this.session?.screenshareUrl;
    if (url) {
      status.embed = { kind: 'w365-screenshare', url };
      if (this.options.getEmbedToken) {
        try {
          status.embed.token = await this.options.getEmbedToken();
        } catch {
          this.log('warn', 'Could not mint a screen-share token');
        }
      }
    }
    return status;
  }

  /** Identifiers the screen-share viewer needs (`baseUrl` = `computerUrl`, `computerId`). Not secrets. The gateway route has no viewer: only `sessionId` is set. */
  getSessionInfo(): { sessionId: string; computerUrl: string | undefined; computerId: string | undefined; screenshareUrl: string | undefined } | undefined {
    return this.session ? { ...this.session } : undefined;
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

  private setDesktopSize(size: { width: number; height: number }): void {
    this.desktop = size;
    for (const screen of this.screens.values()) {
      screen.info.width = size.width;
      screen.info.height = size.height;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // keep-alive and re-acquire
  // -------------------------------------------------------------------------------------------------------------

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => void this.beat(), this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  /** Idle sessions are evicted after 30 minutes; `get_screen_size` is the documented lightweight heartbeat. */
  private async beat(): Promise<void> {
    if (this.state !== 'running' || this.stopping) return;
    if (Date.now() - this.lastActivityAt < this.heartbeatMs / 4) return;
    try {
      await this.run(() => this.callTool('get_screen_size', {}, { idempotent: true }));
    } catch (error) {
      this.log('warn', 'Heartbeat failed', { reason: error instanceof W365Error ? error.kind : 'unknown' });
    }
  }

  /** A `404` means the Cloud PC was evicted or released: check out a fresh one. The desktop (and Edge) is a new machine. */
  private reacquire(): Promise<void> {
    this.reacquiring ??= (async () => {
      if (this.stopping || !this.session) throw new W365Error('The Cloud PC was stopped.', { kind: 'session_lost', executed: 'no' });
      if (this.reacquireStreak >= this.maxReacquires) {
        throw new W365Error('The Cloud PC session keeps getting lost; giving up.', { kind: 'session_lost', executed: 'no' });
      }
      this.reacquireStreak += 1;
      const lost = this.session;
      const lostMcp = this.mcp;
      this.setState('starting', 'The Cloud PC session was lost (404). Acquiring a new Cloud PC.');
      // Gateway route: the lost connection is dead, so only its local resources are freed here. The lost session itself is ended from
      // the new connection, before a new one starts (a lost connection may still hold a Cloud PC that is billed until it is evicted).
      // The session API route keeps its order: the new Cloud PC first, then a best-effort Checkin.
      if (this.route.kind === 'gateway') await lostMcp?.close?.();
      try {
        await this.acquire(lost.sessionId);
      } catch (error) {
        if (!this.stopping) this.setState('error', this.failure(error, 'Re-acquiring a Cloud PC').message);
        throw error;
      }
      // stop() ran meanwhile and has already released the new session.
      if (this.stopping) throw new W365Error('The Cloud PC was stopped.', { kind: 'session_lost', executed: 'no' });
      this.resetEdge();
      for (const screen of this.screens.values()) {
        screen.snapshotId = undefined;
        screen.lastNavigated = undefined;
        if (screen.kind === 'browser') {
          delete screen.info.url;
          delete screen.info.title;
        }
      }
      this.startedAt = new Date().toISOString();
      this.setState('running', 'A new Cloud PC was acquired after the session was lost; the desktop was reset.');
      // Best effort: free the old session if the service still knows it.
      if (this.route.kind !== 'gateway') await this.release(lost.sessionId);
    })().finally(() => {
      this.reacquiring = undefined;
    });
    return this.reacquiring;
  }

  // -------------------------------------------------------------------------------------------------------------
  // service calls
  // -------------------------------------------------------------------------------------------------------------

  /** Serializes work on the one desktop. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    this.pending += 1;
    const execute = async (): Promise<T> => {
      try {
        return await task();
      } finally {
        this.pending -= 1;
      }
    };
    const result = this.queue.then(execute, execute);
    this.queue = result.then(noop, noop);
    return result;
  }

  private requireMcp(tool: string): McpPostClient {
    if (!this.mcp) throw new W365Error('The computer is not running. Call start() first.', { kind: 'unavailable', tool, executed: 'no' });
    return this.mcp;
  }

  /** Calls one tool. Never logs arguments. Call from inside `run`. */
  private async callTool(tool: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<ToolResult> {
    if (!this.catalog.has(tool)) {
      throw new W365Error(`The Cloud PC does not offer the ${tool} tool.`, { kind: 'rejected', tool, executed: 'no' });
    }
    const idempotent = options.idempotent === true;
    const browser = tool.startsWith('browser_');
    if (browser) this.edgeFirstCallAt ??= Date.now();
    for (let attempt = 0; ; attempt++) {
      const mcp = this.requireMcp(tool);
      try {
        const result = await mcp.callTool(tool, args, { timeoutMs: options.timeoutMs ?? this.requestTimeoutMs });
        if (result.isError) throw toolFailure(tool, result);
        this.lastActivityAt = Date.now();
        this.reacquireStreak = 0;
        if (browser) this.edgeReady = true;
        return result;
      } catch (thrown) {
        const error = thrown instanceof W365Error ? thrown : new W365Error('The call failed unexpectedly.', { kind: 'unavailable', tool, executed: 'maybe' });
        if (error.kind === 'session_lost') {
          await this.reacquire();
          // An observation can be repeated on the fresh desktop; an action cannot (its target no longer exists).
          if (idempotent) continue;
          throw new W365Error(RESET_MESSAGE, { kind: 'session_reset', tool, executed: 'maybe' });
        }
        // Before any Edge tool has answered there is no page and no ref to damage, so even a navigation is safe to repeat.
        if (browser && !this.edgeReady && isEdgeStarting(error.message)) {
          if (Date.now() - (this.edgeFirstCallAt ?? Date.now()) >= this.edgeWarmupMs) {
            throw new W365Error(`Edge on the Cloud PC did not start in time: ${error.message}`, error.detail);
          }
          this.log('debug', 'The Edge automation is still starting; retrying', { tool });
          await sleep(this.edgeWarmupPollMs);
          continue;
        }
        if (attempt < this.retry.attempts - 1 && isRetryable(error, idempotent)) {
          this.log('debug', 'Retrying a transient failure', { tool, kind: error.kind, attempt: attempt + 1 });
          await sleep(backoffMs(attempt, this.retry.baseDelayMs, this.retry.maxDelayMs));
          continue;
        }
        throw error;
      }
    }
  }

  /** A new or replaced session starts with a browser that has not been used. */
  private resetEdge(): void {
    this.edgeStarted = false;
    this.edgeReady = false;
    this.edgeFirstCallAt = undefined;
  }

  private edgeContext(screen: ScreenRuntime): EdgeContext {
    return {
      call: (tool, args, options) => this.callTool(tool, args, options),
      catalog: this.catalog,
      snapshotId: () => screen.snapshotId,
      setSnapshotId: (id) => {
        screen.snapshotId = id;
      },
      edgeUsed: () => {
        this.edgeStarted = true;
      },
      setLocation: (url, title) => this.setLocation(screen, url, title),
      maxFileBytes: this.maxFileBytes,
    };
  }

  private setLocation(screen: ScreenRuntime, url: string, title: string): void {
    screen.info.url = url;
    screen.info.title = title;
    if (screen.lastNavigated?.url === url && screen.lastNavigated.title === title) return;
    screen.lastNavigated = { url, title };
    this.emit({ type: 'navigated', screenId: screen.info.id, url, ...(title ? { title } : {}) });
  }

  // -------------------------------------------------------------------------------------------------------------
  // screens
  // -------------------------------------------------------------------------------------------------------------

  async openScreen(opts: OpenScreenOptions = {}): Promise<ScreenInfo> {
    const kind: ScreenKind = opts.kind ?? 'browser';
    await this.start();
    if (this.screens.size >= this.maxScreens) throw new BotdeskError('limit_exceeded', `At most ${this.maxScreens} screens can be open at once.`, 429);
    if (kind === 'desktop' && [...this.screens.values()].some((screen) => screen.kind === 'desktop')) {
      throw new BotdeskError('conflict', 'Only one desktop screen can be open at a time: the desktop has a single seat.', 409);
    }
    this.screenCounter += 1;
    const info: ScreenInfo = {
      id: newId('scr'),
      label: opts.label ?? `Screen ${this.screenCounter}`,
      kind,
      width: this.desktop.width,
      height: this.desktop.height,
      controller: 'idle',
    };
    if (opts.botId !== undefined) info.botId = opts.botId;
    const screen: ScreenRuntime = {
      info,
      kind,
      closed: false,
      seq: 0,
      feed: new FrameFeed({
        capture: () => this.captureForFeed(screen),
        alive: () => !screen.closed,
        defaultFps: this.frames.defaultFps,
        maxFps: this.frames.maxFps,
        onError: (error) => this.log('debug', 'Live view capture failed', { reason: error instanceof W365Error ? error.kind : 'unknown' }),
      }),
      snapshotId: undefined,
      lastNavigated: undefined,
    };
    this.screens.set(info.id, screen);
    this.emit({ type: 'screen-opened', screen: { ...info } });
    // The screen stays open when the first navigation fails; the next call shows why.
    if (opts.url && kind === 'browser') await this.semantic(info.id, { type: 'navigate', url: opts.url }).catch(noop);
    return { ...screen.info };
  }

  async closeScreen(screenId: string): Promise<void> {
    const screen = this.screens.get(screenId);
    if (screen) this.finishScreen(screen);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    return [...this.screens.values()].map((screen) => ({ ...screen.info }));
  }

  async pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    const screen = this.requireScreen(screenId);
    if (screen.kind !== 'browser') return { url: '', title: '' };
    try {
      return await this.run(() => readLocation(this.edgeContext(screen)));
    } catch (error) {
      throw this.failure(error, 'Reading the page address');
    }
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

  /** Whether a live-view polling loop is running for the screen. */
  isStreaming(screenId: string): boolean {
    return this.screens.get(screenId)?.feed.active ?? false;
  }

  private requireScreen(screenId: string): ScreenRuntime {
    const screen = this.screens.get(screenId);
    if (!screen) throw new BotdeskError('not_found', `Screen ${screenId} was not found.`, 404);
    return screen;
  }

  private finishScreen(screen: ScreenRuntime): void {
    if (screen.closed) return;
    screen.closed = true;
    this.screens.delete(screen.info.id);
    screen.feed.dispose();
    this.emit({ type: 'screen-closed', screenId: screen.info.id });
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixel mode
  // -------------------------------------------------------------------------------------------------------------

  async screenshot(screenId: string, _opts: ScreenshotOptions = {}): Promise<Frame> {
    const screen = this.requireScreen(screenId);
    try {
      return await this.run(() => this.captureFrame(screen));
    } catch (error) {
      throw this.failure(error, 'The screenshot');
    }
  }

  /** The tool only returns PNG, so a JPEG request is answered with PNG (the frame reports its real mime type). */
  private async captureFrame(screen: ScreenRuntime): Promise<Frame> {
    const image = imageOf(await this.callTool('take_screenshot', {}, { idempotent: true }));
    if (!image) throw new BotdeskError('computer_unavailable', 'The Cloud PC returned no screenshot.', 503);
    const size = imageSize(image.data);
    if (size && (size.width !== this.desktop.width || size.height !== this.desktop.height)) this.setDesktopSize(size);
    screen.seq += 1;
    return {
      screenId: screen.info.id,
      mime: image.mime,
      data: image.data,
      width: size?.width ?? this.desktop.width,
      height: size?.height ?? this.desktop.height,
      ts: Date.now(),
      seq: screen.seq,
    };
  }

  private async captureForFeed(screen: ScreenRuntime): Promise<Frame | undefined> {
    // Work is in flight: the next tick will do. Polling never queues behind an action.
    if (this.pending > 0 || screen.closed) return undefined;
    return this.run(() => this.captureFrame(screen));
  }

  subscribeFrames(screenId: string, onFrame: (frame: Frame) => void, opts?: { fps?: number; quality?: number }): Unsubscribe {
    return this.requireScreen(screenId).feed.subscribe(onFrame, opts?.fps);
  }

  /** Take-over is the embedded screen-share viewer; input does not flow through the Hub. */
  async handleInput(_screenId: string, _event: HumanInputEvent): Promise<void> {
    return undefined;
  }

  /** No coordinate hit-testing: the catalog has no hit-test tool (only text/role/name search and the UIA tree). */
  async describeAt(_screenId: string, _x: number, _y: number): Promise<TargetDescription | null> {
    return null;
  }

  async act(screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    if (!Array.isArray(actions)) return { ok: false, error: 'actions must be an array' };
    return this.run(async () => {
      for (let index = 0; index < actions.length; index++) {
        if (screen.info.controller === 'human') return { ok: false, failedIndex: index, error: HUMAN_CONTROL_ERROR, ...(await this.locationOf(screen)) };
        const action = actions[index];
        try {
          if (!action) throw new ActionRejected('The action is empty.');
          await this.performAction(action);
          if (MUTATING_ACTIONS.has(action.type)) await sleep(this.settleMs);
        } catch (error) {
          return { ok: false, failedIndex: index, error: failureText(error), ...(await this.locationOf(screen)) };
        }
      }
      return { ok: true, ...(await this.locationOf(screen)) };
    });
  }

  /** The address of a browser screen, only while Edge is running (a read must not launch it). Best effort. */
  private async locationOf(screen: ScreenRuntime): Promise<{ url?: string; title?: string }> {
    if (screen.kind !== 'browser' || !this.edgeStarted || !this.session) return {};
    try {
      return await readLocation(this.edgeContext(screen));
    } catch {
      return {};
    }
  }

  private point(p: { x: number; y: number }): { x: number; y: number } {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new ActionRejected('Coordinates must be finite numbers.');
    const x = Math.round(p.x);
    const y = Math.round(p.y);
    const { width, height } = this.desktop;
    if (x < 0 || y < 0 || x >= width || y >= height) throw new ActionRejected(`The point (${x}, ${y}) is outside the ${width}x${height} screen.`);
    // Mouse operations within 5 px of a corner are cancelled by the Cloud PC's cursor failsafe.
    const nearX = x < CORNER_FAILSAFE_PX || x >= width - CORNER_FAILSAFE_PX;
    const nearY = y < CORNER_FAILSAFE_PX || y >= height - CORNER_FAILSAFE_PX;
    if (nearX && nearY) throw new ActionRejected('That point is within 5 pixels of a screen corner, which the Cloud PC ignores as a failsafe. Pick another point.');
    return { x, y };
  }

  private async performAction(action: ComputerAction): Promise<void> {
    switch (action.type) {
      case 'screenshot':
        return;
      case 'wait':
        await sleep(clamp(Number.isFinite(action.ms) ? (action.ms as number) : 1000, 0, MAX_WAIT_MS));
        return;
      case 'move': {
        const { x, y } = this.point(action);
        await this.callTool('move_mouse', { x, y });
        return;
      }
      case 'click':
      case 'double_click': {
        if (action.keys && action.keys.length > 0) throw new ActionRejected('Modifier keys with clicks are not supported on this backend.');
        const { x, y } = this.point(action);
        await this.callTool('click', { x, y, button: mapDesktopButton(action.button), clickCount: action.type === 'double_click' ? 2 : 1 });
        return;
      }
      case 'drag': {
        if (!Array.isArray(action.path) || action.path.length < 2) throw new ActionRejected('A drag needs a path of at least two points.');
        // The tool drags in a straight line; the waypoints of a longer path are not followed.
        const start = this.point(action.path[0] as { x: number; y: number });
        const end = this.point(action.path[action.path.length - 1] as { x: number; y: number });
        await this.callTool('drag_mouse', { startX: start.x, startY: start.y, endX: end.x, endY: end.y });
        return;
      }
      case 'scroll': {
        const { x, y } = this.point(action);
        if (!Number.isFinite(action.scrollX) || !Number.isFinite(action.scrollY)) throw new ActionRejected('Scroll distances must be finite numbers.');
        const horizontal = notchSteps(pixelsToNotches(action.scrollX, this.pixelsPerNotch));
        const vertical = notchSteps(pixelsToNotches(action.scrollY, this.pixelsPerNotch));
        // The gateway lists no schemas, so a listed name is only used when there is one. Live (2026-12-08): `scroll` takes `scrollX` and
        // `scrollY` in notches; `deltaX` and `deltaY` are ignored without an error ("Scrolled (0,0)"), so they are the second choice.
        const xParam = this.catalog.param('scroll', ['scrollX', 'deltaX']);
        const yParam = this.catalog.param('scroll', ['scrollY', 'deltaY']);
        for (let i = 0; i < Math.max(horizontal.length, vertical.length); i++) {
          const args: Record<string, unknown> = { x, y };
          const dx = horizontal[i];
          const dy = vertical[i];
          if (dx) args[xParam] = clamp(dx, -MAX_NOTCHES_PER_CALL, MAX_NOTCHES_PER_CALL);
          if (dy) args[yParam] = clamp(dy, -MAX_NOTCHES_PER_CALL, MAX_NOTCHES_PER_CALL);
          await this.callTool('scroll', args);
        }
        return;
      }
      case 'type': {
        if (typeof action.text !== 'string') throw new ActionRejected('The text to type must be a string.');
        if (action.text.length > MAX_TYPE_CHARS) throw new ActionRejected(`Type at most ${MAX_TYPE_CHARS} characters per action.`);
        const args: Record<string, unknown> = { text: action.text };
        if (this.catalog.supports('type_text', 'usePaste', true)) args['usePaste'] = (this.options.typeMode ?? 'paste') === 'paste';
        await this.callTool('type_text', args);
        return;
      }
      case 'keypress': {
        if (!Array.isArray(action.keys) || action.keys.length === 0) throw new ActionRejected('A keypress needs at least one key.');
        await this.callTool('press_keys', { keys: desktopKeys(action.keys) });
        return;
      }
      default:
        throw new ActionRejected(`Unsupported action type "${String((action as { type?: unknown }).type)}".`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // semantic mode (Edge DOM tools)
  // -------------------------------------------------------------------------------------------------------------

  private requireBrowser(screen: ScreenRuntime): void {
    if (screen.kind !== 'browser') throw new BotdeskError('bad_request', 'Semantic mode is only available on browser screens.', 400);
  }

  async snapshot(screenId: string, opts: { depth?: number; maxChars?: number } = {}): Promise<SemanticSnapshot> {
    const screen = this.requireScreen(screenId);
    this.requireBrowser(screen);
    try {
      return await this.run(() => takeSnapshot(this.edgeContext(screen), opts));
    } catch (error) {
      throw this.failure(error, 'The snapshot');
    }
  }

  async semantic(screenId: string, action: SemanticAction): Promise<SemanticResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, error: 'screen_not_found' };
    const known = (): { url?: string; title?: string } => ({
      ...(screen.info.url !== undefined ? { url: screen.info.url } : {}),
      ...(screen.info.title !== undefined ? { title: screen.info.title } : {}),
    });
    if (screen.info.controller === 'human') return { ok: false, error: HUMAN_CONTROL_ERROR, ...known() };
    if (screen.kind !== 'browser') return { ok: false, error: 'Semantic actions need a browser screen; this is the desktop screen.' };
    return this.run(async () => {
      if (screen.info.controller === 'human') return { ok: false, error: HUMAN_CONTROL_ERROR, ...known() };
      try {
        const ctx = this.edgeContext(screen);
        const outcome = await runSemantic(ctx, action);
        if (action.type !== 'hover' && action.type !== 'wait_for') await readLocation(ctx);
        return { ok: true, ...known(), ...(outcome.tabs ? { tabs: outcome.tabs } : {}) };
      } catch (error) {
        return { ok: false, error: failureText(error), ...known() };
      }
    });
  }

  /** Reads the page text and links. HUB-SIDE: the links come from a Hub-authored `browser_eval_js` expression. */
  async extract(screenId: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
    const screen = this.requireScreen(screenId);
    this.requireBrowser(screen);
    try {
      return await this.run(() => extractPage(this.edgeContext(screen), opts));
    } catch (error) {
      throw this.failure(error, 'The extraction');
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // secrets
  // -------------------------------------------------------------------------------------------------------------

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    const screen = this.screens.get(screenId);
    if (!screen) return { ok: false, reason: 'target_not_found', message: 'screen_not_found' };
    if (screen.info.controller === 'human') return { ok: false, reason: 'unsupported', message: HUMAN_CONTROL_ERROR };
    if (screen.kind !== 'browser') return { ok: false, reason: 'unsupported', message: 'Secrets are entered into browser screens only.' };
    try {
      return await this.run(async () => {
        if (screen.info.controller === 'human') return { ok: false, reason: 'unsupported', message: HUMAN_CONTROL_ERROR } satisfies SecretFillResult;
        const ctx = this.edgeContext(screen);
        return fillSecretIntoPage(ctx, req, { logger: this.log, pressEnter: () => pressEnter(ctx) });
      });
    } catch {
      // Deliberately drops the error: its text could echo what was being typed.
      return { ok: false, reason: 'unsupported', message: 'The secret could not be entered.' };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // shell and files
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Runs an allow-listed command (`execute_shell_command`): no pipes, redirects or interpreter eval flags, 30 s at most.
   * Environment variables cannot be set. A command the sandbox refuses is a `policy_denied` error.
   */
  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (typeof command !== 'string' || command.trim() === '') throw new BotdeskError('bad_request', 'A command is required.', 400);
    if (opts.env && Object.keys(opts.env).length > 0) {
      throw new BotdeskError('bad_request', 'The Cloud PC shell tool cannot set environment variables.', 400);
    }
    const timeoutMs = clamp(Math.round(opts.timeoutMs ?? MAX_SHELL_TIMEOUT_MS), 1000, MAX_SHELL_TIMEOUT_MS);
    const args: Record<string, unknown> = { command, timeoutMs };
    if (opts.cwd) args['cwd'] = opts.cwd.replace(/\\/g, '/');
    await this.start();
    let result: ToolResult;
    try {
      result = await this.run(() => this.callTool('execute_shell_command', args, { timeoutMs: timeoutMs + 15_000 }));
    } catch (error) {
      if (error instanceof W365Error && error.kind === 'rejected') throw new BotdeskError('policy_denied', `The Cloud PC refused the command: ${error.message}`, 403);
      throw this.failure(error, 'The command');
    }
    const shell = parseShellResult(result);
    // A refused command comes back as a JSON result ("check success and exitCode"), not as an MCP error.
    if (!shell.success && /allow[- ]?list|white[- ]?list|dangerous pattern|blocked (pattern|command)|command (is )?(not allowed|blocked)|not permitted/i.test(`${shell.stderr}\n${shell.stdout}`)) {
      throw new BotdeskError('policy_denied', `The Cloud PC refused the command: ${(shell.stderr || shell.stdout).trim().slice(0, 200)}`, 403);
    }
    return { stdout: shell.stdout, stderr: shell.stderr, exitCode: shell.exitCode, timedOut: shell.timedOut };
  }

  private async python(code: string): Promise<string> {
    return pythonOutput('execute_python_code', await this.callTool('execute_python_code', { code }));
  }

  async readFile(path: string): Promise<Uint8Array> {
    const checked = assertFilePath(path);
    await this.start();
    try {
      return await this.run(async () => {
        const parts: Uint8Array[] = [];
        let offset = 0;
        let size = Number.POSITIVE_INFINITY;
        while (offset < size) {
          const chunk = parseReadChunk(checked, await this.python(readChunkScript(checked, offset, READ_CHUNK_BYTES)));
          size = chunk.size;
          if (size > this.maxFileBytes) throw new BotdeskError('limit_exceeded', `"${path}" is larger than the ${this.maxFileBytes} byte limit of this backend.`, 413);
          if (chunk.data.byteLength === 0) break;
          parts.push(chunk.data);
          offset += chunk.data.byteLength;
        }
        return new Uint8Array(Buffer.concat(parts));
      });
    } catch (error) {
      throw this.failure(error, 'Reading the file');
    }
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    const checked = assertFilePath(path);
    if (data.byteLength > this.maxFileBytes) throw new BotdeskError('limit_exceeded', `Files are limited to ${this.maxFileBytes} bytes on this backend.`, 413);
    await this.start();
    try {
      await this.run(async () => {
        for (let offset = 0; offset === 0 || offset < data.byteLength; offset += WRITE_CHUNK_BYTES) {
          parseWriteChunk(checked, await this.python(writeChunkScript(checked, data.subarray(offset, offset + WRITE_CHUNK_BYTES), offset === 0)));
        }
      });
    } catch (error) {
      throw this.failure(error, 'Writing the file');
    }
  }

  async listFiles(path: string): Promise<FileEntry[]> {
    const checked = assertFilePath(path);
    await this.start();
    try {
      return (await this.run(async () => parseList(checked, await this.python(listScript(checked))))).slice(0, MAX_LIST_ENTRIES);
    } catch (error) {
      throw this.failure(error, 'Listing the directory');
    }
  }
}
