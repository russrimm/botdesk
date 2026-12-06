/**
 * The security invariants of the hub, proven end to end with scripted runs (no real browser; see `integration.test.ts` for
 * that): secrets never leave their lane, fills are bound to their domain, consequential actions need a human, background
 * work drafts instead of sending, one task owns a screen, human input needs control, and users never see each other's data.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reply, type ApprovalRequest, type MailPort, type SecureFormSpec } from '@botdesk/agent';
import type { Approval, Draft, Message, Paged, SecureFormRequest, ServerEvent, VaultItemMeta } from '@botdesk/shared';
import { generateTotp } from './security/totp';
import { PORT_KEYS } from './services/types';
import { collectEverything, createTestHub, expectNoSecrets, makeRun, waitFor, type TestHub } from './test-harness';

const PASSWORD = 'Pw-FAKE-7c1e9a3b-do-not-leak';
const SEED = 'JBSWY3DPEHPK3PXP';
const FORM_PASSWORD = 'FormPw-FAKE-55d2e8-do-not-leak';
const FORM_OTP = 'otp-FAKE-9917-do-not-leak';
const API_SECRET = 'sk-FAKE-live-0a1b2c3d4e5f-do-not-leak';
const CARD_NUMBER_NOTE = 'Hint-FAKE-4242 4242 4242 4242';

const textOf = (message: Message): string => message.parts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ');
const REVIEW_ALLOW = { decision: 'allow', warnings: [], matchedRuleIds: [], reason: 'The user asked for it.' };

describe('secrets never leave their lane', () => {
  let th: TestHub;
  beforeEach(async () => {
    th = await createTestHub({ captureLogs: true, fake: { captureSecretValues: true, startUrl: 'https://acme.test/login' } });
  });
  afterEach(async () => {
    await th.close();
  });

  it('keeps vault values, secure-form values and one-time codes out of every response, event, document, log and model request', async () => {
    const user = await th.user();
    const bot = await th.createBot('Ada');
    await th.api('POST', '/api/vault', { type: 'login', site: 'https://acme.test', username: 'ada@example.test', password: PASSWORD, totpSecret: SEED });
    await th.api('POST', '/api/vault', { type: 'secret', name: 'Mailer API key', value: API_SECRET, description: 'for the mailer' });
    await th.api('POST', '/api/vault', { type: 'contact', contact: { fullName: 'Ada Fake', email: 'ada@example.test' }, hints: CARD_NUMBER_NOTE });

    const model = th.s.models.scripted;
    const formId = (): string => {
      const form = th.events.find((e): e is Extract<ServerEvent, { type: 'secureform.updated' }> => e.type === 'secureform.updated');
      if (!form) throw new Error('no secure form yet');
      return form.form.id;
    };
    model.enqueueFor(
      'planner',
      reply.call('vault_fill', { field: 'password' }),
      reply.call('vault_fill', { field: 'totp' }),
      reply.call('secure_form', {
        site: 'https://acme.test',
        title: 'Second sign-in',
        fields: [
          { name: 'username', label: 'Username', type: 'text' },
          { name: 'password', label: 'Password', type: 'password' },
          { name: 'otp', label: 'Code', type: 'otp' },
        ],
        offer_save: true,
        save_as: 'login',
      }),
      () => reply.call('secure_fill', { form_id: formId(), field: 'password' }),
      () => reply.call('secure_fill', { form_id: formId(), field: 'otp' }),
      reply.text('Both sign-ins are filled in.'),
    );

    await th.send(bot.id, 'Sign in to Acme, then use the second account too.');
    const form = await waitFor(
      async () => (await th.api<{ form: SecureFormRequest }>('GET', `/api/secure-forms/${formId()}`).catch(() => undefined))?.json.form,
      15_000,
      'the secure form',
    );
    expect(form).toMatchObject({ status: 'pending', site: 'acme.test', botId: bot.id });
    const submitted = await th.api('POST', `/api/secure-forms/${form.id}/submit`, {
      values: { username: 'second@example.test', password: FORM_PASSWORD, otp: FORM_OTP },
      saveToVault: true,
    });
    expect(submitted.status).toBe(200);
    expect(submitted.json.form.status).toBe('submitted');
    await th.idle();

    // Positive controls: the values really were typed into the page, and saved on request.
    const typed = th.fake.revealedSecrets().map((s) => s.value);
    expect(typed).toEqual(expect.arrayContaining([PASSWORD, FORM_PASSWORD, FORM_OTP]));
    expect(typed.some((v) => /^\d{6}$/.test(v))).toBe(true);
    const items = (await th.api<{ items: VaultItemMeta[] }>('GET', '/api/vault')).json.items;
    expect(items.filter((i) => i.type === 'login').map((i) => i.login?.username).sort()).toEqual(['ada@example.test', 'second@example.test']);
    const reply1 = (await th.api<Paged<Message>>('GET', `/api/bots/${bot.id}/messages?limit=100`)).json.items.at(-1) as Message;
    expect(reply1.parts).toContainEqual({ type: 'text', text: 'Both sign-ins are filled in.' });

    // Everything the API can say afterwards.
    for (const url of ['/api/me', '/api/bots', `/api/bots/${bot.id}/memory`, '/api/notifications', '/api/audit', '/api/approvals', '/api/takeovers', '/api/rules', '/api/skills', '/api/computer', `/api/secure-forms/${form.id}`]) {
      expect((await th.api('GET', url)).status).toBe(200);
    }

    const sources = await collectEverything(th);
    expect(sources['logs']?.length).toBeGreaterThan(200);
    expect(sources['stored documents']).toContain('vault_items');
    const secrets = { 'vault password': PASSWORD, 'one-time-code seed': SEED, 'form password': FORM_PASSWORD, 'form code': FORM_OTP, 'api secret': API_SECRET };
    expect(() => expectNoSecrets({ ...sources, planted: PASSWORD }, secrets)).toThrow(/planted/);
    expectNoSecrets(sources, secrets);
    // Generated codes are digits; look for them as standalone numbers around the time of the run.
    const now = Date.now();
    for (const [where, text] of Object.entries(sources)) {
      for (const offset of [-60, -30, 0, 30]) {
        const code = generateTotp(SEED, { timeMs: now + offset * 1000 });
        expect(new RegExp(`(?<![0-9A-Za-z])${code}(?![0-9A-Za-z])`).test(text), `one-time code in ${where}`).toBe(false);
      }
    }
    // The vault item kept only sealed blobs; the secure form kept only field NAMES.
    const stored = JSON.parse(sources['stored documents'] as string) as Record<string, { sealed?: unknown; fields?: unknown; values?: unknown }[]>;
    expect(stored['vault_items']?.every((d) => d.sealed !== undefined)).toBe(true);
    expect(stored['secure_forms']?.[0]).not.toHaveProperty('values');
    expect(user.id).toBeTruthy();
  });

  it('refuses to fill a vault login or a secure-form value on another domain, and says so unchanged', async () => {
    const user = await th.user();
    const bot = await th.createBot('Ada');
    const login = (await th.api<{ item: VaultItemMeta }>('POST', '/api/vault', { type: 'login', site: 'https://acme.test', username: 'ada', password: PASSWORD })).json.item;
    const ctx = makeRun(user.id, bot.id);
    const lease = await th.s.computers.acquireScreen(ctx);
    th.fake.navigate(lease.screenId, 'https://evil.test/login', 'Look-alike');

    const byId = await th.s.vault.fillLogin(ctx, lease, { field: 'password', itemId: login.id });
    expect(byId).toMatchObject({ ok: false, reason: 'domain_mismatch' });
    expect(th.fake.secretFills.at(-1)).toMatchObject({ allowedDomains: ['acme.test'], valueIsSecret: true });
    await expect(th.s.vault.fillLogin(ctx, lease, { field: 'password' })).rejects.toMatchObject({ code: 'not_found' });

    const ticket = await th.s.secureForms.request(ctx, {
      site: 'acme.test',
      title: 'Sign in',
      fields: [{ name: 'password', label: 'Password', type: 'password' }],
      offerSave: false,
      screenId: lease.screenId,
    } satisfies SecureFormSpec);
    await th.api('POST', `/api/secure-forms/${ticket.formId}/submit`, { values: { password: FORM_PASSWORD } });
    const viaForm = await th.s.secureForms.fill(ctx, lease, { formId: ticket.formId, field: 'password' });
    expect(viaForm).toMatchObject({ ok: false, reason: 'domain_mismatch' });
    expect(th.fake.revealedSecrets()).toEqual([]);

    // On the real site both work.
    th.fake.navigate(lease.screenId, 'https://acme.test/login', 'Acme');
    expect(await th.s.vault.fillLogin(ctx, lease, { field: 'password', itemId: login.id })).toMatchObject({ ok: true });
    expect(th.fake.revealedSecrets().map((s) => s.value)).toEqual([PASSWORD]);
    lease.release();
  });
});

describe('consequential actions need a human; background work drafts', () => {
  let th: TestHub;
  let userId: string;
  const drafts: (Draft & { background: boolean })[] = [];
  const sent: { to: string[]; subject: string }[] = [];

  beforeEach(async () => {
    drafts.length = 0;
    sent.length = 0;
    th = await createTestHub();
    userId = (await th.user()).id;
    const mail: MailPort = {
      getAddress: async () => null,
      claimAddress: async () => {
        throw new Error('not used');
      },
      search: async () => [],
      read: async () => null,
      createDraft: async (ctx, mailInput) => {
        const draft = { id: `draft_${drafts.length + 1}`, userId: ctx.userId, botId: ctx.botId, kind: 'email', cc: [], attachments: [], status: 'pending', createdAt: new Date().toISOString(), ...mailInput } as unknown as Draft;
        drafts.push({ ...draft, background: ctx.background });
        return draft;
      },
      send: async (_ctx, mailInput) => {
        sent.push({ to: mailInput.to, subject: mailInput.subject });
        return { messageId: 'msg_sent_1' };
      },
    };
    th.hub.services.set(PORT_KEYS.mail, mail);
  });
  afterEach(async () => {
    await th.close();
  });

  const pendingApproval = async (): Promise<Approval> =>
    waitFor(async () => (await th.api<{ approvals: Approval[] }>('GET', '/api/approvals?status=pending')).json.approvals[0], 10_000, 'an approval card');
  const emailCall = (): ReturnType<typeof reply.call> =>
    reply.call('email_send', { to: ['finance@example.test'], subject: 'Weekly numbers', body: 'The numbers are attached.' });
  /** A bot that may send directly (new bots are "drafts first"). */
  const directBot = async (name: string) => {
    const bot = await th.createBot(name);
    const patched = await th.api('PATCH', `/api/bots/${bot.id}`, { draftsFirst: false });
    expect(patched.json.bot.draftsFirst).toBe(false);
    return bot;
  };

  it('never lets an auto-approving reviewer skip the human for a message to someone else', async () => {
    const ada = await th.createBot('Ada');
    const bob = await th.createBot('Bob');
    const model = th.s.models.scripted;
    // The reviewer says "allow" every time; the always-ask category still needs the human.
    model.enqueueFor('review', reply.json(REVIEW_ALLOW), reply.json(REVIEW_ALLOW));
    model.enqueueFor(
      'planner',
      reply.call('message_bot', { bot: 'Bob', text: 'Please prepare the numbers.' }),
      reply.text('First attempt finished.'),
      reply.call('message_bot', { bot: 'Bob', text: 'Please prepare the numbers.' }),
      reply.text('Second attempt finished.'),
    );

    await th.send(ada.id, 'Ask Bob to prepare the numbers.');
    const card = await pendingApproval();
    expect(card).toMatchObject({ botId: ada.id, status: 'pending', kind: 'action' });
    expect(card.warnings).toContain('send_message');
    expect(card.action.summary).toContain('Bob');
    // Nothing has been delivered while the card waits.
    expect((await th.s.runs.list(userId, { botId: bob.id })).length).toBe(0);
    expect((await th.api<Paged<Message>>('GET', `/api/bots/${bob.id}/messages`)).json.items).toEqual([]);

    expect((await th.api('POST', `/api/approvals/${card.id}/decision`, { decision: 'deny' })).json.approval.status).toBe('denied');
    await th.idle();
    expect((await th.s.runs.list(userId, { botId: bob.id })).length).toBe(0);
    const [firstRun] = await th.s.runs.list(userId, { botId: ada.id });
    expect(firstRun?.denied).toEqual([expect.objectContaining({ tool: 'message_bot', by: 'user' })]);

    // A new request asks again (the denial only lasts for its own turn), and an allow delivers it.
    await th.send(ada.id, 'Please ask Bob once more.');
    const second = await pendingApproval();
    expect(second.id).not.toBe(card.id);
    expect((await th.api('POST', `/api/approvals/${second.id}/decision`, { decision: 'allow_once' })).json.approval.status).toBe('allowed');
    await th.idle();
    const delivered = (await th.api<Paged<Message>>('GET', `/api/bots/${bob.id}/messages`)).json.items;
    expect(delivered.map(textOf)).toContain('Please prepare the numbers.');
    expect(delivered[0]).toMatchObject({ authorKind: 'bot', authorId: ada.id, origin: 'bot' });
  });

  it('background runs save a draft instead of sending, and raise no approval', async () => {
    const bot = await directBot('Ada');
    th.s.models.scripted.enqueueFor('planner', emailCall(), reply.text('Drafted for you.'));
    const handle = await th.s.runs.start({ userId, botId: bot.id, input: 'Send the weekly numbers to finance.', origin: 'routine', background: true });
    await handle.done;

    expect(sent).toEqual([]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ to: ['finance@example.test'], subject: 'Weekly numbers', origin: 'routine', background: true });
    expect((await th.api<{ approvals: Approval[] }>('GET', '/api/approvals')).json.approvals).toEqual([]);
    const toolText = JSON.stringify(th.s.models.scripted.requestsFor('planner').at(-1)?.input);
    expect(toolText).toContain('It was NOT sent');
  });

  it('a foreground run sends only after the human allows it (and a "drafts first" bot never sends)', async () => {
    const direct = await directBot('Ada');
    const careful = await th.createBot('Cy');
    const model = th.s.models.scripted;
    model.enqueueFor('review', reply.json(REVIEW_ALLOW));
    model.enqueueFor('planner', emailCall(), reply.text('Done.'));
    await th.send(direct.id, 'Email finance the weekly numbers.');
    const card = await pendingApproval();
    expect(card.action.summary).toContain('finance@example.test');
    expect(sent).toEqual([]);
    await th.api('POST', `/api/approvals/${card.id}/decision`, { decision: 'allow_once' });
    await th.idle();
    expect(sent).toEqual([{ to: ['finance@example.test'], subject: 'Weekly numbers' }]);
    expect(drafts).toEqual([]);

    model.enqueueFor('planner', emailCall(), reply.text('Drafted.'));
    await th.send(careful.id, 'Email finance the weekly numbers.');
    await th.idle();
    expect(sent).toHaveLength(1);
    expect(drafts).toMatchObject([{ botId: careful.id, origin: 'chat', background: false }]);
  });

  it('runs started for other bots and routines are background work: never foreground, never silently sending', async () => {
    const ada = await directBot('Ada');
    const bob = await directBot('Bob');
    th.s.models.scripted.enqueueFor('planner', emailCall(), reply.text('Bob drafted it.'));
    await th.s.messaging.sendToBot(makeRun(userId, ada.id, { background: false }), { bot: 'Bob', text: 'Please email finance the numbers.' });
    await th.idle();
    expect(sent).toEqual([]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ botId: bob.id, background: true });
  });

  it('records what an approval card shows without secrets in its arguments', async () => {
    const bot = await th.createBot('Ada');
    const ctx = makeRun(userId, bot.id);
    const request: ApprovalRequest = {
      kind: 'action',
      action: { tool: 'computer.click', summary: 'Click "Send"', target: 'https://acme.test/send?token=tok-FAKE-123456', args: { password: PASSWORD, nested: { apiKey: API_SECRET }, label: 'Send' } },
      warnings: [],
      offerAlways: false,
      background: false,
    };
    const ticket = await th.s.approvals.request(ctx, request);
    const shown = JSON.stringify((await th.api('GET', '/api/approvals')).json);
    expect(shown).toContain(ticket.approvalId);
    expect(shown).not.toContain(PASSWORD);
    expect(shown).not.toContain(API_SECRET);
    expect(shown).not.toContain('tok-FAKE-123456');
    await th.api('POST', `/api/approvals/${ticket.approvalId}/decision`, { decision: 'deny' });
  });
});

describe('one task owns a screen, and humans need control to type', () => {
  let th: TestHub;
  let userId: string;
  let botId: string;
  beforeEach(async () => {
    th = await createTestHub({ fake: { startUrl: 'https://acme.test/login' } });
    userId = (await th.user()).id;
    botId = (await th.createBot('Ada')).id;
  });
  afterEach(async () => {
    await th.close();
  });

  it('gives a screen to one run at a time; others get a clear conflict, or wait their turn', async () => {
    const first = makeRun(userId, botId);
    const second = makeRun(userId, botId);
    const lease = await th.s.computers.acquireScreen(first);
    await expect(th.s.computers.acquireScreen(second)).rejects.toMatchObject({ code: 'conflict', status: 409 });

    const waiting = th.s.computers.acquireScreen(second, { waitMs: 3000 });
    setTimeout(() => lease.release(), 100);
    const next = await waiting;
    expect(next.screenId).toBe(lease.screenId);
    // The earlier lease is dead: its release must not take the screen from the new holder.
    lease.release();
    await expect(th.s.computers.acquireScreen(first)).rejects.toMatchObject({ code: 'conflict' });
    next.release();
  });

  it('shows at most one computer task per screen and clears it when the lease ends', async () => {
    const run = makeRun(userId, botId);
    const lease = await th.s.computers.acquireScreen(run);
    th.s.computers.setTask(userId, lease.screenId, { runId: run.runId, summary: 'Filling in the form', startedAt: new Date().toISOString() });
    expect((await th.s.computers.getScreen(userId, lease.screenId))?.task).toMatchObject({ runId: run.runId, summary: 'Filling in the form' });
    lease.release();
    expect((await th.s.computers.getScreen(userId, lease.screenId))?.task).toBeUndefined();
  });

  it('ignores human input unless the human holds the screen, and pauses the agent while they do', async () => {
    const run = makeRun(userId, botId);
    const lease = await th.s.computers.acquireScreen(run);
    const click = { type: 'mouse', action: 'click', x: 5, y: 5 } as const;

    expect(await th.s.computers.humanInput(userId, lease.screenId, click)).toBe(false);
    expect(th.fake.inputs).toEqual([]);
    // A bot cannot inject "human" input through its own leased computer, nor reach other screens or the computer itself.
    const refused = async (fn: () => unknown): Promise<unknown> => {
      try {
        await fn();
        return undefined;
      } catch (error) {
        return error;
      }
    };
    expect(await refused(() => lease.computer.handleInput(lease.screenId, click))).toMatchObject({ code: 'forbidden' });
    expect(await refused(() => lease.computer.act('scr_someone_else', [{ type: 'click', x: 1, y: 1 }]))).toBeDefined();
    expect(await refused(() => lease.computer.setController(lease.screenId, 'human'))).toMatchObject({ code: 'forbidden' });
    expect(await refused(() => lease.computer.stop())).toMatchObject({ code: 'forbidden' });
    expect(await refused(() => lease.computer.closeScreen(lease.screenId))).toMatchObject({ code: 'forbidden' });
    expect(th.fake.inputs).toEqual([]);

    await th.api('POST', `/api/screens/${lease.screenId}/take-control`);
    expect(await th.s.computers.humanInput(userId, lease.screenId, click)).toBe(true);
    expect(th.fake.inputs).toMatchObject([{ accepted: true }]);

    // The agent's next action waits for the hand-back instead of running or failing.
    const acting = lease.computer.act(lease.screenId, [{ type: 'click', x: 1, y: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(th.fake.actions).toEqual([]);
    await th.api('POST', `/api/screens/${lease.screenId}/release-control`);
    await acting;
    expect(th.fake.actions).toHaveLength(1);
    expect(await th.s.computers.humanInput(userId, lease.screenId, click)).toBe(false);
    lease.release();
  });
});

describe('users never reach each other\'s data', () => {
  let th: TestHub;
  beforeEach(async () => {
    th = await createTestHub();
  });
  afterEach(async () => {
    await th.close();
  });

  it('answers 404 for every id of another user (reads and writes), lists only your own, and leaves the owner\'s data untouched', async () => {
    const ann = await th.user();
    await th.user('mallory');
    const bot = await th.createBot('Ada-ISO-MARKER');
    const ctx = makeRun(ann.id, bot.id);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    th.s.models.scripted.enqueueFor('planner', reply.text('Private answer ISO-MARKER.'));
    const message = (
      await th.api('POST', `/api/bots/${bot.id}/messages`, {
        text: 'Private message ISO-MARKER',
        attachments: [{ name: 'private.png', mime: 'image/png', dataBase64: png.toString('base64') }],
      })
    ).json.message as Message;
    await th.idle();
    const fileUrl = (message.parts.find((p) => p.type === 'attachment') as { url: string }).url;
    const group = (await th.api('POST', '/api/groups', { name: 'Club-ISO-MARKER', botIds: [bot.id] })).json.group;
    const vault = (await th.api('POST', '/api/vault', { type: 'login', site: 'iso-marker.test', username: 'iso.marker@example.test', password: 'iso-FAKE-password-1' })).json.item;
    const rule = (await th.api('POST', '/api/rules', { effect: 'ask', text: 'Anything ISO-MARKER' })).json.rule;
    const skill = (
      await th.api('POST', '/api/skills', {
        name: 'Skill-ISO-MARKER',
        description: 'Use when the user asks for the private ISO-MARKER report, to summarize its totals.',
        instructions: 'Open the private report page, read the totals and summarize them in two sentences.',
      })
    ).json.skill;
    const memory = (await th.api('POST', `/api/bots/${bot.id}/memory`, { kind: 'fact', text: 'Memory ISO-MARKER' })).json.entry;
    const screen = await th.s.computers.ensureScreen(ann.id, bot.id, { url: 'https://acme.test/login' });
    const approval = await th.s.approvals.request(ctx, { kind: 'action', action: { tool: 'x', summary: 'Approval ISO-MARKER' }, warnings: [], offerAlways: false, background: false, screenId: screen.id });
    const form = await th.s.secureForms.request(ctx, {
      site: 'acme.test',
      title: 'Form ISO-MARKER',
      fields: [{ name: 'password', label: 'Password', type: 'password' }],
      offerSave: false,
      screenId: screen.id,
    } satisfies SecureFormSpec);
    const takeover = await th.s.takeovers.request(ctx, { screenId: screen.id, kind: 'manual', reason: 'Takeover ISO-MARKER' });
    await th.s.notifications.notify({ userId: ann.id, botId: bot.id, kind: 'done', title: 'Notification ISO-MARKER', body: 'private' });
    const notification = (await th.api('GET', '/api/notifications')).json.notifications[0];

    const attempts: [string, string, unknown?][] = [
      ['PATCH', `/api/bots/${bot.id}`, { name: 'Hacked' }],
      ['DELETE', `/api/bots/${bot.id}`],
      ['POST', `/api/bots/${bot.id}/make-primary`],
      ['POST', `/api/bots/${bot.id}/duplicate`],
      ['GET', `/api/bots/${bot.id}/memory`],
      ['POST', `/api/bots/${bot.id}/memory`, { kind: 'fact', text: 'planted' }],
      ['DELETE', `/api/memory/${memory.id}`],
      ['GET', `/api/bots/${bot.id}/messages`],
      ['POST', `/api/bots/${bot.id}/messages`, { text: 'hello from mallory' }],
      ['POST', `/api/bots/${bot.id}/stop`],
      ['POST', `/api/messages/${message.id}/reactions`, { emoji: '👍' }],
      ['GET', `/api/groups/${group.id}/messages`],
      ['POST', `/api/groups/${group.id}/messages`, { text: 'hello from mallory' }],
      ['PATCH', `/api/groups/${group.id}`, { name: 'Hacked' }],
      ['DELETE', `/api/groups/${group.id}`],
      ['POST', `/api/approvals/${approval.approvalId}/decision`, { decision: 'allow_once' }],
      ['PATCH', `/api/rules/${rule.id}`, { text: 'Hacked' }],
      ['DELETE', `/api/rules/${rule.id}`],
      ['GET', `/api/secure-forms/${form.formId}`],
      ['POST', `/api/secure-forms/${form.formId}/submit`, { values: { password: 'mallory-password' } }],
      ['POST', `/api/secure-forms/${form.formId}/cancel`],
      ['POST', `/api/takeovers/${takeover.takeoverId}/accept`],
      ['POST', `/api/takeovers/${takeover.takeoverId}/done`, {}],
      ['POST', `/api/takeovers/${takeover.takeoverId}/cancel`],
      ['POST', `/api/screens/${screen.id}/take-control`],
      ['POST', `/api/screens/${screen.id}/release-control`],
      ['PATCH', `/api/vault/${vault.id}`, { nickname: 'Hacked' }],
      ['DELETE', `/api/vault/${vault.id}`],
      ['PATCH', `/api/skills/${skill.id}`, { name: 'Hacked' }],
      ['DELETE', `/api/skills/${skill.id}`],
      ['POST', `/api/notifications/${notification.id}/read`],
      ['GET', fileUrl],
    ];
    for (const [method, url, body] of attempts) {
      const res = await th.api(method, url, body, 'mallory');
      expect([method, url, res.status, res.json?.error?.code]).toEqual([method, url, 404, 'not_found']);
    }

    // Lists show only the caller's own data: mallory has none, and nothing of Ann's shows up.
    const markers = [bot.id, message.id, group.id, vault.id, rule.id, skill.id, memory.id, screen.id, approval.approvalId, form.formId, takeover.takeoverId, 'ISO-MARKER', 'iso.marker', 'private'];
    for (const url of ['/api/me', '/api/bots', '/api/groups', '/api/approvals', '/api/takeovers', '/api/vault', '/api/rules', '/api/skills', '/api/notifications', '/api/audit', '/api/computer']) {
      const res = await th.api(url === '/api/me' ? 'GET' : 'GET', url, undefined, 'mallory');
      expect(res.status, url).toBe(200);
      const body = JSON.stringify(res.json);
      for (const marker of markers) expect(body.includes(marker), `${marker} visible in ${url}`).toBe(false);
    }
    expect((await th.api('GET', '/api/bots', undefined, 'mallory')).json.bots).toEqual([]);
    expect((await th.api('GET', '/api/vault', undefined, 'mallory')).json.items).toEqual([]);

    // None of the attempts changed anything for the owner.
    expect((await th.api('GET', '/api/bots')).json.bots.map((b: { name: string }) => b.name)).toEqual(['Ada-ISO-MARKER']);
    expect((await th.api('GET', `/api/bots/${bot.id}/messages`)).json.items.map(textOf)).toEqual(['Private message ISO-MARKER [attachment]', 'Private answer ISO-MARKER.']);
    expect((await th.api('GET', '/api/groups')).json.groups).toMatchObject([{ id: group.id, name: 'Club-ISO-MARKER' }]);
    expect((await th.api('GET', '/api/approvals?status=pending')).json.approvals).toMatchObject([{ id: approval.approvalId }]);
    expect((await th.api('GET', `/api/secure-forms/${form.formId}`)).json.form.status).toBe('pending');
    expect((await th.api('GET', '/api/takeovers?status=requested')).json.takeovers).toMatchObject([{ id: takeover.takeoverId }]);
    expect((await th.api('GET', '/api/vault')).json.items).toMatchObject([{ id: vault.id }]);
    expect((await th.api('GET', '/api/vault')).json.items[0].nickname).toBeUndefined();
    expect((await th.api('GET', '/api/rules')).json.rules.map((r: { id: string }) => r.id)).toEqual([rule.id]);
    expect((await th.api('GET', '/api/skills')).json.skills.map((s: { name: string }) => s.name)).toEqual(['Skill-ISO-MARKER']);
    expect((await th.api('GET', `/api/bots/${bot.id}/memory`)).json.entries).toMatchObject([{ id: memory.id }]);
    expect((await th.api('GET', fileUrl)).status).toBe(200);
    expect((await th.api<{ notifications: { read: boolean }[] }>('GET', '/api/notifications')).json.notifications[0]?.read).toBe(false);
    expect(th.s.computers.controllerOf(ann.id, screen.id)).not.toBe('human');
  });

  it('wants a signed-in user for every API route when Entra authentication is on', async () => {
    await th.close();
    th = await createTestHub({ env: { AUTH_MODE: 'entra', PUBLIC_BASE_URL: 'https://app.test' } });
    for (const [method, url] of [
      ['GET', '/api/me'],
      ['GET', '/api/bots'],
      ['POST', '/api/bots'],
      ['GET', '/api/vault'],
      ['GET', '/api/approvals'],
      ['POST', '/api/computer/start'],
      ['GET', '/api/notifications'],
      ['GET', '/files/art_anything'],
    ] as const) {
      const res = await th.app.inject({ method, url, ...(method === 'POST' ? { payload: {} } : {}) });
      expect([method, url, res.statusCode, res.json().error?.code]).toEqual([method, url, 401, 'unauthorized']);
    }
    expect((await th.app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });
});
