/**
 * `RemoteComputer`: the `Computer` interface over the computer protocol (see `protocol.ts`).
 *
 * It talks to a computer-server through a `Transport` (a fetch-like function with base URL, authentication and retry/backoff)
 * that a provisioner supplies (WSL, ACA Sandbox, ACA session) or that the caller injects.
 *
 * Behavior that callers rely on (mirrors `LocalChromiumComputer`):
 *  - `act`, `semantic` and `fillSecret` never throw for per-action failures: they answer `{ ok: false, ... }`
 *    (including "the computer cannot be reached").
 *  - A screen controlled by the human refuses the agent, immediately and without a round trip.
 *  - Input events and controller changes of one screen are delivered in order, even when callers do not await them.
 *  - Frames arrive over SSE; when a proxy buffers or drops the stream the client polls screenshots instead.
 *  - A secret goes only to the configured server (never over plain http to a non-loopback host), is never retried,
 *    never follows redirects, and never appears in an error or an event.
 */
import { BotdeskError, Secret } from '@botdesk/shared';
import type {
  ActResult,
  BackendKind,
  Computer,
  ComputerAction,
  ComputerCapabilities,
  ComputerEvent,
  ComputerState,
  ComputerStatus,
  ErrorCode,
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
  SemanticAction,
  SemanticResult,
  SemanticSnapshot,
  TargetDescription,
  Unsubscribe,
} from '@botdesk/shared';
import type { ComputerProvisioner } from '../provisioners/types';
import { imageSize } from './image-size';
import { HEADERS, decodeFrameEvent, isErrorBody, screenPath, serverStatusSchema } from './protocol';
import type {
  DescribeBody,
  EventsPollBody,
  FilesBody,
  FillSecretBody,
  FrameEventData,
  NetworkPolicyBody,
  PageBody,
  ScreensBody,
  ServerStatus,
} from './protocol';
import { readSse } from './sse';
import type { Transport } from './transport';

export interface RemoteComputerOptions {
  id: string;
  backend: BackendKind;
  /** A ready transport (tests, a server that is already running). */
  transport?: Transport;
  /** Starts and stops the host and supplies the transport on `start()`. */
  provisioner?: ComputerProvisioner;
  /** Fallback polling interval for events. Default 1500 ms. */
  pollIntervalMs?: number;
  /** Use Server-Sent Events for frames and events when possible. Default true. */
  sse?: boolean;
  /** Wait this long for the first SSE message before falling back to polling. Default 6000 ms. */
  sseFirstEventTimeoutMs?: number;
  /** Capability overrides (for example a different `state` mode). */
  capabilities?: Partial<ComputerCapabilities>;
  /** Per-request timeout in ms. Default: the transport's. */
  requestTimeoutMs?: number;
}

const KNOWN_ERROR_CODES = new Set<string>([
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'limit_exceeded',
  'policy_denied',
  'domain_mismatch',
  'computer_unavailable',
  'model_error',
  'internal',
]);

const STATE_BY_BACKEND: Partial<Record<BackendKind, ComputerCapabilities['state']>> = {
  'local-linux-desktop': 'persistent',
  'aca-sandbox': 'suspendable',
  'aca-session': 'ephemeral',
};

const DEFAULT_CAPABILITIES: ComputerCapabilities = {
  pixel: true,
  semantic: true,
  shell: true,
  files: true,
  desktopApps: true,
  multiScreen: true,
  frameStreaming: 'push',
  takeover: 'forward-input',
  state: 'persistent',
  serverSideSecrets: false,
};

const HUMAN_CONTROL_ERROR = 'screen_controlled_by_human';
const SECRET_FAILURE = 'The secret could not be entered.';

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  // A dotted-quad in 127.0.0.0/8 only: a host NAME that merely starts with "127." (127.evil.example) is not loopback.
  return host === 'localhost' || host === '::1' || /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host);
}

/** A secret may only travel over TLS, or over a loopback socket (WSL localhost forwarding). */
export function isSecureForSecrets(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname));
  } catch {
    return false;
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof BotdeskError) return error.message;
  return error instanceof Error ? error.message.split('\n')[0] || 'The computer request failed.' : 'The computer request failed.';
}

export class RemoteComputer implements Computer {
  readonly id: string;
  readonly backend: BackendKind;
  readonly capabilities: ComputerCapabilities;

  private transport: Transport | undefined;
  private resourceMap: Record<string, string> = {};
  private readonly provisioner: ComputerProvisioner | undefined;
  private readonly options: RemoteComputerOptions;
  private state: ComputerState = 'stopped';
  private startPromise: Promise<void> | undefined;
  private lastStatus: ServerStatus | undefined;
  private sseBroken = false;

  private readonly listeners = new Set<(event: ComputerEvent) => void>();
  private eventPump: AbortController | undefined;
  private readonly controllers = new Map<string, ScreenController>();
  /** Per screen: the tail of the ordered queue of controller changes and input events. */
  private readonly control = new Map<string, Promise<void>>();
  private readonly framePumps = new Set<AbortController>();

  constructor(options: RemoteComputerOptions) {
    if (!options.transport && !options.provisioner) {
      throw new BotdeskError('bad_request', 'A RemoteComputer needs a transport or a provisioner.', 400);
    }
    this.options = options;
    this.id = options.id;
    this.backend = options.backend;
    this.transport = options.transport;
    this.provisioner = options.provisioner;
    this.capabilities = {
      ...DEFAULT_CAPABILITIES,
      state: STATE_BY_BACKEND[options.backend] ?? 'persistent',
      ...(options.capabilities ?? {}),
    };
    if (this.transport) this.state = 'running';
  }

  /** Backend resource handles of the current host (sandbox id, session id, WSL distro). Never secrets. */
  get resource(): Record<string, string> {
    return { ...this.resourceMap };
  }

  // -------------------------------------------------------------------------------------------------------------
  // HTTP plumbing
  // -------------------------------------------------------------------------------------------------------------

  private requireTransport(): Transport {
    if (!this.transport) throw new BotdeskError('computer_unavailable', 'The computer is not running. Call start() first.', 503);
    return this.transport;
  }

  private async request(
    path: string,
    init: { method?: string; json?: unknown; body?: Uint8Array; contentType?: string; timeoutMs?: number; retry?: 'auto' | 'never' | 'always'; signal?: AbortSignal; accept?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    let body: string | Uint8Array | undefined;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers['content-type'] = 'application/json';
    } else if (init.body !== undefined) {
      body = init.body;
      headers['content-type'] = init.contentType ?? 'application/octet-stream';
    }
    if (init.accept) headers.accept = init.accept;
    const timeoutMs = init.timeoutMs ?? this.options.requestTimeoutMs;
    return this.requireTransport().fetch(path, {
      method: init.method ?? 'GET',
      headers,
      ...(body === undefined ? {} : { body }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(init.retry ? { retry: init.retry } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }

  /** Turns a non-2xx answer into a `BotdeskError` carrying the server's code and message. */
  private async failure(response: Response): Promise<BotdeskError> {
    let message = `The computer answered HTTP ${response.status}.`;
    let code: string | undefined;
    try {
      const body: unknown = await response.json();
      if (isErrorBody(body)) {
        code = body.error.code;
        message = body.error.message;
      }
    } catch {
      /* not JSON (a proxy error page): keep the generic message */
    }
    const fallback: ErrorCode =
      response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : response.status === 404 ? 'not_found' : response.status === 429 ? 'rate_limited' : response.status >= 500 ? 'computer_unavailable' : 'bad_request';
    return new BotdeskError((code && KNOWN_ERROR_CODES.has(code) ? code : fallback) as ErrorCode, message, response.status);
  }

  private async json<T>(response: Response): Promise<T> {
    if (!response.ok) throw await this.failure(response);
    return (await response.json()) as T;
  }

  private async getJson<T>(path: string, init?: Parameters<RemoteComputer['request']>[1]): Promise<T> {
    return this.json<T>(await this.request(path, init));
  }

  // -------------------------------------------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------------------------------------------

  private setState(state: ComputerState, detail?: string): void {
    this.state = state;
    this.emit(detail === undefined ? { type: 'state', state } : { type: 'state', state, detail });
  }

  start(): Promise<void> {
    this.startPromise ??= this.doStart().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.setState('starting');
    try {
      if (this.provisioner) {
        const provisioned = await this.provisioner.start();
        this.transport = provisioned.transport;
        this.resourceMap = provisioned.resource;
      }
      await this.discover();
      await this.getJson('/v1/start', { method: 'POST', retry: 'always' });
    } catch (error) {
      this.setState('error', describeFailure(error));
      throw error instanceof BotdeskError ? error : new BotdeskError('computer_unavailable', describeFailure(error), 503);
    }
    this.setState('running');
    this.startEventPumpIfNeeded();
  }

  /** Reads `/v1/status` and adopts the server's capabilities (the hosting strategy decides `state`). */
  private async discover(): Promise<ServerStatus> {
    const raw = await this.getJson<unknown>('/v1/status');
    const parsed = serverStatusSchema.safeParse(raw);
    if (!parsed.success) throw new BotdeskError('computer_unavailable', 'The computer answered /v1/status in an unknown format.', 503);
    const status = parsed.data as unknown as ServerStatus;
    this.lastStatus = status;
    Object.assign(this.capabilities, status.capabilities, {
      state: this.options.capabilities?.state ?? STATE_BY_BACKEND[this.backend] ?? status.capabilities.state,
      ...(this.options.capabilities ?? {}),
    });
    if (this.sseBroken) this.capabilities.frameStreaming = 'poll';
    return status;
  }

  async stop(opts?: { suspend?: boolean }): Promise<void> {
    this.stopPumps();
    if (this.transport && !opts?.suspend) {
      // Let the browser flush its profile before the host goes away; a dead host is not an error here.
      await this.request('/v1/stop', { method: 'POST', timeoutMs: 20_000, retry: 'never' }).catch(() => undefined);
    }
    try {
      if (this.provisioner) await this.provisioner.stop(opts);
    } finally {
      this.transport = this.options.transport && !this.provisioner ? this.transport : undefined;
      this.controllers.clear();
      this.control.clear();
      this.setState(opts?.suspend ? 'suspended' : 'stopped');
    }
  }

  /** Brings a suspended computer back (sandboxes). Falls back to `start()` for hosts without resume. */
  async resume(): Promise<void> {
    if (!this.provisioner?.resume) return this.start();
    this.setState('starting');
    try {
      const provisioned = await this.provisioner.resume();
      this.transport = provisioned.transport;
      this.resourceMap = provisioned.resource;
      await this.discover();
    } catch (error) {
      this.setState('error', describeFailure(error));
      throw error instanceof BotdeskError ? error : new BotdeskError('computer_unavailable', describeFailure(error), 503);
    }
    this.setState('running');
    this.startEventPumpIfNeeded();
  }

  /** Recreates the computer from its base image (the host's disk is dropped). Needs `confirm: true`. */
  async reset(opts: { confirm: boolean }): Promise<void> {
    if (!this.provisioner?.reset) throw new BotdeskError('bad_request', 'This computer cannot be reset.', 400);
    this.stopPumps();
    this.controllers.clear();
    this.control.clear();
    this.setState('starting');
    try {
      const provisioned = await this.provisioner.reset(opts);
      this.transport = provisioned.transport;
      this.resourceMap = provisioned.resource;
      await this.discover();
    } catch (error) {
      this.setState('error', describeFailure(error));
      throw error;
    }
    this.setState('running');
    this.startEventPumpIfNeeded();
  }

  async status(): Promise<ComputerStatus> {
    if (!this.transport) {
      const hosted = await this.provisioner?.status?.().catch(() => undefined);
      return { state: hosted?.state ?? this.state, backend: this.backend, screens: 0, ...(hosted?.detail ? { detail: hosted.detail } : {}) };
    }
    try {
      const status = await this.discover();
      const result: ComputerStatus = { state: status.state, backend: this.backend, screens: status.screens };
      if (status.startedAt) result.startedAt = status.startedAt;
      if (status.detail) result.detail = status.detail;
      if (status.diskUsedPct !== undefined) result.diskUsedPct = status.diskUsedPct;
      return result;
    } catch (error) {
      return { state: 'error', backend: this.backend, screens: 0, detail: describeFailure(error) };
    }
  }

  /** The server's last `/v1/status` answer (screens, desktop availability, versions). */
  get serverStatus(): ServerStatus | undefined {
    return this.lastStatus;
  }

  // -------------------------------------------------------------------------------------------------------------
  // events
  // -------------------------------------------------------------------------------------------------------------

  on(listener: (event: ComputerEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    this.startEventPumpIfNeeded();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.eventPump?.abort();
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

  private startEventPumpIfNeeded(): void {
    if (this.eventPump && !this.eventPump.signal.aborted) return;
    if (!this.transport || this.listeners.size === 0) return;
    const controller = new AbortController();
    this.eventPump = controller;
    void this.runEventPump(controller).catch(() => undefined);
  }

  private async runEventPump(controller: AbortController): Promise<void> {
    const { signal } = controller;
    const pollMs = this.options.pollIntervalMs ?? 1500;
    let since: number | undefined;
    let sse = this.options.sse !== false && !this.sseBroken;
    let failures = 0;
    const forward = (seq: number, event: ComputerEvent): void => {
      since = seq;
      if (event.type === 'screen-closed') {
        this.controllers.delete(event.screenId);
        this.control.delete(event.screenId);
      }
      this.emit(event);
    };
    while (!signal.aborted && this.listeners.size > 0 && this.transport) {
      try {
        const transport = this.transport;
        if (sse) {
          const idle = new AbortController();
          const onAbort = (): void => idle.abort();
          signal.addEventListener('abort', onAbort, { once: true });
          let watchdog: ReturnType<typeof setTimeout> | undefined;
          const touch = (): void => {
            if (watchdog) clearTimeout(watchdog);
            watchdog = setTimeout(() => idle.abort(), 45_000);
            watchdog.unref?.();
          };
          try {
            touch();
            const response = await transport.fetch(`/v1/events${since === undefined ? '' : `?since=${since}`}`, {
              headers: { accept: 'text/event-stream' },
              stream: true,
              signal: idle.signal,
            });
            const type = response.headers.get('content-type') ?? '';
            if (!response.ok || !response.body || !type.includes('text/event-stream')) {
              sse = false;
              await response.body?.cancel().catch(() => undefined);
              continue;
            }
            for await (const message of readSse(response.body, { signal: idle.signal, onActivity: touch })) {
              if (message.event === 'hello') {
                const hello = JSON.parse(message.data) as { seq?: number };
                // A server that restarted counts from zero again.
                if (typeof hello.seq === 'number' && (since === undefined || hello.seq < since)) since = hello.seq;
              } else if (message.event === 'computer') {
                forward(Number(message.id ?? 0), JSON.parse(message.data) as ComputerEvent);
              }
            }
          } finally {
            if (watchdog) clearTimeout(watchdog);
            signal.removeEventListener('abort', onAbort);
          }
          failures = 0;
          await sleep(250, signal);
        } else {
          const body = await this.getJson<EventsPollBody>(`/v1/events?${since === undefined ? '' : `since=${since}&`}waitMs=${Math.min(20_000, Math.max(0, pollMs * 10))}`, { signal, timeoutMs: 40_000 });
          for (const envelope of body.events) forward(envelope.seq, envelope.event);
          since = body.next;
          failures = 0;
          await sleep(pollMs, signal);
        }
      } catch (error) {
        if (signal.aborted) return;
        failures += 1;
        void error;
        await sleep(Math.min(30_000, 500 * 2 ** Math.min(failures, 6)), signal);
      }
    }
  }

  private stopPumps(): void {
    this.eventPump?.abort();
    this.eventPump = undefined;
    for (const pump of [...this.framePumps]) pump.abort();
    this.framePumps.clear();
  }

  // -------------------------------------------------------------------------------------------------------------
  // screens
  // -------------------------------------------------------------------------------------------------------------

  async openScreen(opts: OpenScreenOptions = {}): Promise<ScreenInfo> {
    if (!this.transport) await this.start();
    const info = await this.getJson<ScreenInfo>('/v1/screens', { method: 'POST', json: opts, timeoutMs: 60_000, retry: 'never' });
    this.controllers.set(info.id, info.controller);
    return info;
  }

  async closeScreen(screenId: string): Promise<void> {
    const response = await this.request(screenPath(screenId), { method: 'DELETE' });
    this.controllers.delete(screenId);
    this.control.delete(screenId);
    if (!response.ok && response.status !== 404) throw await this.failure(response);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    const body = await this.getJson<ScreensBody>('/v1/screens');
    for (const screen of body.screens) if (!this.controllers.has(screen.id)) this.controllers.set(screen.id, screen.controller);
    return body.screens;
  }

  pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    return this.getJson<PageBody>(screenPath(screenId, '/page'));
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixel mode
  // -------------------------------------------------------------------------------------------------------------

  async screenshot(screenId: string, opts: ScreenshotOptions = {}): Promise<Frame> {
    const query = new URLSearchParams();
    if (opts.format) query.set('format', opts.format);
    if (opts.quality !== undefined) query.set('quality', String(opts.quality));
    const response = await this.request(`${screenPath(screenId, '/screenshot')}${query.size > 0 ? `?${query}` : ''}`);
    if (!response.ok) throw await this.failure(response);
    return this.frameFrom(screenId, response, new Uint8Array(await response.arrayBuffer()));
  }

  private frameFrom(screenId: string, response: Response, data: Uint8Array): Frame {
    const mime = (response.headers.get('content-type') ?? '').includes('png') ? 'image/png' : 'image/jpeg';
    const size = imageSize(data);
    return {
      screenId,
      mime,
      data,
      width: Number(response.headers.get(HEADERS.width)) || size?.width || 0,
      height: Number(response.headers.get(HEADERS.height)) || size?.height || 0,
      ts: Number(response.headers.get(HEADERS.timestamp)) || Date.now(),
      seq: Number(response.headers.get(HEADERS.seq)) || 0,
    };
  }

  /** Waits for controller changes and inputs that were sent before, so order is preserved. */
  private async settled(screenId: string): Promise<void> {
    await this.control.get(screenId);
  }

  private enqueueControl(screenId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.control.get(screenId) ?? Promise.resolve();
    const next = previous.then(task, task).then(
      () => undefined,
      () => undefined,
    );
    this.control.set(screenId, next);
    return next;
  }

  async act(screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    if (this.controllers.get(screenId) === 'human') return { ok: false, failedIndex: 0, error: HUMAN_CONTROL_ERROR };
    await this.settled(screenId);
    try {
      const response = await this.request(screenPath(screenId, '/act'), { method: 'POST', json: { actions }, timeoutMs: 120_000, retry: 'never' });
      if (response.ok) return (await response.json()) as ActResult;
      const failure = await this.failure(response);
      return { ok: false, ...(actions.length > 0 ? { failedIndex: 0 } : {}), error: failure.code === 'not_found' ? 'screen_not_found' : failure.message };
    } catch (error) {
      return { ok: false, ...(actions.length > 0 ? { failedIndex: 0 } : {}), error: describeFailure(error) };
    }
  }

  async describeAt(screenId: string, x: number, y: number): Promise<TargetDescription | null> {
    const response = await this.request(`${screenPath(screenId, '/describe')}?x=${encodeURIComponent(String(x))}&y=${encodeURIComponent(String(y))}`).catch(() => undefined);
    if (!response) return null;
    if (response.status === 404) throw await this.failure(response);
    if (!response.ok) return null;
    return (await response.json() as DescribeBody).target;
  }

  // -------------------------------------------------------------------------------------------------------------
  // semantic mode
  // -------------------------------------------------------------------------------------------------------------

  snapshot(screenId: string, opts: { depth?: number; maxChars?: number } = {}): Promise<SemanticSnapshot> {
    const query = new URLSearchParams();
    if (opts.depth !== undefined) query.set('depth', String(opts.depth));
    if (opts.maxChars !== undefined) query.set('maxChars', String(opts.maxChars));
    return this.getJson<SemanticSnapshot>(`${screenPath(screenId, '/snapshot')}${query.size > 0 ? `?${query}` : ''}`, { timeoutMs: 60_000 });
  }

  async semantic(screenId: string, action: SemanticAction): Promise<SemanticResult> {
    if (this.controllers.get(screenId) === 'human') return { ok: false, error: HUMAN_CONTROL_ERROR };
    await this.settled(screenId);
    try {
      const response = await this.request(screenPath(screenId, '/semantic'), { method: 'POST', json: { action }, timeoutMs: 120_000, retry: 'never' });
      if (response.ok) return (await response.json()) as SemanticResult;
      const failure = await this.failure(response);
      return { ok: false, error: failure.code === 'not_found' ? 'screen_not_found' : failure.message };
    } catch (error) {
      return { ok: false, error: describeFailure(error) };
    }
  }

  extract(screenId: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
    return this.getJson<ExtractResult>(screenPath(screenId, '/extract'), { method: 'POST', json: opts, timeoutMs: 60_000, retry: 'never' });
  }

  // -------------------------------------------------------------------------------------------------------------
  // secrets
  // -------------------------------------------------------------------------------------------------------------

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    if (this.controllers.get(screenId) === 'human') return { ok: false, reason: 'unsupported', message: HUMAN_CONTROL_ERROR };
    const transport = this.transport;
    if (!transport) return { ok: false, reason: 'unsupported', message: 'The computer is not running.' };
    if (!isSecureForSecrets(transport.baseUrl)) {
      return { ok: false, reason: 'unsupported', message: 'Secrets are only sent over https or a loopback connection.' };
    }
    await this.settled(screenId);
    try {
      const value = (req.value as unknown) instanceof Secret ? req.value.reveal() : typeof req.value === 'string' ? (req.value as string) : '';
      if (value === '') return { ok: false, reason: 'unsupported', message: SECRET_FAILURE };
      const body: FillSecretBody = {
        value,
        kind: req.kind,
        allowedDomains: req.allowedDomains,
        ...(req.ref !== undefined ? { ref: req.ref } : {}),
        ...(req.clearFirst !== undefined ? { clearFirst: req.clearFirst } : {}),
        ...(req.submit !== undefined ? { submit: req.submit } : {}),
        ...(req.secretName !== undefined ? { secretName: req.secretName } : {}),
      };
      const response = await this.request(screenPath(screenId, '/fill-secret'), { method: 'POST', json: body, timeoutMs: 60_000, retry: 'never' });
      if (response.ok) return (await response.json()) as SecretFillResult;
      const failure = await this.failure(response);
      // The server's message cannot contain the value; the client still keeps failures generic.
      return { ok: false, reason: failure.code === 'not_found' ? 'target_not_found' : 'unsupported', message: failure.code === 'not_found' ? 'screen_not_found' : SECRET_FAILURE };
    } catch {
      return { ok: false, reason: 'unsupported', message: SECRET_FAILURE };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // live view + take-over
  // -------------------------------------------------------------------------------------------------------------

  subscribeFrames(screenId: string, onFrame: (frame: Frame) => void, opts: { fps?: number; quality?: number } = {}): Unsubscribe {
    const controller = new AbortController();
    this.framePumps.add(controller);
    void this.runFramePump(screenId, onFrame, opts, controller.signal)
      .catch(() => undefined)
      .finally(() => this.framePumps.delete(controller));
    return () => controller.abort();
  }

  private async runFramePump(screenId: string, onFrame: (frame: Frame) => void, opts: { fps?: number; quality?: number }, signal: AbortSignal): Promise<void> {
    const fps = Math.min(30, Math.max(1, Math.round(opts.fps ?? 5)));
    const quality = Math.min(100, Math.max(1, Math.round(opts.quality ?? 60)));
    let failures = 0;
    let polling = this.options.sse === false || this.sseBroken;
    const deliver = (frame: Frame): void => {
      try {
        onFrame(frame);
      } catch {
        /* a faulty viewer must not break streaming */
      }
    };
    while (!signal.aborted) {
      try {
        if (!polling) {
          const outcome = await this.streamFrames(screenId, fps, quality, signal, deliver);
          if (outcome === 'ended' || signal.aborted) return;
          if (outcome === 'unsupported') {
            this.sseBroken = true;
            this.capabilities.frameStreaming = 'poll';
            polling = true;
            continue;
          }
          failures = 0;
          await sleep(300, signal);
        } else {
          const started = Date.now();
          const response = await this.request(`${screenPath(screenId, '/screenshot')}?format=jpeg&quality=${quality}`, { signal });
          if (response.status === 404) return;
          if (!response.ok) throw await this.failure(response);
          deliver(this.frameFrom(screenId, response, new Uint8Array(await response.arrayBuffer())));
          failures = 0;
          await sleep(Math.max(0, 1000 / fps - (Date.now() - started)), signal);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof BotdeskError && error.code === 'not_found') return;
        failures += 1;
        await sleep(Math.min(15_000, 400 * 2 ** Math.min(failures, 6)), signal);
      }
    }
  }

  /** One SSE connection. `ended`: the screen closed; `closed`: reconnect; `unsupported`: SSE does not work through this path. */
  private async streamFrames(screenId: string, fps: number, quality: number, signal: AbortSignal, deliver: (frame: Frame) => void): Promise<'ended' | 'closed' | 'unsupported'> {
    const transport = this.requireTransport();
    const link = new AbortController();
    const onAbort = (): void => link.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let firstEvent = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const arm = (ms: number): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        link.abort();
      }, ms);
      timer.unref?.();
    };
    try {
      arm(this.options.sseFirstEventTimeoutMs ?? 6000);
      const response = await transport.fetch(`${screenPath(screenId, '/frames')}?fps=${fps}&quality=${quality}`, {
        headers: { accept: 'text/event-stream' },
        stream: true,
        signal: link.signal,
      });
      if (response.status === 404) return 'ended';
      const type = response.headers.get('content-type') ?? '';
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) throw await this.failure(response);
        return type.includes('text/event-stream') ? 'closed' : 'unsupported';
      }
      if (!type.includes('text/event-stream')) {
        await response.body.cancel().catch(() => undefined);
        return 'unsupported';
      }
      for await (const message of readSse(response.body, { signal: link.signal, onActivity: () => arm(45_000) })) {
        firstEvent = true;
        arm(45_000);
        if (message.event === 'frame') deliver(decodeFrameEvent(screenId, JSON.parse(message.data) as FrameEventData));
        else if (message.event === 'ended') return 'ended';
      }
      return 'closed';
    } catch (error) {
      if (signal.aborted) return 'closed';
      // No message at all within the deadline: a proxy is buffering the stream.
      if (timedOut && !firstEvent) return 'unsupported';
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      link.abort();
    }
  }

  handleInput(screenId: string, event: HumanInputEvent): Promise<void> {
    return this.enqueueControl(screenId, async () => {
      try {
        await this.request(screenPath(screenId, '/input'), { method: 'POST', json: event, timeoutMs: 15_000, retry: 'never' });
      } catch {
        /* input to a computer that is busy or gone is dropped */
      }
    });
  }

  setController(screenId: string, controller: ScreenController): void {
    if (controller !== 'agent' && controller !== 'human' && controller !== 'idle') {
      throw new BotdeskError('bad_request', `Unknown controller "${String(controller)}".`, 400);
    }
    this.controllers.set(screenId, controller);
    void this.enqueueControl(screenId, async () => {
      try {
        await this.request(screenPath(screenId, '/controller'), { method: 'POST', json: { controller }, timeoutMs: 15_000 });
      } catch {
        /* the next act() reaches the server, which is the authority */
      }
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // shell + files
  // -------------------------------------------------------------------------------------------------------------

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    return this.getJson<ExecResult>('/v1/exec', {
      method: 'POST',
      json: { command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) },
      timeoutMs: (opts.timeoutMs ?? 30_000) + 20_000,
      retry: 'never',
    });
  }

  async readFile(path: string): Promise<Uint8Array> {
    const response = await this.request(`/v1/files?path=${encodeURIComponent(path)}`);
    if (!response.ok) throw await this.failure(response);
    return new Uint8Array(await response.arrayBuffer());
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    const response = await this.request(`/v1/files?path=${encodeURIComponent(path)}`, { method: 'PUT', body: data, timeoutMs: 120_000 });
    if (!response.ok) throw await this.failure(response);
  }

  async listFiles(path: string): Promise<FileEntry[]> {
    return (await this.getJson<FilesBody>(`/v1/files/list?path=${encodeURIComponent(path)}`)).entries;
  }

  // -------------------------------------------------------------------------------------------------------------
  // durability + policy
  // -------------------------------------------------------------------------------------------------------------

  async exportState(): Promise<Uint8Array> {
    const response = await this.request('/v1/state/export', { method: 'POST', timeoutMs: 10 * 60_000, retry: 'never' });
    if (!response.ok) throw await this.failure(response);
    return new Uint8Array(await response.arrayBuffer());
  }

  async importState(data: Uint8Array): Promise<void> {
    const response = await this.request('/v1/state/import?mode=replace', { method: 'POST', body: data, contentType: 'application/gzip', timeoutMs: 10 * 60_000, retry: 'never' });
    if (!response.ok) throw await this.failure(response);
  }

  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    await this.getJson<NetworkPolicyBody>('/v1/network-policy', { method: 'PUT', json: policy });
    // Hosted computers also enforce the policy at their network layer (sandbox egress rules).
    await this.provisioner?.setNetworkPolicy?.(policy);
  }
}
