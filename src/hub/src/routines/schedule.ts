/**
 * Schedule arithmetic for routines, on `croner` (5-field cron with IANA time zones) and plain intervals.
 *
 * DST behavior comes from croner: a wall-clock time that does not exist (spring forward) runs at the first valid time after
 * the gap, and a wall-clock time that happens twice (fall back) runs once per day (hourly patterns run in both hours).
 */
import { Cron } from 'croner';
import { LIMITS } from '@botdesk/shared';

export const MAX_EVERY_MINUTES = 525_600;
const MIN_GAP_MS = LIMITS.routines.minScheduleMinutes * 60_000;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function cronOf(expression: string, timezone: string): Cron {
  return new Cron(expression.trim(), { timezone, mode: '5-part', paused: true });
}

/** Next cron occurrence strictly after `after` (epoch ms), or undefined when the expression never fires again. */
export function nextCronRun(
  expression: string,
  timezone: string,
  after: number,
): number | undefined {
  return cronOf(expression, timezone).nextRun(new Date(after))?.getTime();
}

/** A human-readable problem with a cron expression, or undefined when it is acceptable. */
export function cronProblem(expression: string, timezone: string, now: number): string | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5)
    return 'A cron expression needs five fields (minute hour day-of-month month day-of-week).';
  let cron: Cron;
  let previous: Date | null;
  try {
    cron = cronOf(expression, timezone);
    previous = cron.nextRun(new Date(now));
  } catch {
    return 'That cron expression is not valid. Example: 0 9 * * 1-5 (weekdays at 9:00).';
  }
  if (!previous) return 'That cron expression never runs.';
  // Compare consecutive runs over the next ~2 months (or 150 runs): schedules cannot repeat faster than the minimum.
  const horizon = now + 62 * 24 * 3_600_000;
  for (let i = 0; i < 150; i += 1) {
    const next = cron.nextRun(previous);
    if (!next || next.getTime() > horizon) break;
    if (next.getTime() - previous.getTime() < MIN_GAP_MS) {
      return `Schedules can repeat at most every ${LIMITS.routines.minScheduleMinutes} minutes.`;
    }
    previous = next;
  }
  return undefined;
}

/**
 * First point of the grid `anchor + k * everyMs` that is strictly after `after`. The grid keeps a fixed rhythm after a late
 * run or a restart, and missed points are skipped rather than replayed.
 */
export function nextOnGrid(anchor: number, everyMs: number, after: number): number {
  if (after < anchor) return anchor + everyMs;
  return anchor + (Math.floor((after - anchor) / everyMs) + 1) * everyMs;
}

export interface ScheduleSpec {
  cron?: string;
  everyMinutes?: number;
  timezone: string;
}

/** Next fire time after `after`. Interval schedules count from `anchor` (when the trigger was created, resumed or edited). */
export function nextScheduleRun(
  spec: ScheduleSpec,
  after: number,
  anchor: number,
): number | undefined {
  if (spec.cron) return nextCronRun(spec.cron, spec.timezone, after);
  if (spec.everyMinutes) return nextOnGrid(anchor, spec.everyMinutes * 60_000, after);
  return undefined;
}
