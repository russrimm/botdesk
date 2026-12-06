import type { ClientEvent, ServerEvent } from '@botdesk/shared';
import {
  createReconnectingSocket,
  wsUrl,
  type BackoffOptions,
  type SocketStatus,
  type WebSocketCtor,
} from './socket';

export interface RealtimeOptions {
  url?: string;
  WebSocketImpl?: WebSocketCtor;
  onEvent: (event: ServerEvent) => void;
  onStatus?: (status: SocketStatus) => void;
  /** Fires on every successful connect; `reconnect` is true after a drop, so callers can resync. */
  onOpen?: (info: { reconnect: boolean }) => void;
  heartbeatMs?: number;
  backoff?: BackoffOptions;
}

export interface Realtime {
  start(): void;
  stop(): void;
  readonly status: SocketStatus;
}

const PING: ClientEvent = { type: 'ping' };

export function parseServerEvent(raw: string): ServerEvent | null {
  try {
    const value = JSON.parse(raw) as { type?: unknown };
    return value && typeof value === 'object' && typeof value.type === 'string' ? (value as ServerEvent) : null;
  } catch {
    return null;
  }
}

/** Reconnecting `/ws` client that dispatches `ServerEvent`s and sends `{type:'ping'}` heartbeats. */
export function createRealtime(options: RealtimeOptions): Realtime {
  const socket = createReconnectingSocket({
    url: () => options.url ?? wsUrl('/ws'),
    WebSocketImpl: options.WebSocketImpl,
    heartbeatMs: options.heartbeatMs ?? 25_000,
    heartbeatMessage: JSON.stringify(PING),
    backoff: options.backoff,
    onStatus: options.onStatus,
    onOpen: options.onOpen,
    onMessage: (data) => {
      if (typeof data !== 'string') return;
      const event = parseServerEvent(data);
      if (event) options.onEvent(event);
    },
  });
  return {
    start: () => socket.connect(),
    stop: () => socket.close(),
    get status() {
      return socket.status;
    },
  };
}
