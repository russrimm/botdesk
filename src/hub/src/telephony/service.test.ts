/**
 * The call service around the edges of a call: hanging up, turning calls off, restarting the hub, settings the hub cannot
 * honor, what the settings card is told, and the dev-mode demo.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reply } from '@botdesk/agent';
import type { Approval, AppNotification, Message, Paged, PhoneCall, PhoneConfig, UserSettings } from '@botdesk/shared';
import { createTestHub, waitFor, type TestHub } from '../test-harness';
import { PHONE_COLLECTIONS } from './service';
import { createVoiceTestHub, type VoiceTestHub } from './test-env';

let vt: VoiceTestHub | undefined;
let plain: TestHub | undefined;
afterEach(async () => {
  await vt?.close();
  await plain?.close();
  vt = undefined;
  plain = undefined;
});

const SETTINGS = { enabled: true, allowedCountries: ['1'], maxMinutesPerCall: 10, maxCallsPerDay: 10, dailySpendCapUsd: 5, backgroundNumbers: [] as string[] };

describe('ending a call', () => {
  it('lets the owner hang up once, tells the carrier, and starts the follow-up run', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    vt.s.models.scripted.enqueueFor('planner', reply.text('Noted: you ended the call.'));
    const d = await vt.dial();
    await vt.answerAndGreet(d);

    const hung = await vt.api<{ call: PhoneCall }>('POST', `/api/calls/${d.callId}/hangup`);
    expect(hung.status).toBe(200);
    expect(hung.json.call).toMatchObject({ state: 'ended', endReason: 'owner_hung_up' });
    expect(d.call.hungUpByHub).toBe(true);
    expect((await vt.api('POST', `/api/calls/${d.callId}/hangup`)).status).toBe(409);
    await waitFor(() => vt!.realtime.connections === 0, 5000, 'the model connection to close');

    await waitFor(() => vt!.s.models.scripted.requestsFor('planner').length >= 1, 10_000, 'the follow-up run');
    expect(JSON.stringify(vt.s.models.scripted.requestsFor('planner')[0]?.input)).toContain('How it ended: the user hung up');
    const notices = await vt.hub.store.list<AppNotification>('notifications', {});
    expect(notices.filter((n) => n.title.includes('phone call ended'))).toEqual([]); // a normal end is not an alarm
  });

  it('ends the live calls of a user who turns phone calls off', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const d = await vt.dial();
    await vt.answerAndGreet(d);
    const off = await vt.api('PATCH', '/api/settings', { phone: { ...SETTINGS, enabled: false } });
    expect(off.status).toBe(200);
    expect(await vt.record(d.callId)).toMatchObject({ state: 'ended', endReason: 'owner_turned_off' });
    expect(d.call.hungUpByHub).toBe(true);
  });

  it('hangs up every live call when the hub shuts down, and refuses new ones', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    await vt.enablePhone('alice');
    const first = await vt.dial();
    const second = await vt.dial({ as: 'alice' });
    await vt.answerAndGreet(first);
    expect(vt.phone.liveCount()).toBe(2);

    await vt.phone.shutdown();
    expect([first.call.hungUpByHub, second.call.hungUpByHub]).toEqual([true, true]);
    expect(await vt.record(first.callId)).toMatchObject({ state: 'failed', endReason: 'hub_shutdown' });
    expect(await vt.record(second.callId)).toMatchObject({ state: 'failed', endReason: 'hub_shutdown' });
    expect(vt.phone.liveCount()).toBe(0);
    expect(vt.phone.available).toBe(false);
    await expect(vt.dial({ as: 'alice' })).rejects.toMatchObject({ code: 'policy_denied' });
  });

  it('hangs the calls up before the server closes their media streams, so the record says the hub was restarting', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const d = await vt.dial();
    await vt.answerAndGreet(d);

    // What a SIGTERM does: the server closes (and with it every WebSocket); the hub's own shutdown hooks run only afterwards.
    await vt.app.close();
    expect(await vt.record(d.callId)).toMatchObject({ state: 'failed', endReason: 'hub_shutdown' });
    expect(d.call.hungUpByHub).toBe(true);
  });

  it('refuses a call that was waiting to be placed when shutdown finished', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const getSettings = vt.hub.users.getSettings.bind(vt.hub.users);
    // The call passed its first availability check; the hub shuts down before the call gets to the placement lock.
    await expect(
      vt.dial({
        beforePlace: () => {
          vi.spyOn(vt!.hub.users, 'getSettings').mockImplementationOnce(async (userId) => {
            await vt!.phone.shutdown();
            return getSettings(userId);
          });
        },
      }),
    ).rejects.toMatchObject({ code: 'policy_denied', status: 503 });
    expect(vt.carrier.calls).toHaveLength(0);
    expect(vt.phone.liveCount()).toBe(0);
  });

  it('hangs up a call that was already being placed when shutdown started', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const store = vt.hub.store;
    const list = store.list.bind(store);
    let stopping: Promise<void> | undefined;
    const d = await vt.dial({
      beforePlace: () => {
        // The check that an approval was not used before runs inside the placement lock: shut down right then.
        vi.spyOn(store, 'list').mockImplementation(((collection: string, query?: { where?: Record<string, unknown> }) => {
          if (collection === PHONE_COLLECTIONS.calls && query?.where?.['approvalId'] !== undefined && !stopping) stopping = vt!.phone.shutdown();
          return list(collection, query as never);
        }) as typeof store.list);
      },
    });
    await stopping;
    expect(await vt.record(d.callId)).toMatchObject({ state: 'failed', endReason: 'hub_shutdown' });
    expect(d.call.hungUpByHub).toBe(true);
    expect(vt.phone.liveCount()).toBe(0);
  });

  it('hangs up the calls that are live at once, even while another placement is stuck holding the placement lock', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    await vt.enablePhone('alice');
    const live = await vt.dial();
    await vt.answerAndGreet(live);

    const store = vt.hub.store;
    const list = store.list.bind(store);
    let stuck = false;
    let unstick!: () => void;
    const gate = new Promise<void>((resolve) => (unstick = resolve));
    const spy = vi.spyOn(store, 'list').mockImplementation(((collection: string, query?: { where?: Record<string, unknown> }) => {
      // The "approval not used before" check runs inside the placement lock: here the store does not answer for a while.
      if (collection === PHONE_COLLECTIONS.calls && query?.where?.['approvalId'] !== undefined) {
        stuck = true;
        return gate.then(() => list(collection, query as never));
      }
      return list(collection, query as never);
    }) as typeof store.list);
    const placing = vt.dial({ as: 'alice' });
    await waitFor(() => stuck, 5000, 'a placement to hold the lock');

    const stopping = vt.phone.shutdown();
    await waitFor(() => live.call.hungUpByHub, 5000, 'the live call to be hung up without waiting for the lock');

    // Once the store answers, the placement registers its call, and shutdown hangs that one up too.
    unstick();
    await stopping;
    const second = await placing;
    expect(await vt.record(second.callId)).toMatchObject({ state: 'failed', endReason: 'hub_shutdown' });
    expect(vt.phone.liveCount()).toBe(0);
    spy.mockRestore();
  });

  it('closes the records of calls a restarted hub left open, and leaves live calls alone', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const user = await vt.user();
    const live = await vt.dial();
    const orphan = {
      id: 'call_orphan',
      userId: user.id,
      botId: live.bot.id,
      conversationId: live.ctx.conversationId,
      runId: 'run_old',
      to: '+15555550123',
      purpose: 'Check opening hours.',
      facts: [],
      state: 'connected',
      background: false,
      maxMinutes: 5,
      estimatedMaxCostUsd: 0.6,
      estimatedCostUsd: 0,
      createdAt: new Date().toISOString(),
      tokenHash: 'x',
      backend: 'real',
      providerCallId: 'CA00000000000000000000000000000000',
      fingerprint: 'fp',
      authorized: [],
    };
    await vt.hub.store.put(PHONE_COLLECTIONS.calls, orphan);

    await vt.phone.recoverOrphans();
    expect(await vt.record('call_orphan')).toMatchObject({ state: 'failed', endReason: 'connection_lost' });
    expect((await vt.record(live.callId)).state).not.toBe('failed');
    expect(vt.phone.liveCount()).toBe(1);
    const audit = await vt.hub.store.list<{ kind: string; detail: Record<string, unknown> }>('audit', {});
    expect(audit.some((a) => a.kind === 'phone.call.failed' && a.detail['callId'] === 'call_orphan')).toBe(true);
  });

  it('warns the owner when a call ends badly, and does not leave the follow-up to chance', async () => {
    vt = await createVoiceTestHub({ limits: { ringTimeoutMs: 300, ringGraceMs: 100 } });
    await vt.enablePhone();
    vt.s.models.scripted.enqueueFor('planner', reply.text('Nobody answered; I will try again later.'));
    const d = await vt.dial();
    const ended = await vt.waitForState(d.callId, 'ended', 10_000);
    expect(ended).toMatchObject({ endReason: 'no_answer', outcome: 'not_achieved', durationSeconds: 0, estimatedCostUsd: 0 });
    expect(d.call.hungUpByHub).toBe(true);
    const notices = await waitFor(async () => {
      const found = await vt!.hub.store.list<AppNotification>('notifications', {});
      return found.filter((n) => n.title.includes('phone call ended'));
    }, 10_000, 'the notification');
    expect(notices[0]?.body).toContain('nobody answered');
    expect(notices[0]?.body).toContain('+1 ••• ••• 0123');
    await waitFor(() => vt!.s.models.scripted.requestsFor('planner').length >= 1, 10_000, 'the follow-up run');
  });

  it('still tells the owner about a question when the Bot cannot be loaded at that moment', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const d = await vt.dial();
    await vt.answerAndGreet(d);
    await vt.realtime.waitFor((received) => received.filter((e) => e['type'] === 'response.create').length >= 2, 8000);
    vt.realtime.respond((r) => r.toolCall('ask_owner', { question: 'What is the date of birth?' }));
    vt.realtime.respond((r) => r.say('One moment please.'));
    const failing = vi.spyOn(vt.s.bots, 'get').mockRejectedValue(new Error('the store is unavailable'));
    await vt.realtime.hear('Can you confirm the date of birth?');
    await waitFor(async () => (await vt!.record(d.callId)).question, 10_000, 'the question for the owner');
    // A failure while telling the owner must neither escape as an unhandled rejection (that would take the hub down with every live call) nor swallow the notification.
    const notices = await waitFor(async () => {
      const found = await vt!.hub.store.list<AppNotification>('notifications', {});
      const asked = found.filter((n) => n.title.includes('has a question on a phone call'));
      return asked.length > 0 ? asked : undefined;
    }, 10_000, 'the notification');
    expect(notices).toHaveLength(1);
    failing.mockRestore();
  });
});

describe('a carrier that fails in an unclear way', () => {
  const callsPlaced = async (t: VoiceTestHub): Promise<number> => (await t.api<PhoneConfig>('GET', '/api/phone/config')).json.usage.callsPlaced;

  it('counts the attempt, and hangs the call up if the carrier reports it later', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    // The carrier placed the call, but its answer to the hub was a server error.
    vt.carrier.failNextCreate(500, 20500, 'The carrier failed', { createCall: true });
    await expect(vt.dial()).rejects.toMatchObject({ status: 502 });
    const stray = vt.carrier.calls[0]!;
    expect(stray.hungUpByHub).toBe(false);
    expect(await callsPlaced(vt)).toBe(1);

    // Its first status callback names the call, and the hub ends it instead of letting it ring.
    await stray.ring();
    await waitFor(() => stray.hungUpByHub, 5000, 'the hub to hang up the stray call');
  });

  it('does not count a call the carrier clearly refused', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    vt.carrier.failNextCreate(400, 21211, 'Not a valid phone number');
    await expect(vt.dial()).rejects.toMatchObject({ status: 422 });
    expect(vt.carrier.calls).toHaveLength(0);
    expect(await callsPlaced(vt)).toBe(0);
  });
});

describe('settings and what the card is told', () => {
  it('refuses settings the hub cannot honor before saving them', async () => {
    vt = await createVoiceTestHub({ env: { VOICE_MAX_CALL_MINUTES: '15' } });
    const before = (await vt.api<{ settings: UserSettings }>('GET', '/api/me')).json.settings.phone;
    const refuse = async (phone: Record<string, unknown>): Promise<number> => (await vt!.api('PATCH', '/api/settings', { phone: { ...SETTINGS, ...phone } })).status;
    expect(await refuse({ allowedCountries: ['44'] })).toBe(400); // the hub only allows +1
    expect(await refuse({ allowedCountries: ['999'] })).toBe(400);
    expect(await refuse({ maxMinutesPerCall: 20 })).toBe(400);
    expect(await refuse({ maxCallsPerDay: 50 })).toBe(400);
    expect(await refuse({ dailySpendCapUsd: 50 })).toBe(400);
    expect(await refuse({ backgroundNumbers: ['911'] })).toBe(400);
    expect(await refuse({ backgroundNumbers: ['+44 20 7946 0958'] })).toBe(400);
    expect((await vt.api<{ settings: UserSettings }>('GET', '/api/me')).json.settings.phone).toEqual(before);

    const saved = await vt.api<{ settings: UserSettings }>('PATCH', '/api/settings', { phone: { ...SETTINGS, backgroundNumbers: ['+1 (555) 555-0123', '+15555550123'] } });
    expect(saved.status).toBe(200);
    expect(saved.json.settings.phone.backgroundNumbers).toEqual(['+15555550123']);
  });

  it('tells the settings card what is available and what has been used, without a secret', async () => {
    vt = await createVoiceTestHub();
    await vt.enablePhone();
    const user = await vt.user();
    const before = await vt.api<PhoneConfig>('GET', '/api/phone/config');
    expect(before.json).toMatchObject({
      available: true,
      carrier: 'twilio',
      allowedCountries: [{ code: '1', name: 'United States and Canada' }],
      limits: { maxMinutesPerCall: 30, maxCallsPerDay: 10, dailySpendCapUsd: 5, askOwnerTimeoutSeconds: 90 },
      usage: { callsPlaced: 0, estimatedSpendUsd: 0 },
    });
    expect(before.json.disclosure).toBe(`Hello, this is an AI assistant calling on behalf of ${user.name}. This call is being transcribed.`);
    await vt.dial();
    expect((await vt.api<PhoneConfig>('GET', '/api/phone/config')).json.usage.callsPlaced).toBe(1);
    const shown = JSON.stringify(before.json);
    for (const secret of [vt.carrier.accountSid, vt.carrier.authToken, vt.realtime.token, '+15555550100', 'fake-realtime']) expect(shown).not.toContain(secret);

    plain = await createTestHub({ env: { VOICE_CALLS_ENABLED: 'true', PUBLIC_BASE_URL: 'http://hub.example.test' } });
    const unconfigured = (await plain.api<PhoneConfig>('GET', '/api/phone/config')).json;
    expect(unconfigured.available).toBe(false);
    expect(unconfigured.missing).toEqual(
      expect.arrayContaining(['PUBLIC_BASE_URL (must be https)', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'VOICE_REALTIME_DEPLOYMENT']),
    );
  });
});

describe('what the Bot is offered', () => {
  const toolsOffered = async (t: TestHub, botId: string): Promise<string[]> => {
    t.s.models.scripted.enqueueFor('planner', reply.text('Hello.'));
    await t.send(botId, 'Hello');
    await t.idle();
    return (t.s.models.scripted.requestsFor('planner').at(-1)?.tools ?? []).map((tool) => (tool.type === 'function' ? tool.name : tool.type));
  };

  it('offers phone_call only while the hub can place calls and the user turned them on', async () => {
    vt = await createVoiceTestHub();
    const bot = await vt.createBot('Ada');
    expect(await toolsOffered(vt, bot.id)).not.toContain('phone_call'); // the user has not turned phone calls on
    await vt.enablePhone();
    expect(await toolsOffered(vt, bot.id)).toContain('phone_call');
    vt.phone.setBackends('real', undefined); // the carrier is gone
    expect(await toolsOffered(vt, bot.id)).not.toContain('phone_call');

    plain = await createTestHub({ env: { VOICE_CALLS_ENABLED: 'false' } });
    const other = await plain.createBot('Cy');
    await plain.hub.users.updateSettings((await plain.user()).id, { phone: { ...SETTINGS } });
    expect(await toolsOffered(plain, other.id)).not.toContain('phone_call'); // the hub switch is off
  });
});

describe('the dev-mode demo', () => {
  it('is not there outside dev mode', async () => {
    plain = await createTestHub({ env: { AUTH_MODE: 'entra' } });
    const res = await plain.app.inject({
      method: 'POST',
      url: '/api/dev/phone/demo',
      headers: { 'x-ms-client-principal-id': 'oid-1', 'x-ms-client-principal-name': 'a@b.test' },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it('plays a scripted call through the real bridge after the owner approves the card, and never reaches the real carrier or the Bot', async () => {
    plain = await createTestHub();
    plain.hub.config.publicBaseUrl = (await plain.listen()).http;
    const bot = await plain.createBot('Ada');
    expect((await plain.api('POST', '/api/dev/phone/demo', {})).status).toBe(200);

    const card = await waitFor(
      async () => (await plain!.api<{ approvals: Approval[] }>('GET', '/api/approvals')).json.approvals.find((a) => a.status === 'pending'),
      15_000,
      'the demo approval card',
    );
    expect(card).toMatchObject({ botId: bot.id, action: { tool: 'phone_call' }, warnings: ['shares_data'], offerAlways: false });
    expect((await plain.api<{ calls: PhoneCall[] }>('GET', '/api/calls')).json.calls).toEqual([]);
    await plain.api('POST', `/api/approvals/${card.id}/decision`, { decision: 'allow_once' });

    const asked = await waitFor(
      async () => (await plain!.api<{ calls: PhoneCall[] }>('GET', '/api/calls')).json.calls.find((c) => c.question?.status === 'pending'),
      30_000,
      'the question for the owner',
    );
    expect(asked.demo).toBe(true);
    expect(asked.question?.text).toContain('date of birth');
    // The assistant asks the other party to wait before the owner answers, as it would with a person typing.
    await waitFor(
      async () => (await plain!.api<{ transcript: { text: string }[] }>('GET', `/api/calls/${asked.id}`)).json.transcript.some((l) => l.text.startsWith('One moment, please')),
      15_000,
      'the assistant to ask the other party to wait',
    );
    await plain.api('POST', `/api/calls/${asked.id}/answer`, { questionId: asked.question!.id, answer: 'April 5, 1980' });
    const done = await waitFor(
      async () => (await plain!.api<{ calls: PhoneCall[] }>('GET', '/api/calls')).json.calls.find((c) => c.state === 'ended'),
      30_000,
      'the demo call to end',
    );
    expect(done).toMatchObject({ demo: true, endReason: 'completed', outcome: 'achieved' });
    const detail = (await plain.api<{ transcript: { speaker: string; text: string }[] }>('GET', `/api/calls/${done.id}`)).json.transcript;
    // The whole story, in order, however fast it plays: every scripted answer lands on the thing it was written for.
    expect(detail.map((line) => [line.speaker, line.text])).toEqual([
      ['system', 'The call was answered.'],
      ['assistant', 'Hello, this is an AI assistant calling on behalf of Dev User. This call is being transcribed.'],
      ['other', 'Thank you for calling Riverside Pharmacy. For refills, press 2. For store hours, press 3.'],
      ['system', 'Pressed 2'],
      ['other', 'Please hold while we connect you to the next available pharmacist.'],
      ['other', 'Riverside Pharmacy, this is Sam. How can I help you today?'],
      ['assistant', "Hi Sam. I'm calling to check whether a prescription is ready for pickup under the name Dev User."],
      ['other', 'Sure, I can check that. I just need the date of birth on the prescription.'],
      ['system', 'Asked the owner: The pharmacy asks for the date of birth on the prescription. What should I tell them?'],
      ['assistant', 'One moment, please, while I check.'],
      ['owner', 'April 5, 1980'],
      ['assistant', 'Thanks for waiting. April 5, 1980'],
      ['other', 'Thank you. Your prescription will be ready for pickup after 3 pm today.'],
      ['assistant', 'Perfect, thank you very much. Goodbye!'],
    ]);

    const messages = (await plain.api<Paged<Message>>('GET', `/api/bots/${bot.id}/messages?limit=50`)).json.items;
    expect(messages.some((m) => m.parts.some((p) => p.type === 'call' && p.callId === done.id))).toBe(true);
    expect(plain.s.models.scripted.calls).toEqual([]); // a demo never starts a Bot run
    const usage = (await plain.api<PhoneConfig>('GET', '/api/phone/config')).json.usage;
    expect(usage.callsPlaced).toBe(0); // and never counts against the real limits
  }, 90_000);
});
