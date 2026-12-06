import { useSyncExternalStore } from 'react';

/** Re-render every `intervalMs` with the current time (countdowns, "5 min ago" labels). */
export function useNow(intervalMs = 30_000): number {
  return useSyncExternalStore(
    (notify) => {
      const timer = setInterval(notify, intervalMs);
      return () => clearInterval(timer);
    },
    () => Math.floor(Date.now() / intervalMs) * intervalMs,
    () => 0,
  );
}
