import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectorsPort, MailPort, RoutinesPort } from '@botdesk/agent';
import { createTestHub, makeRun, type TestHub } from '../test-harness';
import { PORT_KEYS } from '../services/types';
import { buildAgentPorts, bindToUser } from './index';

describe('buildAgentPorts', () => {
  let th: TestHub;
  let userId: string;
  let botId: string;
  beforeEach(async () => {
    th = await createTestHub();
    userId = (await th.user()).id;
    botId = (await th.createBot('Ada')).id;
    for (const key of Object.values(PORT_KEYS)) th.hub.services.delete(key);
  });
  afterEach(async () => {
    await th.close();
  });

  it('assembles the core ports, and the optional ones only when feature services provide them', async () => {
    const core = ['approval', 'artifacts', 'computer', 'memory', 'messaging', 'rules', 'secureForm', 'settings', 'skills', 'takeover', 'vault', 'web'];
    expect(Object.keys(buildAgentPorts(th.hub, userId)).sort()).toEqual(core);

    th.hub.services.set(PORT_KEYS.mail, { search: async () => [] } as unknown as MailPort);
    th.hub.services.set(PORT_KEYS.routines, { list: async () => [] } as unknown as RoutinesPort);
    th.hub.services.set(PORT_KEYS.connectors, { listTools: async () => [] } as unknown as ConnectorsPort);
    const ports = buildAgentPorts(th.hub, userId);
    expect(Object.keys(ports).sort()).toEqual([...core, 'connectors', 'mail', 'routines'].sort());
    // Optional ports are bound to the user too.
    expect(() => ports.mail?.search(makeRun('usr_other', botId), {} as never)).toThrow(/different user/);
    await expect(ports.mail?.search(makeRun(userId, botId), {} as never)).resolves.toEqual([]);
  });

  it('refuses a run context of another user on every port, before the service is reached', async () => {
    const ports = buildAgentPorts(th.hub, userId);
    const foreign = makeRun('usr_someone_else', botId);
    const refused = (call: () => unknown) => expect(call).toThrow(expect.objectContaining({ code: 'forbidden' }));
    refused(() => ports.vault.list(foreign));
    refused(() => ports.memory.list(foreign));
    refused(() => ports.rules.list(foreign));
    refused(() => ports.settings.get(foreign));
    refused(() => ports.computer.describe(foreign));
    refused(() => ports.messaging.listPeers(foreign));
    refused(() => ports.approval.request(foreign, { kind: 'action', action: { tool: 'x', summary: 'x' }, warnings: [], offerAlways: false, background: false }));
    refused(() => (ports.web as NonNullable<typeof ports.web>).fetchReadable(foreign, 'https://example.com'));
    expect(await th.api('GET', '/api/approvals')).toMatchObject({ json: { approvals: [] } });
    // The right user works.
    expect(await ports.vault.list(makeRun(userId, botId))).toEqual([]);
  });

  it('bindToUser wraps methods only and passes values through', () => {
    const port = { name: 'x', echo: (_ctx: { userId: string }, value: string) => value };
    const bound = bindToUser(port, 'u1');
    expect(bound.name).toBe('x');
    expect(bound.echo({ userId: 'u1' }, 'hello')).toBe('hello');
    expect(() => bound.echo({ userId: 'u2' }, 'hello')).toThrow(/different user/);
  });

  it('saves images as per-user artifacts, remembers for the right bot, and keeps skills per user', async () => {
    const ports = buildAgentPorts(th.hub, userId);
    const ctx = makeRun(userId, botId);
    const otherBot = (await th.createBot('Bob')).id;

    const png = await ports.artifacts.saveImage(ctx, { data: new Uint8Array([137, 80, 78, 71]), mime: 'image/png', purpose: 'frame', screenId: 'scr_1' } as never);
    const jpg = await ports.artifacts.saveImage(ctx, { data: new Uint8Array([255, 216]), mime: 'image/jpeg', purpose: 'frame' } as never);
    expect(png.url).toMatch(/^\/files\/art_/);
    expect(await th.s.artifacts.read(userId, png.url.split('/').pop() as string)).toMatchObject({ mime: 'image/png', name: 'frame-scr_1.png' });
    expect(await th.s.artifacts.read(userId, jpg.url.split('/').pop() as string)).toMatchObject({ mime: 'image/jpeg', name: 'frame-screen.jpg' });

    const mine = await ports.memory.add(ctx, { scope: 'bot', kind: 'fact', text: 'Ada keeps this to herself.' });
    const shared = await ports.memory.add(ctx, { scope: 'user', kind: 'fact', text: 'Everybody may know this.' });
    expect(mine).toMatchObject({ scope: 'bot', botId, source: 'bot' });
    expect(shared).toMatchObject({ scope: 'user', source: 'bot' });
    expect(shared.botId).toBeUndefined();
    const bobCtx = makeRun(userId, otherBot);
    expect((await ports.memory.list(bobCtx)).map((e) => e.text)).toEqual(['Everybody may know this.']);
    expect(await ports.memory.remove(bobCtx, mine.id)).toBe(false);
    expect(await ports.memory.remove(ctx, mine.id)).toBe(true);

    const skill = await ports.skills.save(ctx, {
      name: 'Weekly report',
      description: 'Use when the user asks for the weekly report: it explains where the totals live and how to summarize them.',
      instructions: '## Steps\n1. Open the reports page.\n2. Read the totals table.\n3. Summarize the totals in two sentences.',
      draft: false,
    });
    expect(skill).toMatchObject({ source: 'bot', draft: false });
    expect((await ports.skills.list(ctx)).map((s) => s.id)).toEqual([skill.id]);
    expect((await th.s.bots.get(userId, botId))?.enabledSkillIds).toContain(skill.id);
    expect((await th.s.bots.get(userId, otherBot))?.enabledSkillIds).not.toContain(skill.id);
  });

  it('hands over the user\'s own settings and rules', async () => {
    const ports = buildAgentPorts(th.hub, userId);
    const ctx = makeRun(userId, botId);
    await th.api('PATCH', '/api/settings', { autoReview: false });
    await th.api('POST', '/api/rules', { effect: 'ask', text: 'Anything involving money' });
    await th.api('POST', '/api/rules', { effect: 'ask', text: 'Mallory rule' }, 'mallory');
    expect((await ports.settings.get(ctx)).autoReview).toBe(false);
    expect((await ports.rules.list(ctx)).map((r) => r.text)).toEqual(['Anything involving money']);
  });
});
