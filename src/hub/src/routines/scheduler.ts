import type { HubContext } from '../context';
import { errorMessage, isoAt, systemNow, type Now } from '../ports/features/util';
import { SchedulerLease } from './lease';
import { ROUTINE_COLLECTIONS, triggerKeys, type RoutineDoc, type TriggerState } from './repo';
import { nextScheduleRun } from './schedule';
import type { RoutineServiceImpl } from './service';
import type { WatchChecker } from './watch';

/** A scheduled time older than this when the scheduler looks at it was missed (hub down); it is skipped, not replayed. */
export const MISSED_RUN_GRACE_MS = 15 * 60_000;
const BATCH = 100;
const CONCURRENCY = 4;

export interface SchedulerOptions {
  now?: Now;
  /** How often to look for due work (default 15 s). */
  tickMs?: number;
  leaseTtlMs?: number;
  /** How long a freshly acquired lease is re-checked for a simultaneous contender (default 50 ms). */
  leaseSettleMs?: number;
  graceMs?: number;
}

export interface TickResult {
  /** False when another replica holds the lease. */
  leader: boolean;
  /** Routines started by this tick. */
  fired: number;
  /** Watch checks performed by this tick. */
  checked: number;
}

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++] as T);
  });
  await Promise.all(lanes);
}

/**
 * Looks for due schedule triggers and watch checks and starts the routines. Only the replica holding the scheduler lease
 * works; a tick is a no-op for the others, so two hub replicas never fire the same schedule twice.
 */
export class RoutineScheduler {
  readonly #ctx: HubContext;
  readonly #routines: RoutineServiceImpl;
  readonly #watch: WatchChecker;
  readonly #now: Now;
  readonly #tickMs: number;
  readonly #graceMs: number;
  readonly #lease: SchedulerLease;
  #timer?: ReturnType<typeof setInterval>;
  #ticking = false;
  #inflight?: Promise<TickResult>;
  #adopted = false;

  constructor(
    ctx: HubContext,
    routines: RoutineServiceImpl,
    watch: WatchChecker,
    options: SchedulerOptions = {},
  ) {
    this.#ctx = ctx;
    this.#routines = routines;
    this.#watch = watch;
    this.#now = options.now ?? systemNow;
    this.#tickMs = options.tickMs ?? 15_000;
    this.#graceMs = options.graceMs ?? MISSED_RUN_GRACE_MS;
    this.#lease = new SchedulerLease(ctx.store, this.#now, {
      ...(options.leaseTtlMs !== undefined ? { ttlMs: options.leaseTtlMs } : {}),
      ...(options.leaseSettleMs !== undefined ? { settleMs: options.leaseSettleMs } : {}),
    });
  }

  get leaseOwner(): string {
    return this.#lease.owner;
  }

  /** Start ticking. Never started automatically in test mode. */
  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(
      () =>
        void this.tick().catch((err) =>
          this.#ctx.log.warn({ err: errorMessage(err) }, 'scheduler tick failed'),
        ),
      this.#tickMs,
    );
    this.#timer.unref();
    void this.tick().catch((err) =>
      this.#ctx.log.warn({ err: errorMessage(err) }, 'scheduler tick failed'),
    );
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    // A tick that is still running must finish before the lease is released (and before the store may close).
    await this.#inflight?.catch(() => undefined);
    await this.#lease.release();
  }

  async tick(): Promise<TickResult> {
    if (this.#ticking) return { leader: true, fired: 0, checked: 0 };
    this.#ticking = true;
    const run = this.#tick();
    this.#inflight = run;
    try {
      return await run;
    } finally {
      this.#ticking = false;
      this.#inflight = undefined;
    }
  }

  async #tick(): Promise<TickResult> {
    if (!(await this.#lease.ensure())) return { leader: false, fired: 0, checked: 0 };
    if (!this.#adopted) {
      await this.#adoptUnscheduled();
      this.#adopted = true;
    }
    const now = this.#now();
    const due = await this.#ctx.store.list<RoutineDoc>(ROUTINE_COLLECTIONS.routines, {
      where: { paused: false },
      orderBy: { field: 'dueAt' },
      before: isoAt(now + 1),
      limit: BATCH,
    });
    const totals = { fired: 0, checked: 0 };
    await mapLimit(due, CONCURRENCY, async (routine) => {
      try {
        const result = await this.#process(routine, now);
        totals.fired += result.fired;
        totals.checked += result.checked;
      } catch (err) {
        this.#ctx.log.warn(
          { err: errorMessage(err), routineId: routine.id },
          'routine scheduling failed',
        );
      }
    });
    return { leader: true, ...totals };
  }

  /** Routines saved without scheduling state (created by an older build, restored from a backup) get it now. */
  async #adoptUnscheduled(): Promise<void> {
    const docs = await this.#ctx.store.list<RoutineDoc>(ROUTINE_COLLECTIONS.routines, {
      where: { paused: false },
      limit: 5000,
    });
    for (const doc of docs) await this.#routines.ensureScheduled(doc);
  }

  async #process(routine: RoutineDoc, now: number): Promise<{ fired: number; checked: number }> {
    const stateDoc = await this.#routines.repo.getState(routine.id);
    const states: Record<string, TriggerState> = { ...(stateDoc?.triggers ?? {}) };
    const keys = triggerKeys(routine.triggers);
    const reasons: { label: string; untrusted: { source: string; text: string }[] }[] = [];
    let checked = 0;
    let touched = false;

    for (const [index, trigger] of routine.triggers.entries()) {
      const key = keys[index] as string;
      const state = states[key];
      if (!state) continue;
      if (trigger.type === 'schedule' && state.nextAt && Date.parse(state.nextAt) <= now) {
        const dueAt = Date.parse(state.nextAt);
        const anchor = state.anchor ? Date.parse(state.anchor) : dueAt;
        const next = nextScheduleRun(trigger, Math.max(now, dueAt), anchor);
        const { nextAt: _fired, ...rest } = state;
        states[key] = { ...rest, ...(next !== undefined ? { nextAt: isoAt(next) } : {}) };
        touched = true;
        if (now - dueAt <= this.#graceMs) reasons.push({ label: 'Schedule', untrusted: [] });
      } else if (
        trigger.type === 'watch' &&
        state.nextCheckAt &&
        Date.parse(state.nextCheckAt) <= now
      ) {
        const result = await this.#watch.check(routine, trigger, state);
        states[key] = result.state;
        touched = true;
        checked += 1;
        if (result.change) {
          const where =
            trigger.target.kind === 'web' ? new URL(trigger.target.url).hostname : 'app';
          reasons.push({
            label: `Watch: ${where}`,
            untrusted: [{ source: result.change.source, text: result.change.text }],
          });
        }
      }
    }

    // Move the due times forward BEFORE starting the run, so a slow start can never cause a second firing.
    const current = touched ? await this.#routines.applyState(routine, states) : routine;
    if (!current || reasons.length === 0 || current.paused) return { fired: 0, checked };
    const first = reasons[0];
    await this.#routines.fire({
      routine: current,
      label:
        reasons.length > 1
          ? `${first?.label ?? 'Schedule'} (+${reasons.length - 1})`
          : (first?.label ?? 'Schedule'),
      origin: 'routine',
      untrusted: reasons.flatMap((r) => r.untrusted),
      skipIfBusy: true,
    });
    return { fired: 1, checked };
  }
}
