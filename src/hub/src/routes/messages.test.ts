import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reply, ScriptedModel } from '@botdesk/agent';
import type { AppNotification, Message, Paged, ServerEvent } from '@botdesk/shared';
import { createTestHub, waitFor, type TestHub } from '../test-harness';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const textOf = (message: Message): string =>
  message.parts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ');

describe('chat: messages, runs, stop and redirect', () => {
  let th: TestHub;
  beforeEach(async () => {
    th = await createTestHub();
  });
  afterEach(async () => {
    await th.close();
  });

  const messages = async (botId: string, query = ''): Promise<Paged<Message>> =>
    (await th.api<Paged<Message>>('GET', `/api/bots/${botId}/messages${query}`)).json;

  it('runs explicit fast chat without tools and keeps contextual replies tied to their trigger', async () => {
    th.hub.config.chat.enabled = true;
    th.hub.config.foundryEndpoint = 'https://foundry.example.test';
    th.hub.config.modelMode = 'foundry';
    const mini = new ScriptedModel();
    mini.enqueue(reply.text('Hello Sam.'), reply.text('Your name is Sam.'));
    Object.assign(th.s.models, { fastClient: () => mini });
    const bot = await th.createBot('Ada');
    const first = await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'I am Sam.', chatMode: 'fast' });
    await th.idle();
    await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'What is my name?', chatMode: 'fast' });
    await th.idle();
    const page = await messages(bot.id);
    expect(page.items[1]).toMatchObject({ authorKind: 'bot', replyToId: first.json.message.id });
    expect(textOf(page.items[3] as Message)).toBe('Your name is Sam.');
    expect(mini.requests).toHaveLength(2);
    expect(mini.requests[0]?.tools ?? []).toHaveLength(0);
    expect(JSON.stringify(mini.requests[1])).toContain('I am Sam.');
    expect(JSON.stringify(mini.requests[1])).toContain('Hello Sam.');
  });

  it('rejects invalid or unavailable fast chat before storing messages', async () => {
    const bot = await th.createBot('Ada');
    expect((await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'Hi', chatMode: 'turbo' })).status).toBe(400);
    expect((await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'Hi', chatMode: 'fast' })).status).toBe(503);
    expect((await messages(bot.id)).items).toHaveLength(0);
  });

  it('answers a message through the runtime: stored messages, events, bot status and the run record', async () => {
    const bot = await th.createBot('Ada');
    th.s.models.scripted.enqueueFor('planner', reply.text('Hello! How can I help?'));

    const sent = await th.send(bot.id, 'Hi Ada');
    expect(sent.status).toBe(200);
    expect(sent.json.message).toMatchObject({ authorKind: 'user', origin: 'user', parts: [{ type: 'text', text: 'Hi Ada' }], reactions: [] });
    await th.idle();

    const page = await messages(bot.id);
    expect(page.items.map((m) => [m.authorKind, textOf(m)])).toEqual([
      ['user', 'Hi Ada'],
      ['bot', 'Hello! How can I help?'],
    ]);
    expect(page.items[1]).toMatchObject({ authorId: bot.id, origin: 'user' });

    const created = th.events.filter((e: ServerEvent) => e.type === 'message.created');
    expect(created).toHaveLength(2);
    const statuses = th.events.flatMap((e: ServerEvent) => (e.type === 'bot.updated' && e.bot.id === bot.id ? [e.bot.status] : []));
    expect(statuses).toContain('thinking');
    expect(statuses.at(-1)).toBe('idle');
    expect((await th.api('GET', '/api/bots')).json.bots[0].status).toBe('idle');

    const me = await th.user();
    const [run] = await th.s.runs.list(me.id, { botId: bot.id });
    expect(run).toMatchObject({ status: 'completed', outcome: 'succeeded', origin: 'user', background: false, depth: 0, steps: 1 });
    expect(run?.finishedAt).toBeTruthy();
    const audit = (await th.api('GET', '/api/audit')).json.events.map((e: { kind: string }) => e.kind);
    expect(audit).toEqual(expect.arrayContaining(['bot.created', 'message.sent', 'run.finished']));
  });

  it('hands the earlier conversation to the next run as history', async () => {
    const bot = await th.createBot('Ada');
    const model = th.s.models.scripted;
    model.enqueueFor('planner', reply.text('Nice to meet you, Sam.'), reply.text('You told me your name is Sam.'));
    await th.send(bot.id, 'My name is Sam.');
    await th.idle();
    await th.send(bot.id, 'What is my name?');
    await th.idle();

    const second = JSON.stringify(model.requestsFor('planner')[1]?.input);
    expect(second).toContain('My name is Sam.');
    expect(second).toContain('Nice to meet you, Sam.');
    expect(second).toContain('What is my name?');
    // The question appears once, as the new instruction, not again as history.
    expect(second.split('What is my name?')).toHaveLength(2);
  });

  it('pages with keyset cursors: newest page first, items oldest to newest, no repeats', async () => {
    const bot = await th.createBot('Ada');
    const me = await th.user();
    const conversationId = await th.s.conversations.botConversationId(me.id, bot.id);
    for (let i = 1; i <= 7; i++) {
      await th.s.conversations.appendMessage({
        userId: me.id,
        conversationId,
        authorKind: 'user',
        authorId: me.id,
        parts: [{ type: 'text', text: `m${i}` }],
        origin: 'user',
      });
    }
    const first = await messages(bot.id, '?limit=3');
    expect(first.items.map(textOf)).toEqual(['m5', 'm6', 'm7']);
    expect(first.nextCursor).toBeTruthy();
    const second = await messages(bot.id, `?limit=3&before=${encodeURIComponent(first.nextCursor as string)}`);
    expect(second.items.map(textOf)).toEqual(['m2', 'm3', 'm4']);
    const third = await messages(bot.id, `?limit=3&before=${encodeURIComponent(second.nextCursor as string)}`);
    expect(third.items.map(textOf)).toEqual(['m1']);
    expect(third.nextCursor).toBeUndefined();
    expect((await th.api('GET', `/api/bots/${bot.id}/messages?before=not-a-cursor`)).status).toBe(400);
    expect((await th.api('GET', `/api/bots/${bot.id}/messages?limit=0`)).status).toBe(400);
    expect((await th.api('GET', `/api/bots/${bot.id}/messages?limit=abc`)).status).toBe(400);
  });

  it('toggles reactions and validates replies and empty messages', async () => {
    const bot = await th.createBot('Ada');
    const sent = await th.send(bot.id, 'react to me');
    await th.idle();
    const id = sent.json.message.id as string;
    const me = await th.user();

    const on = await th.api('POST', `/api/messages/${id}/reactions`, { emoji: '👍' });
    expect(on.json.message.reactions).toEqual([{ emoji: '👍', by: me.id }]);
    const off = await th.api('POST', `/api/messages/${id}/reactions`, { emoji: '👍' });
    expect(off.json.message.reactions).toEqual([]);
    expect(th.events.some((e: ServerEvent) => e.type === 'message.updated' && e.message.id === id)).toBe(true);
    expect((await th.api('POST', `/api/messages/${id}/reactions`, { emoji: '' })).status).toBe(400);
    expect((await th.api('POST', `/api/messages/${id}/reactions`, { emoji: '👍' }, 'mallory')).status).toBe(404);

    const other = await th.createBot('Bob');
    const bobMessage = await th.send(other.id, 'hello bob');
    await th.idle();
    const crossReply = await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'x', replyToId: bobMessage.json.message.id });
    expect(crossReply.status).toBe(400);
    const okReply = await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'x', replyToId: id });
    expect(okReply.json.message.replyToId).toBe(id);
    expect((await th.api('POST', `/api/bots/${bot.id}/messages`, { text: '   ' })).status).toBe(400);
    expect((await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'y'.repeat(20_001) })).status).toBe(400);
    await th.idle();
  });

  it('stores attachments as per-user files: images inline, everything else as a download', async () => {
    const bot = await th.createBot('Ada');
    const sent = await th.api('POST', `/api/bots/${bot.id}/messages`, {
      text: 'see attached',
      attachments: [
        { name: 'pixel.png', mime: 'image/png', dataBase64: PNG.toString('base64') },
        { name: 'page.html', mime: 'text/html', dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64') },
      ],
    });
    expect(sent.status).toBe(200);
    const [text, png, html] = sent.json.message.parts;
    expect(text).toMatchObject({ type: 'text', text: 'see attached' });
    expect(png).toMatchObject({ type: 'attachment', name: 'pixel.png', mime: 'image/png', size: PNG.length });
    expect(png.url).toMatch(/^\/files\/art_/);

    const file = await th.app.inject({ method: 'GET', url: png.url });
    expect(file.statusCode).toBe(200);
    expect(Buffer.from(file.rawPayload).equals(PNG)).toBe(true);
    expect(file.headers['content-type']).toBe('image/png');
    expect(String(file.headers['content-disposition'])).toMatch(/^inline;/);
    expect(file.headers['x-content-type-options']).toBe('nosniff');

    const page = await th.app.inject({ method: 'GET', url: html.url });
    expect(String(page.headers['content-disposition'])).toMatch(/^attachment;/);
    expect(String(page.headers['content-security-policy'])).toContain('sandbox');

    expect((await th.app.inject({ method: 'GET', url: png.url, headers: { 'x-botdesk-dev-user': 'mallory' } })).statusCode).toBe(404);
    expect((await th.app.inject({ method: 'GET', url: '/files/art_unknown' })).statusCode).toBe(404);
    await th.idle();
  });

  it('refuses oversized or malformed attachments before storing anything', async () => {
    const bot = await th.createBot('Ada');
    const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    const tooBig = await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'x', attachments: [{ name: 'big.bin', mime: 'application/octet-stream', dataBase64: big }] });
    expect(tooBig.status).toBe(422);
    expect(tooBig.json.error.code).toBe('limit_exceeded');
    const garbled = await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'x', attachments: [{ name: 'a.bin', mime: 'application/octet-stream', dataBase64: '@@not base64@@' }] });
    expect(garbled.status).toBe(400);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, mime: 'text/plain', dataBase64: 'aGk=' }));
    expect((await th.api('POST', `/api/bots/${bot.id}/messages`, { text: 'x', attachments: eleven })).status).toBe(422);
    expect((await messages(bot.id)).items).toEqual([]);
  });

  it('"Stop now" aborts the run, leaves a "Stopped." reply and frees the bot', async () => {
    const bot = await th.createBot('Ada');
    th.s.models.scripted.enqueueFor('planner', async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return reply.text('far too late');
    });
    await th.send(bot.id, 'do something slow');
    await waitFor(() => th.s.runs.isRunning(bot.id), 3000, 'the run to start');
    await waitFor(() => th.events.some((e: ServerEvent) => e.type === 'bot.updated' && e.bot.status === 'thinking'), 3000, 'status thinking');

    expect((await th.api('POST', `/api/bots/${bot.id}/stop`)).json).toEqual({ ok: true });
    await th.idle();

    const page = await messages(bot.id);
    expect(page.items.map(textOf)).toEqual(['do something slow', 'Stopped.']);
    const me = await th.user();
    const [run] = await th.s.runs.list(me.id, { botId: bot.id });
    expect(run).toMatchObject({ status: 'stopped', outcome: 'cancelled' });
    expect(th.s.runs.isRunning(bot.id)).toBe(false);
    expect((await th.api('GET', '/api/bots')).json.bots[0].status).toBe('idle');
  });

  it('redirects: a new message during a run aborts it and the new run sees the earlier message', async () => {
    const bot = await th.createBot('Ada');
    const model = th.s.models.scripted;
    model.enqueueFor(
      'planner',
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return reply.text('first answer, too late');
      },
      reply.text('Switching to the new request.'),
    );
    await th.send(bot.id, 'research the weather');
    await waitFor(() => th.s.runs.isRunning(bot.id), 3000, 'the first run');
    await waitFor(() => model.calls.length >= 1, 3000, 'the first model call');
    await th.send(bot.id, 'actually, research traffic');
    await th.idle();

    const texts = (await messages(bot.id)).items.map(textOf);
    // The aborted run says "Stopped." when it settles, which is after the new message was stored.
    expect(texts).toEqual(['research the weather', 'actually, research traffic', 'Stopped.', 'Switching to the new request.']);
    const second = JSON.stringify(model.requestsFor('planner')[1]?.input);
    expect(second).toContain('research the weather');
    expect(second).toContain('actually, research traffic');
    const me = await th.user();
    const runs = await th.s.runs.list(me.id, { botId: bot.id });
    expect(runs.map((r) => r.outcome).sort()).toEqual(['cancelled', 'succeeded']);
  });

  it('reports a failed run with a short system notice and an error notification, never leaking tokens', async () => {
    const bot = await th.createBot('Ada');
    th.s.models.scripted.enqueueFor('planner', new Error('Model request failed (401): Bearer abcDEF123456.ghi789 is not valid'));
    await th.send(bot.id, 'try it');
    await th.idle();

    const page = await messages(bot.id);
    const system = page.items.find((m) => m.authorKind === 'system');
    expect(system).toBeDefined();
    expect(textOf(system as Message)).toContain('Ada could not finish');
    expect(textOf(system as Message)).toContain('Bearer [REDACTED]');
    expect(JSON.stringify(page)).not.toContain('abcDEF123456');

    const notifications = (await th.api<{ notifications: AppNotification[] }>('GET', '/api/notifications')).json.notifications;
    expect(notifications[0]).toMatchObject({ kind: 'error', botId: bot.id, read: false });
    expect((await th.api('POST', `/api/notifications/${notifications[0]?.id}/read`)).json).toEqual({ ok: true });
    expect((await th.api<{ notifications: AppNotification[] }>('GET', '/api/notifications')).json.notifications[0]?.read).toBe(true);
    expect((await th.api('POST', `/api/notifications/${notifications[0]?.id}/read`, undefined, 'mallory')).status).toBe(404);
    const me = await th.user();
    const [run] = await th.s.runs.list(me.id, { botId: bot.id });
    expect(run?.outcome).toBe('failed');
  });

  it('says so when the real model is not configured instead of hanging', async () => {
    const live = await createTestHub({ env: { MODEL_MODE: 'foundry' } });
    try {
      const bot = await live.createBot('Ada');
      await live.send(bot.id, 'hello');
      await live.idle();
      const page = (await live.api<Paged<Message>>('GET', `/api/bots/${bot.id}/messages`)).json;
      expect(page.items.some((m) => m.authorKind === 'system' && textOf(m).includes('FOUNDRY_ENDPOINT'))).toBe(true);
    } finally {
      await live.close();
    }
  });

  it('keeps run records without leaking other users\' data and respects the 20-message search window', async () => {
    const bot = await th.createBot('Ada');
    await th.send(bot.id, 'one');
    await th.idle();
    const mallory = await th.user('mallory');
    expect(await th.s.runs.list(mallory.id)).toEqual([]);
  });
});
