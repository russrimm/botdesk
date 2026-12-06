import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LIMITS, type Routine, type RoutineRun } from '@botdesk/shared';
import { createHubApp } from '../server';
import { routineRoutes } from './routes';
import { every, makeRoutineEnv, webhook, type RoutineEnv } from './testing';

let env: RoutineEnv;
let app: FastifyInstance;
beforeEach(async () => {
  env = await makeRoutineEnv();
  app = await createHubApp(env.ctx, { tables: [routineRoutes()], plugins: [] });
});
afterEach(async () => {
  await app.close();
  await env.close();
});

const asBob = { 'x-botdesk-dev-user': 'bob' };
const api = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  headers?: Record<string, string>,
) =>
  app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    ...(headers ? { headers } : {}),
  });

const body = (overrides: Record<string, unknown> = {}) => ({
  botId: env.bot.id,
  name: 'Morning briefing',
  instruction: 'Summarize my calendar.',
  triggers: [every(60)],
  ...overrides,
});

const create = async (overrides: Record<string, unknown> = {}): Promise<Routine> => {
  const res = await api('POST', '/api/routines', body(overrides));
  expect(res.statusCode).toBe(200);
  return (res.json() as { routine: Routine }).routine;
};

describe('routine REST API', () => {
  it('creates, lists, filters by bot, updates and deletes routines', async () => {
    const routine = await create();
    expect(routine).toMatchObject({
      userId: env.user.id,
      botId: env.bot.id,
      name: 'Morning briefing',
      instruction: 'Summarize my calendar.',
      paused: false,
      skillIds: [],
    });
    expect(routine.id).toMatch(/^rtn_/);
    expect(routine.nextRunAt).toBeTruthy();
    expect(Object.keys(routine)).not.toContain('dueAt');

    const second = await env.addBot('Second');
    await create({ botId: second.id, name: 'Other bot' });
    expect(
      ((await api('GET', '/api/routines')).json() as { routines: Routine[] }).routines,
    ).toHaveLength(2);
    const filtered = (await api('GET', `/api/routines?botId=${second.id}`)).json() as {
      routines: Routine[];
    };
    expect(filtered.routines.map((r) => r.name)).toEqual(['Other bot']);

    const patched = await api('PATCH', `/api/routines/${routine.id}`, {
      name: 'Evening briefing',
      instruction: 'Summarize tomorrow.',
    });
    expect(patched.json()).toMatchObject({
      routine: { id: routine.id, name: 'Evening briefing', instruction: 'Summarize tomorrow.' },
    });

    expect((await api('DELETE', `/api/routines/${routine.id}`)).json()).toEqual({ ok: true });
    expect((await api('GET', `/api/routines/${routine.id}/runs`)).statusCode).toBe(404);
    expect(
      ((await api('GET', '/api/routines')).json() as { routines: Routine[] }).routines,
    ).toHaveLength(1);
  });

  it('publishes routine events to the owner', async () => {
    const routine = await create();
    await api('PATCH', `/api/routines/${routine.id}`, { name: 'Renamed' });
    await api('DELETE', `/api/routines/${routine.id}`);
    expect(env.events.map((e) => e.type)).toEqual([
      'routine.updated',
      'routine.updated',
      'routine.deleted',
    ]);
  });

  it('pauses and resumes, and Test starts a real flagged run', async () => {
    const routine = await create({ triggers: [every(60), webhook()] });
    const paused = (await api('POST', `/api/routines/${routine.id}/pause`)).json() as {
      routine: Routine;
    };
    expect(paused.routine.paused).toBe(true);
    expect(paused.routine.nextRunAt).toBeUndefined();
    const resumed = (await api('POST', `/api/routines/${routine.id}/resume`)).json() as {
      routine: Routine;
    };
    expect(resumed.routine.paused).toBe(false);
    expect(resumed.routine.nextRunAt).toBeTruthy();

    const test = (await api('POST', `/api/routines/${routine.id}/test`)).json() as {
      run: RoutineRun;
    };
    expect(test.run).toMatchObject({
      routineId: routine.id,
      status: 'running',
      test: true,
      trigger: 'Test',
    });
    await env.routines.flush();
    const runs = (await api('GET', `/api/routines/${routine.id}/runs`)).json() as {
      runs: RoutineRun[];
    };
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({ id: test.run.id, status: 'succeeded', test: true });
    expect(env.runs.requests[0]).toMatchObject({
      origin: 'routine',
      background: true,
      input: 'Summarize my calendar.',
    });
  });

  it('answers validation problems with a 400 and a message the UI can show', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: '   ' }, /name/i],
      [{ instruction: '' }, /what to do/i],
      [
        { triggers: [{ type: 'schedule', everyMinutes: 1, timezone: 'UTC' }] },
        /at least 5 minutes|5 minutes/,
      ],
      [{ triggers: [{ type: 'schedule', cron: '* * * * *', timezone: 'UTC' }] }, /every 5 minutes/],
      [{ triggers: [{ type: 'schedule', cron: 'nonsense', timezone: 'UTC' }] }, /cron/i],
      [
        {
          triggers: Array.from({ length: LIMITS.routines.triggersPerRoutine + 1 }, () => every(60)),
        },
        /at most \d+ triggers/i,
      ],
    ];
    for (const [overrides, message] of cases) {
      const res = await api('POST', '/api/routines', body(overrides));
      expect(res.statusCode, JSON.stringify(overrides)).toBe(400);
      expect(res.json().error.message).toMatch(message);
    }
    expect((await api('POST', '/api/routines', body({ botId: 'bot_unknown' }))).statusCode).toBe(
      404,
    );
    const malformed = await api('POST', '/api/routines', { name: 'No bot' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('bad_request');
  });

  it('enforces the 50 routines per bot limit', async () => {
    for (let i = 0; i < LIMITS.routines.perBot; i += 1)
      await create({ name: `Routine ${i}`, triggers: [webhook()] });
    const res = await api(
      'POST',
      '/api/routines',
      body({ name: 'One too many', triggers: [webhook()] }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'limit_exceeded',
      message: expect.stringContaining('50'),
    });
  });

  it('keeps routines private to their owner', async () => {
    const routine = await create({ triggers: [webhook()] });
    expect(
      ((await api('GET', '/api/routines', undefined, asBob)).json() as { routines: Routine[] })
        .routines,
    ).toEqual([]);
    for (const [method, url] of [
      ['PATCH', `/api/routines/${routine.id}`],
      ['DELETE', `/api/routines/${routine.id}`],
      ['POST', `/api/routines/${routine.id}/pause`],
      ['POST', `/api/routines/${routine.id}/resume`],
      ['POST', `/api/routines/${routine.id}/test`],
      ['GET', `/api/routines/${routine.id}/runs`],
      ['GET', `/api/routines/${routine.id}/webhook`],
      ['POST', `/api/routines/${routine.id}/webhook/rotate`],
    ] as const) {
      const res = await api(
        method,
        url,
        method === 'PATCH' ? { name: 'Mine now' } : undefined,
        asBob,
      );
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    // bob cannot put a routine on alice's bot either
    const stolen = await api('POST', '/api/routines', body(), asBob);
    expect(stolen.statusCode).toBe(404);
    expect((await env.routines.get(env.user.id, routine.id)).name).toBe('Morning briefing');
    expect(env.runs.requests).toHaveLength(0);
  });

  it('shows the webhook URL, never the key, and the key only when it is rotated', async () => {
    const routine = await create({ triggers: [webhook()] });
    const before = (await api('GET', `/api/routines/${routine.id}/webhook`)).json();
    expect(before).toEqual({
      url: expect.stringMatching(new RegExp(`/hooks/${routine.id}$`)),
      hasKey: false,
    });
    const rotated = (await api('POST', `/api/routines/${routine.id}/webhook/rotate`)).json() as {
      url: string;
      key: string;
    };
    expect(Object.keys(rotated).sort()).toEqual(['key', 'url']);
    expect(rotated.key).toMatch(/^bdk_/);
    const after = (await api('GET', `/api/routines/${routine.id}/webhook`)).json();
    expect(after).toEqual({ url: rotated.url, hasKey: true });
    expect(JSON.stringify([await api('GET', '/api/routines'), after])).not.toContain(rotated.key);
    expect(JSON.stringify(env.events)).not.toContain(rotated.key);
  });

  it('refuses a webhook key for a routine without a webhook or event trigger', async () => {
    const routine = await create();
    const res = await api('POST', `/api/routines/${routine.id}/webhook/rotate`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/webhook/i);
  });
});
