import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEASE_COLLECTION } from './lease';
import { MISSED_RUN_GRACE_MS } from './scheduler';
import {
  cron,
  createRoutine,
  every,
  makeRoutineEnv,
  START,
  webhook,
  type RoutineEnv,
} from './testing';

const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

let env: RoutineEnv;
beforeEach(async () => {
  env = await makeRoutineEnv();
});
afterEach(async () => {
  vi.useRealTimers();
  await env.close();
});

const nextRunAt = async (id: string): Promise<string | undefined> =>
  (await env.routines.get(env.user.id, id)).nextRunAt;
const runLabels = async (id: string): Promise<string[]> =>
  (await env.routines.runs(env.user.id, id)).map((r) => `${r.trigger}:${r.status}`);

describe('interval schedules', () => {
  it('waits for the first interval, fires on a fixed grid and never fires twice for one point', async () => {
    const routine = await createRoutine(env, { triggers: [every(30)] });
    expect(routine.nextRunAt).toBe(iso(START + 30 * MIN));
    expect(await env.scheduler.tick()).toEqual({ leader: true, fired: 0, checked: 0 });

    env.advance(29 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(0);
    expect(env.runs.requests).toHaveLength(0);

    env.advance(MIN + 2_000); // two seconds late
    expect((await env.scheduler.tick()).fired).toBe(1);
    await env.routines.flush();
    expect(env.runs.requests).toHaveLength(1);
    expect(env.runs.requests[0]).toMatchObject({
      userId: env.user.id,
      botId: env.bot.id,
      origin: 'routine',
      background: true,
      routineId: routine.id,
      input: routine.instruction,
    });
    expect(env.runs.requests[0]?.untrustedContext).toBeUndefined();
    expect(await runLabels(routine.id)).toEqual(['Schedule:succeeded']);

    // The same instant again, and a rerun of the tick, must not fire the same point twice.
    expect((await env.scheduler.tick()).fired).toBe(0);
    expect(env.runs.requests).toHaveLength(1);
    // The grid keeps its rhythm: the next point is 60 minutes after creation, not 62.
    expect(await nextRunAt(routine.id)).toBe(iso(START + 60 * MIN));
    expect((await env.routines.get(env.user.id, routine.id)).lastRunAt).toBe(
      iso(START + 30 * MIN + 2_000),
    );

    env.advance(30 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(1);
    expect(env.runs.requests).toHaveLength(2);
  });

  it('skips the points that were missed while the hub was down instead of replaying them', async () => {
    const routine = await createRoutine(env, { triggers: [every(30)] });
    env.advance(3 * 60 * MIN + 5 * MIN); // down for three hours
    expect(MISSED_RUN_GRACE_MS).toBe(15 * MIN);
    expect(await env.scheduler.tick()).toMatchObject({ leader: true, fired: 0 });
    expect(env.runs.requests).toHaveLength(0);
    expect(await nextRunAt(routine.id)).toBe(iso(START + 210 * MIN)); // the next point of the 30-minute grid
  });

  it('still runs a point that is only a little late (within the grace period)', async () => {
    await createRoutine(env, { triggers: [every(60)] });
    env.advance(60 * MIN + 10 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(1);
  });

  it('does nothing for paused routines and starts the schedule over when resumed', async () => {
    const routine = await createRoutine(env, { triggers: [every(10)] });
    await env.routines.pause(env.user.id, routine.id);
    expect((await env.routines.get(env.user.id, routine.id)).nextRunAt).toBeUndefined();
    env.advance(30 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(0);

    const resumed = await env.routines.resume(env.user.id, routine.id);
    expect(resumed.nextRunAt).toBe(iso(START + 40 * MIN));
    expect((await env.scheduler.tick()).fired).toBe(0);
    env.advance(10 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(1);
  });

  it('does not bring back a routine that was deleted while it was being processed', async () => {
    const routine = await createRoutine(env, { triggers: [every(10)] });
    env.advance(10 * MIN);
    const stale = (await env.routines.repo.getRoutine(routine.id))!;
    await env.routines.remove(env.user.id, routine.id);
    expect(await env.routines.applyState(stale, {})).toBeUndefined();
    expect((await env.scheduler.tick()).fired).toBe(0);
    expect(await env.routines.list(env.user.id)).toEqual([]);
    expect(await env.routines.repo.getRoutine(routine.id)).toBeUndefined();
  });

  it('skips a point while the previous run is still going and records that once', async () => {
    const routine = await createRoutine(env, { triggers: [every(5)] });
    let release: () => void = () => undefined;
    env.runs.outcome = () =>
      new Promise((resolve) => (release = () => resolve({ status: 'succeeded' })));
    env.advance(5 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(1);
    try {
      env.advance(5 * MIN);
      expect((await env.scheduler.tick()).fired).toBe(1); // handed to `fire`, which records the skip
      env.advance(5 * MIN);
      await env.scheduler.tick();
      expect(env.runs.requests).toHaveLength(1);
      const labels = await runLabels(routine.id);
      expect(labels.filter((l) => l === 'Schedule:skipped')).toHaveLength(1);
    } finally {
      release();
    }
    await env.routines.flush();
    env.advance(5 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(1);
    expect(env.runs.requests).toHaveLength(2);
  });
});

describe('cron schedules in the schedule time zone', () => {
  it('a new cron schedule waits for its next time, then fires daily at local wall-clock time', async () => {
    // 2026-12-05T12:00Z is 06:00 in Chicago (CST): 09:00 local is 15:00Z.
    const routine = await createRoutine(env, { triggers: [cron('0 9 * * *', 'America/Chicago')] });
    expect(routine.nextRunAt).toBe('2026-12-05T15:00:00.000Z');
    expect((await env.scheduler.tick()).fired).toBe(0);

    env.clock.now = Date.parse('2026-12-05T14:59:59Z');
    expect((await env.scheduler.tick()).fired).toBe(0);
    env.clock.now = Date.parse('2026-12-05T15:00:01Z');
    expect((await env.scheduler.tick()).fired).toBe(1);
    expect(await nextRunAt(routine.id)).toBe('2026-12-06T15:00:00.000Z');
    expect((await env.scheduler.tick()).fired).toBe(0);
  });

  it("uses each trigger's own time zone", async () => {
    const chicago = await createRoutine(env, {
      name: 'Chicago',
      triggers: [cron('0 9 * * *', 'America/Chicago')],
    });
    const berlin = await createRoutine(env, {
      name: 'Berlin',
      triggers: [cron('0 9 * * *', 'Europe/Berlin')],
    });
    expect(chicago.nextRunAt).toBe('2026-12-05T15:00:00.000Z');
    expect(berlin.nextRunAt).toBe('2026-12-06T08:00:00.000Z');
  });

  it('runs a wall-clock time that does not exist (spring forward) once, just after the gap', async () => {
    env.clock.now = Date.parse('2027-03-13T12:00:00Z');
    const routine = await createRoutine(env, { triggers: [cron('30 2 * * *')] });
    expect(routine.nextRunAt).toBe('2027-03-14T08:00:00.000Z'); // 03:00 CDT, the first valid time after the gap
    env.clock.now = Date.parse('2027-03-14T07:59:00Z');
    expect((await env.scheduler.tick()).fired).toBe(0);
    env.clock.now = Date.parse('2027-03-14T08:00:30Z');
    expect((await env.scheduler.tick()).fired).toBe(1);
    env.clock.now = Date.parse('2027-03-14T09:30:00Z');
    expect((await env.scheduler.tick()).fired).toBe(0);
    expect(await nextRunAt(routine.id)).toBe('2027-03-15T07:30:00.000Z');
    expect(env.runs.requests).toHaveLength(1);
  });

  it('runs a wall-clock time that happens twice (fall back) once', async () => {
    env.clock.now = Date.parse('2026-10-31T12:00:00Z');
    const routine = await createRoutine(env, { triggers: [cron('30 1 * * *')] });
    expect(routine.nextRunAt).toBe('2026-11-01T06:30:00.000Z');
    env.clock.now = Date.parse('2026-11-01T06:30:10Z');
    expect((await env.scheduler.tick()).fired).toBe(1);
    env.clock.now = Date.parse('2026-11-01T07:30:10Z'); // 01:30 again, now CST
    expect((await env.scheduler.tick()).fired).toBe(0);
    expect(await nextRunAt(routine.id)).toBe('2026-11-02T07:30:00.000Z');
    expect(env.runs.requests).toHaveLength(1);
  });

  it('a routine with a schedule and a webhook only schedules the schedule', async () => {
    const routine = await createRoutine(env, { triggers: [webhook(), every(15)] });
    expect(routine.nextRunAt).toBe(iso(START + 15 * MIN));
    env.advance(15 * MIN);
    expect((await env.scheduler.tick()).fired).toBe(1);
  });
});

describe('two hub replicas', () => {
  /** Advance in lease-renewing steps (the real loop ticks every 15 s), ticking every scheduler at each step. */
  async function ticking(
    minutes: number,
    ...schedulers: { tick(): Promise<{ fired: number; leader: boolean }> }[]
  ): Promise<number[]> {
    const fired = schedulers.map(() => 0);
    for (let elapsed = 0; elapsed < minutes * MIN; elapsed += 30_000) {
      env.advance(30_000);
      for (const [index, scheduler] of schedulers.entries())
        fired[index] = (fired[index] ?? 0) + (await scheduler.tick()).fired;
    }
    return fired;
  }

  it('only the one holding the lease fires; the other stays idle and the run starts once', async () => {
    const other = env.replica();
    await createRoutine(env, { triggers: [every(5)] });
    expect(await env.scheduler.tick()).toMatchObject({ leader: true });
    expect(await other.scheduler.tick()).toEqual({ leader: false, fired: 0, checked: 0 });

    expect(await ticking(6, env.scheduler, other.scheduler)).toEqual([1, 0]);
    expect(env.runs.requests).toHaveLength(1);
    await other.scheduler.stop();
  });

  it('two replicas ticking at the same moment never fire a due routine twice', async () => {
    const other = env.replica();
    await createRoutine(env, { triggers: [every(5)] });
    env.advance(5 * MIN);
    const results = await Promise.all([env.scheduler.tick(), other.scheduler.tick()]);
    expect(results.filter((r) => r.leader)).toHaveLength(1);
    expect(results.reduce((sum, r) => sum + r.fired, 0)).toBe(1);
    expect(env.runs.requests).toHaveLength(1);
    await other.scheduler.stop();
  });

  it('the lease is renewed while the holder keeps ticking, so the other replica stays out', async () => {
    const other = env.replica();
    await createRoutine(env, { triggers: [every(60)] });
    for (let i = 0; i < 6; i += 1) {
      expect((await env.scheduler.tick()).leader).toBe(true);
      env.advance(30_000);
      expect((await other.scheduler.tick()).leader).toBe(false);
    }
    await other.scheduler.stop();
  });

  it('a crashed holder blocks the other replica for the lease TTL only', async () => {
    const other = env.replica();
    const routine = await createRoutine(env, { triggers: [every(5)] });
    expect((await env.scheduler.tick()).leader).toBe(true);
    env.advance(59_000);
    expect((await other.scheduler.tick()).leader).toBe(false);
    env.advance(2_000);
    const taken = await other.scheduler.tick();
    expect(taken.leader).toBe(true);
    expect(await env.scheduler.tick()).toMatchObject({ leader: false });
    env.advance(5 * MIN);
    expect((await other.scheduler.tick()).fired).toBe(1);
    expect((await env.scheduler.tick()).fired).toBe(0);
    expect(env.runs.requests).toHaveLength(1);
    expect(await nextRunAt(routine.id)).toBeDefined();
    await other.scheduler.stop();
  });

  it('stopping releases the lease so the other replica continues at once', async () => {
    const other = env.replica();
    await createRoutine(env, { triggers: [every(5)] });
    await env.scheduler.tick();
    expect((await other.scheduler.tick()).leader).toBe(false);
    await env.scheduler.stop();
    expect(await env.ctx.store.get(LEASE_COLLECTION, 'routine-scheduler')).toBeUndefined();
    expect((await other.scheduler.tick()).leader).toBe(true);
    await other.scheduler.stop();
  });
});

describe('the scheduler loop', () => {
  it('ticks on an interval (fake timers), fires due routines and stops when asked', async () => {
    await env.close();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(START);
    const now = (): number => Date.now();
    env = await makeRoutineEnv({ service: { now }, scheduler: { now, tickMs: 15_000 } });
    const routine = await createRoutine(env, { triggers: [every(5)] });

    env.scheduler.start();
    env.scheduler.start(); // idempotent
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(env.runs.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(MIN + 20_000);
    expect(env.runs.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(env.runs.requests).toHaveLength(2);

    await env.scheduler.stop();
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(env.runs.requests).toHaveLength(2);
    expect((await env.routines.runs(env.user.id, routine.id)).length).toBeGreaterThanOrEqual(2);
  });
});

describe('routines saved without scheduling state', () => {
  it('are adopted by the scheduler: they get a schedule instead of being ignored', async () => {
    const routine = await createRoutine(env, { triggers: [every(5)] });
    const doc = (await env.routines.repo.getRoutine(routine.id))!;
    const { dueAt: _due, nextRunAt: _next, ...bare } = doc;
    await env.routines.repo.saveRoutine(bare);
    await env.ctx.store.delete('routine_state', routine.id);

    expect((await env.routines.get(env.user.id, routine.id)).nextRunAt).toBeUndefined();
    await env.scheduler.tick();
    expect((await env.routines.get(env.user.id, routine.id)).nextRunAt).toBe(iso(START + 5 * MIN));
  });
});
