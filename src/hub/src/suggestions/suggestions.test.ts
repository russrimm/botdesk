import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LIMITS, type Routine, type RoutineTrigger, type Suggestion } from '@botdesk/shared';
import { ConnectorServiceImpl } from '../connectors/service';
import { every, webhook } from '../routines/testing';
import { createHubApp } from '../server';
import { registerService, SERVICE_KEYS } from '../services/types';
import { suggestionRoutes } from './routes';
import { DESCRIPTION_MAX, MAX_PENDING, TITLE_MAX, type SuggestionDraft } from './service';
import { makeSuggestionEnv, type SuggestionEnv } from './testing';

let env: SuggestionEnv;
beforeEach(async () => {
  env = await makeSuggestionEnv();
});
afterEach(() => env.close());

const watchPage = (url = 'https://shop.example.com/item'): RoutineTrigger => ({
  type: 'watch',
  target: { kind: 'web', url },
  intervalMinutes: 30,
});

let counter = 0;
const draft = (overrides: Partial<SuggestionDraft> = {}): SuggestionDraft => {
  counter += 1;
  return {
    botId: env.bot.id,
    kind: 'routine',
    title: `Check the price every Monday ${counter}`,
    description:
      'I noticed you asked about this twice. I can check each Monday and tell you if it drops.',
    payload: { name: 'Monday price check', everyMinutes: 10_080 },
    fingerprint: `routine:test-${counter}`,
    ...overrides,
  };
};

async function propose(overrides: Partial<SuggestionDraft> = {}): Promise<Suggestion> {
  const result = await env.suggestions.propose(env.user.id, draft(overrides));
  if (!result.created) throw new Error(`not created: ${result.reason}`);
  return result.suggestion;
}

const rejection = async (
  promise: Promise<unknown>,
): Promise<{ code: string; message: string; status: number }> => {
  try {
    await promise;
  } catch (err) {
    return err as { code: string; message: string; status: number };
  }
  throw new Error('expected a rejection');
};

describe('proposing suggestions', () => {
  it('stores a pending suggestion, tells the UI and lists it newest first in every state', async () => {
    const first = await propose({ title: 'First idea' });
    env.advance(1000);
    await new Promise((resolve) => setTimeout(resolve, 5)); // createdAt is the real clock
    const second = await propose({ title: 'Second idea' });
    expect(first).toMatchObject({
      userId: env.user.id,
      botId: env.bot.id,
      kind: 'routine',
      status: 'pending',
      title: 'First idea',
    });
    expect(first.id).toMatch(/^sug_/);
    expect(Object.keys(first)).not.toContain('fingerprint');

    await env.suggestions.dismiss(env.user.id, first.id);
    const listed = await env.suggestions.list(env.user.id);
    expect(listed.map((s) => [s.title, s.status])).toEqual([
      ['Second idea', 'pending'],
      ['First idea', 'dismissed'],
    ]);
    expect(
      env.events
        .filter((e) => e.type === 'suggestion.updated')
        .map((e) => (e.type === 'suggestion.updated' ? e.suggestion.id : '')),
    ).toEqual([first.id, second.id, first.id]);
  });

  it('proposing never creates a routine, installs a connector or runs the bot', async () => {
    await propose();
    expect(await env.routines.list(env.user.id)).toEqual([]);
    expect(env.runs.requests).toEqual([]);
    expect(env.skills.items).toEqual([]);
  });

  it('refuses invalid suggestions so everything pending can really be accepted', async () => {
    const cases: [Partial<SuggestionDraft>, RegExp][] = [
      [{ kind: 'nonsense' as never }, /kind/i],
      [{ title: '  ' }, /title/i],
      [{ title: 'x'.repeat(TITLE_MAX + 1) }, /title/i],
      [{ description: '' }, /description/i],
      [{ description: 'x'.repeat(DESCRIPTION_MAX + 1) }, /description/i],
      [{ payload: {} }, /schedule or triggers/i],
      [{ payload: { routineId: 'rtn_1' } }, /triggers to add/i],
      [{ payload: [] as never }, /object/i],
      [{ payload: { name: 'x', everyMinutes: 60, blob: 'y'.repeat(9000) } }, /too large/i],
      [{ kind: 'connector', payload: {} }, /connector/i],
      [{ kind: 'connector', payload: { catalogId: 'not-in-the-catalog' } }, /catalog/i],
      [{ kind: 'skill', payload: { name: 'Only a name' } }, /description|instructions/i],
    ];
    for (const [overrides, message] of cases) {
      const err = await rejection(env.suggestions.propose(env.user.id, draft(overrides)));
      expect(err.code, JSON.stringify(overrides).slice(0, 80)).toBe('bad_request');
      expect(err.message).toMatch(message);
    }
    expect(await env.suggestions.list(env.user.id)).toEqual([]);
  });

  it("only proposes for the user's own bots", async () => {
    const bob = await env.otherUser('bob');
    const err = await rejection(env.suggestions.propose(env.user.id, draft({ botId: bob.bot.id })));
    expect(err.code).toBe('not_found');
  });

  it('de-duplicates by fingerprint in every state, so a dismissed idea does not come back', async () => {
    const first = await propose({ fingerprint: 'routine:same' });
    expect(
      await env.suggestions.propose(env.user.id, draft({ fingerprint: 'routine:same' })),
    ).toEqual({ created: false, reason: 'duplicate' });
    await env.suggestions.dismiss(env.user.id, first.id);
    expect(
      await env.suggestions.propose(env.user.id, draft({ fingerprint: 'routine:same' })),
    ).toEqual({ created: false, reason: 'duplicate' });
    expect(await env.suggestions.list(env.user.id)).toHaveLength(1);
  });

  it('stops proposing while too many are waiting for an answer', async () => {
    for (let i = 0; i < MAX_PENDING; i += 1) await propose();
    expect(await env.suggestions.propose(env.user.id, draft())).toEqual({
      created: false,
      reason: 'too_many_pending',
    });
    const [oldest] = (await env.suggestions.list(env.user.id)).slice(-1);
    await env.suggestions.dismiss(env.user.id, oldest!.id);
    expect((await env.suggestions.propose(env.user.id, draft())).created).toBe(true);
  });

  it('keeps only the newest handled suggestions as history', async () => {
    for (let i = 0; i < 103; i += 1) {
      const suggestion = await propose();
      await env.suggestions.dismiss(env.user.id, suggestion.id);
    }
    await propose(); // pruning happens when a new one is stored
    const all = await env.suggestions.list(env.user.id);
    expect(all.filter((s) => s.status === 'dismissed').length).toBeLessThanOrEqual(101);
    expect(all.filter((s) => s.status === 'pending')).toHaveLength(1);
  });
});

describe('accepting a routine suggestion', () => {
  it('creates the routine the human agreed to, with the saved instruction and a schedule in their time zone', async () => {
    const suggestion = await propose({
      title: 'Check the price every Monday',
      description: 'I can check each Monday morning and tell you if it drops.',
      payload: {
        name: 'Monday chair price check',
        instruction: 'Open the shop page and report the price.',
        everyMinutes: 10_080,
      },
    });
    expect(await env.routines.list(env.user.id)).toEqual([]);

    const accepted = await env.suggestions.accept(env.user.id, suggestion.id);
    expect(accepted).toMatchObject({ id: suggestion.id, status: 'accepted' });
    const [routine] = await env.routines.list(env.user.id);
    expect(routine).toMatchObject({
      botId: env.bot.id,
      name: 'Monday chair price check',
      instruction: 'Open the shop page and report the price.',
      paused: false,
      triggers: [{ type: 'schedule', everyMinutes: 10_080, timezone: 'America/Chicago' }],
    });
    expect(env.events.at(-1)).toMatchObject({
      type: 'suggestion.updated',
      suggestion: { id: suggestion.id, status: 'accepted' },
    });
    expect(env.runs.requests).toEqual([]);
    expect(env.audit.records.map((r) => r.kind)).toContain('suggestion.accepted');
  });

  it('falls back to the title and the description when the payload has no name or instruction (what the PWA mock does)', async () => {
    const suggestion = await propose({
      title: 'Run this every weekday at 9 AM',
      description: 'Check my calendar and message me the result.',
      payload: { name: 'Weekday morning check', everyMinutes: 1440 },
    });
    await env.suggestions.accept(env.user.id, suggestion.id);
    const [routine] = await env.routines.list(env.user.id);
    expect(routine).toMatchObject({
      name: 'Weekday morning check',
      instruction: 'Check my calendar and message me the result.',
    });
    const untitled = await propose({
      title: 'Look at the news',
      description: 'Read the headlines.',
      payload: { everyMinutes: 60 },
    });
    await env.suggestions.accept(env.user.id, untitled.id);
    expect((await env.routines.list(env.user.id)).map((r) => r.name)).toContain('Look at the news');
  });

  it('supports cron schedules and full trigger lists', async () => {
    const cron = await propose({
      payload: { name: 'Cron one', cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' },
    });
    await env.suggestions.accept(env.user.id, cron.id);
    const triggers = await propose({
      payload: { name: 'Hooked', triggers: [webhook(), watchPage()] },
    });
    await env.suggestions.accept(env.user.id, triggers.id);
    const routines = await env.routines.list(env.user.id);
    expect(routines.find((r) => r.name === 'Cron one')?.triggers).toEqual([
      { type: 'schedule', cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' },
    ]);
    expect(routines.find((r) => r.name === 'Hooked')?.triggers.map((t) => t.type)).toEqual([
      'webhook',
      'watch',
    ]);
  });

  it('applies the same validation and limits as creating a routine, and stays pending when that fails', async () => {
    const tooOften = await propose({ payload: { name: 'Too often', everyMinutes: 1 } });
    const err = await rejection(env.suggestions.accept(env.user.id, tooOften.id));
    expect(err).toMatchObject({ code: 'bad_request', status: 400 });
    expect(err.message).toMatch(/at least 5 minutes/);
    expect((await env.suggestions.get(env.user.id, tooOften.id)).status).toBe('pending');

    const noSchedule = await propose({
      payload: { name: 'No schedule', triggers: undefined, routineId: undefined, cron: ' ' },
    });
    expect((await rejection(env.suggestions.accept(env.user.id, noSchedule.id))).message).toMatch(
      /does not say when/,
    );

    for (let i = 0; i < LIMITS.routines.perBot; i += 1)
      await env.routines.create(env.user.id, {
        botId: env.bot.id,
        name: `R${i}`,
        instruction: 'x',
        triggers: [webhook()],
      });
    const overLimit = await propose({ payload: { name: 'One too many', everyMinutes: 60 } });
    expect((await rejection(env.suggestions.accept(env.user.id, overLimit.id))).code).toBe(
      'limit_exceeded',
    );
    expect((await env.suggestions.get(env.user.id, overLimit.id)).status).toBe('pending');
    await env.suggestions.dismiss(env.user.id, overLimit.id);
  });

  it('accepts only once, even when two requests race', async () => {
    const suggestion = await propose({ payload: { name: 'Once only', everyMinutes: 60 } });
    const results = await Promise.allSettled([
      env.suggestions.accept(env.user.id, suggestion.id),
      env.suggestions.accept(env.user.id, suggestion.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: 'conflict', status: 409 });
    expect(await env.routines.list(env.user.id)).toHaveLength(1);
  });
});

describe('suggestions that change an existing routine', () => {
  async function pollingRoutine(): Promise<Routine> {
    return env.routines.create(env.user.id, {
      botId: env.bot.id,
      name: 'Price watcher',
      instruction: 'Check https://shop.example.com/item and see if the price changed.',
      triggers: [every(60), webhook()],
    });
  }

  it('adds the new triggers and drops the schedule when accepted', async () => {
    const routine = await pollingRoutine();
    const suggestion = await propose({
      payload: { routineId: routine.id, addTriggers: [watchPage()], dropSchedules: true },
    });
    await env.suggestions.accept(env.user.id, suggestion.id);
    const updated = await env.routines.get(env.user.id, routine.id);
    expect(updated.triggers.map((t) => t.type)).toEqual(['webhook', 'watch']);
    expect(updated.nextRunAt).toBeUndefined();
    expect(env.runs.requests).toEqual([]);
  });

  it('keeps the schedule when it is not asked to drop it', async () => {
    const routine = await pollingRoutine();
    const suggestion = await propose({
      payload: { routineId: routine.id, addTriggers: [watchPage()] },
    });
    await env.suggestions.accept(env.user.id, suggestion.id);
    expect((await env.routines.get(env.user.id, routine.id)).triggers.map((t) => t.type)).toEqual([
      'schedule',
      'webhook',
      'watch',
    ]);
  });

  it('retires the suggestion when its routine is gone', async () => {
    const routine = await pollingRoutine();
    const suggestion = await propose({
      payload: { routineId: routine.id, addTriggers: [watchPage()], dropSchedules: true },
    });
    await env.routines.remove(env.user.id, routine.id);
    const err = await rejection(env.suggestions.accept(env.user.id, suggestion.id));
    expect(err).toMatchObject({ code: 'not_found', status: 404 });
    expect(err.message).toMatch(/no longer exists/);
    expect((await env.suggestions.get(env.user.id, suggestion.id)).status).toBe('dismissed');
  });

  it('cannot touch a routine of another user', async () => {
    const bob = await env.otherUser('bob');
    const theirs = await env.routines.create(bob.user.id, {
      botId: bob.bot.id,
      name: "Bob's",
      instruction: 'x',
      triggers: [every(60)],
    });
    const suggestion = await propose({
      payload: { routineId: theirs.id, addTriggers: [watchPage()], dropSchedules: true },
    });
    expect((await rejection(env.suggestions.accept(env.user.id, suggestion.id))).code).toBe(
      'not_found',
    );
    expect((await env.routines.get(bob.user.id, theirs.id)).triggers.map((t) => t.type)).toEqual([
      'schedule',
    ]);
  });
});

describe('accepting connector and skill suggestions', () => {
  it('installs the catalog connector (it still needs the user to sign in) and treats "already installed" as done', async () => {
    const connectors = new ConnectorServiceImpl(env.ctx, { now: () => env.clock.now });
    registerService(env.ctx, SERVICE_KEYS.connectors, connectors);
    const suggestion = await propose({
      kind: 'connector',
      title: 'Connect Linear',
      description: 'You work in Linear a lot.',
      payload: { catalogId: 'linear' },
    });
    await env.suggestions.accept(env.user.id, suggestion.id);
    const [connector] = await connectors.list(env.user.id);
    expect(connector).toMatchObject({ kind: 'catalog', catalogId: 'linear', status: 'needs_auth' });

    const again = await propose({
      kind: 'connector',
      title: 'Connect Linear again',
      description: 'Still there.',
      payload: { catalogId: 'linear' },
    });
    expect((await env.suggestions.accept(env.user.id, again.id)).status).toBe('accepted');
    expect(await connectors.list(env.user.id)).toHaveLength(1);
    await connectors.closeAll();
  });

  it('saves a suggested skill as a DRAFT for the human to review', async () => {
    const suggestion = await propose({
      kind: 'skill',
      title: 'Save the weekly expense routine as a skill',
      description: 'You do the same five steps every Friday.',
      payload: {
        name: 'Weekly expenses',
        description: 'Use on Fridays to file expenses.',
        instructions: '1. Open the portal.\n2. Upload receipts.',
      },
    });
    await env.suggestions.accept(env.user.id, suggestion.id);
    expect(env.skills.items).toHaveLength(1);
    expect(env.skills.items[0]).toMatchObject({
      name: 'Weekly expenses',
      source: 'bot',
      draft: true,
    });
  });
});

describe('dismissing and ownership', () => {
  it('dismisses once, idempotently, and an accepted suggestion cannot be dismissed', async () => {
    const suggestion = await propose();
    expect((await env.suggestions.dismiss(env.user.id, suggestion.id)).status).toBe('dismissed');
    expect((await env.suggestions.dismiss(env.user.id, suggestion.id)).status).toBe('dismissed');
    expect(await rejection(env.suggestions.accept(env.user.id, suggestion.id))).toMatchObject({
      code: 'conflict',
      status: 409,
    });
    expect(await env.routines.list(env.user.id)).toEqual([]);

    const accepted = await propose({ payload: { name: 'A', everyMinutes: 60 } });
    await env.suggestions.accept(env.user.id, accepted.id);
    expect(await rejection(env.suggestions.dismiss(env.user.id, accepted.id))).toMatchObject({
      code: 'conflict',
    });
  });

  it('keeps suggestions private to their owner', async () => {
    const suggestion = await propose();
    const bob = await env.otherUser('bob');
    expect(await env.suggestions.list(bob.user.id)).toEqual([]);
    for (const call of [
      () => env.suggestions.get(bob.user.id, suggestion.id),
      () => env.suggestions.accept(bob.user.id, suggestion.id),
      () => env.suggestions.dismiss(bob.user.id, suggestion.id),
    ]) {
      expect(await rejection(call())).toMatchObject({ code: 'not_found', status: 404 });
    }
    expect((await env.suggestions.get(env.user.id, suggestion.id)).status).toBe('pending');
  });

  it('removes the suggestions of a deleted bot', async () => {
    const other = await env.addBot('Second');
    await propose({ botId: other.id });
    await propose();
    expect(await env.suggestions.removeForBot(other.id)).toBe(1);
    expect(await env.suggestions.list(env.user.id)).toHaveLength(1);
  });
});

describe('suggestion REST API', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await createHubApp(env.ctx, { tables: [suggestionRoutes()], plugins: [] });
  });
  afterEach(() => app.close());

  it('lists, accepts and dismisses over HTTP with the documented shapes and status codes', async () => {
    const a = await propose({ title: 'Idea A', payload: { name: 'Idea A', everyMinutes: 60 } });
    const b = await propose({ title: 'Idea B' });

    const listed = (await app.inject({ method: 'GET', url: '/api/suggestions' })).json() as {
      suggestions: Suggestion[];
    };
    expect(listed.suggestions.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());

    const accepted = await app.inject({ method: 'POST', url: `/api/suggestions/${a.id}/accept` });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ suggestion: { ...a, status: 'accepted' } });
    expect(
      (await app.inject({ method: 'POST', url: `/api/suggestions/${a.id}/accept` })).statusCode,
    ).toBe(409);

    const dismissed = await app.inject({ method: 'POST', url: `/api/suggestions/${b.id}/dismiss` });
    expect(dismissed.json()).toEqual({ suggestion: { ...b, status: 'dismissed' } });
    expect(
      (
        (await app.inject({ method: 'GET', url: '/api/suggestions' })).json() as {
          suggestions: Suggestion[];
        }
      ).suggestions
        .map((s) => s.status)
        .sort(),
    ).toEqual(['accepted', 'dismissed']);
  });

  it("answers 404 for unknown ids and for another user's suggestion", async () => {
    const a = await propose();
    expect(
      (await app.inject({ method: 'POST', url: '/api/suggestions/sug_missing/accept' })).statusCode,
    ).toBe(404);
    const asBob = { 'x-botdesk-dev-user': 'bob' };
    expect(
      (await app.inject({ method: 'POST', url: `/api/suggestions/${a.id}/accept`, headers: asBob }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/suggestions/${a.id}/dismiss`,
          headers: asBob,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        (await app.inject({ method: 'GET', url: '/api/suggestions', headers: asBob })).json() as {
          suggestions: Suggestion[];
        }
      ).suggestions,
    ).toEqual([]);
  });

  it('turns a failing accept into the validation error and leaves the suggestion pending', async () => {
    const a = await propose({ payload: { name: 'Too often', everyMinutes: 2 } });
    const res = await app.inject({ method: 'POST', url: `/api/suggestions/${a.id}/accept` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/at least 5 minutes/);
    expect((await env.suggestions.get(env.user.id, a.id)).status).toBe('pending');
  });
});
