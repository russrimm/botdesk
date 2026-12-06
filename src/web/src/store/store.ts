export interface Store<T> {
  getState(): T;
  /** Replace the state with `update(state)`; subscribers run only when the reference changed. */
  setState(update: (state: T) => T): void;
  subscribe(listener: () => void): () => void;
}

/** Minimal zustand-style store. One instance per app (and per test), never a module singleton. */
export function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    setState(update) {
      const next = update(state);
      if (Object.is(next, state)) return;
      state = next;
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
