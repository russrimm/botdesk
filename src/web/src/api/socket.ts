export type SocketStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** The slice of the WebSocket API this app uses (lets tests inject a fake). */
export interface WebSocketLike {
  readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  factor?: number;
  /** 0..1 fraction of random spread applied to each delay. */
  jitter?: number;
}

export interface ReconnectingSocketOptions {
  url: string | (() => string);
  WebSocketImpl?: WebSocketCtor;
  binaryType?: 'arraybuffer' | 'blob';
  onOpen?: (info: { reconnect: boolean }) => void;
  onMessage: (data: string | ArrayBuffer) => void;
  onStatus?: (status: SocketStatus) => void;
  /** Interval for `heartbeatMessage`; 0 disables. */
  heartbeatMs?: number;
  heartbeatMessage?: string;
  backoff?: BackoffOptions;
  random?: () => number;
}

export interface ReconnectingSocket {
  connect(): void;
  send(data: string | ArrayBuffer): boolean;
  /** Stop for good (no reconnect). */
  close(): void;
  readonly status: SocketStatus;
}

const OPEN = 1;

/** Delay before reconnect attempt number `attempt` (0-based). Exported for tests. */
export function backoffDelay(attempt: number, opts: BackoffOptions = {}, random: () => number = Math.random): number {
  const { baseMs = 500, maxMs = 15_000, factor = 2, jitter = 0.25 } = opts;
  const raw = Math.min(maxMs, baseMs * Math.pow(factor, attempt));
  return Math.round(raw * (1 - jitter + random() * jitter * 2));
}

export function createReconnectingSocket(options: ReconnectingSocketOptions): ReconnectingSocket {
  let socket: WebSocketLike | null = null;
  let status: SocketStatus = 'closed';
  let attempt = 0;
  let everOpened = false;
  let stopped = true;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;

  const setStatus = (next: SocketStatus): void => {
    if (status === next) return;
    status = next;
    options.onStatus?.(next);
  };

  const clearTimers = (): void => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    if (pingTimer !== undefined) clearInterval(pingTimer);
    retryTimer = undefined;
    pingTimer = undefined;
  };

  const scheduleRetry = (): void => {
    if (stopped) return;
    setStatus('reconnecting');
    const delay = backoffDelay(attempt, options.backoff, options.random);
    attempt += 1;
    retryTimer = setTimeout(open, delay);
  };

  function open(): void {
    if (stopped) return;
    const Impl = options.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketCtor);
    const url = typeof options.url === 'function' ? options.url() : options.url;
    setStatus(everOpened ? 'reconnecting' : 'connecting');
    let ws: WebSocketLike;
    try {
      ws = new Impl(url);
    } catch {
      scheduleRetry();
      return;
    }
    socket = ws;
    if (options.binaryType) ws.binaryType = options.binaryType;
    ws.onopen = () => {
      if (socket !== ws) return;
      const reconnect = everOpened;
      everOpened = true;
      attempt = 0;
      setStatus('open');
      if (options.heartbeatMs && options.heartbeatMessage) {
        pingTimer = setInterval(() => {
          if (ws.readyState === OPEN) ws.send(options.heartbeatMessage as string);
        }, options.heartbeatMs);
      }
      options.onOpen?.({ reconnect });
    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      const data = event.data;
      if (typeof data === 'string' || data instanceof ArrayBuffer) options.onMessage(data);
      else if (ArrayBuffer.isView(data)) {
        const view = data as ArrayBufferView;
        options.onMessage(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer);
      }
    };
    ws.onerror = () => {
      /* the close event that follows drives the retry */
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      if (pingTimer !== undefined) clearInterval(pingTimer);
      pingTimer = undefined;
      if (stopped) setStatus('closed');
      else scheduleRetry();
    };
  }

  return {
    connect() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      open();
    },
    send(data) {
      if (socket && socket.readyState === OPEN) {
        socket.send(data);
        return true;
      }
      return false;
    },
    close() {
      stopped = true;
      clearTimers();
      const ws = socket;
      socket = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try {
          ws.close(1000, 'client closing');
        } catch {
          /* already closed */
        }
      }
      setStatus('closed');
    },
    get status() {
      return status;
    },
  };
}

/** `ws(s)://<current host>/<path>`. */
export function wsUrl(path: string, loc: Pick<Location, 'protocol' | 'host'> = globalThis.location): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${path}`;
}
