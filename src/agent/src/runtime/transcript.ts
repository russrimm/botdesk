import type { MessagePart } from '@botdesk/shared';
import type { MessagingPort, RunContext } from '../ports';
import { errorMessage } from '../util/async';

/**
 * The bot's reply message for one run: an ordered list of parts (text, tool steps, computer tasks, approval /
 * take-over / secure-form cards) that the runtime keeps current through `MessagingPort`. Writes are serialized and
 * coalesced, so the hub sees at most one `post` followed by `update`s that always carry the latest state.
 */
export class Transcript {
  readonly #messaging: Pick<MessagingPort, 'post' | 'update'>;
  readonly #ctx: RunContext;
  #parts: MessagePart[] = [];
  #messageId: string | undefined;
  #version = 0;
  #written = 0;
  #chain: Promise<void> = Promise.resolve();

  constructor(messaging: Pick<MessagingPort, 'post' | 'update'>, ctx: RunContext) {
    this.#messaging = messaging;
    this.#ctx = ctx;
  }

  get messageId(): string | undefined {
    return this.#messageId;
  }

  get parts(): MessagePart[] {
    return structuredClone(this.#parts);
  }

  get length(): number {
    return this.#parts.length;
  }

  /** Append a part and return its index. */
  add(part: MessagePart): number {
    this.#parts.push(part);
    this.#touch();
    return this.#parts.length - 1;
  }

  /** Merge changes into the part at `index` (same part type). */
  patch<T extends MessagePart>(index: number, change: Partial<T>): void {
    const current = this.#parts[index];
    if (!current) return;
    this.#parts[index] = { ...current, ...change } as MessagePart;
    this.#touch();
  }

  /** Wait until everything added so far has reached the hub. */
  flush(): Promise<void> {
    return this.#chain;
  }

  /** Mark tool steps and computer tasks that never finished (stop, error) so the UI does not show them as running. */
  failRunning(detail: string): void {
    this.#parts.forEach((part, index) => {
      if (part.type === 'tool' && part.status === 'running')
        this.patch(index, { status: 'error', detail });
      else if (part.type === 'computer' && part.status === 'running')
        this.patch(index, { status: 'error', summary: detail });
    });
  }

  #touch(): void {
    this.#version += 1;
    this.#chain = this.#chain.then(() => this.#write());
  }

  async #write(): Promise<void> {
    if (this.#written === this.#version || this.#parts.length === 0) return;
    const version = this.#version;
    const parts = structuredClone(this.#parts);
    try {
      if (!this.#messageId) {
        this.#messageId = (await this.#messaging.post(this.#ctx, parts)).messageId;
      } else {
        await this.#messaging.update(this.#ctx, this.#messageId, parts);
      }
      this.#written = version;
    } catch (err) {
      this.#ctx.logger.error('posting the bot message failed', { error: errorMessage(err) });
      this.#written = version;
    }
  }
}
