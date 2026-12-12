/**
 * Phone calls are an abuse and fraud surface: the carrier endpoints sit outside the signed-in session, a call costs money,
 * and the other party's words are untrusted. These tests drive the real routes against the fake carrier and the fake voice
 * model and check what must be refused, what must stay private and what must always end.
 */
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { PhoneCall } from '@botdesk/shared';
import { collectEverything, createTestHub, expectNoSecrets, makeRun, waitFor, type TestHub } from '../test-harness';
import type { ConversationService } from '../services/types';
import { SERVICE_KEYS } from '../services/types';
import { PHONE_COLLECTIONS } from './service';
import { FROM_NUMBER, PHARMACY_NUMBER, createVoiceTestHub, phoneApprovalCard, type VoiceTestHub, type VoiceTestOptions } from './test-env';
import type { FakeCall } from './testing';

let vt: VoiceTestHub | undefined;
let plain: TestHub | undefined;
afterEach(async () => {
  await vt?.close();
  await plain?.close();
  vt = undefined;
  plain = undefined;
});
const start = async (options: VoiceTestOptions = {}): Promise<VoiceTestHub> => {
  vt = await createVoiceTestHub(options);
  return vt;
};

const statusUrl = (t: VoiceTestHub, callId: string, kind: 'status' | 'amd' = 'status'): string => `${t.baseUrl}/hooks/telephony/${kind}/${callId}`;
const form = (call: FakeCall, status: string, sequence: number): Record<string, string> => ({ CallSid: call.sid, CallStatus: status, SequenceNumber: String(sequence) });
const BRIEF = { purpose: 'Check opening hours.', facts: [], authorized: [] };

describe('carrier webhooks', () => {
  it('refuse a missing or forged signature with the same answer whether or not the call exists', async () => {
    const t = await start();
    await t.enablePhone();
    const d = await t.dial();
    for (const signature of ['missing', 'invalid'] as const) {
      const known = await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'in-progress', 1), { signature });
      const unknown = await d.call.postWebhook(statusUrl(t, 'call_does_not_exist'), form(d.call, 'in-progress', 1), { signature });
      const amd = await d.call.postWebhook(statusUrl(t, d.callId, 'amd'), { CallSid: d.call.sid, AnsweredBy: 'machine_start' }, { signature });
      expect([known.status, unknown.status, amd.status]).toEqual([403, 403, 403]);
      expect(unknown.body).toBe(known.body);
    }
    expect((await t.record(d.callId)).state).not.toBe('connected');
    expect(t.phone.liveCount()).toBe(1);

    const good = await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'in-progress', 1));
    expect(good.status).toBe(200);
    await t.waitForState(d.callId, 'connected');
  });

  it('answer 404 to a correctly signed callback about an unknown call or about a different carrier call', async () => {
    const t = await start();
    await t.enablePhone();
    const d = await t.dial();
    expect((await d.call.postWebhook(statusUrl(t, 'call_does_not_exist'), form(d.call, 'ringing', 1))).status).toBe(404);
    const stranger = { ...form(d.call, 'completed', 9), CallSid: `CA${'f'.repeat(32)}` };
    expect((await d.call.postWebhook(statusUrl(t, d.callId), stranger)).status).toBe(404);
    expect(t.phone.liveCount()).toBe(1);

    expect((await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'ringing', 1))).status).toBe(200);
    await t.waitForState(d.callId, 'ringing');
  });

  it('ignore a replayed or older callback, and callbacks about a call that has already ended', async () => {
    const t = await start({ limits: { streamAttachTimeoutMs: 20_000 } });
    await t.enablePhone();
    const d = await t.dial();
    expect((await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'in-progress', 3))).status).toBe(200);
    await t.waitForState(d.callId, 'connected');
    // An older "completed" (sequence 2) replayed after "in-progress" (sequence 3) must not end the call.
    expect((await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'completed', 2))).status).toBe(200);
    expect((await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'completed', 3))).status).toBe(200);
    expect(t.phone.liveCount()).toBe(1);
    expect((await t.record(d.callId)).state).toBe('connected');

    expect((await t.api('POST', `/api/calls/${d.callId}/hangup`)).status).toBe(200);
    const updates = (): number => t.events.filter((e) => e.type === 'call.updated').length;
    const before = updates();
    const late = await d.call.postWebhook(statusUrl(t, d.callId), form(d.call, 'in-progress', 4));
    expect(late.status).toBe(200);
    expect((await t.record(d.callId)).state).toBe('ended');
    expect(updates()).toBe(before);
  });

  it('are not authenticated by the identity headers of the platform, which are ignored on /hooks/', async () => {
    const t = await start({ env: { AUTH_MODE: 'entra' } });
    await t.enablePhone();
    const d = await t.dial();
    const claims = Buffer.from(
      JSON.stringify({
        claims: [
          { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: 'dev-user' },
          { typ: 'name', val: 'Dev User' },
        ],
      }),
    ).toString('base64');
    const owner = { 'x-ms-client-principal-id': 'dev-user', 'x-ms-client-principal-name': 'Dev User', 'x-ms-client-principal': claims };

    // The same headers do sign the owner in to the API ...
    expect((await t.app.inject({ method: 'GET', url: `/api/calls/${d.callId}`, headers: owner })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: `/api/calls/${d.callId}` })).statusCode).toBe(401);
    // ... but never open the carrier endpoints.
    for (const kind of ['status', 'amd'] as const) {
      const hook = await t.app.inject({
        method: 'POST',
        url: `/hooks/telephony/${kind}/${d.callId}`,
        headers: { ...owner, 'content-type': 'application/x-www-form-urlencoded' },
        payload: `CallSid=${d.call.sid}&CallStatus=completed&AnsweredBy=machine_start`,
      });
      expect(hook.statusCode).toBe(403);
    }
    const refused = await new Promise<number>((resolve) => {
      const socket = new WebSocket(`${t.baseUrl.replace(/^http/, 'ws')}/hooks/telephony/stream/${d.callId}`, { headers: owner });
      socket.on('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.on('open', () => resolve(101));
      socket.on('error', () => undefined);
    });
    expect(refused).toBe(403);
    expect(t.phone.liveCount()).toBe(1);
    expect(t.realtime.handshakes).toEqual([]);
  });
});

describe('the media stream', () => {
  it('is refused without a valid signature, for an unknown call and for a second stream', async () => {
    const t = await start();
    await t.enablePhone();
    const d = await t.dial();
    await d.call.ring();
    for (const signature of ['missing', 'invalid'] as const) {
      await expect(d.call.connectStream({ signature })).rejects.toMatchObject({ status: 403 });
      // A bad signature is refused before the hub says anything about which calls exist.
      await expect(d.call.connectStream({ signature, path: '/hooks/telephony/stream/call_does_not_exist' })).rejects.toMatchObject({ status: 403 });
    }
    await expect(d.call.connectStream({ path: '/hooks/telephony/stream/call_does_not_exist' })).rejects.toMatchObject({ status: 404 });
    expect(t.realtime.handshakes).toEqual([]);

    await d.call.answer();
    await expect(d.call.connectStream()).rejects.toMatchObject({ status: 404 });
    expect(t.realtime.handshakes).toHaveLength(1);

    await t.api('POST', `/api/calls/${d.callId}/hangup`);
    await expect(d.call.connectStream()).rejects.toMatchObject({ status: 404 });
  });

  it('is closed, and never reaches the model, when it does not carry the per-call token', async () => {
    const t = await start({ limits: { streamAttachTimeoutMs: 20_000 } });
    await t.enablePhone();
    const d = await t.dial();
    await d.call.ring();
    await d.call.answer({ connectStream: false });
    for (const token of ['wrong-token-0123456789-abcdef', null]) {
      const stream = await d.call.connectStream({ token });
      await stream.waitFor((s) => s.closeCode !== undefined, 5000);
      expect(stream.closeCode).toBe(1008);
    }
    expect(t.realtime.handshakes).toEqual([]);
    expect(t.phone.liveCount()).toBe(1);

    // The carrier's own stream, with the real token, is still accepted afterwards.
    await d.call.connectStream();
    await t.realtime.waitFor((received) => received.some((e) => e['type'] === 'session.update'), 10_000);
    expect(t.realtime.handshakes).toHaveLength(1);
  });
});

describe('who can see and steer a call', () => {
  it("answers 404, exactly like an unknown id, for another user's call", async () => {
    const t = await start();
    await t.enablePhone();
    const d = await t.dial();
    await t.user('mallory');
    expect((await t.api('GET', `/api/calls/${d.callId}`)).status).toBe(200);
    const requests: [string, string, unknown?][] = [
      ['GET', ''],
      ['POST', '/hangup'],
      ['POST', '/answer', { questionId: 'qst_1', answer: 'Yes' }],
    ];
    for (const [method, suffix, body] of requests) {
      const theirs = await t.api(method, `/api/calls/${d.callId}${suffix}`, body, 'mallory');
      const none = await t.api(method, `/api/calls/call_does_not_exist${suffix}`, body, 'mallory');
      expect([theirs.status, none.status]).toEqual([404, 404]);
      expect(theirs.json).toEqual(none.json);
    }
    expect((await t.api<{ calls: PhoneCall[] }>('GET', '/api/calls', undefined, 'mallory')).json.calls).toEqual([]);
    expect((await t.api<{ calls: PhoneCall[] }>('GET', '/api/calls')).json.calls.map((c) => c.id)).toEqual([d.callId]);
    expect((await t.record(d.callId)).state).not.toBe('ended');
    expect(d.call.hungUpByHub).toBe(false);
  });
});

describe('the dial policy', () => {
  it('never places a call to an emergency number, a premium number, another country or the carrier number', async () => {
    const t = await start();
    await t.enablePhone(undefined, { allowedCountries: ['1', '44'] });
    const user = await t.user();
    const cases: [string, string][] = [
      ['911', 'emergency'],
      ['+1 (555) 911-0123', 'emergency'],
      ['112', 'emergency'],
      ['999', 'emergency'],
      ['+1 900 555 0123', 'blocked_number'],
      ['+1 876 555 0123', 'blocked_number'],
      ['+44 9091 234 567', 'blocked_number'],
      [FROM_NUMBER, 'blocked_number'],
      // The user allows the United Kingdom, but this hub only allows +1: the hub's list wins.
      ['+44 20 7946 0958', 'country_not_allowed'],
      ['not a number', 'invalid_number'],
      ['+1 555 123', 'invalid_number'],
    ];
    for (const [number, reason] of cases) {
      await expect(t.phone.plan(user.id, { number, ...BRIEF }), number).rejects.toMatchObject({ code: 'policy_denied', status: 422, details: { reason } });
    }
    expect(t.carrier.calls).toEqual([]);
    const audit = await t.hub.store.list<{ kind: string; detail: Record<string, unknown> }>('audit', {});
    const refused = audit.filter((a) => a.kind === 'phone.call.refused');
    expect(refused).toHaveLength(cases.length);
    expect(refused.every((a) => Object.keys(a.detail).join() === 'reason')).toBe(true);
    expect(JSON.stringify(audit)).not.toMatch(/9110123|2079460958|9091234567|\+15555550100/);
  });

  it('allows one call at a time per user and per hub, a number of calls per day and a daily spend', async () => {
    const t = await start({ env: { VOICE_MAX_CONCURRENT_CALLS: '1', VOICE_RATE_MODEL_PER_MINUTE: '1' } });
    await t.enablePhone('alice', { maxCallsPerDay: 2, dailySpendCapUsd: 3 });
    await t.enablePhone('bob');
    await t.enablePhone('carol', { dailySpendCapUsd: 0.5 });
    const refused = (alias: string): Promise<unknown> => t.dial({ as: alias });

    // At one dollar per minute, a 3 dollar cap pays for two minutes of a call that was asked to last ten.
    const first = await t.dial({ as: 'alice', maxMinutes: 10 });
    expect(first.plan.maxMinutes).toBe(2);
    // One call at a time: per user, and per hub.
    await expect(refused('alice')).rejects.toMatchObject({ status: 429, details: { reason: 'concurrency_user' } });
    await expect(refused('bob')).rejects.toMatchObject({ status: 429, details: { reason: 'concurrency_hub' } });
    await t.api('POST', `/api/calls/${first.callId}/hangup`, undefined, 'alice');
    expect(t.phone.liveCount()).toBe(0);
    // 0.5 dollars do not pay for even one minute.
    await expect(refused('carol')).rejects.toMatchObject({ status: 429, details: { reason: 'daily_spend' } });

    // Two calls per day for alice, and then no more: a call that ended still counts.
    const second = await t.dial({ as: 'alice', maxMinutes: 1 });
    await t.api('POST', `/api/calls/${second.callId}/hangup`, undefined, 'alice');
    await expect(refused('alice')).rejects.toMatchObject({ status: 429, details: { reason: 'daily_calls' } });
    expect(t.carrier.calls).toHaveLength(2);
  });

  it('is off unless the hub and the user both turned it on, and the hub switch also takes the carrier endpoints away', async () => {
    const t = await start();
    const user = await t.user();
    await expect(t.phone.plan(user.id, { number: PHARMACY_NUMBER, ...BRIEF })).rejects.toMatchObject({ details: { reason: 'calls_off' } });
    expect((await t.api('PATCH', '/api/settings', { phone: { enabled: true, allowedCountries: ['1'], maxMinutesPerCall: 10, maxCallsPerDay: 10, dailySpendCapUsd: 5, backgroundNumbers: [] } })).status).toBe(200);
    await expect(t.phone.plan(user.id, { number: PHARMACY_NUMBER, ...BRIEF })).resolves.toMatchObject({ number: PHARMACY_NUMBER });
    expect((await t.api('PATCH', '/api/settings', { phone: { enabled: false, allowedCountries: ['1'], maxMinutesPerCall: 10, maxCallsPerDay: 10, dailySpendCapUsd: 5, backgroundNumbers: [] } })).status).toBe(200);
    await expect(t.phone.plan(user.id, { number: PHARMACY_NUMBER, ...BRIEF })).rejects.toMatchObject({ details: { reason: 'calls_off' } });
    await t.close();
    vt = undefined;

    plain = await createTestHub({ env: { VOICE_CALLS_ENABLED: 'false' } });
    const config = await plain.api('GET', '/api/phone/config');
    expect(config.json).toMatchObject({ available: false, reason: expect.stringContaining('turned off on this hub') });
    const turnOn = await plain.api('PATCH', '/api/settings', { phone: { enabled: true, allowedCountries: ['1'], maxMinutesPerCall: 10, maxCallsPerDay: 10, dailySpendCapUsd: 5, backgroundNumbers: [] } });
    expect(turnOn.status).toBe(409);
    const hook = await plain.app.inject({ method: 'POST', url: '/hooks/telephony/status/call_1', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'CallSid=CA1' });
    expect(hook.statusCode).toBe(404);
    expect((await plain.app.inject({ method: 'GET', url: '/hooks/telephony/selftest' })).statusCode).toBe(404);
    expect((await plain.api('POST', '/api/calls/call_1/hangup')).status).toBe(404);
  });

  it("dials only what the owner approved: one approval for exactly this call, once, in this run", async () => {
    const t = await start();
    await t.enablePhone();
    const user = await t.user();
    const bot = await t.s.bots.create(user.id, { name: 'Ada' });
    const conversationId = await (t.hub.services.get(SERVICE_KEYS.conversations) as ConversationService).botConversationId(user.id, bot.id);
    const ctx = makeRun(user.id, bot.id, { conversationId });
    const plan = await t.phone.plan(user.id, { number: PHARMACY_NUMBER, ...BRIEF, facts: ['Name: Alex Rivera'] }, { botId: bot.id });
    const refusedWith = (code: string, run = ctx, p = plan, approvalId?: string) =>
      expect(t.phone.place(run, p, approvalId ? { approvalId } : {})).rejects.toMatchObject({ code });

    await refusedWith('forbidden'); // no approval at all
    const pending = await t.s.approvals.request(ctx, phoneApprovalCard(plan));
    await refusedWith('forbidden', ctx, plan, pending.approvalId); // the card is still waiting
    await t.s.approvals.decide(user.id, pending.approvalId, 'deny');
    await refusedWith('forbidden', ctx, plan, pending.approvalId); // the owner said no

    const wrongPlan = await t.s.approvals.request(ctx, phoneApprovalCard(plan, 'not-the-fingerprint-of-this-call'));
    await t.s.approvals.decide(user.id, wrongPlan.approvalId, 'allow_once');
    await refusedWith('forbidden', ctx, plan, wrongPlan.approvalId); // approved for another call

    const approved = await t.s.approvals.request(ctx, phoneApprovalCard(plan));
    await t.s.approvals.decide(user.id, approved.approvalId, 'allow_once');
    await refusedWith('forbidden', makeRun(user.id, bot.id, { conversationId }), plan, approved.approvalId); // another run's approval
    await refusedWith('forbidden', ctx, { ...plan, number: '+15555550199' }, approved.approvalId); // the number was swapped after approval
    await refusedWith('forbidden', ctx, { ...plan, facts: [...plan.facts, 'Card number 4111 1111 1111 1111'] }, approved.approvalId); // so were the facts
    expect(t.carrier.calls).toEqual([]);

    const placed = await t.phone.place(ctx, plan, { approvalId: approved.approvalId });
    expect(placed.callId).toMatch(/^call_/);
    expect(t.carrier.calls).toHaveLength(1);
    await t.phone.hangUp(user.id, placed.callId);
    await refusedWith('conflict', ctx, plan, approved.approvalId); // an approval is used once
    expect(t.carrier.calls).toHaveLength(1);
  });

  it('lets background work call only a number the owner allowed in advance, without a card', async () => {
    const t = await start();
    await t.enablePhone();
    const user = await t.user();
    const bot = await t.s.bots.create(user.id, { name: 'Ada' });
    const conversationId = await (t.hub.services.get(SERVICE_KEYS.conversations) as ConversationService).botConversationId(user.id, bot.id);
    const routine = makeRun(user.id, bot.id, { conversationId, background: true, trigger: 'routine' });

    const plan = await t.phone.plan(user.id, { number: PHARMACY_NUMBER, ...BRIEF }, { botId: bot.id });
    expect(plan.standingAllowed).toBe(false);
    await expect(t.phone.place(routine, plan, {})).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(t.carrier.calls).toEqual([]);

    await t.enablePhone(undefined, { backgroundNumbers: [PHARMACY_NUMBER] });
    const allowed = await t.phone.plan(user.id, { number: PHARMACY_NUMBER, ...BRIEF }, { botId: bot.id });
    expect(allowed.standingAllowed).toBe(true);
    const placed = await t.phone.place(routine, allowed, {});
    expect(await t.record(placed.callId)).toMatchObject({ background: true });
    await t.phone.hangUp(user.id, placed.callId);

    // Any other number is still refused.
    const other = await t.phone.plan(user.id, { number: '+15555550177', ...BRIEF }, { botId: bot.id });
    await expect(t.phone.place(routine, other, {})).rejects.toMatchObject({ code: 'policy_denied' });
    expect(t.carrier.calls).toHaveLength(1);
  });
});

describe('what a failing carrier or a leak could expose', () => {
  it('fails a call the carrier refuses cleanly: no number in the error, nothing left running, no follow-up run, no strike against the limits', async () => {
    const t = await start();
    await t.enablePhone(undefined, { maxCallsPerDay: 1 });
    t.carrier.failNextCreate(400, 21215, `Account not authorized to call ${PHARMACY_NUMBER}. Permission to call this region is not enabled.`);
    const error = await t.dial().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain('Account not authorized to call [number]');
    expect(error?.message).not.toContain('5555550123');
    expect(t.phone.liveCount()).toBe(0);

    const [record] = await waitFor(async () => {
      const found = await t.phone.list((await t.user()).id);
      return found[0]?.state === 'failed' ? found : undefined;
    }, 5000, 'the failed call record');
    expect(record).toMatchObject({ state: 'failed', endReason: 'carrier_error', summary: 'The phone carrier refused the call.' });
    expect(t.s.models.scripted.calls).toEqual([]);
    const audit = await t.hub.store.list<{ kind: string; detail: Record<string, unknown> }>('audit', {});
    expect(audit.some((a) => a.kind === 'phone.call.refused' && a.detail['reason'] === 'carrier_refused')).toBe(true);
    // The refused attempt did not use up the one call per day this user has.
    await expect(t.dial()).resolves.toMatchObject({ callId: expect.stringMatching(/^call_/) });
  });

  it('keeps secrets, tokens, numbers and audio out of logs, events, audit entries and stored records, on every path', async () => {
    const t = await start({ captureLogs: true });
    await t.enablePhone();
    const user = await t.user();
    const d = await t.dial({ facts: ['The prescription is under the name Alex Rivera'] });
    await t.answerAndGreet(d);
    await d.call.speak(300, { byte: 0x5a });
    await t.realtime.waitFor(() => t.realtime.audioBytes >= 2400);
    t.realtime.sendError('server_error', 'The service had a problem with one event.');
    await t.realtime.hear('Hello, this is the pharmacy. Your balance is 40 dollars.');
    await t.api('POST', `/api/calls/${d.callId}/hangup`);
    await t.waitForState(d.callId, 'ended');
    await t.phone.plan(user.id, { number: '+1 900 555 0123', ...BRIEF }).catch(() => undefined);

    const sources = await collectEverything(t, { 'phone calls': await t.hub.store.list(PHONE_COLLECTIONS.calls, {}) });
    expect(sources['logs']?.length).toBeGreaterThan(500);
    const secrets = {
      'carrier auth token': t.carrier.authToken,
      'model bearer token': t.realtime.token,
      'per-call token': d.call.streamParameters['token'] ?? '',
    };
    // The per-call token is in the TwiML the carrier holds, and nowhere the hub or its owner can read it back.
    expect(() => expectNoSecrets({ planted: d.call.twiml }, secrets)).toThrow(/per-call token found in planted/);
    expectNoSecrets(sources, secrets);
    for (const [where, text] of Object.entries(sources)) {
      expect(text, `inbound audio in ${where}`).not.toContain('WlpaWlpaWlpaWlpa');
      expect(text, `model audio in ${where}`).not.toContain('f39/f39/f39/f39/');
    }
    // The owner sees the number of their own call; logs and the audit trail only ever carry it masked.
    const audit = JSON.stringify(await t.hub.store.list('audit', {}));
    expect(sources['logs']).not.toContain('5555550123');
    expect(audit).not.toContain('5555550123');
    // The audit trail says that a call happened, never what was said.
    for (const said of ['Alex Rivera', 'pharmacy', 'balance', 'prescription']) expect(audit).not.toContain(said);
  });
});
