import { describe, expect, it } from 'vitest';
import { cronProblem, isValidTimeZone, nextCronRun, nextOnGrid, nextScheduleRun } from './schedule';

const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number | undefined): string | undefined =>
  ms === undefined ? undefined : new Date(ms).toISOString();

describe('cron schedules and time zones', () => {
  it('fires at local wall-clock time, so the same expression is a different instant per zone', () => {
    const after = at('2026-12-05T00:00:00Z');
    expect(iso(nextCronRun('0 9 * * *', 'America/Chicago', after))).toBe(
      '2026-12-05T15:00:00.000Z',
    );
    expect(iso(nextCronRun('0 9 * * *', 'Europe/Berlin', after))).toBe('2026-12-05T08:00:00.000Z');
    expect(iso(nextCronRun('0 9 * * *', 'Asia/Kolkata', after))).toBe('2026-12-05T03:30:00.000Z');
    expect(iso(nextCronRun('0 9 * * *', 'UTC', after))).toBe('2026-12-05T09:00:00.000Z');
  });

  it('follows daylight saving: the same 9:00 is an hour earlier in UTC after clocks fall back', () => {
    // Chicago leaves daylight time on 2026-11-01.
    expect(iso(nextCronRun('0 9 * * *', 'America/Chicago', at('2026-10-31T12:00:00Z')))).toBe(
      '2026-10-31T14:00:00.000Z',
    );
    expect(iso(nextCronRun('0 9 * * *', 'America/Chicago', at('2026-11-01T12:00:00Z')))).toBe(
      '2026-11-01T15:00:00.000Z',
    );
  });

  it('runs a time that does not exist (spring forward) once, at the first valid time after the gap', () => {
    // 2027-03-14 02:00 -> 03:00 in Chicago: 02:30 never happens that day.
    const first = nextCronRun('30 2 * * *', 'America/Chicago', at('2027-03-13T12:00:00Z'));
    expect(iso(first)).toBe('2027-03-14T08:00:00.000Z');
    const second = nextCronRun('30 2 * * *', 'America/Chicago', first ?? 0);
    expect(iso(second)).toBe('2027-03-15T07:30:00.000Z');
  });

  it('runs a repeated wall-clock time (fall back) once a day, and hourly schedules in both hours', () => {
    const first = nextCronRun('30 1 * * *', 'America/Chicago', at('2026-10-31T12:00:00Z'));
    expect(iso(first)).toBe('2026-11-01T06:30:00.000Z');
    const second = nextCronRun('30 1 * * *', 'America/Chicago', first ?? 0);
    expect(iso(second)).toBe('2026-11-02T07:30:00.000Z');

    const hours: string[] = [];
    let cursor = at('2026-11-01T04:30:00Z');
    for (let i = 0; i < 4; i += 1) {
      cursor = nextCronRun('0 * * * *', 'America/Chicago', cursor) ?? 0;
      hours.push(new Date(cursor).toISOString());
    }
    expect(hours).toEqual([
      '2026-11-01T05:00:00.000Z',
      '2026-11-01T06:00:00.000Z',
      '2026-11-01T07:00:00.000Z',
      '2026-11-01T08:00:00.000Z',
    ]);
  });

  it('honors weekday ranges', () => {
    // Saturday 2026-12-05: the next weekday 9:00 (UTC) is Monday.
    expect(iso(nextCronRun('0 9 * * 1-5', 'UTC', at('2026-12-05T10:00:00Z')))).toBe(
      '2026-12-07T09:00:00.000Z',
    );
  });
});

describe('cronProblem', () => {
  const now = at('2026-12-05T12:00:00Z');
  it.each([
    ['0 9 * * 1-5', 'America/Chicago'],
    ['*/5 * * * *', 'UTC'],
    ['0,30 8-18 * * *', 'Europe/London'],
    ['15 3 1 * *', 'UTC'],
  ])('accepts %s in %s', (expression, zone) => {
    expect(cronProblem(expression, zone, now)).toBeUndefined();
  });

  it.each([
    ['* * * * *', /at most every 5 minutes/],
    ['*/4 * * * *', /at most every 5 minutes/],
    ['0,2 * * * *', /at most every 5 minutes/],
    ['59 23 * * *', undefined],
    ['1,59 0,23 * * *', /at most every 5 minutes/],
    ['* * * * * *', /five fields/],
    ['0 9 * *', /five fields/],
    ['nope nope nope nope nope', /not valid/],
    ['0 0 31 2 *', /never runs/],
    ['61 * * * *', /not valid/],
  ])('checks "%s"', (expression, problem) => {
    const found = cronProblem(expression, 'UTC', now);
    if (problem) expect(found).toMatch(problem);
    else expect(found).toBeUndefined();
  });

  it('rejects unknown time zones when the schedule is evaluated', () => {
    expect(isValidTimeZone('America/Chicago')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(cronProblem('0 9 * * *', 'Mars/Olympus', now)).toMatch(/not valid/);
  });
});

describe('interval schedules', () => {
  const minute = 60_000;
  it('stays on a fixed grid and skips missed points', () => {
    const anchor = at('2026-12-05T12:00:00Z');
    expect(iso(nextOnGrid(anchor, 5 * minute, anchor))).toBe('2026-12-05T12:05:00.000Z');
    expect(iso(nextOnGrid(anchor, 5 * minute, anchor + 4 * minute))).toBe(
      '2026-12-05T12:05:00.000Z',
    );
    expect(iso(nextOnGrid(anchor, 5 * minute, anchor + 5 * minute))).toBe(
      '2026-12-05T12:10:00.000Z',
    );
    // Two hours late: the points in between were missed, the next one is on the original grid.
    expect(iso(nextOnGrid(anchor, 5 * minute, anchor + 123 * minute))).toBe(
      '2026-12-05T14:05:00.000Z',
    );
    expect(iso(nextOnGrid(anchor, 5 * minute, anchor - minute))).toBe('2026-12-05T12:05:00.000Z');
  });

  it('nextScheduleRun dispatches on cron versus interval', () => {
    const anchor = at('2026-12-05T12:00:00Z');
    expect(iso(nextScheduleRun({ everyMinutes: 30, timezone: 'UTC' }, anchor, anchor))).toBe(
      '2026-12-05T12:30:00.000Z',
    );
    expect(iso(nextScheduleRun({ cron: '0 18 * * *', timezone: 'UTC' }, anchor, anchor))).toBe(
      '2026-12-05T18:00:00.000Z',
    );
    expect(nextScheduleRun({ timezone: 'UTC' }, anchor, anchor)).toBeUndefined();
  });
});
