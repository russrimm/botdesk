import type { ScreenController, ScreenSocketClientMessage, ScreenSocketServerMessage } from '@botdesk/shared';
import { createReconnectingSocket, wsUrl, type SocketStatus, type WebSocketCtor } from './socket';

export type ScreenMeta = Extract<ScreenSocketServerMessage, { type: 'meta' }>;

export interface ScreenSocketHandlers {
  onMeta?: (meta: ScreenMeta) => void;
  onControl?: (controller: ScreenController) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
  /** Raw image bytes (JPEG or PNG). */
  onFrame?: (data: ArrayBuffer) => void;
  onStatus?: (status: SocketStatus) => void;
}

export interface ScreenSocket {
  send(message: ScreenSocketClientMessage): boolean;
  /** Switch between watching and controlling (re-sends `hello`). */
  setMode(mode: 'watch' | 'control'): void;
  close(): void;
}

export interface ScreenSocketOptions {
  mode?: 'watch' | 'control';
  fps?: number;
  quality?: number;
  WebSocketImpl?: WebSocketCtor;
}

export type ScreenSocketFactory = (
  screenId: string,
  handlers: ScreenSocketHandlers,
  options?: ScreenSocketOptions,
) => ScreenSocket;

/** Live view + take-over socket for one screen: JSON control messages plus binary image frames. */
export const createScreenSocket: ScreenSocketFactory = (screenId, handlers, options = {}) => {
  let mode: 'watch' | 'control' = options.mode ?? 'watch';
  let ended = false;
  const hello = (): ScreenSocketClientMessage => ({
    type: 'hello',
    mode,
    fps: options.fps ?? 12,
    quality: options.quality ?? 70,
  });
  const socket = createReconnectingSocket({
    url: () => wsUrl(`/ws/screens/${encodeURIComponent(screenId)}`),
    WebSocketImpl: options.WebSocketImpl,
    binaryType: 'arraybuffer',
    backoff: { baseMs: 400, maxMs: 8_000 },
    onStatus: handlers.onStatus,
    onOpen: () => {
      socket.send(JSON.stringify(hello()));
    },
    onMessage: (data) => {
      if (typeof data !== 'string') {
        handlers.onFrame?.(data);
        return;
      }
      let message: ScreenSocketServerMessage;
      try {
        message = JSON.parse(data) as ScreenSocketServerMessage;
      } catch {
        return;
      }
      switch (message.type) {
        case 'meta':
          handlers.onMeta?.(message);
          break;
        case 'control':
          handlers.onControl?.(message.controller);
          break;
        case 'ended':
          ended = true;
          handlers.onEnded?.();
          socket.close();
          break;
        case 'error':
          handlers.onError?.(message.message);
          break;
      }
    },
  });
  socket.connect();
  return {
    send: (message) => !ended && socket.send(JSON.stringify(message)),
    setMode(next) {
      if (next === mode) return;
      mode = next;
      socket.send(JSON.stringify(hello()));
    },
    close: () => socket.close(),
  };
};
