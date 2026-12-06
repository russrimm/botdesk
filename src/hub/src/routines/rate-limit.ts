import { LIMITS } from '@botdesk/shared';
import type { Id } from '@botdesk/shared';
import { systemNow, type Now } from '../ports/features/util';

const HOUR_MS = 3_600_000;

/**
 * Sliding one-hour window for automation runs: `LIMITS.routines.runsPerHourAll` per user (300) and
 * `runsPerHourPerRoutine` per routine (200). Only accepted runs count, so a blocked flood cannot extend its own block.
 * In memory: each hub replica enforces the limits for the runs it starts.
 */
export class RunRateLimiter {
  readonly #all = new Map<Id, number[]>();
  readonly #perRoutine = new Map<Id, number[]>();
  readonly #now: Now;

  constructor(now: Now = systemNow) {
    this.#now = now;
  }

  #prune(list: number[], now: number): number[] {
    const cutoff = now - HOUR_MS;
    let i = 0;
    while (i < list.length && (list[i] ?? 0) <= cutoff) i += 1;
    return i === 0 ? list : list.slice(i);
  }

  /** Reserve a run. Returns false (and counts nothing) when either limit is reached. */
  tryAcquire(userId: Id, routineId: Id): boolean {
    const now = this.#now();
    const all = this.#prune(this.#all.get(userId) ?? [], now);
    const routine = this.#prune(this.#perRoutine.get(routineId) ?? [], now);
    this.#all.set(userId, all);
    this.#perRoutine.set(routineId, routine);
    if (
      all.length >= LIMITS.routines.runsPerHourAll ||
      routine.length >= LIMITS.routines.runsPerHourPerRoutine
    )
      return false;
    all.push(now);
    routine.push(now);
    return true;
  }

  forget(routineId: Id): void {
    this.#perRoutine.delete(routineId);
  }
}
