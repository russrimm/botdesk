import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, SecureFormSpec } from '@botdesk/agent';
import { LIMITS, type Approval, type AppNotification, type Rule, type SecureFormRequest, type ServerEvent, type Takeover, type VaultItemMeta } from '@botdesk/shared';
import { createTestHub, makeRun, type TestHub } from '../test-harness';

const FORM_PASSWORD = 'form-FAKE-password-31ab';
const FORM_USER = 'form.user@example.com';
const FORM_CODE = '135790';

describe('secure forms, take-overs and approvals', () => {
  let th: TestHub;
  let userId: string;
  let ada: string;
  let bob: string;
  let screenId: string;

  const run = (botId = ada, over = {}) => makeRun(userId, botId, over);
  const ofType = <T extends ServerEvent['type']>(type: T): Extract<ServerEvent, { type: T }>[] =>
    th.events.filter((e): e is Extract<ServerEvent, { type: T }> => e.type === type);
  const notifications = async (): Promise<AppNotification[]> => (await th.api('GET', '/api/notifications')).json.notifications;

  beforeEach(async () => {
    th = await createTestHub({ fake: { captureSecretValues: true } });
    userId = (await th.user()).id;
    ada = (await th.createBot('Ada')).id;
    bob = (await th.createBot('Bob')).id;
    screenId = (await th.s.computers.ensureScreen(userId, ada, { url: 'https://acme.test/login' })).id;
  });
  afterEach(async () => {
    vi.useRealTimers();
    await th.close();
  });

  // ------------------------------------------------------------------------------------------------------------------
  describe('secure forms', () => {
    const spec = (over: Partial<SecureFormSpec> = {}): SecureFormSpec => ({
      site: 'acme.test',
      title: 'Sign in to Acme',
      fields: [
        { name: 'username', label: 'Username', type: 'text', required: true },
        { name: 'password', label: 'Password', type: 'password', required: true },
        { name: 'code', label: 'Code', type: 'otp' },
      ],
      offerSave: true,
      saveAs: 'login',
      screenId,
      ...over,
    });
    const submit = (formId: string, values: Record<string, string>, extra: Record<string, unknown> = {}, as?: string) =>
      th.api('POST', `/api/secure-forms/${formId}/submit`, { values, ...extra }, as);

    it('shows a card, notifies, takes the values into memory only, and fills them into the page without the bot seeing them', async () => {
      const r = run();
      const ticket = await th.s.secureForms.request(r, spec());
      const card = (await th.api<{ form: SecureFormRequest }>('GET', `/api/secure-forms/${ticket.formId}`)).json.form;
      expect(card).toMatchObject({ id: ticket.formId, status: 'pending', botId: ada, runId: r.runId, site: 'acme.test', offerSave: true, saveAs: 'login' });
      expect(card.fields.map((f) => f.name)).toEqual(['username', 'password', 'code']);
      expect(ofType('secureform.updated')).toHaveLength(1);
      expect((await notifications())[0]).toMatchObject({ kind: 'secure_form', botId: ada });

      const done = await submit(ticket.formId, { username: FORM_USER, password: FORM_PASSWORD, code: FORM_CODE });
      expect(done.status).toBe(200);
      expect(done.json.form).toMatchObject({ status: 'submitted' });
      expect(await ticket.outcome).toEqual({ status: 'submitted', fields: ['username', 'password', 'code'] });

      // The bot's tool can now type each value; it only ever sees the adapter's result.
      const lease = await th.s.computers.acquireScreen(r);
      th.fake.setFocusedField(lease.screenId, 'auto');
      expect(await th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'username' })).toEqual({ ok: true, origin: 'https://acme.test' });
      th.fake.setFocusedField(lease.screenId, 'password');
      expect(await th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'password', submit: true, ref: 'e3' })).toMatchObject({ ok: true });
      th.fake.setFocusedField(lease.screenId, 'auto');
      expect(await th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'code' })).toMatchObject({ ok: true });
      expect(th.fake.secretFills.map((f) => [f.kind, f.allowedDomains])).toEqual([
        ['text', ['acme.test']],
        ['password', ['acme.test']],
        ['totp', ['acme.test']],
      ]);
      expect(th.fake.secretFills[1]).toMatchObject({ ref: 'e3', submit: true, clearFirst: true, valueIsSecret: true });
      expect(th.fake.revealedSecrets().map((s) => s.value)).toEqual([FORM_USER, FORM_PASSWORD, FORM_CODE]);

      const everything = JSON.stringify([done.json, ticket, await th.api('GET', `/api/secure-forms/${ticket.formId}`), th.events, await th.api('GET', '/api/audit'), await notifications()]);
      for (const value of [FORM_PASSWORD, FORM_CODE]) expect(everything).not.toContain(value);
      // The raw store never held a value either.
      expect(JSON.stringify(await th.hub.store.list('secure_forms'))).not.toContain(FORM_PASSWORD);
    });

    it('refuses the fill on a look-alike domain and before the form was submitted', async () => {
      const r = run();
      const ticket = await th.s.secureForms.request(r, spec());
      const lease = await th.s.computers.acquireScreen(r);
      await expect(th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'password' })).rejects.toMatchObject({ code: 'not_found' });
      await submit(ticket.formId, { username: 'u', password: FORM_PASSWORD });
      th.fake.navigate(lease.screenId, 'https://evil.test/login');
      expect(await th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'password' })).toMatchObject({ ok: false, reason: 'domain_mismatch' });
      expect(th.fake.revealedSecrets()).toEqual([]);
      await expect(th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
      await expect(th.s.secureForms.fill(r, lease, { formId: ticket.formId, field: 'code' })).rejects.toMatchObject({ code: 'not_found' }); // left empty
      await expect(th.s.secureForms.fill(r, lease, { formId: 'sfm_missing', field: 'password' })).rejects.toMatchObject({ code: 'not_found' });
      // Another bot of the same user cannot use the values.
      const other = run(bob);
      const otherLease = await th.s.computers.acquireScreen(other);
      await expect(th.s.secureForms.fill(other, otherLease, { formId: ticket.formId, field: 'password' })).rejects.toMatchObject({ code: 'not_found' });
    });

    it('validates submissions and reports field NAMES only', async () => {
      const ticket = await th.s.secureForms.request(run(), spec());
      const missing = await submit(ticket.formId, { password: FORM_PASSWORD });
      expect(missing.status).toBe(400);
      expect(missing.json.error.message).toBe('"Username" is required');
      expect(JSON.stringify(missing.json)).not.toContain(FORM_PASSWORD);
      const unknown = await submit(ticket.formId, { username: 'u', password: FORM_PASSWORD, ssn: '123-45-6789' });
      expect(unknown.status).toBe(400);
      expect(unknown.json.error.message).toBe('Unknown field(s): ssn');
      expect(JSON.stringify(unknown.json)).not.toContain('123-45');
      expect((await submit(ticket.formId, { username: 'u', password: 'x'.repeat(5000) })).status).toBe(400);
      expect((await submit(ticket.formId, {})).status).toBe(400);
      expect((await submit(ticket.formId, { username: 'u', password: 'p' }, { saveToVault: 'yes' })).status).toBe(400);
      // Still pending after all those refusals.
      expect((await th.api('GET', `/api/secure-forms/${ticket.formId}`)).json.form.status).toBe('pending');
      expect((await submit(ticket.formId, { username: 'u', password: 'p' })).status).toBe(200);
      expect((await submit(ticket.formId, { username: 'u', password: 'p' })).status).toBe(409);
      expect((await th.api('POST', `/api/secure-forms/${ticket.formId}/cancel`)).status).toBe(409);
    });

    it('cancels: the bot hears "cancelled" and the form closes', async () => {
      const ticket = await th.s.secureForms.request(run(), spec());
      const res = await th.api('POST', `/api/secure-forms/${ticket.formId}/cancel`);
      expect(res.json.form.status).toBe('cancelled');
      expect(await ticket.outcome).toEqual({ status: 'cancelled' });
      expect((await submit(ticket.formId, { username: 'u', password: 'p' })).status).toBe(409);
    });

    it('expires after the value TTL: pending forms expire, and submitted values are dropped', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const r = run();
      const pending = await th.s.secureForms.request(r, spec());
      await vi.advanceTimersByTimeAsync(LIMITS.secureForm.valueTtlMs + 1000);
      expect(await pending.outcome).toEqual({ status: 'expired' });
      expect((await th.api('GET', `/api/secure-forms/${pending.formId}`)).json.form.status).toBe('expired');
      expect((await submit(pending.formId, { username: 'u', password: 'p' })).status).toBe(409);

      const second = await th.s.secureForms.request(r, spec());
      await submit(second.formId, { username: 'u', password: FORM_PASSWORD });
      expect((await th.api('GET', `/api/secure-forms/${second.formId}`)).json.form.expiresAt > new Date(Date.now()).toISOString()).toBe(true);
      await vi.advanceTimersByTimeAsync(LIMITS.secureForm.valueTtlMs + 1000);
      const lease = await th.s.computers.acquireScreen(r);
      await expect(th.s.secureForms.fill(r, lease, { formId: second.formId, field: 'password' })).rejects.toMatchObject({ code: 'not_found' });
      expect((await th.api('GET', `/api/secure-forms/${second.formId}`)).json.form.status).toBe('expired');
    });

    it('cancels a pending form when its run is stopped, and drops submitted values when the run ends', async () => {
      const stopped = run();
      const pending = await th.s.secureForms.request(stopped, spec());
      stopped.abort();
      expect(await pending.outcome).toEqual({ status: 'cancelled' });
      expect((await th.api('GET', `/api/secure-forms/${pending.formId}`)).json.form.status).toBe('cancelled');

      const finished = run();
      const ticket = await th.s.secureForms.request(finished, spec());
      await submit(ticket.formId, { username: 'u', password: FORM_PASSWORD });
      await th.s.secureForms.purgeRun(finished.runId);
      const lease = await th.s.computers.acquireScreen(finished);
      await expect(th.s.secureForms.fill(finished, lease, { formId: ticket.formId, field: 'password' })).rejects.toMatchObject({ code: 'not_found' });
    });

    it('saves to the vault only on request, as the right kind of item, without leaking the values', async () => {
      const ticket = await th.s.secureForms.request(run(), spec({ site: 'https://acme.test/login', title: 'Acme login' }));
      expect((await submit(ticket.formId, { username: FORM_USER, password: FORM_PASSWORD }, { saveToVault: true })).status).toBe(200);
      const items = (await th.api<{ items: VaultItemMeta[] }>('GET', '/api/vault')).json.items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ type: 'login', nickname: 'Acme login', login: { site: 'https://acme.test', username: FORM_USER, hasPassword: true } });
      expect(JSON.stringify(items)).not.toContain(FORM_PASSWORD);

      const notOffered = await th.s.secureForms.request(run(), spec({ offerSave: false }));
      expect((await submit(notOffered.formId, { username: 'u', password: 'p' }, { saveToVault: true })).status).toBe(400);
      const noFit = await th.s.secureForms.request(run(), spec({ fields: [{ name: 'note', label: 'Note', type: 'text' }] }));
      expect((await submit(noFit.formId, { note: 'x' }, { saveToVault: true })).status).toBe(400);
      expect((await th.api('GET', `/api/secure-forms/${noFit.formId}`)).json.form.status).toBe('pending');

      const contact = await th.s.secureForms.request(
        run(),
        spec({ saveAs: 'contact', fields: [{ name: 'fullName', label: 'Name', type: 'text' }, { name: 'phone', label: 'Phone', type: 'tel' }] }),
      );
      await submit(contact.formId, { fullName: 'Alex Fake', phone: '555-0100' }, { saveToVault: true });
      const secret = await th.s.secureForms.request(run(), spec({ saveAs: 'secret', title: 'API key', fields: [{ name: 'key', label: 'API key', type: 'secret' }] }));
      await submit(secret.formId, { key: 'sk-FAKE-123456' }, { saveToVault: true });
      const all = (await th.api<{ items: VaultItemMeta[] }>('GET', '/api/vault')).json.items;
      expect(all.map((i) => i.type)).toEqual(['login', 'contact', 'secret']);
      expect(all[1]?.contact).toEqual({ fullName: 'Alex Fake', phone: '555-0100' });
      expect(all[2]?.secret).toMatchObject({ name: 'API key' });
      expect(JSON.stringify(all)).not.toContain('sk-FAKE');
    });

    it('rejects a form without a usable site or with too many fields, and hides forms from other users', async () => {
      await expect(th.s.secureForms.request(run(), spec({ site: '' }))).rejects.toMatchObject({ code: 'bad_request' });
      await expect(th.s.secureForms.request(run(), spec({ fields: [] }))).rejects.toMatchObject({ code: 'bad_request' });
      const ticket = await th.s.secureForms.request(run(), spec());
      for (const [method, url] of [
        ['GET', `/api/secure-forms/${ticket.formId}`],
        ['POST', `/api/secure-forms/${ticket.formId}/submit`],
        ['POST', `/api/secure-forms/${ticket.formId}/cancel`],
      ] as const) {
        expect((await th.api(method, url, method === 'POST' && url.endsWith('submit') ? { values: { username: 'u', password: 'p' } } : undefined, 'mallory')).status, url).toBe(404);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  describe('take-overs', () => {
    const request = (r = run(), over = {}) =>
      th.s.takeovers.request(r, { screenId, kind: 'sso', reason: 'Complete the SSO prompt, then click I\'m done.', ...over });
    const takeovers = async (query = ''): Promise<Takeover[]> => (await th.api<{ takeovers: Takeover[] }>('GET', `/api/takeovers${query}`)).json.takeovers;

    it('walks requested -> active -> done: the agent pauses, then continues with the human\'s note', async () => {
      const r = run();
      const lease = await th.s.computers.acquireScreen(r);
      const ticket = await request(r);
      const [card] = await takeovers('?status=requested');
      expect(card).toMatchObject({ id: ticket.takeoverId, status: 'requested', kind: 'sso', botId: ada, screenId, runId: r.runId, background: false });
      expect((await notifications())[0]).toMatchObject({ kind: 'needs_takeover', botId: ada });

      const accepted = await th.api('POST', `/api/takeovers/${ticket.takeoverId}/accept`);
      expect(accepted.json.takeover).toMatchObject({ status: 'active' });
      expect(accepted.json.takeover.acceptedAt).toBeTruthy();
      expect(th.s.computers.controllerOf(userId, screenId)).toBe('human');
      expect(th.fake.getController(screenId)).toBe('human');
      expect(ofType('screen.updated').at(-1)?.screen).toMatchObject({ id: screenId, controller: 'human' });

      let acted = false;
      const act = lease.computer.act(screenId, [{ type: 'click', x: 3, y: 4 }]).then(() => (acted = true));
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(acted).toBe(false);

      const note = 'Approved the prompt on my phone.';
      const done = await th.api('POST', `/api/takeovers/${ticket.takeoverId}/done`, { note });
      expect(done.json.takeover).toMatchObject({ status: 'done', note });
      expect(await ticket.outcome).toEqual({ status: 'done', note });
      expect(th.s.computers.controllerOf(userId, screenId)).toBe('agent'); // the run still holds the lease
      await act;
      expect(acted).toBe(true);
      expect(ofType('takeover.updated').map((e) => e.takeover.status)).toEqual(['requested', 'active', 'done']);
      expect(await takeovers('?status=done')).toHaveLength(1);
      expect((await th.api('GET', '/api/takeovers?status=banana')).status).toBe(400);
    });

    it('goes idle instead of agent when no run holds the screen', async () => {
      const ticket = await request();
      await th.api('POST', `/api/takeovers/${ticket.takeoverId}/accept`);
      await th.api('POST', `/api/takeovers/${ticket.takeoverId}/done`, {});
      expect(await ticket.outcome).toEqual({ status: 'done' });
      expect(th.s.computers.controllerOf(userId, screenId)).toBe('idle');
    });

    it('cancels a request or an active take-over', async () => {
      const first = await request();
      expect((await th.api('POST', `/api/takeovers/${first.takeoverId}/cancel`)).json.takeover.status).toBe('cancelled');
      expect(await first.outcome).toEqual({ status: 'cancelled' });

      const second = await request();
      await th.api('POST', `/api/takeovers/${second.takeoverId}/accept`);
      expect(th.s.computers.controllerOf(userId, screenId)).toBe('human');
      await th.api('POST', `/api/takeovers/${second.takeoverId}/cancel`);
      expect(await second.outcome).toEqual({ status: 'cancelled' });
      expect(th.s.computers.controllerOf(userId, screenId)).toBe('idle');
    });

    it('rejects out-of-order transitions with 409', async () => {
      const ticket = await request();
      expect((await th.api('POST', `/api/takeovers/${ticket.takeoverId}/done`, {})).status).toBe(409);
      await th.api('POST', `/api/takeovers/${ticket.takeoverId}/accept`);
      expect((await th.api('POST', `/api/takeovers/${ticket.takeoverId}/accept`)).status).toBe(409);
      await th.api('POST', `/api/takeovers/${ticket.takeoverId}/done`, {});
      expect((await th.api('POST', `/api/takeovers/${ticket.takeoverId}/done`, {})).status).toBe(409);
      expect((await th.api('POST', `/api/takeovers/${ticket.takeoverId}/cancel`)).status).toBe(409);
    });

    it('lets the human take control proactively and release it; a click on a pending request accepts it', async () => {
      const taken = await th.api('POST', `/api/screens/${screenId}/take-control`);
      expect(taken.json.screen).toMatchObject({ id: screenId, controller: 'human' });
      expect(await takeovers()).toEqual([]); // no take-over record for a proactive take
      const released = await th.api('POST', `/api/screens/${screenId}/release-control`);
      expect(released.json.screen.controller).toBe('idle');

      const ticket = await request();
      await th.api('POST', `/api/screens/${screenId}/take-control`);
      expect((await takeovers('?status=active'))[0]?.id).toBe(ticket.takeoverId);
      expect(th.s.computers.controllerOf(userId, screenId)).toBe('human');
      // Releasing control completes the active take-over so the bot is not left waiting.
      await th.api('POST', `/api/screens/${screenId}/release-control`);
      expect(await ticket.outcome).toEqual({ status: 'done' });
      expect((await takeovers('?status=done'))).toHaveLength(1);
    });

    it('expires an unanswered BACKGROUND request after 30 minutes, but never an active one', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const background = await request(run(ada, { background: true, trigger: 'routine' }));
      const active = await request(run(ada, { background: true, trigger: 'routine' }));
      await th.api('POST', `/api/takeovers/${active.takeoverId}/accept`);
      await vi.advanceTimersByTimeAsync(LIMITS.autoReview.backgroundApprovalTtlMs + 1000);
      expect(await background.outcome).toEqual({ status: 'expired' });
      expect((await takeovers('?status=expired'))).toHaveLength(1);
      expect((await takeovers('?status=active'))).toHaveLength(1);
      expect((await th.api('POST', `/api/takeovers/${background.takeoverId}/accept`)).status).toBe(409);
    });

    it('cancels requested and active take-overs when the run is stopped, handing the screen back', async () => {
      const r = run();
      await th.s.computers.acquireScreen(r);
      const ticket = await request(r);
      await th.api('POST', `/api/takeovers/${ticket.takeoverId}/accept`);
      r.abort();
      expect(await ticket.outcome).toEqual({ status: 'cancelled' });
      expect((await takeovers('?status=cancelled'))).toHaveLength(1);
      expect(th.s.computers.controllerOf(userId, screenId)).not.toBe('human');
    });

    it('needs a real screen and keeps other users out', async () => {
      await expect(th.s.takeovers.request(run(), { screenId: 'scr_missing', kind: 'manual', reason: 'x' })).rejects.toMatchObject({ code: 'not_found' });
      const ticket = await request();
      for (const action of ['accept', 'cancel'] as const) {
        expect((await th.api('POST', `/api/takeovers/${ticket.takeoverId}/${action}`, undefined, 'mallory')).status).toBe(404);
      }
      expect((await th.api('POST', `/api/takeovers/${ticket.takeoverId}/done`, {}, 'mallory')).status).toBe(404);
      expect((await takeovers()).length).toBe(1);
      expect((await th.api<{ takeovers: Takeover[] }>('GET', '/api/takeovers', undefined, 'mallory')).json.takeovers).toEqual([]);
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  describe('approvals and rules', () => {
    const ask = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
      kind: 'action',
      action: { tool: 'computer.submit', summary: 'Click "Send report to finance"', target: 'http://acme.test:4010/dashboard' },
      warnings: ['send_message'],
      offerAlways: true,
      background: false,
      ...over,
    });
    const decide = (id: string, decision: string, as?: string) => th.api('POST', `/api/approvals/${id}/decision`, { decision }, as);
    const approvals = async (query = ''): Promise<Approval[]> => (await th.api<{ approvals: Approval[] }>('GET', `/api/approvals${query}`)).json.approvals;
    const rules = async (): Promise<Rule[]> => (await th.api<{ rules: Rule[] }>('GET', '/api/rules')).json.rules;

    it('blocks until the human decides: allow once', async () => {
      const r = run();
      const ticket = await th.s.approvals.request(
        r,
        ask({
          screenId,
          action: {
            tool: 'computer.submit',
            summary: 'Click "Send report to finance"',
            target: 'http://acme.test:4010/dashboard',
            args: { url: 'https://acme.test', password: 'p-FAKE', nested: { token: 'tok-FAKE' } },
          },
        }),
      );
      let settled = false;
      void ticket.outcome.then(() => (settled = true));
      const [card] = await approvals('?status=pending');
      expect(card).toMatchObject({
        id: ticket.approvalId,
        status: 'pending',
        kind: 'action',
        botId: ada,
        runId: r.runId,
        offerAlways: true,
        background: false,
        warnings: ['send_message'],
      });
      expect(card?.expiresAt).toBeUndefined();
      expect(card?.action.args).toMatchObject({ url: 'https://acme.test', password: '[REDACTED]', nested: { token: '[REDACTED]' } });
      expect(JSON.stringify(card)).not.toContain('p-FAKE');
      expect((await notifications())[0]).toMatchObject({ kind: 'needs_approval', botId: ada, body: 'Click "Send report to finance"' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(settled).toBe(false);

      const res = await decide(ticket.approvalId, 'allow_once');
      expect(res.json.approval).toMatchObject({ status: 'allowed', decision: 'allow_once' });
      expect(res.json.approval.decidedAt).toBeTruthy();
      expect(await ticket.outcome).toEqual({ decision: 'allow_once' });
      expect(ofType('approval.updated').map((e) => e.approval.status)).toEqual(['pending', 'allowed']);
      expect(await rules()).toEqual([]); // allow once saves nothing
      expect((await approvals('?status=allowed'))).toHaveLength(1);
      expect((await decide(ticket.approvalId, 'deny')).status).toBe(409);
    });

    it('deny resolves with deny; an unknown decision is a 400', async () => {
      const ticket = await th.s.approvals.request(run(), ask());
      expect((await decide(ticket.approvalId, 'maybe')).status).toBe(400);
      expect((await decide(ticket.approvalId, 'deny')).json.approval).toMatchObject({ status: 'denied', decision: 'deny' });
      expect(await ticket.outcome).toEqual({ decision: 'deny' });
      expect((await th.api('GET', '/api/approvals?status=banana')).status).toBe(400);
    });

    it('"Always allow" saves an Allow rule (source always_allow) and refuses when it was not offered', async () => {
      const ticket = await th.s.approvals.request(run(), ask());
      const res = await decide(ticket.approvalId, 'always_allow');
      expect(res.json.approval).toMatchObject({ status: 'allowed', decision: 'always_allow' });
      expect(await ticket.outcome).toEqual({ decision: 'always_allow' });
      const saved = await rules();
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ effect: 'allow', source: 'always_allow', text: 'Click "Send report to finance" (on acme.test)' });
      expect(ofType('rules.changed')).toHaveLength(1);

      const again = await th.s.approvals.request(run(), ask());
      await decide(again.approvalId, 'always_allow');
      expect(await rules()).toHaveLength(1); // the same text is not saved twice

      const locked = await th.s.approvals.request(run(), ask({ offerAlways: false, warnings: ['payment'] }));
      const refused = await decide(locked.approvalId, 'always_allow');
      expect(refused.status).toBe(400);
      expect((await approvals('?status=pending'))).toHaveLength(1); // still waiting
      await decide(locked.approvalId, 'deny');
    });

    it('stays within the 20-rule cap by replacing the OLDEST Allow rule', async () => {
      const created: Rule[] = [];
      for (let i = 1; i <= LIMITS.autoReview.maxAllowRules; i++) {
        created.push((await th.api('POST', '/api/rules', { text: `allow rule ${i}`, effect: 'allow' })).json.rule);
      }
      await th.api('POST', '/api/rules', { text: 'ask first about spending', effect: 'ask' });
      const ticket = await th.s.approvals.request(run(), ask({ action: { tool: 'computer.submit', summary: 'Submit the weekly form' } }));
      await decide(ticket.approvalId, 'always_allow');

      const after = await rules();
      const allow = after.filter((r) => r.effect === 'allow');
      expect(allow).toHaveLength(LIMITS.autoReview.maxAllowRules);
      expect(allow.map((r) => r.text)).not.toContain('allow rule 1');
      expect(allow.map((r) => r.text)).toContain('allow rule 2');
      expect(allow.at(-1)).toMatchObject({ text: 'Submit the weekly form', source: 'always_allow' });
      expect(after.filter((r) => r.effect === 'ask')).toHaveLength(1);
    });

    it('expires an unanswered BACKGROUND card after 30 minutes (denied), but not a foreground one', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const background = await th.s.approvals.request(run(ada, { background: true, trigger: 'routine' }), ask({ background: true }));
      const foreground = await th.s.approvals.request(run(), ask());
      const [card] = (await approvals()).filter((a) => a.id === background.approvalId);
      expect(card?.background).toBe(true);
      expect(Date.parse(card?.expiresAt ?? '') - Date.parse(card?.createdAt ?? '')).toBe(LIMITS.autoReview.backgroundApprovalTtlMs);

      await vi.advanceTimersByTimeAsync(LIMITS.autoReview.backgroundApprovalTtlMs + 1000);
      expect(await background.outcome).toEqual({ decision: 'expired' });
      expect((await approvals('?status=expired'))).toHaveLength(1);
      expect(ofType('approval.updated').map((e) => e.approval.status)).toContain('expired');
      expect((await decide(background.approvalId, 'allow_once')).status).toBe(409);
      expect((await approvals('?status=pending')).map((a) => a.id)).toEqual([foreground.approvalId]);
    });

    it('expires the cards of a run that is stopped or finished', async () => {
      const stopped = run();
      const ticket = await th.s.approvals.request(stopped, ask());
      stopped.abort();
      expect(await ticket.outcome).toEqual({ decision: 'expired' });
      expect((await approvals('?status=expired'))).toHaveLength(1);

      const finished = run();
      const leftover = await th.s.approvals.request(finished, ask());
      await th.s.approvals.expireRun(finished.runId);
      expect(await leftover.outcome).toEqual({ decision: 'expired' });
      expect(await approvals('?status=pending')).toEqual([]);
    });

    it('keeps cards and decisions per user', async () => {
      const ticket = await th.s.approvals.request(run(), ask());
      expect((await decide(ticket.approvalId, 'allow_once', 'mallory')).status).toBe(404);
      expect((await th.api<{ approvals: Approval[] }>('GET', '/api/approvals', undefined, 'mallory')).json.approvals).toEqual([]);
      expect((await approvals('?status=pending'))).toHaveLength(1);
      await decide(ticket.approvalId, 'deny');
    });

    it('rules: Ask first and Allow are limited to 20 each, 1000 characters, and validated', async () => {
      const post = (body: unknown, as?: string) => th.api('POST', '/api/rules', body, as);
      for (let i = 0; i < LIMITS.autoReview.maxAskRules; i++) expect((await post({ text: `ask ${i}`, effect: 'ask' })).status).toBe(200);
      const capped = await post({ text: 'one too many', effect: 'ask' });
      expect(capped.status).toBe(422);
      expect(capped.json.error).toMatchObject({ code: 'limit_exceeded', message: 'You can have at most 20 Ask first rules.' });
      expect((await post({ text: 'still room for allow', effect: 'allow' })).status).toBe(200);

      const tooLong = await post({ text: 'x'.repeat(1001), effect: 'allow' });
      expect(tooLong.status).toBe(400);
      expect(tooLong.json.error.message).toBe('A rule can be at most 1000 characters.');
      expect((await post({ text: '   ', effect: 'allow' })).status).toBe(400);
      expect((await post({ text: 'ok', effect: 'maybe' })).status).toBe(400);
      expect((await post({ text: 'x'.repeat(1000), effect: 'allow' })).status).toBe(200);
      expect(ofType('rules.changed').length).toBeGreaterThan(20);
    });

    it('rules: edit, switch effect within the caps, delete, and per-user isolation', async () => {
      const first = (await th.api('POST', '/api/rules', { text: 'send an email', effect: 'ask' })).json.rule as Rule;
      expect(first).toMatchObject({ source: 'user', effect: 'ask' });
      const edited = await th.api('PATCH', `/api/rules/${first.id}`, { text: 'send an email to a customer' });
      expect(edited.json.rule).toMatchObject({ text: 'send an email to a customer', effect: 'ask', id: first.id });
      expect((await th.api('PATCH', `/api/rules/${first.id}`, { effect: 'allow' })).json.rule.effect).toBe('allow');
      expect((await th.api('PATCH', `/api/rules/${first.id}`, { text: '' })).status).toBe(400);

      for (let i = 0; i < LIMITS.autoReview.maxAskRules; i++) await th.api('POST', '/api/rules', { text: `ask ${i}`, effect: 'ask' });
      expect((await th.api('PATCH', `/api/rules/${first.id}`, { effect: 'ask' })).status).toBe(422);
      const [someAsk] = (await rules()).filter((r) => r.effect === 'ask');
      expect((await th.api('PATCH', `/api/rules/${someAsk?.id}`, { text: 'edited while at the cap' })).status).toBe(200);

      expect((await th.api('PATCH', `/api/rules/${first.id}`, { text: 'hijack' }, 'mallory')).status).toBe(404);
      expect((await th.api('DELETE', `/api/rules/${first.id}`, undefined, 'mallory')).status).toBe(404);
      expect((await th.api<{ rules: Rule[] }>('GET', '/api/rules', undefined, 'mallory')).json.rules).toEqual([]);
      expect((await th.api('DELETE', `/api/rules/${first.id}`)).json).toEqual({ ok: true });
      expect((await th.api('DELETE', `/api/rules/${first.id}`)).status).toBe(404);
    });
  });
});
