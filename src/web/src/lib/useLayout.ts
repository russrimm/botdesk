import { useSyncExternalStore } from 'react';

const subscribers = new Map<string, (listener: () => void) => () => void>();

function subscribeTo(query: string): (listener: () => void) => () => void {
  let subscribe = subscribers.get(query);
  if (!subscribe) {
    subscribe = (listener) => {
      const mql = globalThis.matchMedia?.(query);
      if (!mql) return () => undefined;
      mql.addEventListener('change', listener);
      return () => mql.removeEventListener('change', listener);
    };
    subscribers.set(query, subscribe);
  }
  return subscribe;
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    subscribeTo(query),
    () => globalThis.matchMedia?.(query).matches ?? false,
    () => false,
  );
}

/** Breakpoints: phones (<= 768px), tablets (769-1199px, panel as overlay) and desktops (>= 1200px, three columns). */
export const MOBILE_QUERY = '(max-width: 768px)';
export const DESKTOP_QUERY = '(min-width: 1200px)';

export type Layout = 'mobile' | 'tablet' | 'desktop';

export function useLayout(): Layout {
  const mobile = useMediaQuery(MOBILE_QUERY);
  const desktop = useMediaQuery(DESKTOP_QUERY);
  return mobile ? 'mobile' : desktop ? 'desktop' : 'tablet';
}
