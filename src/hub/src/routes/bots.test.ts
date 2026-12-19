import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Bot, MemoryEntry, ServerEvent } from '@botdesk/shared';
import { createTestHub, type TestHub } from '../test-harness';

describe('bots and memory', () => {
  let th: TestHub;
  beforeEach(async () => {
    th = await createTestHub();
  });
  afterEach(async () => {
    await th.close();
  });

  it('makes the first bot primary, lists the primary first, and rejects clashing or reserved names', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob', undefined, { job: 'Keep the books', label: 'Accountant' });
    expect(ada).toMatchObject({ isPrimary: true, draftsFirst: true, notifications: true, status: 'idle', pinned: false, hidden: false });
    expect(bob).toMatchObject({ isPrimary: false, job: 'Keep the books', label: 'Accountant' });
    expect(bob.avatar).toMatchObject({ shape: expect.any(String), color: expect.stringMatching(/^#/) });

    const list = await th.api<{ bots: Bot[] }>('GET', '/api/bots');
    expect(list.json.bots.map((b) => b.name)).toEqual(['Ada', 'Bob']);

    expect((await th.api('POST', '/api/bots', { name: 'ada' })).status).toBe(409);
    for (const name of ['Ev@', 'everyone', '   ', 'x'.repeat(41)]) {
      const res = await th.api('POST', '/api/bots', { name });
      expect(res.status, name).toBe(400);
      expect(res.json.error.code).toBe('bad_request');
    }
  });

  it('updates the roster fields and merges avatar patches', async () => {
    const bot = await th.createBot('Ada');
    const patched = await th.api<{ bot: Bot }>('PATCH', `/api/bots/${bot.id}`, {
      name: 'Ada Lovelace',
      label: 'Analyst',
      job: 'Do the maths',
      pinned: true,
      section: 'Finance',
      hidden: true,
      notifications: false,
      draftsFirst: false,
      avatar: { color: '#112233' },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.bot).toMatchObject({
      name: 'Ada Lovelace',
      label: 'Analyst',
      job: 'Do the maths',
      pinned: true,
      section: 'Finance',
      hidden: true,
      notifications: false,
      draftsFirst: false,
    });
    expect(patched.json.bot.avatar.color).toBe('#112233');
    expect(patched.json.bot.avatar.shape).toBe(bot.avatar.shape);

    const cleared = await th.api<{ bot: Bot }>('PATCH', `/api/bots/${bot.id}`, { section: null, label: '' });
    expect(cleared.json.bot.section).toBeUndefined();
    expect(cleared.json.bot.label).toBeUndefined();

    expect((await th.api('PATCH', `/api/bots/${bot.id}`, { avatar: { color: 'red' } })).status).toBe(400);
    expect((await th.api('PATCH', `/api/bots/${bot.id}`, { avatar: { imageUrl: 'data:image/png;base64,AAAA' } })).status).toBe(400);
    expect((await th.api('PATCH', `/api/bots/${bot.id}`, { enabledSkillIds: ['skl_nope'] })).status).toBe(400);
    await th.createBot('Bob');
    expect((await th.api('PATCH', `/api/bots/${bot.id}`, { name: 'bob' })).status).toBe(409);
  });

  it('enables skills per bot and removes a deleted skill from every bot', async () => {
    const bot = await th.createBot('Ada');
    const skill = await th.api('POST', '/api/skills', {
      name: 'Weekly report',
      description: 'Use when the user asks for the weekly report.',
      instructions: '1. Open the dashboard.\n2. Summarize it.',
    });
    expect(skill.status).toBe(200);
    const enabled = await th.api<{ bot: Bot }>('PATCH', `/api/bots/${bot.id}`, { enabledSkillIds: [skill.json.skill.id, skill.json.skill.id] });
    expect(enabled.json.bot.enabledSkillIds).toEqual([skill.json.skill.id]);
    await th.api('DELETE', `/api/skills/${skill.json.skill.id}`);
    const after = await th.api<{ bots: Bot[] }>('GET', '/api/bots');
    expect(after.json.bots[0]?.enabledSkillIds).toEqual([]);
  });

  it('moves the primary flag, duplicates with a unique name and the lasting memory, and promotes on delete', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    await th.api('POST', `/api/bots/${ada.id}/memory`, { kind: 'preference', text: 'Prefers short answers.' });
    await th.s.memory.add((await th.user()).id, { scope: 'bot', botId: ada.id, kind: 'worklog', text: 'Did a thing on Monday.', source: 'bot' });

    const primary = await th.api<{ bot: Bot }>('POST', `/api/bots/${bob.id}/make-primary`);
    expect(primary.json.bot.isPrimary).toBe(true);
    const bots = (await th.api<{ bots: Bot[] }>('GET', '/api/bots')).json.bots;
    expect(bots.filter((b) => b.isPrimary).map((b) => b.name)).toEqual(['Bob']);

    const copy1 = await th.api<{ bot: Bot }>('POST', `/api/bots/${ada.id}/duplicate`);
    const copy2 = await th.api<{ bot: Bot }>('POST', `/api/bots/${ada.id}/duplicate`);
    expect(copy1.json.bot).toMatchObject({ name: 'Ada (copy)', isPrimary: false });
    expect(copy2.json.bot.name).toBe('Ada (copy 2)');
    const copied = await th.api<{ entries: MemoryEntry[] }>('GET', `/api/bots/${copy1.json.bot.id}/memory`);
    expect(copied.json.entries.map((e) => e.text)).toEqual(['Prefers short answers.']);

    const deleted = await th.api('DELETE', `/api/bots/${bob.id}`);
    expect(deleted.json).toEqual({ ok: true });
    const remaining = (await th.api<{ bots: Bot[] }>('GET', '/api/bots')).json.bots;
    expect(remaining.filter((b) => b.isPrimary)).toHaveLength(1);
    expect(remaining.map((b) => b.name)).not.toContain('Bob');
    expect(th.events.some((e: ServerEvent) => e.type === 'bot.deleted' && e.botId === bob.id)).toBe(true);
  });

  it('removes a deleted bot\'s conversation, memory and group membership', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const group = await th.api('POST', '/api/groups', { name: 'Team', botIds: [ada.id, bob.id] });
    await th.api('POST', `/api/bots/${ada.id}/memory`, { kind: 'fact', text: 'Works Mondays.' });
    await th.api('DELETE', `/api/bots/${ada.id}`);
    expect((await th.api('GET', `/api/bots/${ada.id}/messages`)).status).toBe(404);
    expect((await th.api('GET', `/api/bots/${ada.id}/memory`)).status).toBe(404);
    const groups = await th.api('GET', '/api/groups');
    expect(groups.json.groups.find((g: { id: string }) => g.id === group.json.group.id).botIds).toEqual([bob.id]);
    expect(await th.s.memory.list((await th.user()).id, ada.id)).toEqual([]);
  });

  it('also removes a deleted bot\'s approvals and saved voice sessions, and keeps other bots\' records', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const userId = (await th.user()).id;
    const stamp = new Date().toISOString();
    await th.hub.store.put('approvals', { id: 'apr_ada', userId, botId: ada.id, status: 'allowed', createdAt: stamp });
    await th.hub.store.put('approvals', { id: 'apr_bob', userId, botId: bob.id, status: 'allowed', createdAt: stamp });
    await th.hub.store.put('voice_sessions', { id: 'vs_ada', userId, botId: ada.id, status: 'closed', createdAt: stamp, fragments: [] });
    await th.hub.store.put('voice_sessions', { id: 'vs_bob', userId, botId: bob.id, status: 'closed', createdAt: stamp, fragments: [] });
    await th.api('DELETE', `/api/bots/${ada.id}`);
    expect(await th.hub.store.get('approvals', 'apr_ada')).toBeUndefined();
    expect(await th.hub.store.get('voice_sessions', 'vs_ada')).toBeUndefined();
    expect(await th.hub.store.get('approvals', 'apr_bob')).toBeDefined();
    expect(await th.hub.store.get('voice_sessions', 'vs_bob')).toBeDefined();
  });

  it('keeps user-level and bot-level memory apart, validates text, and deletes entries', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const me = await th.user();
    await th.s.memory.add(me.id, { scope: 'user', kind: 'fact', text: 'Lives in Chicago.', source: 'user' });
    await th.api('POST', `/api/bots/${ada.id}/memory`, { kind: 'rule', text: 'Never schedule before 9am.' });

    const adas = (await th.api<{ entries: MemoryEntry[] }>('GET', `/api/bots/${ada.id}/memory`)).json.entries;
    const bobs = (await th.api<{ entries: MemoryEntry[] }>('GET', `/api/bots/${bob.id}/memory`)).json.entries;
    expect(adas.map((e) => e.text)).toEqual(['Lives in Chicago.', 'Never schedule before 9am.']);
    expect(bobs.map((e) => e.text)).toEqual(['Lives in Chicago.']);
    expect(adas[1]).toMatchObject({ scope: 'bot', botId: ada.id, kind: 'rule', source: 'user' });

    const secret = await th.api('POST', `/api/bots/${ada.id}/memory`, { kind: 'fact', text: 'My password is hunter2-FAKE-9f31!' });
    expect(secret.status).toBe(400);
    expect((await th.api('POST', `/api/bots/${ada.id}/memory`, { kind: 'fact', text: '' })).status).toBe(400);

    const removed = await th.api('DELETE', `/api/memory/${adas[1]?.id}`);
    expect(removed.json).toEqual({ ok: true });
    expect((await th.api('DELETE', `/api/memory/${adas[1]?.id}`)).status).toBe(404);
  });

  it('never shows or touches another user\'s bots, memory or messages', async () => {
    const ada = await th.createBot('Ada');
    const entry = await th.api('POST', `/api/bots/${ada.id}/memory`, { kind: 'fact', text: 'Private fact.' });
    await th.send(ada.id, 'hello');
    await th.idle();

    expect((await th.api('GET', '/api/bots', undefined, 'mallory')).json.bots).toEqual([]);
    for (const [method, url, body] of [
      ['PATCH', `/api/bots/${ada.id}`, { name: 'Pwned' }],
      ['DELETE', `/api/bots/${ada.id}`, undefined],
      ['POST', `/api/bots/${ada.id}/make-primary`, undefined],
      ['POST', `/api/bots/${ada.id}/duplicate`, undefined],
      ['GET', `/api/bots/${ada.id}/memory`, undefined],
      ['POST', `/api/bots/${ada.id}/memory`, { kind: 'fact', text: 'planted' }],
      ['DELETE', `/api/memory/${entry.json.entry.id}`, undefined],
      ['GET', `/api/bots/${ada.id}/messages`, undefined],
      ['POST', `/api/bots/${ada.id}/messages`, { text: 'hi' }],
      ['POST', `/api/bots/${ada.id}/stop`, undefined],
    ] as const) {
      const res = await th.api(method, url, body, 'mallory');
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.json.error.code).toBe('not_found');
    }
    const mine = await th.api('GET', `/api/bots/${ada.id}/memory`);
    expect(mine.json.entries).toHaveLength(1);
  });
});
