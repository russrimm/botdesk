import { cleanup, render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, vi } from 'vitest';
import type { Endpoint, ScreenSocketClientMessage, ServerEvent } from '@botdesk/shared';
import { ApiError, type ApiFn } from '../src/api/client';
import type { Realtime, RealtimeOptions } from '../src/api/realtime';
import type { ScreenSocket, ScreenSocketFactory, ScreenSocketHandlers, ScreenSocketOptions } from '../src/api/screenSocket';
import { ServicesProvider, createServices, type Services } from '../src/store/context';
import type { AppState } from '../src/store/state';
import { createStore, type Store } from '../src/store/store';
import { ToastProvider } from '../src/ui/feedback';
import { stateWith } from './state';

export { byId, stateWith } from './state';

afterEach(() => {
  cleanup();
  globalThis.localStorage?.clear();
  if (globalThis.location) globalThis.location.hash = '';
  document.body.style.overflow = '';
});

// -- fake api -----------------------------------------------------------------------------

export interface RecordedCall {
  endpoint: string;
  params?: Record<string, string | number>;
  query?: Record<string, string | undefined>;
  body?: unknown;
}

type Handler = (call: RecordedCall) => unknown;

export type FakeHandlers = Partial<Record<Endpoint, unknown>>;

/** `handlers[endpoint]` is either the response itself or a function of the call. Unknown endpoints reject with 404. */
export function fakeApi(handlers: FakeHandlers = {}): { api: ApiFn; calls: RecordedCall[]; callsTo: (endpoint: Endpoint) => RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const api = (async (endpoint: string, opts?: { params?: Record<string, string | number>; query?: Record<string, string | undefined>; body?: unknown }) => {
    const call: RecordedCall = { endpoint, params: opts?.params, query: opts?.query, body: opts?.body };
    calls.push(call);
    if (!(endpoint in handlers)) throw new ApiError(404, 'not_found', `No fake handler for ${endpoint}`);
    const handler = handlers[endpoint as Endpoint];
    const result = typeof handler === 'function' ? (handler as Handler)(call) : handler;
    return result instanceof Promise ? result : result;
  }) as unknown as ApiFn;
  return { api, calls, callsTo: (endpoint) => calls.filter((c) => c.endpoint === endpoint) };
}

// -- fake sockets -------------------------------------------------------------------------

export interface FakeScreenSocket extends ScreenSocket {
  screenId: string;
  handlers: ScreenSocketHandlers;
  options?: ScreenSocketOptions;
  sent: ScreenSocketClientMessage[];
  modes: ('watch' | 'control')[];
  closed: boolean;
}

export function fakeScreenSockets(): { factory: ScreenSocketFactory; sockets: FakeScreenSocket[] } {
  const sockets: FakeScreenSocket[] = [];
  const factory: ScreenSocketFactory = (screenId, handlers, options) => {
    const socket: FakeScreenSocket = {
      screenId,
      handlers,
      options,
      sent: [],
      modes: [],
      closed: false,
      send(message) {
        socket.sent.push(message);
        return true;
      },
      setMode(mode) {
        socket.modes.push(mode);
      },
      close() {
        socket.closed = true;
      },
    };
    sockets.push(socket);
    return socket;
  };
  return { factory, sockets };
}

export function fakeRealtime(): { createRealtime: (options: RealtimeOptions) => Realtime; emit: (event: ServerEvent) => void; instances: Realtime[] } {
  let options: RealtimeOptions | null = null;
  const instances: Realtime[] = [];
  return {
    createRealtime: (opts) => {
      options = opts;
      const rt: Realtime = { start: vi.fn(), stop: vi.fn(), status: 'closed' };
      instances.push(rt);
      return rt;
    },
    emit: (event) => options?.onEvent(event),
    instances,
  };
}

// -- rendering ----------------------------------------------------------------------------

export interface AppRender extends RenderResult {
  services: Services;
  store: Store<AppState>;
  calls: RecordedCall[];
  callsTo: (endpoint: Endpoint) => RecordedCall[];
  screenSockets: FakeScreenSocket[];
}

/** Render under the app providers with a fake api, fake sockets and a seeded store. */
export function renderApp(
  ui: ReactElement,
  options: { state?: Partial<AppState>; handlers?: FakeHandlers; api?: ApiFn } = {},
): AppRender {
  const { api, calls, callsTo } = fakeApi(options.handlers);
  const screens = fakeScreenSockets();
  const store = createStore(stateWith(options.state));
  const services = createServices({ store, api: options.api ?? api, createScreenSocket: screens.factory, createRealtime: fakeRealtime().createRealtime });
  const result = render(
    <ServicesProvider services={services}>
      <ToastProvider>{ui}</ToastProvider>
    </ServicesProvider>,
  );
  return { ...result, services, store, calls, callsTo, screenSockets: screens.sockets };
}

/** jsdom has no matchMedia: install one driven by a mutable viewport width. */
export function installMatchMedia(initialWidth: number): { setWidth: (width: number) => void } {
  let width = initialWidth;
  const subscribers = new Set<{ query: string; callback: (event: MediaQueryListEvent) => void }>();
  const evaluate = (query: string): boolean => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    if (max) return width <= Number(max[1]);
    if (min) return width >= Number(min[1]);
    return false;
  };
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      get matches() {
        return evaluate(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, callback: (event: MediaQueryListEvent) => void) => subscribers.add({ query, callback }),
      removeEventListener: (_type: string, callback: (event: MediaQueryListEvent) => void) => {
        for (const s of subscribers) if (s.callback === callback) subscribers.delete(s);
      },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
  return {
    setWidth(next) {
      width = next;
      for (const s of Array.from(subscribers)) s.callback({ matches: evaluate(s.query), media: s.query } as MediaQueryListEvent);
    },
  };
}

export function removeMatchMedia(): void {
  Reflect.deleteProperty(window, 'matchMedia');
}
