/**
 * One call, end to end, through the real routes: the Bot asks for a call, the owner approves the card, the hub dials the
 * fake carrier, the media stream connects, audio flows both ways, a menu key is pressed, the assistant asks the owner and
 * relays the answer, the call ends, and the Bot gets a follow-up run with the outcome and the transcript.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reply } from '@botdesk/agent';
import type { Approval, Message, Paged, PhoneCall, PhoneTranscriptEntry, ServerEvent } from '@botdesk/shared';
import { collectEverything, expectNoSecrets, waitFor } from '../test-harness';
import { disclosureResponseInstructions, renderDisclosure } from './instructions';
import { PHONE_COLLECTIONS } from './service';
import { createVoiceTestHub, type VoiceTestHub } from './test-env';

const textOf = (message: Message): string => message.parts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ');

describe('a phone call from the chat to the follow-up', () => {
  let vt: VoiceTestHub;
  beforeEach(async () => {
    vt = await createVoiceTestHub({ captureLogs: true });
  });
  afterEach(async () => {
    await vt.close();
  });

  it('plans, asks the owner, dials, talks, presses a key, asks the owner, ends, and follows up', async () => {
    const owner = await vt.user();
    const disclosure = renderDisclosure(owner.name);
    await vt.enablePhone();
    const bot = await vt.createBot('Ada');

    // -- what the Bot does: ask for the call (the planner), then answer twice (once for the chat, once for the follow-up) ----
    vt.s.models.scripted.enqueueFor(
      'planner',
      reply.call('phone_call', {
        number: '+1 (555) 555-0123',
        purpose: 'Ask whether the prescription is ready for pickup.',
        ask_for: 'the pharmacy counter',
        facts: ['The prescription is under the name Alex Rivera'],
        max_minutes: 5,
      }),
      reply.text('I started the call to the pharmacy and will report back.'),
      reply.text('The pharmacy confirmed that the prescription is ready after 3 pm.'),
    );

    // -- what the voice model does, response by response -----------------------------------------------------------------
    const { realtime } = vt;
    realtime.respond((r) => {
      r.say(disclosure);
      r.usage({ inputAudioTokens: 50, outputAudioTokens: 100 });
    });
    realtime.respond((r) => r.say('I am calling about a prescription for Alex Rivera.'));
    realtime.respond((r) => r.toolCall('send_dtmf', { digits: '2' }));
    realtime.respond(() => undefined); // on hold: nothing to say
    realtime.respond((r) => r.say('Hi Dana. Is the prescription for Alex Rivera ready for pickup?'));
    realtime.respond((r) => r.toolCall('ask_owner', { question: 'The pharmacy asks for the date of birth. May I give it?' }));
    realtime.respond((r) => r.say('One moment please while I check.'));
    realtime.respond((r) => r.say('The date of birth is April fifth, nineteen eighty.'));
    realtime.respond((r) => {
      r.say('Thank you, that is all I needed. Goodbye.');
      r.toolCall('end_call', { reason: 'The prescription is ready for pickup after 3 pm.', outcome: 'achieved' });
    });

    // -- the owner asks the Bot and sees the card ---------------------------------------------------------------------------
    await vt.send(bot.id, 'Call the pharmacy and ask if my prescription is ready.');
    const card = await waitFor(
      async () => (await vt.api<{ approvals: Approval[] }>('GET', '/api/approvals')).json.approvals.find((a) => a.status === 'pending'),
      15_000,
      'the approval card',
    );
    expect(card).toMatchObject({ botId: bot.id, kind: 'action', offerAlways: false, background: false });
    expect(card.warnings).toContain('shares_data');
    expect(card.action).toMatchObject({
      tool: 'phone_call',
      target: '+15555550123',
      args: {
        number: '+15555550123',
        askFor: 'the pharmacy counter',
        facts: ['The prescription is under the name Alex Rivera'],
        maxMinutes: 5,
        disclosure,
      },
    });
    expect(card.action.args?.['estimatedMaxCostUsd']).toBeGreaterThan(0);
    expect(vt.carrier.calls).toHaveLength(0);

    // -- approval, dialing, ringing, answer ----------------------------------------------------------------------------------
    expect((await vt.api('POST', `/api/approvals/${card.id}/decision`, { decision: 'allow_once' })).status).toBe(200);
    const call = await vt.carrier.nextCall(15_000);
    expect(call).toMatchObject({ to: '+15555550123', from: '+15555550100' });
    expect(call.params['MachineDetection']).toBe('Enable');
    const callId = await waitFor(
      async () => (await vt.api<{ calls: PhoneCall[] }>('GET', '/api/calls')).json.calls[0]?.id,
      10_000,
      'the call record',
    );
    expect((await vt.record(callId)).botId).toBe(bot.id);
    expect(call.streamUrl).toContain(`/hooks/telephony/stream/${callId}`);
    expect(call.streamParameters['token']?.length).toBeGreaterThan(20);

    await call.ring();
    await vt.waitForState(callId, 'ringing');
    await call.answer();
    await vt.waitForState(callId, 'connected');

    // The disclosure is the first thing said, and it reaches the other party as audio.
    await realtime.waitFor((received) => received.filter((e) => e['type'] === 'response.create').length >= 2, 15_000);
    const firstResponse = realtime.received.find((e) => e['type'] === 'response.create')?.['response'] as { instructions?: string } | undefined;
    expect(firstResponse?.instructions).toBe(disclosureResponseInstructions(disclosure));
    expect(realtime.handshakes[0]).toMatchObject({ path: '/openai/v1/realtime', query: { model: 'fake-realtime' }, authorization: `Bearer ${realtime.token}` });
    await call.stream!.waitForMedia(160, 10_000);

    // -- audio both ways, a menu key, hold, a person ---------------------------------------------------------------------------
    await call.speak(200);
    await realtime.waitFor(() => realtime.audioBytes >= 1600);
    await realtime.hear('Thank you for calling Riverside Pharmacy. For refills, press 2.');
    await call.stream!.waitFor((s) => s.digits.includes('2'), 10_000);
    await realtime.hear('Please hold while I transfer your call. Your call is important to us.');
    await vt.waitForState(callId, 'on_hold');
    await realtime.hear('Riverside Pharmacy, this is Dana. How can I help you?');
    await vt.waitForState(callId, 'connected');

    // -- the assistant asks the owner, who answers in the chat ------------------------------------------------------------------
    await realtime.hear('Can you confirm the date of birth?');
    const asked = await waitFor(async () => (await vt.record(callId)).question, 10_000, 'the question for the owner');
    expect(asked).toMatchObject({ text: 'The pharmacy asks for the date of birth. May I give it?', status: 'pending' });
    const prompt = await waitFor(
      async () =>
        (await vt.api<Paged<Message>>('GET', `/api/bots/${bot.id}/messages?limit=50`)).json.items.find((m) =>
          m.parts.some((p) => p.type === 'call') && textOf(m).includes('I need your answer'),
        ),
      10_000,
      'the chat prompt for the owner',
    );
    expect(prompt.parts).toContainEqual({ type: 'call', callId });
    expect(textOf(prompt)).not.toContain('date of birth');
    const notices = await vt.hub.store.list<{ kind: string; title: string }>('notifications', {});
    expect(notices.some((n) => n.kind === 'needs_approval' && n.title.includes('question on a phone call'))).toBe(true);

    // The assistant asks the other party to wait before the owner answers, as it would with a person typing.
    await waitFor(
      async () => (await vt.api<{ transcript: PhoneTranscriptEntry[] }>('GET', `/api/calls/${callId}`)).json.transcript.some((l) => l.text === 'One moment please while I check.'),
      10_000,
      'the assistant to ask the other party to wait',
    );
    expect((await vt.api('POST', `/api/calls/${callId}/answer`, { questionId: 'qst_wrong', answer: 'No' })).status).toBe(409);
    const answered = await vt.api('POST', `/api/calls/${callId}/answer`, { questionId: asked.id, answer: 'Yes, April fifth, nineteen eighty.' });
    expect(answered.status).toBe(200);
    expect((await vt.api('POST', `/api/calls/${callId}/answer`, { questionId: asked.id, answer: 'Again' })).status).toBe(409);

    // -- the other party answers, the assistant says goodbye and ends the call ------------------------------------------------------
    await waitFor(
      async () => (await vt.api<{ transcript: PhoneTranscriptEntry[] }>('GET', `/api/calls/${callId}`)).json.transcript.some((l) => l.text.startsWith('The date of birth is')),
      10_000,
      'the assistant to relay the answer',
    );
    await realtime.hear('Thanks. Your prescription will be ready after 3 pm today.');
    const ended = await vt.waitForState(callId, 'ended', 15_000);
    expect(ended).toMatchObject({
      endReason: 'completed',
      outcome: 'achieved',
      summary: 'The prescription is ready for pickup after 3 pm.',
    });
    expect(ended.estimatedCostUsd).toBeGreaterThan(0);
    expect(ended.question?.status).toBe('answered');
    expect(call.hungUpByHub).toBe(true);
    expect(call.status).toBe('completed');
    expect(vt.phone.liveCount()).toBe(0);

    // -- what the owner can read afterwards -----------------------------------------------------------------------------------------
    const stored = (await vt.api<{ call: PhoneCall; transcript: PhoneTranscriptEntry[] }>('GET', `/api/calls/${callId}`)).json;
    expect(stored.transcript.map((line) => [line.speaker, line.text])).toEqual([
      ['system', 'The call was answered.'],
      ['assistant', disclosure],
      ['assistant', 'I am calling about a prescription for Alex Rivera.'],
      ['other', 'Thank you for calling Riverside Pharmacy. For refills, press 2.'],
      ['system', 'Pressed 2'],
      ['other', 'Please hold while I transfer your call. Your call is important to us.'],
      ['other', 'Riverside Pharmacy, this is Dana. How can I help you?'],
      ['assistant', 'Hi Dana. Is the prescription for Alex Rivera ready for pickup?'],
      ['other', 'Can you confirm the date of birth?'],
      ['system', 'Asked the owner: The pharmacy asks for the date of birth. May I give it?'],
      ['assistant', 'One moment please while I check.'],
      ['owner', 'Yes, April fifth, nineteen eighty.'],
      ['assistant', 'The date of birth is April fifth, nineteen eighty.'],
      ['other', 'Thanks. Your prescription will be ready after 3 pm today.'],
      ['assistant', 'Thank you, that is all I needed. Goodbye.'],
    ]);

    // Events: states in order, and every transcript line pushed live.
    const updates = vt.events.filter((e): e is Extract<ServerEvent, { type: 'call.updated' }> => e.type === 'call.updated');
    const states = updates.map((e) => e.call.state).filter((state, i, all) => state !== all[i - 1]);
    expect(states).toEqual(['queued', 'dialing', 'ringing', 'connected', 'on_hold', 'connected', 'ended']);
    const live = vt.events.filter((e): e is Extract<ServerEvent, { type: 'call.transcript' }> => e.type === 'call.transcript');
    expect(live.map((e) => e.entry.seq)).toEqual(stored.transcript.map((line) => line.seq));

    // The Bot heard back: a follow-up run (a system trigger) with the outcome and the transcript as untrusted data.
    await waitFor(() => vt.s.models.scripted.requestsFor('planner').length >= 3, 15_000, 'the follow-up run');
    await vt.idle();
    const requests = vt.s.models.scripted.requestsFor('planner');
    const followUp = JSON.stringify(requests.at(-1)?.input);
    expect(followUp).toContain(callId);
    expect(followUp).toContain('How it ended: the assistant finished and said goodbye');
    expect(followUp).toContain('phone_call:summary');
    expect(followUp).toContain('phone_call:transcript');
    expect(followUp).toContain('Other party: Thanks. Your prescription will be ready after 3 pm today.');
    const messages = (await vt.api<Paged<Message>>('GET', `/api/bots/${bot.id}/messages?limit=50`)).json.items;
    expect(messages.map(textOf)).toContain('The pharmacy confirmed that the prescription is ready after 3 pm.');
    expect(messages.some((m) => m.parts.some((p) => p.type === 'call' && p.callId === callId))).toBe(true);

    // The audit trail has metadata only.
    const audit = await vt.hub.store.list<{ kind: string; detail: Record<string, unknown> }>('audit', {});
    const phoneAudit = audit.filter((a) => a.kind.startsWith('phone.call.'));
    expect(phoneAudit.map((a) => a.kind).sort()).toEqual(
      ['phone.call.answer', 'phone.call.answered', 'phone.call.ended', 'phone.call.placed', 'phone.call.question'].sort(),
    );
    const auditText = JSON.stringify(phoneAudit);
    expect(auditText).toContain('+1 ••• ••• 0123');
    for (const secret of ['5555550123', 'Riverside', 'Alex Rivera', 'April fifth', 'prescription', 'Dana']) expect(auditText).not.toContain(secret);
    expect(phoneAudit.find((a) => a.kind === 'phone.call.ended')?.detail).toMatchObject({ outcome: 'achieved', endReason: 'completed' });

    // No token, key or audio anywhere it should not be.
    const sources = await collectEverything(vt, {
      'phone calls': await vt.hub.store.list(PHONE_COLLECTIONS.calls, {}),
      'carrier requests': call.callbacks,
    });
    expectNoSecrets(sources, {
      'carrier auth token': vt.carrier.authToken,
      'model bearer token': realtime.token,
      'per-call token': call.streamParameters['token'] ?? '',
    });
    for (const [where, text] of Object.entries(sources)) expect(text, `audio in ${where}`).not.toContain('f39/f39/f39/f39/');
    expect(sources['logs']?.length).toBeGreaterThan(200);
  }, 120_000);
});
