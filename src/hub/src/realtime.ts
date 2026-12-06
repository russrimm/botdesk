import type { ServerEvent, Unsubscribe } from '@botdesk/shared';

type Listener = (event: ServerEvent) => void;

/** In-process per-user pub/sub feeding the `/ws` sockets. (Scale-out would back this with Service Bus / Redis.) */
export class EventBus {
  readonly #subs = new Map<string, Set<Listener>>();

  publish(userId: string, event: ServerEvent): void {
    for (const listener of [...(this.#subs.get(userId) ?? [])]) {
      try {
        listener(event);
      } catch {
        // A failing subscriber must never break publishers or other subscribers.
      }
    }
  }

  subscribe(userId: string, listener: Listener): Unsubscribe {
    let set = this.#subs.get(userId);
    if (!set) {
      set = new Set();
      this.#subs.set(userId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#subs.delete(userId);
    };
  }

  subscriberCount(userId: string): number {
    return this.#subs.get(userId)?.size ?? 0;
  }
}
