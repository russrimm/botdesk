import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reply } from '@botdesk/agent';
import type { Bot, Group, Message, Paged } from '@botdesk/shared';
import { deferred } from '../util/async';
import { BOT_MESSAGES_PER_MINUTE, botHandle, parseMentions, respondersFor } from './messaging';
import { createTestHub, makeRun, waitFor, type TestHub } from '../test-harness';

const textOf = (message: Message): string =>
  message.parts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ');

describe('@mentions', () => {
  const members = [
    { id: 'b1', name: 'Ada' },
    { id: 'b2', name: 'Research Bot' },
    { id: 'b3', name: 'Zoë' },
  ];

  it('matches @handle case-insensitively; the handle is the name without spaces', () => {
    expect(botHandle('Research Bot')).toBe('ResearchBot');
    expect(parseMentions('hey @ada and @researchbot', members)).toEqual({ everyone: false, botIds: ['b1', 'b2'] });
    expect(parseMentions('@RESEARCHBOT: go', members).botIds).toEqual(['b2']);
  });

  it('ignores trailing punctuation, brackets, duplicates, unknown handles and email-like text', () => {
    expect(parseMentions('(@Ada), @Ada! and @nobody', members)).toEqual({ everyone: false, botIds: ['b1'] });
    expect(parseMentions('write to ada@Ada.test please', members).botIds).toEqual([]);
    expect(parseMentions('@Zoë?', members).botIds).toEqual(['b3']);
    expect(parseMentions('Ada, please look. No at-sign here.', members)).toEqual({ everyone: false, botIds: [] });
  });

  it('@everyone wins; with no mention the first member answers', () => {
    expect(parseMentions('@Everyone, status?', members).everyone).toBe(true);
    const bots = members as unknown as Bot[];
    expect(respondersFor('@everyone hi', bots).map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    expect(respondersFor('@zoë and @ada', bots).map((b) => b.id)).toEqual(['b1', 'b3']);
    expect(respondersFor('anyone there?', bots).map((b) => b.id)).toEqual(['b1']);
    expect(respondersFor('anyone there?', [])).toEqual([]);
  });
});

describe('groups and bot-to-bot messaging', () => {
  let th: TestHub;
  let userId: string;
  beforeEach(async () => {
    th = await createTestHub();
    userId = (await th.user()).id;
  });
  afterEach(async () => {
    await th.close();
  });

  const team = async () => {
    const ada = await th.createBot('Ada');
    const rb = await th.createBot('Research Bot');
    const cy = await th.createBot('Cy');
    const res = await th.api<{ group: Group }>('POST', '/api/groups', { name: 'Team', botIds: [ada.id, rb.id, cy.id] });
    expect(res.status).toBe(200);
    return { ada, rb, cy, group: res.json.group };
  };
  const groupMessages = async (group: Group): Promise<Message[]> =>
    (await th.api<Paged<Message>>('GET', `/api/groups/${group.id}/messages`)).json.items;
  const runsOf = (botId: string) => th.s.runs.list(userId, { botId });

  it('starts a foreground run only for the mentioned bot', async () => {
    const { ada, rb, cy, group } = await team();
    th.s.models.scripted.enqueueFor('planner', reply.text('Research Bot here: it will be sunny.'));
    const sent = await th.api('POST', `/api/groups/${group.id}/messages`, { text: '@researchbot what is the weather?' });
    expect(sent.status).toBe(200);
    expect(sent.json.message).toMatchObject({ authorKind: 'user', parts: [{ type: 'text', text: '@researchbot what is the weather?' }] });
    await th.idle();

    const items = await groupMessages(group);
    expect(items.map((m) => [m.authorKind, m.authorKind === 'bot' ? m.authorId === rb.id : true, textOf(m)])).toEqual([
      ['user', true, '@researchbot what is the weather?'],
      ['bot', true, 'Research Bot here: it will be sunny.'],
    ]);
    expect(await runsOf(ada.id)).toEqual([]);
    expect(await runsOf(cy.id)).toEqual([]);
    const [run] = await runsOf(rb.id);
    expect(run).toMatchObject({ origin: 'user', background: false, conversationId: group.conversationId, status: 'completed' });
  });

  it('answers with the first member when nobody is mentioned, and with every member for @everyone', async () => {
    const { ada, rb, cy, group } = await team();
    th.s.models.scripted.enqueueFor('planner', reply.text('Ada answers.'));
    await th.api('POST', `/api/groups/${group.id}/messages`, { text: 'hello team' });
    await th.idle();
    expect((await runsOf(ada.id)).length).toBe(1);
    expect((await runsOf(rb.id)).length + (await runsOf(cy.id)).length).toBe(0);

    th.s.models.scripted.enqueueFor('planner', reply.text('one'), reply.text('two'), reply.text('three'));
    await th.api('POST', `/api/groups/${group.id}/messages`, { text: '@everyone status please' });
    await th.idle();
    for (const bot of [ada, rb, cy]) expect((await runsOf(bot.id)).length).toBeGreaterThanOrEqual(1);
    expect((await runsOf(rb.id)).length).toBe(1);
    expect((await runsOf(cy.id)).length).toBe(1);
    const botMessages = (await groupMessages(group)).filter((m) => m.authorKind === 'bot');
    expect(new Set(botMessages.map((m) => m.authorId))).toEqual(new Set([ada.id, rb.id, cy.id]));
  });

  it('gives a bot the other participants\' messages as untrusted "other" history', async () => {
    const { ada, cy, group } = await team();
    const model = th.s.models.scripted;
    model.enqueueFor('planner', reply.text('Ada: the launch is on Friday.'), reply.text('Cy: noted.'));
    await th.api('POST', `/api/groups/${group.id}/messages`, { text: '@ada when is the launch?' });
    await th.idle();
    await th.api('POST', `/api/groups/${group.id}/messages`, { text: '@cy did you see that?' });
    await th.idle();

    const second = JSON.stringify(model.requestsFor('planner')[1]?.input);
    expect(second).toContain('the launch is on Friday');
    expect(second).toContain('bot:Ada');
    expect(second).toContain('did you see that?');
    expect(second.split('did you see that?')).toHaveLength(2);
    expect((await runsOf(cy.id))[0]).toMatchObject({ background: false });
    expect((await runsOf(ada.id))[0]).toMatchObject({ background: false });
  });

  it('lets a bot message another bot: the message is stored, the target runs in the background', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    th.s.models.scripted.enqueueFor('planner', reply.text('Bob will look into it.'));
    const sent = await th.s.messaging.sendToBot(makeRun(userId, ada.id, { background: true, trigger: 'routine' }), {
      bot: '@bob',
      text: 'Please check the invoice totals.',
    });
    expect(sent).toMatchObject({ botId: bob.id, botName: 'Bob' });
    await th.idle();

    const page = (await th.api<Paged<Message>>('GET', `/api/bots/${bob.id}/messages`)).json;
    expect(page.items.map((m) => [m.authorKind, m.authorId === ada.id ? 'ada' : m.authorId === bob.id ? 'bob' : '?', m.origin, textOf(m)])).toEqual([
      ['bot', 'ada', 'bot', 'Please check the invoice totals.'],
      ['bot', 'bob', 'bot', 'Bob will look into it.'],
    ]);
    const [run] = await runsOf(bob.id);
    expect(run).toMatchObject({ origin: 'bot', background: true, depth: 1 });
    expect(JSON.stringify(th.s.models.scripted.requestsFor('planner')[0]?.input)).toContain('Please check the invoice totals.');
  });

  it('validates targets: unknown bot, itself, empty text, other users\' bots', async () => {
    const ada = await th.createBot('Ada');
    await th.createBot('Bob', 'mallory');
    const ctx = makeRun(userId, ada.id);
    await expect(th.s.messaging.sendToBot(ctx, { bot: 'Bob', text: 'hi' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(th.s.messaging.sendToBot(ctx, { bot: 'ada', text: 'hi' })).rejects.toMatchObject({ code: 'bad_request' });
    await th.createBot('Bob');
    await expect(th.s.messaging.sendToBot(ctx, { bot: 'Bob', text: '   ' })).rejects.toMatchObject({ code: 'bad_request' });
    await th.idle();
  });

  it('refuses chains of bots messaging bots deeper than 4 and leaves nothing behind', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const cy = await th.createBot('Cy');
    const gate = deferred<void>();
    th.s.models.scripted.enqueueFor(
      'planner',
      async () => {
        await gate.promise;
        return reply.text('Ada done');
      },
      async () => {
        await gate.promise;
        return reply.text('Bob done');
      },
    );
    // Ada's run is already the 3rd hop of a chain.
    const first = await th.s.runs.start({
      userId,
      botId: ada.id,
      input: '',
      origin: 'bot',
      background: true,
      depth: 3,
      untrustedContext: [{ source: 'bot:Zed', text: 'please start' }],
    });
    await waitFor(() => th.s.runs.isRunning(ada.id), 3000, "Ada's run");
    const sent = await th.s.messaging.sendToBot(makeRun(userId, ada.id, { runId: first.runId, background: true, trigger: 'bot' }), {
      bot: 'Bob',
      text: 'over to you',
    });
    expect(sent.botId).toBe(bob.id);
    await waitFor(() => th.s.runs.isRunning(bob.id), 3000, "Bob's run");
    const [bobRun] = await runsOf(bob.id);
    expect(bobRun?.depth).toBe(4);

    // One more hop would be the 5th.
    await expect(
      th.s.messaging.sendToBot(makeRun(userId, bob.id, { runId: bobRun?.id as string, background: true, trigger: 'bot' }), { bot: 'Cy', text: 'and again' }),
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(await runsOf(cy.id)).toEqual([]);
    const cyConversation = await th.s.conversations.botConversationId(userId, cy.id);
    expect((await th.s.conversations.page(userId, cyConversation, { limit: 100 })).items).toEqual([]);

    gate.resolve();
    await th.idle();
  });

  it('rate-limits bot-to-bot messages per sender', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const ctx = makeRun(userId, ada.id, { background: true, trigger: 'bot' });
    for (let i = 0; i < BOT_MESSAGES_PER_MINUTE; i++) {
      await th.s.messaging.sendToBot(ctx, { bot: 'Bob', text: `message ${i}` });
    }
    await expect(th.s.messaging.sendToBot(ctx, { bot: 'Bob', text: 'one too many' })).rejects.toMatchObject({ code: 'rate_limited' });
    await th.idle();
    const conversationId = await th.s.conversations.botConversationId(userId, bob.id);
    const stored = (await th.s.conversations.page(userId, conversationId, { limit: 100 })).items.map(textOf);
    expect(stored).not.toContain('one too many');
    expect(stored.filter((t) => t.startsWith('message '))).toHaveLength(BOT_MESSAGES_PER_MINUTE);
  });

  it('lets a member bot post to its group (mentions start background runs), and refuses outsiders', async () => {
    const { ada, rb, cy, group } = await team();
    const outsider = await th.createBot('Out Sider');
    const model = th.s.models.scripted;
    model.enqueueFor('planner', reply.text('Cy read it.'));
    const ctx = makeRun(userId, ada.id, { background: true, trigger: 'routine' });
    const posted = await th.s.messaging.postToGroup(ctx, { group: 'team', text: '@Cy the report is ready' });
    expect(posted.groupId).toBe(group.id);
    await th.idle();

    const items = await groupMessages(group);
    expect(items[0]).toMatchObject({ authorKind: 'bot', authorId: ada.id, origin: 'bot' });
    expect(textOf(items[0] as Message)).toBe('@Cy the report is ready');
    expect(items.some((m) => m.authorId === cy.id && textOf(m) === 'Cy read it.')).toBe(true);
    expect((await runsOf(cy.id))[0]).toMatchObject({ origin: 'bot', background: true });
    expect(await runsOf(rb.id)).toEqual([]);

    // No mention: just a message. The sender never answers itself.
    await th.s.messaging.postToGroup(ctx, { group: group.id, text: '@everyone FYI' });
    await th.idle();
    expect((await runsOf(ada.id)).length).toBe(0);
    expect((await runsOf(rb.id)).length).toBe(1);

    await expect(th.s.messaging.postToGroup(makeRun(userId, outsider.id), { group: 'Team', text: 'hi' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(th.s.messaging.postToGroup(ctx, { group: 'Nope', text: 'hi' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('notifies the user and lists peers without the asking bot', async () => {
    const { ada, rb, group } = await team();
    const ctx = makeRun(userId, ada.id);
    await th.s.messaging.notify(ctx, { title: 'Report ready', body: 'The weekly report is done.' });
    const notifications = (await th.api('GET', '/api/notifications')).json.notifications;
    expect(notifications[0]).toMatchObject({ kind: 'done', botId: ada.id, title: 'Report ready' });

    const peers = await th.s.messaging.listPeers(ctx);
    expect(peers.bots.map((b) => b.name).sort()).toEqual(['Cy', 'Research Bot']);
    expect(peers.bots.some((b) => b.id === ada.id)).toBe(false);
    expect(peers.groups).toEqual([{ id: group.id, name: 'Team', botIds: expect.arrayContaining([ada.id, rb.id]) }]);
  });
});
