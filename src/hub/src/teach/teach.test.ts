import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { reply, ScriptedModel, SKILL_LIMITS } from '@botdesk/agent';
import {
  BotdeskError,
  LIMITS,
  type Recording,
  type ScreenState,
  type TargetDescription,
} from '@botdesk/shared';
import { createHubApp } from '../server';
import { captureLogger } from '../ports/features/testing';
import { teachRoutes } from './routes';
import { RECORDINGS_COLLECTION, stopWarnings, type RecordingDoc } from './service';
import { click, makeTeachEnv, press, START_URL, typed, type TeachEnv } from './testing';

const ORIGIN = 'https://app.example.com';
const at = (extra: Partial<TargetDescription>): TargetDescription => ({
  origin: ORIGIN,
  url: START_URL,
  ...extra,
});
const FIELD = (name: string, extra: Partial<TargetDescription> = {}): TargetDescription =>
  at({ tag: 'input', type: 'text', name, ...extra });
const PASSWORD = 'Tr0ub4dor&3-horse-staple';

let env: TeachEnv;
let logs: string[];
beforeEach(async () => {
  const { log, lines } = captureLogger();
  logs = lines;
  env = await makeTeachEnv({ overrides: { log } });
});
afterEach(() => env.close());

/** Start a recording and describe what is under the pointer at a few positions. */
async function begin(
  description = 'Sign in and search the docs',
): Promise<{ recording: Recording; screen: ScreenState; warnings: string[] }> {
  const started = await env.recordings.start(env.user.id, env.bot.id, { description });
  const sid = started.screen.id;
  env.fake.setTarget(sid, 100, 100, FIELD('Username'));
  env.fake.setTarget(sid, 100, 150, FIELD('Password', { type: 'password', isPassword: true }));
  env.fake.setTarget(
    sid,
    100,
    200,
    at({
      tag: 'button',
      type: 'submit',
      name: 'Sign in',
      isSubmit: true,
      formAction: `${ORIGIN}/session?csrf=zzz`,
    }),
  );
  env.fake.setTarget(sid, 100, 300, FIELD('Search'));
  env.fake.setTarget(
    sid,
    300,
    300,
    at({ tag: 'a', role: 'link', name: 'Pricing', href: `${ORIGIN}/pricing?utm=1` }),
  );
  return started;
}

const statuses = (): string[] =>
  env.events.flatMap((e) => (e.type === 'recording.updated' ? [e.recording.status] : []));

describe('starting a recording', () => {
  it("opens the bot's screen, hands control to the human and answers with the recording, the screen and a warning", async () => {
    const started = await begin();
    expect(env.computers.ensured).toEqual([{ userId: env.user.id, botId: env.bot.id }]);
    expect(env.takeovers.calls).toEqual([`take:${started.screen.id}`]);
    expect(started.screen).toMatchObject({
      id: expect.any(String),
      botId: env.bot.id,
      controller: 'human',
      url: START_URL,
    });
    expect(started.recording).toMatchObject({
      userId: env.user.id,
      botId: env.bot.id,
      screenId: started.screen.id,
      description: 'Sign in and search the docs',
      status: 'recording',
      maxMs: LIMITS.teach.maxRecordingMs,
    });
    expect(started.recording.id).toMatch(/^rec_/);
    expect(started.warnings.join(' ')).toMatch(/passwords .* never recorded/i);
    expect(statuses()).toEqual(['recording']);
    expect(env.audit.records.map((r) => r.kind)).toEqual(['teach.started']);
  });

  it("refuses an empty description, someone else's bot and a second recording at the same time", async () => {
    await expect(
      env.recordings.start(env.user.id, env.bot.id, { description: '   ' }),
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(env.recordings.start(env.user.id, env.bot.id, {})).rejects.toMatchObject({
      code: 'bad_request',
    });
    const bob = await env.otherUser('bob');
    await expect(
      env.recordings.start(env.user.id, bob.bot.id, { description: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(env.computers.ensured).toEqual([]);

    await begin();
    await expect(
      env.recordings.start(env.user.id, env.bot.id, { description: 'another' }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
  });

  it('lets a new recording start as soon as the previous one was stopped (even while it is still being drafted)', async () => {
    const first = await begin();
    await env.input(click(300, 300));
    await env.recordings.stop(env.user.id, first.recording.id);
    const second = await env.recordings.start(env.user.id, env.bot.id, {
      description: 'Another task',
    });
    expect(second.recording.id).not.toBe(first.recording.id);
    await env.recordings.whenIdle();
    expect((await env.recordings.get(env.user.id, first.recording.id)).status).toBe('ready');
  });

  it('does not leave anything behind when the computer is unavailable or take-over fails', async () => {
    env.computers.failNext = new BotdeskError(
      'computer_unavailable',
      'The computer could not be started: boom',
      503,
    );
    await expect(
      env.recordings.start(env.user.id, env.bot.id, { description: 'x' }),
    ).rejects.toMatchObject({ code: 'computer_unavailable', status: 503 });
    expect(env.takeovers.calls).toEqual([]);
    expect(await env.ctx.store.list(RECORDINGS_COLLECTION)).toEqual([]);

    env.takeovers.failNext = new BotdeskError(
      'conflict',
      'The Bot is working on that screen.',
      409,
    );
    await expect(
      env.recordings.start(env.user.id, env.bot.id, { description: 'x' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await env.ctx.store.list(RECORDINGS_COLLECTION)).toEqual([]);
    // and a later start works
    expect(
      (await env.recordings.start(env.user.id, env.bot.id, { description: 'x' })).recording.status,
    ).toBe('recording');
  });

  it('warns when the computer cannot describe elements, because typed text then cannot be recorded', async () => {
    Object.defineProperty(env.fake, 'describeAt', { value: undefined });
    const started = await env.recordings.start(env.user.id, env.bot.id, { description: 'x' });
    expect(started.warnings.join(' ')).toMatch(/cannot describe what you click on/);
  });
});

describe('a demonstration becomes a draft skill', () => {
  it('stop answers at once with "processing"; the draft follows with recording.updated and a notification', async () => {
    const started = await begin('Search the docs for pricing');
    env.fake.navigate(started.screen.id, 'https://docs.example.com/guide?utm=1', 'Guide');
    await env.input(click(100, 300), ...[typed('pricing')], press('Enter'), click(300, 300));
    const stop = await env.recordings.stop(env.user.id, started.recording.id);
    expect(stop.recording).toMatchObject({ id: started.recording.id, status: 'processing' });
    expect(stop.recording.skillId).toBeUndefined();
    expect(env.takeovers.calls).toEqual([
      `take:${started.screen.id}`,
      `release:${started.screen.id}`,
    ]);
    expect(env.fake.getController(started.screen.id)).toBe('idle');

    await env.recordings.whenIdle();
    const done = await env.recordings.get(env.user.id, started.recording.id);
    expect(done.status).toBe('ready');
    expect(done.skillId).toBeTruthy();
    expect(statuses()).toEqual(['recording', 'processing', 'ready']);

    expect(env.skills.items).toHaveLength(1);
    const skill = env.skills.items[0]!;
    expect(skill).toMatchObject({ id: done.skillId, source: 'taught', draft: true });
    expect(skill.description).toMatch(/search the docs for pricing/i);
    expect(skill.instructions).toContain('Type "pricing" into the "Search" field.');
    expect(skill.instructions).toContain('Press Enter.');
    expect(skill.instructions).toContain('Click the "Pricing" link');
    expect(skill.instructions).toContain('https://docs.example.com/guide'); // the end page, without the query string
    expect(skill.instructions).not.toContain('utm=1');
    expect(skill.instructions).toContain('Start at https://app.example.com/login');

    expect(env.notifications.sent).toEqual([
      expect.objectContaining({
        userId: env.user.id,
        botId: env.bot.id,
        kind: 'done',
        title: 'Your draft skill is ready',
      }),
    ]);
    expect(env.audit.records.map((r) => r.kind)).toEqual(['teach.started', 'teach.ready']);
  });

  it('stopping twice (or for a finished recording) just returns the recording', async () => {
    const started = await begin();
    await env.input(click(300, 300));
    await env.recordings.stop(env.user.id, started.recording.id);
    const again = await env.recordings.stop(env.user.id, started.recording.id);
    expect(['processing', 'ready']).toContain(again.recording.status);
    await env.recordings.whenIdle();
    expect((await env.recordings.stop(env.user.id, started.recording.id)).recording.status).toBe(
      'ready',
    );
    expect(env.skills.items).toHaveLength(1);
  });

  it('adds a step for a navigation the human did on their own and ignores the one a click caused', async () => {
    const started = await begin();
    await env.input(click(300, 300));
    env.fake.navigate(started.screen.id, 'https://app.example.com/pricing', 'Pricing'); // right after the click
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();
    expect(env.skills.items[0]?.instructions).not.toContain('Open https://app.example.com/pricing');
  });

  it('fails with a clear message when nothing was demonstrated, and still hands the screen back', async () => {
    const started = await begin();
    const stop = await env.recordings.stop(env.user.id, started.recording.id);
    expect(stop.recording.status).toBe('processing');
    await env.recordings.whenIdle();
    const failed = await env.recordings.get(env.user.id, started.recording.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/Nothing was recorded/),
    });
    expect(env.skills.items).toEqual([]);
    expect(env.fake.getController(started.screen.id)).toBe('idle');
    expect(statuses()).toEqual(['recording', 'processing', 'failed']);
    expect(env.notifications.sent[0]).toMatchObject({ kind: 'error' });
  });

  it('fails the recording (not the hub) when the skill cannot be saved', async () => {
    env.skills.save = async () => {
      throw new BotdeskError('limit_exceeded', 'You can have at most 200 skills', 422);
    };
    const started = await begin();
    await env.input(click(300, 300));
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();
    expect(await env.recordings.get(env.user.id, started.recording.id)).toMatchObject({
      status: 'failed',
      error: 'You can have at most 200 skills',
    });
  });

  it('shortens a demonstration that is too long for one skill and says so in the skill', async () => {
    const started = await begin();
    const label = 'A very long field label that makes every single step line quite long indeed';
    env.fake.setTarget(started.screen.id, 100, 300, FIELD(label));
    env.fake.setTarget(started.screen.id, 300, 300, at({ tag: 'button', name: label }));
    for (let i = 0; i < 90; i += 1) {
      await env.input(
        click(100, 300),
        ...typed(`${i} ${'x'.repeat(200)}`),
        press('Enter'),
        click(300, 300),
        { type: 'mouse', action: 'wheel', x: 0, y: 0, deltaY: 50 },
      );
    }
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();
    const skill = env.skills.items[0]!;
    expect(skill.instructions.length).toBeLessThanOrEqual(SKILL_LIMITS.instructionsMax);
    expect(skill.instructions).toContain('only the first steps fit in this skill');
  });

  it('is cut off at the time limit and still produces the draft, telling the user', async () => {
    await env.close();
    env = await makeTeachEnv({ service: { maxMs: 80 } });
    const started = await begin();
    await env.input(click(300, 300));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await env.recordings.whenIdle();
    expect(await env.recordings.get(env.user.id, started.recording.id)).toMatchObject({
      status: 'ready',
      maxMs: 80,
    });
    expect(env.notifications.sent[0]?.body).toMatch(/time limit/);
    expect(env.fake.getController(started.screen.id)).toBe('idle');
    expect(statuses()).toEqual(['recording', 'processing', 'ready']);
  });

  it('keeps recordings private to their owner', async () => {
    const started = await begin();
    const bob = await env.otherUser('bob');
    await expect(env.recordings.stop(bob.user.id, started.recording.id)).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    await expect(env.recordings.get(bob.user.id, started.recording.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(env.recordings.stop(env.user.id, 'rec_missing')).rejects.toMatchObject({
      code: 'not_found',
    });
    expect((await env.recordings.get(env.user.id, started.recording.id)).status).toBe('recording');
  });
});

describe('the input tap', () => {
  it('only listens to the screen being recorded, and stops listening when the recording stops', async () => {
    const started = await begin();
    const sid = started.screen.id;
    env.recordings.onHumanInput({
      userId: 'someone-else',
      screenId: sid,
      event: { type: 'text', text: 'not mine' },
      computer: env.fake,
    });
    env.recordings.onHumanInput({
      userId: env.user.id,
      screenId: 'another-screen',
      event: { type: 'text', text: 'not here' },
      computer: env.fake,
    });
    await env.input(click(100, 300), ...typed('before'));
    await env.recordings.stop(env.user.id, started.recording.id);
    env.recordings.onHumanInput({
      userId: env.user.id,
      screenId: sid,
      event: { type: 'text', text: 'after the stop' },
      computer: env.fake,
    });
    await env.recordings.whenIdle();
    const text = env.skills.items[0]?.instructions ?? '';
    expect(text).toContain('before');
    for (const missing of ['not mine', 'not here', 'after the stop'])
      expect(text).not.toContain(missing);
  });

  it('never throws, whatever it is handed', () => {
    expect(() => env.recordings.onHumanInput(null as never)).not.toThrow();
    expect(() =>
      env.recordings.onHumanInput({
        userId: env.user.id,
        screenId: 'x',
        event: null as never,
        computer: env.fake,
      }),
    ).not.toThrow();
  });
});

describe('secrets never reach a skill, a log or a stored record', () => {
  it('records a sign-in as "use the saved login" and keeps the typed password out of everything', async () => {
    const started = await begin('Sign in and open the dashboard');
    await env.input(
      click(100, 100),
      ...typed('ada@example.com'),
      click(100, 150),
      ...typed(PASSWORD),
      press('Enter'),
    );
    const stop = await env.recordings.stop(env.user.id, started.recording.id);
    expect(stop.warnings.join(' ')).toMatch(/password fields was not recorded/i);
    await env.recordings.whenIdle();

    const skill = env.skills.items[0]!;
    expect(skill.instructions).toContain('vault_fill');
    expect(skill.instructions).toContain('Never type the password yourself');

    const everything = JSON.stringify({
      skills: env.skills.items,
      recordings: await env.ctx.store.list(RECORDINGS_COLLECTION),
      events: env.events,
      audit: env.audit.records,
      notifications: env.notifications.sent,
      artifacts: [...env.artifacts.files.values()].map((f) => ({ name: f.name, mime: f.mime })),
      stop,
      logs,
    });
    for (const fragment of [PASSWORD, 'Tr0ub', 'horse-staple', '&3-'])
      expect(everything).not.toContain(fragment);
    expect(env.audit.records.find((r) => r.kind === 'teach.ready')?.detail).toMatchObject({
      passwordFieldsRedacted: true,
    });
  });

  it('does not record typing it cannot attribute to a field, and warns', async () => {
    const started = await begin();
    await env.input(click(100, 100), ...typed('ada'), press('Tab'), ...typed(PASSWORD));
    const stop = await env.recordings.stop(env.user.id, started.recording.id);
    expect(stop.warnings.join(' ')).toMatch(/could not be identified/);
    await env.recordings.whenIdle();
    expect(JSON.stringify(env.skills.items)).not.toContain('Tr0ub');
    expect(env.skills.items[0]?.instructions).toMatch(/could not be identified|not recorded/);
  });

  it('turns the warnings into plain sentences and says nothing when nothing was held back', () => {
    const clean = {
      passwordChars: 0,
      unknownChars: 0,
      sensitiveChars: 0,
      droppedEvents: 0,
      truncated: false,
    };
    expect(stopWarnings(clean)).toEqual([]);
    expect(
      stopWarnings({
        ...clean,
        passwordChars: 3,
        sensitiveChars: 2,
        droppedEvents: 1,
        truncated: true,
      }),
    ).toHaveLength(4);
  });
});

describe('key frames', () => {
  it("stores a frame at each click and Enter as the user's own artifacts, never at passwords, and keeps them out of the recording", async () => {
    const started = await begin();
    await env.input(
      click(100, 100),
      ...typed('ada'),
      click(100, 150),
      ...typed(PASSWORD),
      press('Enter'),
      click(300, 300),
    );
    await new Promise((resolve) => setTimeout(resolve, 30)); // the human takes a moment before pressing Stop
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();

    // click Username + click Pricing; the password click and Enter-in-password are never photographed
    expect(env.artifacts.files.size).toBe(2);
    for (const file of env.artifacts.files.values()) {
      expect(file).toMatchObject({ userId: env.user.id, mime: 'image/jpeg' });
      expect(file.name).toMatch(/^teach-\d+\.jpg$/);
    }
    const stored = (await env.ctx.store.get<RecordingDoc>(
      RECORDINGS_COLLECTION,
      started.recording.id,
    ))!;
    expect(stored.keyFrames?.map((f) => f.artifactId).sort()).toEqual(
      [...env.artifacts.files.keys()].sort(),
    );
    expect(Object.keys(await env.recordings.get(env.user.id, started.recording.id))).not.toContain(
      'keyFrames',
    );
    expect(JSON.stringify(env.events)).not.toContain('keyFrames');
  });

  it('takes at most 30 frames, and none once the recording has stopped', async () => {
    const started = await begin();
    for (let i = 0; i < 50; i += 1)
      await env.input(...click(300, 300), {
        type: 'mouse',
        action: 'wheel',
        x: 0,
        y: 0,
        deltaY: i % 2 ? 10 : -10,
      });
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();
    const count = env.artifacts.files.size;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(30);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(env.artifacts.files.size).toBe(count);
  });

  it('never fails a recording because a frame could not be taken', async () => {
    env.fake.failNext('screenshot');
    const started = await begin();
    await env.input(click(300, 300));
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();
    expect((await env.recordings.get(env.user.id, started.recording.id)).status).toBe('ready');
  });
});

describe('polishing the draft with a model', () => {
  it("uses the model's rewording when it is safe and falls back to the plain draft when it is not", async () => {
    await env.close();
    env = await makeTeachEnv({ service: { polish: true } });
    const model = new ScriptedModel();
    env.useModel(model);
    const started = await begin('Search the docs for pricing');
    await env.input(click(100, 300), ...typed('pricing'), press('Enter'));
    await env.recordings.stop(env.user.id, started.recording.id);
    await env.recordings.whenIdle();
    // no scripted answer: the model call fails, the plain draft is kept
    expect(env.skills.items[0]).toMatchObject({ draft: true, source: 'taught' });
    expect(model.callsFor('teach_polish').length).toBeGreaterThan(0);
    const plain = env.skills.items[0]!.instructions;

    const second = await env.recordings.start(env.user.id, env.bot.id, {
      description: 'Search the docs for pricing',
    });
    env.fake.setTarget(second.screen.id, 100, 300, FIELD('Search'));
    await env.input(click(100, 300), ...typed('pricing'), press('Enter'));
    await env.recordings.stop(env.user.id, second.recording.id);
    await env.recordings.whenIdle();
    const draft = env.skills.items[1]!;
    expect(draft.instructions).toBe(plain);

    const third = await env.recordings.start(env.user.id, env.bot.id, {
      description: 'Search the docs for pricing',
    });
    env.fake.setTarget(third.screen.id, 100, 300, FIELD('Search'));
    await env.input(click(100, 300), ...typed('pricing'), press('Enter'));
    model.enqueueFor(
      'teach_polish',
      reply.json({
        name: 'Search the docs',
        description: 'Use when the user wants to search the product docs.',
        instructions: plain.replace(
          'Type "pricing" into the "Search" field.',
          'Type {the search words} into the "Search" field.',
        ),
      }),
    );
    await env.recordings.stop(env.user.id, third.recording.id);
    await env.recordings.whenIdle();
    expect(env.skills.items[2]).toMatchObject({
      name: 'Search the docs',
      description: 'Use when the user wants to search the product docs.',
    });
    expect(env.skills.items[2]?.instructions).toContain('{the search words}');
  });
});

describe('lifecycle', () => {
  it('marks recordings that were open when the hub stopped as failed', async () => {
    const stale: RecordingDoc = {
      id: 'rec_stale',
      userId: env.user.id,
      botId: env.bot.id,
      screenId: 'scr_gone',
      description: 'Left open',
      status: 'recording',
      startedAt: new Date().toISOString(),
      maxMs: 1000,
    };
    await env.ctx.store.put(RECORDINGS_COLLECTION, stale);
    await env.ctx.store.put(RECORDINGS_COLLECTION, {
      ...stale,
      id: 'rec_stale2',
      status: 'processing',
    });
    await env.ctx.store.put(RECORDINGS_COLLECTION, { ...stale, id: 'rec_done', status: 'ready' });
    expect(await env.recordings.recoverStale()).toBe(2);
    expect(await env.recordings.get(env.user.id, 'rec_stale')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/restarted/),
    });
    expect((await env.recordings.get(env.user.id, 'rec_done')).status).toBe('ready');
    expect(await env.recordings.recoverStale()).toBe(0);
  });

  it('does not touch the recording that is running right now when recovering', async () => {
    const started = await begin();
    expect(await env.recordings.recoverStale()).toBe(0);
    expect((await env.recordings.get(env.user.id, started.recording.id)).status).toBe('recording');
  });

  it('a deleted bot ends its recording without drafting anything and removes its rows', async () => {
    const started = await begin();
    await env.input(click(300, 300));
    await env.recordings.removeForBot(env.bot.id);
    expect(await env.ctx.store.list(RECORDINGS_COLLECTION)).toEqual([]);
    env.recordings.onHumanInput({
      userId: env.user.id,
      screenId: started.screen.id,
      event: { type: 'text', text: 'x' },
      computer: env.fake,
    });
    await env.recordings.whenIdle();
    expect(env.skills.items).toEqual([]);
  });

  it('shutting down marks the open recording as failed', async () => {
    const started = await begin();
    await env.recordings.close();
    expect(await env.recordings.get(env.user.id, started.recording.id)).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/hub stopped/),
    });
  });
});

describe('teach REST API', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await createHubApp(env.ctx, { tables: [teachRoutes()], plugins: [] });
  });
  afterEach(() => app.close());

  it('start answers with the recording, the screen and warnings; stop answers "processing" and the draft follows', async () => {
    const start = await app.inject({
      method: 'POST',
      url: `/api/bots/${env.bot.id}/teach/start`,
      payload: { description: 'Look up pricing' },
    });
    expect(start.statusCode).toBe(200);
    const body = start.json() as { recording: Recording; screen: ScreenState; warnings: string[] };
    expect(body.recording).toMatchObject({
      status: 'recording',
      description: 'Look up pricing',
      botId: env.bot.id,
    });
    expect(body.screen.controller).toBe('human');
    expect(body.warnings.length).toBeGreaterThan(0);

    env.fake.setTarget(
      body.screen.id,
      300,
      300,
      at({ tag: 'a', name: 'Pricing', href: `${ORIGIN}/pricing` }),
    );
    await env.input(click(300, 300));
    const stop = await app.inject({ method: 'POST', url: `/api/teach/${body.recording.id}/stop` });
    expect(stop.statusCode).toBe(200);
    expect((stop.json() as { recording: Recording }).recording).toMatchObject({
      id: body.recording.id,
      status: 'processing',
    });
    await env.recordings.whenIdle();
    const last = env.events.filter((e) => e.type === 'recording.updated').at(-1);
    expect(last).toMatchObject({ recording: { status: 'ready', skillId: expect.any(String) } });
  });

  it('answers with the usual error shape: 400 for no description, 404 for unknown bots and recordings, 409 for a second recording', async () => {
    const noDescription = await app.inject({
      method: 'POST',
      url: `/api/bots/${env.bot.id}/teach/start`,
      payload: { description: ' ' },
    });
    expect(noDescription.statusCode).toBe(400);
    expect(noDescription.json().error).toMatchObject({
      code: 'bad_request',
      message: expect.stringContaining('Describe the task'),
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/bots/${env.bot.id}/teach/start`,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/bots/bot_missing/teach/start',
          payload: { description: 'x' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'POST', url: '/api/teach/rec_missing/stop' })).statusCode,
    ).toBe(404);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/bots/${env.bot.id}/teach/start`,
          payload: { description: 'one' },
        })
      ).statusCode,
    ).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: `/api/bots/${env.bot.id}/teach/start`,
      payload: { description: 'two' },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('conflict');
  });

  it('hides recordings from other users', async () => {
    const start = await app.inject({
      method: 'POST',
      url: `/api/bots/${env.bot.id}/teach/start`,
      payload: { description: 'mine' },
    });
    const id = (start.json() as { recording: Recording }).recording.id;
    const asBob = { 'x-botdesk-dev-user': 'bob' };
    expect(
      (await app.inject({ method: 'POST', url: `/api/teach/${id}/stop`, headers: asBob }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/bots/${env.bot.id}/teach/start`,
          headers: asBob,
          payload: { description: 'x' },
        })
      ).statusCode,
    ).toBe(404);
  });
});
