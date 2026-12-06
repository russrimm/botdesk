/** Recent computer events with sequence numbers: feeds `GET /v1/events` (SSE stream and long-poll) and in-process listeners. */
import type { ComputerEvent, Unsubscribe } from '@botdesk/shared';
import type { EventEnvelope } from '@botdesk/computer-core/remote';

export class EventHub {
  private seq = 0;
  private ring: EventEnvelope[] = [];
  private readonly listeners = new Set<(envelope: EventEnvelope) => void>();

  constructor(private readonly capacity = 500) {}

  /** Sequence number of the latest event (0 before the first). */
  get latest(): number {
    return this.seq;
  }

  publish(event: ComputerEvent): EventEnvelope {
    const envelope: EventEnvelope = { seq: ++this.seq, event };
    this.ring.push(envelope);
    if (this.ring.length > this.capacity) this.ring.splice(0, this.ring.length - this.capacity);
    for (const listener of [...this.listeners]) {
      try {
        listener(envelope);
      } catch {
        /* a faulty listener must not break the computer */
      }
    }
    return envelope;
  }

  /** Events after `seq`, oldest first. Events older than the ring are gone. */
  since(seq: number): EventEnvelope[] {
    return this.ring.filter((envelope) => envelope.seq > seq);
  }

  subscribe(listener: (envelope: EventEnvelope) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Resolves with events after `seq` as soon as there are some, or with an empty list after `waitMs`. */
  waitFor(seq: number, waitMs: number, signal?: AbortSignal): Promise<EventEnvelope[]> {
    const ready = this.since(seq);
    if (ready.length > 0 || waitMs <= 0) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        off();
        signal?.removeEventListener('abort', finish);
        resolve(this.since(seq));
      };
      const off = this.subscribe(finish);
      const timer = setTimeout(finish, waitMs);
      timer.unref?.();
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
}
