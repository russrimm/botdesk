import { afterEach, describe, expect, it } from 'vitest';
import { reply } from '@botdesk/agent';
import type { AppNotification, MemoryEntry, Skill } from '@botdesk/shared';
import { SERVICE_KEYS } from './types';
import { createTestHub, type TestHub } from '../test-harness';

const SKILL = {
  name: 'Weekly report',
  description: 'Use when the user asks for the weekly report: it explains where the totals live and how to summarize them.',
  instructions:
    '## Steps\n1. Open the reports page.\n2. Read the totals table.\n3. Summarize the totals in two sentences.\n\n## Approval\nNever send the summary to anyone without asking.',
};

describe('memory, skills and the work log through real runs', () => {
  let th: TestHub;
  afterEach(async () => {
    await th.close();
  });
  const entries = async (botId: string): Promise<MemoryEntry[]> => (await th.api('GET', `/api/bots/${botId}/memory`)).json.entries;

  it('remembers per bot and per user, shares user memory with other bots, and forgets on request', async () => {
    th = await createTestHub();
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const model = th.s.models.scripted;
    model.enqueueFor(
      'planner',
      reply.call('remember', { text: 'Prefers weekly reports on Fridays.', kind: 'preference' }),
      reply.call('remember', { text: 'The finance contact is Dana.', kind: 'fact', scope: 'user' }),
      reply.text('Noted both.'),
    );
    await th.send(ada.id, 'Remember my preferences.');
    await th.idle();

    expect((await entries(ada.id)).map((e) => [e.scope, e.kind, e.source, e.text])).toEqual([
      ['bot', 'preference', 'bot', 'Prefers weekly reports on Fridays.'],
      ['user', 'fact', 'bot', 'The finance contact is Dana.'],
    ]);
    expect((await entries(bob.id)).map((e) => e.text)).toEqual(['The finance contact is Dana.']);
    expect(th.events.filter((e) => e.type === 'memory.changed')).toHaveLength(2);

    // Bob sees the user-level fact in his prompt, not Ada's private preference.
    model.enqueueFor('planner', reply.text('Hello.'));
    await th.send(bob.id, 'Who is our finance contact?');
    await th.idle();
    const bobPrompt = JSON.stringify(model.requestsFor('planner').at(-1));
    expect(bobPrompt).toContain('The finance contact is Dana.');
    expect(bobPrompt).not.toContain('weekly reports on Fridays');

    // Bob cannot remove Ada's private memory, even by id.
    const preference = (await entries(ada.id)).find((e) => e.scope === 'bot') as MemoryEntry;
    expect(await th.s.memory.remove((await th.user()).id, preference.id, bob.id)).toBe(false);
    expect((await entries(ada.id)).map((e) => e.id)).toContain(preference.id);

    model.enqueueFor('planner', reply.call('forget', { text: 'Fridays' }), reply.text('Forgotten.'));
    await th.send(ada.id, 'Forget the Friday thing.');
    await th.idle();
    expect((await entries(ada.id)).map((e) => e.text)).toEqual(['The finance contact is Dana.']);
  });

  it('saves a skill from a chat run enabled for the bot, but a background run only leaves a draft', async () => {
    th = await createTestHub();
    const user = await th.user();
    const ada = await th.createBot('Ada');
    th.s.models.scripted.enqueueFor('planner', reply.call('skill_save', SKILL), reply.text('Saved it.'));
    await th.send(ada.id, 'Save what you just did as a skill.');
    await th.idle();
    const [saved] = (await th.api<{ skills: Skill[] }>('GET', '/api/skills')).json.skills;
    expect(saved).toMatchObject({ name: 'Weekly report', source: 'bot', draft: false });
    expect((await th.api('GET', '/api/bots')).json.bots[0].enabledSkillIds).toEqual([saved?.id]);

    th.s.models.scripted.enqueueFor('planner', reply.call('skill_save', { ...SKILL, name: 'Weekly report (routine)' }), reply.text('Drafted.'));
    const handle = await th.s.runs.start({ userId: user.id, botId: ada.id, input: 'Run the weekly routine.', origin: 'routine', background: true });
    await handle.done;
    const skills = (await th.api<{ skills: Skill[] }>('GET', '/api/skills')).json.skills;
    const draft = skills.find((s) => s.name === 'Weekly report (routine)');
    expect(draft).toMatchObject({ draft: true });
    expect((await th.api('GET', '/api/bots')).json.bots[0].enabledSkillIds).toEqual([saved?.id]);
  });

  it('writes a work-log memory entry after a run that used tools when RUN_WORKLOG is on (and not otherwise)', async () => {
    th = await createTestHub({ env: { RUN_WORKLOG: 'true' } });
    const ada = await th.createBot('Ada');
    const model = th.s.models.scripted;
    model.enqueueFor('planner', reply.call('notify', { title: 'Report ready', body: 'The weekly report is done.' }), reply.text('I told you.'));
    model.enqueueFor('summarize', reply.text('Notified the user that the weekly report is ready.'));
    await th.send(ada.id, 'Tell me when the report is ready.');
    await th.idle();
    expect((await entries(ada.id)).map((e) => [e.kind, e.text])).toEqual([['worklog', 'Notified the user that the weekly report is ready.']]);

    // A run without tools writes nothing.
    model.enqueueFor('planner', reply.text('Just chatting.'));
    await th.send(ada.id, 'How are you?');
    await th.idle();
    expect(await entries(ada.id)).toHaveLength(1);
    await th.close();

    th = await createTestHub();
    const bob = await th.createBot('Bob');
    th.s.models.scripted.enqueueFor('planner', reply.call('notify', { title: 'Hi', body: 'There.' }), reply.text('Done.'));
    await th.send(bob.id, 'Notify me.');
    await th.idle();
    expect(await entries(bob.id)).toEqual([]);
    expect(th.s.models.scripted.remaining('summarize')).toBe(0);
    expect(th.s.models.scripted.requestsFor('summarize')).toEqual([]);
  });
});

describe('notifications and Web Push', () => {
  let th: TestHub;
  const sent: { userId: string; title: string; body: string; botId?: string; url?: string }[] = [];
  afterEach(async () => {
    await th.close();
    sent.length = 0;
  });
  const withPush = async (fail = false) => {
    th = await createTestHub({ captureLogs: true });
    th.hub.services.set(SERVICE_KEYS.push, {
      send: async (userId: string, payload: { title: string; body: string; botId?: string; url?: string }) => {
        if (fail) throw new Error('push service down');
        sent.push({ userId, ...payload });
      },
    });
  };
  const pushed = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('stores, publishes and pushes a notification with a deep link to the bot', async () => {
    await withPush();
    const user = await th.user();
    const bot = await th.createBot('Ada');
    const notification = await th.s.notifications.notify({ userId: user.id, botId: bot.id, kind: 'needs_approval', title: 'Ada needs your OK', body: 'Click "Send"' });
    await pushed();
    expect(sent).toEqual([{ userId: user.id, title: 'Ada needs your OK', body: 'Click "Send"', botId: bot.id, url: `/bots/${bot.id}` }]);
    expect(th.events).toContainEqual({ type: 'notification.created', notification });
    expect((await th.api<{ notifications: AppNotification[] }>('GET', '/api/notifications')).json.notifications).toEqual([notification]);
  });

  it('respects the user\'s and the bot\'s notification settings', async () => {
    await withPush();
    const user = await th.user();
    const quiet = await th.createBot('Quiet');
    const loud = await th.createBot('Loud');
    await th.api('PATCH', `/api/bots/${quiet.id}`, { notifications: false });
    await th.s.notifications.notify({ userId: user.id, botId: quiet.id, kind: 'done', title: 'quiet bot', body: '' });
    await th.s.notifications.notify({ userId: user.id, botId: loud.id, kind: 'done', title: 'loud bot', body: '' });
    await pushed();
    expect(sent.map((s) => s.title)).toEqual(['loud bot']);

    await th.api('PATCH', '/api/settings', { notifications: false });
    await th.s.notifications.notify({ userId: user.id, botId: loud.id, kind: 'done', title: 'muted', body: '' });
    await pushed();
    expect(sent.map((s) => s.title)).toEqual(['loud bot']);
    // The in-app notification is always kept.
    expect((await th.api<{ notifications: AppNotification[] }>('GET', '/api/notifications')).json.notifications).toHaveLength(3);
  });

  it('keeps the notification when the push service fails', async () => {
    await withPush(true);
    const user = await th.user();
    const bot = await th.createBot('Ada');
    await th.s.notifications.notify({ userId: user.id, botId: bot.id, kind: 'error', title: 'Something failed', body: 'details' });
    await pushed();
    expect((await th.api<{ notifications: AppNotification[] }>('GET', '/api/notifications')).json.notifications).toHaveLength(1);
    expect(th.logs.join('\n')).toContain('push notification failed');
  });
});
