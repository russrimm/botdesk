import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createApi, friendlyError, type ApiFn } from '../api/client';
import { createRealtime, type Realtime, type RealtimeOptions } from '../api/realtime';
import { createScreenSocket, type ScreenSocketFactory } from '../api/screenSocket';
import { readStorage } from '../lib/storage';
import { createActions, type Actions } from './actions';
import { createInitialState, type AppState, type ThemePref } from './state';
import { createStore, type Store } from './store';

export interface Services {
  store: Store<AppState>;
  api: ApiFn;
  createScreenSocket: ScreenSocketFactory;
  /** Factory for the `/ws` client (tests inject a fake). */
  createRealtime: (options: RealtimeOptions) => Realtime;
}

const ServicesContext = createContext<Services | null>(null);

const isWide = (): boolean => globalThis.matchMedia?.('(min-width: 1200px)').matches ?? true;

/** Build the app's services. Every piece can be replaced (tests inject a fake api / socket factory). */
export function createServices(overrides: Partial<Services> = {}): Services {
  const store =
    overrides.store ??
    createStore(
      createInitialState({
        lastRead: readStorage<Record<string, string>>('botdesk.lastRead', {}),
        ui: {
          theme: readStorage<ThemePref>('botdesk.theme', 'system'),
          // The panel is a persistent column only on wide screens; elsewhere it opens on demand.
          panelOpen: isWide() ? readStorage<boolean>('botdesk.panelOpen', true) : false,
        },
      }),
    );
  const api =
    overrides.api ??
    createApi({
      onError: (error) => {
        if (error.status === 401) {
          store.setState((s) => (s.session === 'unauthorized' ? s : { ...s, session: 'unauthorized', sessionError: friendlyError(error) }));
        }
      },
    });
  return { store, api, createScreenSocket: overrides.createScreenSocket ?? createScreenSocket, createRealtime: overrides.createRealtime ?? createRealtime };
}

export function ServicesProvider({ services, children }: { services: Services; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error('ServicesProvider is missing');
  return services;
}

export const useStore = (): Store<AppState> => useServices().store;
export const useApi = (): ApiFn => useServices().api;

/**
 * Subscribe to a slice of state. The selector must return a stable reference for unchanged data
 * (a slice, a primitive, or a memoized derivation) because it runs on every store update.
 */
export function useSelector<S>(selector: (state: AppState) => S): S {
  const store = useStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

export function useActions(): Actions {
  const { store, api } = useServices();
  return useMemo(() => createActions({ store, api }), [store, api]);
}

export interface Resource<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
  /** Update the cached data locally (optimistic edits). */
  mutate: (update: (current: T | undefined) => T | undefined) => void;
}

/**
 * Page-level fetch with stale-while-revalidate. Pass a changing `refreshKey` (for example a realtime
 * version counter) to reload; `key` identifies the data set, so changing it discards stale data.
 */
export function useResource<T>(
  key: string,
  load: (api: ApiFn, signal: AbortSignal) => Promise<T>,
  refreshKey: number = 0,
): Resource<T> {
  const api = useApi();
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const [tick, setTick] = useState(0);
  const [result, setResult] = useState<{ key: string; id: string; data?: T; error?: string } | null>(null);
  const requestId = `${key}#${refreshKey}#${tick}`;

  useEffect(() => {
    const controller = new AbortController();
    loadRef
      .current(api, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult({ key, id: requestId, data });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setResult((prev) => ({ key, id: requestId, data: prev?.key === key ? prev.data : undefined, error: friendlyError(error) }));
      });
    return () => controller.abort();
  }, [api, key, requestId]);

  const sameKey = result?.key === key;
  return {
    data: sameKey ? result?.data : undefined,
    error: result?.id === requestId ? result.error : undefined,
    loading: result?.id !== requestId,
    reload: () => setTick((t) => t + 1),
    mutate: (update) =>
      setResult((prev) => (prev && prev.key === key ? { ...prev, data: update(prev.data) } : prev)),
  };
}
