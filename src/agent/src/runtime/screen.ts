import type { ScreenKind } from '@botdesk/shared';
import type { AcquireScreenOptions, AgentPorts, RunContext, ScreenLease } from '../ports';
import { raceAbort } from '../util/async';

interface Slot {
  pending: Promise<ScreenLease>;
  acquired?: ScreenLease;
}

/**
 * The run's leases on the bot's screens, acquired lazily on first use (a chat-only run never touches the computer) and
 * released when the run ends. There is one lease per screen kind (`browser`, and `desktop` when a computer-use task asks
 * for it). The planner executes tools one at a time, so the *active* kind is simply the one `use_computer` is working
 * on; every other tool (browser, files, vault, take-over) uses it too, which keeps credential fills on the screen the
 * task is operating.
 */
export class ScreenSession {
  readonly #ports: Pick<AgentPorts, 'computer'>;
  readonly #ctx: RunContext;
  readonly #slots = new Map<ScreenKind, Slot>();
  #activeKind: ScreenKind = 'browser';
  /** Latest semantic snapshot per run; `browser_click` uses it to describe the element behind a ref. */
  lastSnapshot: { url: string; text: string } | undefined;
  /** Accessibility line of the control the bot last clicked or typed into (decides whether Enter submits a form). */
  lastFocusLine: string | undefined;

  constructor(ports: Pick<AgentPorts, 'computer'>, ctx: RunContext) {
    this.#ports = ports;
    this.#ctx = ctx;
  }

  get active(): boolean {
    return this.#slots.size > 0;
  }

  get kind(): ScreenKind {
    return this.#activeKind;
  }

  /** Make `kind` the screen every tool works on until changed back. */
  use(kind: ScreenKind): void {
    this.#activeKind = kind;
  }

  /**
   * Acquire (once per kind) and return the lease of `options.kind`, defaulting to the active kind. Aborting the run
   * while the hub is still acquiring rejects with `AbortError`.
   */
  get(options?: AcquireScreenOptions): Promise<ScreenLease> {
    const kind = options?.kind ?? this.#activeKind;
    let slot = this.#slots.get(kind);
    if (!slot) {
      const pending = this.#ports.computer.acquireScreen(this.#ctx, { ...options, kind });
      const fresh: Slot = { pending };
      slot = fresh;
      this.#slots.set(kind, fresh);
      pending.then(
        (lease) => {
          fresh.acquired = lease;
        },
        () => {
          if (this.#slots.get(kind) === fresh) this.#slots.delete(kind);
        },
      );
    }
    return raceAbort(slot.pending, this.#ctx.signal);
  }

  /** Give every screen back. A lease the hub is still preparing is released as soon as it arrives. */
  async release(): Promise<void> {
    const slots = [...this.#slots.values()];
    this.#slots.clear();
    const giveBack = async (lease: ScreenLease): Promise<void> => {
      try {
        await lease.release();
      } catch (err) {
        this.#ctx.logger.warn('releasing the screen lease failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    await Promise.all(
      slots.map((slot) => {
        if (slot.acquired) return giveBack(slot.acquired);
        void slot.pending.then(giveBack, () => undefined);
        return Promise.resolve();
      }),
    );
  }
}
