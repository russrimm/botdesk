/**
 * Full-stack test: a real headless Chromium (the `local-chromium` backend), the demo site, the scripted model, the REST API
 * and the screen WebSocket together. One chat run signs in to a site with the vault (username, password, one-time code),
 * hits a consequential click that raises an approval, and hands the screen to the human for a verification step whose
 * input arrives through the live-view socket. Afterwards nothing secret may appear anywhere the hub can be observed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  DEMO_CREDENTIALS,
  DEMO_LAYOUT,
  DEMO_REPORT_RECIPIENT,
  DEMO_TOTP_SECRET,
  demoHostResolverRule,
  generateTotp,
  startDemoSite,
  type DemoSite,
} from '@botdesk/demo-site';
import type { Approval, Message, Paged, ScreenSocketServerMessage, ServerEvent, Takeover, VaultItemMeta } from '@botdesk/shared';
import { collectEverything, createTestHub, expectNoSecrets, waitFor, type TestHub } from './test-harness';

const REVIEW_ALLOW = { json: { decision: 'allow', warnings: [], matchedRuleIds: [], reason: 'You asked the bot to sign in.' } };
const centre = (box: { x: number; y: number }) => ({ x: box.x, y: box.y });

describe('full stack: chat -> runtime -> real browser -> approval, secrets and take-over', () => {
  let site: DemoSite;
  let th: TestHub;
  let acme: string;
  let evil: string;

  beforeAll(async () => {
    site = await startDemoSite();
    acme = site.url('acme.test');
    evil = site.url('evil.test');
    th = await createTestHub({
      captureLogs: true,
      env: {
        COMPUTER_BACKEND: 'local-chromium',
        COMPUTER_HEADLESS: 'true',
        COMPUTER_LAUNCH_ARGS: JSON.stringify([demoHostResolverRule()]),
        COMPUTER_ALLOW_PRIVATE_HOSTS: '127.0.0.1,*.test',
      },
    });
  }, 60_000);

  afterAll(async () => {
    await th?.close();
    await site?.close();
  }, 60_000);

  it('signs in from the vault, asks before sending, hands over for verification, and leaks nothing', async () => {
    const bot = await th.createBot('Ada');
    const user = await th.user();
    const vaultItem = (
      await th.api<{ item: VaultItemMeta }>('POST', '/api/vault', {
        type: 'login',
        site: acme,
        username: DEMO_CREDENTIALS.username,
        password: DEMO_CREDENTIALS.password,
        totpSecret: DEMO_TOTP_SECRET,
      })
    ).json.item;
    expect(vaultItem.login).toMatchObject({ hasPassword: true, hasTotp: true, allowedDomains: ['acme.test'] });
    const rule = (await th.api('POST', '/api/rules', { effect: 'ask', text: 'Sending a report or message to other people' })).json.rule;

    const { login, mfa, dashboard, verify } = DEMO_LAYOUT;
    const click = (box: { x: number; y: number }) => ({ computer: { actions: [{ type: 'click', ...centre(box) }] } });
    const script = await th.api('POST', '/api/dev/model-script', {
      queues: {
        planner: [
          { call: { name: 'use_computer', args: { task: 'Sign in to Acme with the saved login (username, password, then the one-time code) and send the weekly report to finance.', url: `${acme}/login` } } },
          { call: { name: 'browser_navigate', args: { url: `${acme}/verify` } } },
          { call: { name: 'request_takeover', args: { reason: 'Enter the verification code from your other device, then click "I\'m done".', kind: 'verification' } } },
          { text: 'Signed in, sent the report to finance, and verified this device.' },
        ],
        cua: [
          click(login.username),
          { call: { name: 'vault_fill', args: { field: 'username' } } },
          click(login.password),
          { call: { name: 'vault_fill', args: { field: 'password' } } },
          click(login.submit),
          click(mfa.code),
          { call: { name: 'vault_fill', args: { field: 'totp' } } },
          click(mfa.submit),
          click(dashboard.sendReport),
          { text: 'DONE: Signed in and sent the report to finance.' },
        ],
        review: [
          REVIEW_ALLOW,
          REVIEW_ALLOW,
          { json: { decision: 'ask', warnings: ['send_message'], matchedRuleIds: [rule.id], reason: 'An Ask-first rule covers sending reports to other people.' } },
        ],
      },
    });
    expect(script.status).toBe(200);

    const sent = await th.send(bot.id, 'Please sign in to Acme, send the weekly report to finance, and verify this device.');
    expect(sent.status).toBe(200);

    // 1. The consequential click raises an approval; nothing was sent while it waits.
    const approval = await waitFor(
      async () => (await th.api<{ approvals: Approval[] }>('GET', '/api/approvals?status=pending')).json.approvals[0],
      90_000,
      'the approval card',
    );
    expect(approval).toMatchObject({ kind: 'rule', status: 'pending', botId: bot.id, matchedRuleId: rule.id, offerAlways: false, background: false });
    expect(approval.action.summary).toContain('Send report to finance');
    expect(approval.warnings).toContain('send_message');
    expect((await th.api<{ approvals: Approval[] }>('GET', '/api/approvals')).json.approvals).toHaveLength(1);
    expect(site.state.reportsSent).toEqual([]);
    expect(site.state.loginAttempts).toMatchObject([{ username: DEMO_CREDENTIALS.username, passwordProvided: true, ok: true }]);
    expect(site.state.mfaAttempts).toMatchObject([{ ok: true }]);
    const bots = (await th.api<{ bots: { id: string; status: string }[] }>('GET', '/api/bots')).json.bots;
    expect(bots.find((b) => b.id === bot.id)?.status).toBe('waiting');

    const decided = await th.api<{ approval: Approval }>('POST', `/api/approvals/${approval.id}/decision`, { decision: 'allow_once' });
    expect(decided.json.approval.status).toBe('allowed');

    // 2. The bot asks for a take-over of the verification page.
    const takeover = await waitFor(
      async () => (await th.api<{ takeovers: Takeover[] }>('GET', '/api/takeovers?status=requested')).json.takeovers[0],
      90_000,
      'the take-over request',
    );
    expect(takeover).toMatchObject({ kind: 'verification', status: 'requested', botId: bot.id, background: false });
    expect(site.state.reportsSent).toMatchObject([{ to: DEMO_REPORT_RECIPIENT }]);

    const { ws: wsBase } = await th.listen();
    const texts: ScreenSocketServerMessage[] = [];
    const frames: Buffer[] = [];
    const socket = new WebSocket(`${wsBase}/ws/screens/${takeover.screenId}?mode=control&fps=10`);
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) frames.push(Buffer.from(data));
      else texts.push(JSON.parse(data.toString()) as ScreenSocketServerMessage);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    try {
      await waitFor(() => texts.some((m) => m.type === 'meta') && frames.length > 0, 30_000, 'the live view to start');
      expect(texts[0]).toMatchObject({ type: 'meta', screenId: takeover.screenId, controller: 'agent', label: 'Ada' });
      expect(frames[0]?.subarray(0, 2).toString('hex')).toBe('ffd8'); // JPEG

      // The agent still holds the screen: a click on "Verify" over the socket must do nothing.
      const humanClick = (box: { x: number; y: number }) => socket.send(JSON.stringify({ type: 'input', event: { type: 'mouse', action: 'click', ...centre(box) } }));
      humanClick(verify.submit);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(site.state.verificationAttempts).toEqual([]);

      // 3. The human accepts, reads the code off "another device", and types it through the live view.
      const accepted = await th.api<{ takeover: Takeover }>('POST', `/api/takeovers/${takeover.id}/accept`);
      expect(accepted.json.takeover.status).toBe('active');
      await waitFor(() => texts.some((m) => m.type === 'control' && m.controller === 'human'), 10_000, 'control to pass to the human');
      const { code } = (await (await fetch(`${site.url()}/__test/verification-code`)).json()) as { code: string };
      humanClick(verify.code);
      socket.send(JSON.stringify({ type: 'input', event: { type: 'text', text: code } }));
      humanClick(verify.submit);
      await waitFor(() => site.state.verificationAttempts.length > 0, 20_000, 'the verification attempt');
      expect(site.state.verificationAttempts).toMatchObject([{ ok: true }]);

      const done = await th.api<{ takeover: Takeover }>('POST', `/api/takeovers/${takeover.id}/done`, { note: 'Entered the verification code.' });
      expect(done.json.takeover).toMatchObject({ status: 'done', note: 'Entered the verification code.' });
      await waitFor(() => texts.some((m) => m.type === 'control' && m.controller === 'agent'), 10_000, 'control to return to the agent');

      await th.s.runs.whenIdle(undefined, 60_000);

      // 4. Final state, through the REST API.
      const page = (await th.api<Paged<Message>>('GET', `/api/bots/${bot.id}/messages?limit=100`)).json;
      const last = page.items.at(-1) as Message;
      expect(last).toMatchObject({ authorKind: 'bot', authorId: bot.id });
      expect(last.parts).toContainEqual({ type: 'text', text: 'Signed in, sent the report to finance, and verified this device.' });
      const partTypes = page.items.flatMap((m) => m.parts.map((p) => p.type));
      expect(partTypes).toEqual(expect.arrayContaining(['approval', 'takeover']));
      expect((await th.api('GET', '/api/bots')).json.bots.find((b: { id: string }) => b.id === bot.id).status).toBe('idle');

      const [run] = await th.s.runs.list(user.id, { botId: bot.id });
      expect(run).toMatchObject({ status: 'completed', outcome: 'succeeded', background: false });
      expect(run?.denied ?? []).toEqual([]);
      expect((await th.api<{ approvals: Approval[] }>('GET', '/api/approvals')).json.approvals).toMatchObject([{ id: approval.id, status: 'allowed' }]);
      expect((await th.api<{ takeovers: Takeover[] }>('GET', '/api/takeovers?status=done')).json.takeovers).toMatchObject([{ id: takeover.id, status: 'done' }]);

      expect(site.state.loginAttempts).toHaveLength(1);
      expect(site.state.mfaAttempts).toHaveLength(1);
      expect(site.state.reportsSent).toHaveLength(1);
      expect(site.state.verificationAttempts).toHaveLength(1);
      expect(site.state.accountsDeleted).toEqual([]);
      expect(site.state.twoFactorDisabled).toEqual([]);
      expect(th.s.models.scripted.remaining('review')).toBe(0);
      expect(th.s.models.scripted.remaining('cua')).toBe(0);
      expect(th.s.models.scripted.remaining('planner')).toBe(0);

      // 5. Events: approval and take-over lifecycles, the controller going agent -> human -> agent, one computer task at a time.
      const events = th.events;
      const statuses = (type: ServerEvent['type'], pick: (e: ServerEvent) => string | undefined) => events.filter((e) => e.type === type).map(pick).filter(Boolean);
      expect(statuses('approval.updated', (e) => (e.type === 'approval.updated' ? e.approval.status : undefined))).toEqual(['pending', 'allowed']);
      expect(statuses('takeover.updated', (e) => (e.type === 'takeover.updated' ? e.takeover.status : undefined))).toEqual(['requested', 'active', 'done']);
      const controllers = events.flatMap((e) => (e.type === 'screen.updated' && e.screen.id === takeover.screenId ? [e.screen.controller] : []));
      expect(controllers.indexOf('human')).toBeGreaterThan(controllers.indexOf('agent'));
      expect(controllers.at(-1)).not.toBe('human');
      const tasks = events.flatMap((e) => (e.type === 'screen.updated' && e.screen.id === takeover.screenId ? [Boolean(e.screen.task)] : []));
      expect(tasks).toContain(true);
      expect(tasks.at(-1)).toBe(false);
      const audit = (await th.api<{ events: { kind: string }[] }>('GET', '/api/audit')).json.events.map((e) => e.kind);
      expect(audit).toEqual(expect.arrayContaining(['vault.fill', 'takeover.requested', 'takeover.accepted', 'takeover.done']));

      // 6. No secret anywhere: not in a REST response, event, stored document (the vault holds sealed blobs), log line,
      //    the model's requests, or anything the socket sent.
      const sources = await collectEverything(th, { 'screen socket': texts });
      // The scan really looked: logs were captured, the stores hold what the run produced, and a planted secret is found.
      expect(sources['logs']?.length).toBeGreaterThan(500);
      expect(Object.keys(JSON.parse(sources['stored documents'] as string) as object)).toEqual(
        expect.arrayContaining(['vault_items', 'messages', 'approvals', 'takeovers', 'audit', 'runs']),
      );
      expect(() => expectNoSecrets({ ...sources, planted: `typed ${DEMO_CREDENTIALS.password}` }, { password: DEMO_CREDENTIALS.password })).toThrow(/planted/);
      expectNoSecrets(sources, { password: DEMO_CREDENTIALS.password, 'one-time-code seed': DEMO_TOTP_SECRET });
      const now = Date.now();
      for (const [where, text] of Object.entries(sources)) {
        for (const offset of [-60, -30, 0, 30]) {
          const totp = generateTotp(DEMO_TOTP_SECRET, now + offset * 1000);
          expect(new RegExp(`(?<![0-9A-Za-z])${totp}(?![0-9A-Za-z])`).test(text), `one-time code in ${where}`).toBe(false);
        }
        expect(new RegExp(`(?<![0-9A-Za-z])${code}(?![0-9A-Za-z])`).test(text), `the typed verification code in ${where}`).toBe(false);
      }
    } finally {
      socket.terminate();
    }
  }, 180_000);

  it('refuses to type a saved password on a look-alike domain', async () => {
    const bot = await th.createBot('Eve');
    const items = (await th.api<{ items: VaultItemMeta[] }>('GET', '/api/vault')).json.items;
    const itemId = items[0]?.id as string;
    const attemptsBefore = site.state.loginAttempts.length;
    await th.api('POST', '/api/dev/model-script', {
      queues: {
        planner: [
          { call: { name: 'use_computer', args: { task: 'Open the sign-in page and sign in with the saved Acme login.', url: `${evil}/login` } } },
          { text: 'I could not sign in.' },
        ],
        cua: [
          { computer: { actions: [{ type: 'click', ...centre(DEMO_LAYOUT.login.password) }] } },
          { call: { name: 'vault_fill', args: { field: 'password' } } },
          { call: { name: 'vault_fill', args: { field: 'password', item_id: itemId } } },
          { text: 'BLOCKED: the saved login does not work on this site.' },
        ],
      },
    });
    await th.send(bot.id, 'Sign in to the Acme portal.');
    await th.s.runs.whenIdle(undefined, 90_000);

    const outputs = th.s.models.scripted
      .requestsFor('cua')
      .flatMap((r) => (Array.isArray(r.input) ? r.input : []))
      .flatMap((item) => (typeof item === 'object' && item !== null && 'type' in item && item.type === 'function_call_output' ? [String((item as { output?: unknown }).output)] : []));
    expect(outputs.length).toBeGreaterThanOrEqual(2);
    const [noMatch, refused] = outputs.slice(-2);
    expect(noMatch).toMatch(/No saved login matches/);
    expect(refused).toMatch(/Refused: this page .*evil\.test.* not a site this saved item may be used on/);
    expect(site.state.loginAttempts).toHaveLength(attemptsBefore);
    expectNoSecrets(await collectEverything(th), { password: DEMO_CREDENTIALS.password, 'one-time-code seed': DEMO_TOTP_SECRET });
  }, 120_000);
});
