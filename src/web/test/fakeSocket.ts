import type { WebSocketCtor, WebSocketLike } from '../src/api/socket';

/** A scriptable WebSocket: tests call `serverOpen/serverMessage/serverClose` to play the hub. */
export class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  binaryType = 'blob';
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  sent: (string | ArrayBuffer | ArrayBufferView)[] = [];
  closeArgs: [number | undefined, string | undefined] | null = null;

  constructor(readonly url: string) {}

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeArgs = [code, reason];
  }

  serverOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  serverMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  serverClose(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }

  /** Sent frames that were JSON strings, parsed. */
  get sentJson(): unknown[] {
    return this.sent.filter((s): s is string => typeof s === 'string').map((s) => JSON.parse(s) as unknown);
  }
}

export function fakeWebSocketImpl(): { Impl: WebSocketCtor; sockets: FakeWebSocket[]; last: () => FakeWebSocket } {
  const sockets: FakeWebSocket[] = [];
  class Impl extends FakeWebSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  return {
    Impl,
    sockets,
    last: () => {
      const socket = sockets[sockets.length - 1];
      if (!socket) throw new Error('No socket has been created yet');
      return socket;
    },
  };
}
