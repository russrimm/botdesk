import {
  BotdeskError,
  LIMITS,
  PHONE_COUNTRIES,
  estimateCallCostUsd,
  maskPhoneNumber,
  type Id,
  type MessagePart,
  type PhoneCall,
  type PhoneCallEndReason,
  type PhoneCallOutcome,
  type PhoneCallQuestion,
  type PhoneConfig,
} from '@botdesk/shared';
import type { MockHub } from './state';

const text = (t: string): MessagePart => ({ type: 'text', text: t });

const live = (call: PhoneCall): boolean => call.state !== 'ended' && call.state !== 'failed';

/** Seconds the voice model waits for the owner. `MOCK_PHONE_ASK_SECONDS` shortens it to watch a question expire sooner. */
const askSeconds = (): number => Number(process.env['MOCK_PHONE_ASK_SECONDS']) || LIMITS.phone.askOwnerTimeoutSeconds;

const COUNTRY_CODES = ['1', '44', '353', '61'];

/** What this hub says about phone calls. `MOCK_PHONE_UNAVAILABLE=1` shows the "not set up" state. */
export function phoneConfig(hub: MockHub): PhoneConfig {
  const since = Date.now() - 24 * 3600_000;
  // Like the real hub, the scripted demo calls do not count against what the owner used.
  const recent = [...hub.calls.values()].filter((call) => !call.demo && Date.parse(call.createdAt) >= since);
  const spent = recent.reduce((sum, call) => sum + (live(call) ? call.estimatedMaxCostUsd : call.estimatedCostUsd), 0);
  const unavailable = Boolean(process.env['MOCK_PHONE_UNAVAILABLE']);
  return {
    available: !unavailable,
    ...(unavailable ? { missing: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'VOICE_REALTIME_DEPLOYMENT'], reason: 'Phone calls are not fully configured on this hub.' } : {}),
    carrier: 'twilio',
    allowedCountries: PHONE_COUNTRIES.filter((c) => COUNTRY_CODES.includes(c.code)).map((c) => ({ ...c })),
    disclosure: `Hello, this is an AI assistant calling on behalf of ${hub.user.name}. This call is being transcribed.`,
    limits: {
      maxMinutesPerCall: LIMITS.phone.hardMaxMinutes,
      maxCallsPerDay: LIMITS.phone.maxCallsPerDay,
      dailySpendCapUsd: LIMITS.phone.dailySpendCapUsd,
      askOwnerTimeoutSeconds: LIMITS.phone.askOwnerTimeoutSeconds,
      maxHoldSeconds: LIMITS.phone.maxHoldSeconds,
    },
    rates: { ...LIMITS.phone.rates },
    usage: { callsPlaced: recent.length, estimatedSpendUsd: Math.round(spent * 100) / 100 },
  };
}

export interface CallBrief {
  number: string;
  purpose: string;
  askFor?: string;
  facts: string[];
  authorized?: string[];
}

/** The call the mock's Bots place (when asked in chat) and the dev demo plays. */
export const DENTIST: CallBrief = {
  number: '+15125550142',
  purpose: 'Move Alex’s Thursday 3 PM appointment to Friday afternoon.',
  askFor: 'The front desk',
  facts: ['Patient name: Alex Rivera', 'Current appointment: Thursday at 3 PM', 'Prefers Friday afternoon'],
  authorized: ['Accept any Friday slot between 1 PM and 5 PM'],
};

export const DEMO_NUMBER = '+15555550123';

const QUESTION = 'Cedar Dental can move you to Friday at 4:30 PM, but it costs a $25 late-change fee. Do you want to go ahead?';

const DECLINE = /\b(no|nope|don'?t|do not|cancel|stop|skip|keep)\b/i;

export interface PlaceCall extends CallBrief {
  botId: Id;
  demo: boolean;
  background?: boolean;
}

/** Plays a phone call on the mock hub: it rings, connects, talks, asks the owner a question, and ends. All of it is scripted. */
export class CallPlayer {
  constructor(private readonly hub: MockHub) {}

  place(request: PlaceCall): PhoneCall {
    const hub = this.hub;
    const maxMinutes = hub.settings.phone.maxMinutesPerCall;
    const call = hub.setCall({
      id: hub.next('call'),
      userId: hub.user.id,
      botId: request.botId,
      conversationId: hub.conversationId(request.botId),
      runId: hub.next('run'),
      to: request.number,
      purpose: request.purpose,
      ...(request.askFor ? { askFor: request.askFor } : {}),
      facts: request.facts,
      state: 'queued',
      background: Boolean(request.background),
      ...(request.demo ? { demo: true } : {}),
      maxMinutes,
      estimatedMaxCostUsd: estimateCallCostUsd(maxMinutes * 60, LIMITS.phone.rates),
      estimatedCostUsd: 0,
      createdAt: new Date().toISOString(),
    });
    hub.record(
      'phone.call.placed',
      { callId: call.id, to: maskPhoneNumber(call.to), maxMinutes, estimatedMaxCostUsd: call.estimatedMaxCostUsd, background: call.background, ...(call.demo ? { demo: true } : {}) },
      call.botId,
    );
    hub.addMessage({
      conversationId: call.conversationId,
      authorKind: 'bot',
      authorId: call.botId,
      parts: [text(`I’m calling ${call.to} now. You can watch it here, and hang up whenever you like.`), { type: 'call', callId: call.id }],
    });
    this.play(call.id);
    return call;
  }

  /** The owner pressed Hang up. */
  hangUp(callId: Id): PhoneCall {
    const call = this.open(callId);
    this.hub.record('phone.call.hangup', { callId, by: 'owner' }, call.botId);
    this.hub.say(callId, 'system', 'You hung up.');
    return this.finish(callId, 'owner_hung_up', 'not_achieved', 'The call was ended from BotDesk before it reached its goal.');
  }

  /** The owner turned phone calls off in Settings: every call still going ends now. */
  turnOff(): void {
    for (const call of this.hub.calls.values()) {
      if (live(call)) this.finish(call.id, 'owner_turned_off', 'not_achieved', 'Phone calls were turned off during the call.');
    }
  }

  answer(callId: Id, questionId: Id, answer: string): PhoneCall {
    const call = this.open(callId);
    const question = call.question;
    if (!question || question.id !== questionId || question.status !== 'pending') {
      throw new BotdeskError('conflict', 'That question is no longer waiting for an answer.', 409);
    }
    const said = answer.trim().slice(0, 500);
    if (!said) throw new BotdeskError('bad_request', 'Write an answer first.', 400);
    this.hub.say(callId, 'owner', said);
    const next = this.hub.setCall({ ...call, question: { ...question, status: 'answered' } });
    this.hub.record('phone.call.answer', { callId }, call.botId);
    this.afterAnswer(callId, !DECLINE.test(said));
    return next;
  }

  private open(callId: Id): PhoneCall {
    const call = this.hub.calls.get(callId);
    if (!call) throw new BotdeskError('not_found', 'Call not found.', 404);
    if (!live(call)) throw new BotdeskError('conflict', 'This call has already ended.', 409);
    return call;
  }

  /** Runs `fn` after `ms`, unless the call is over by then. */
  private at(callId: Id, ms: number, fn: () => void): void {
    this.hub.after(ms, () => {
      const call = this.hub.calls.get(callId);
      if (call && live(call)) fn();
    });
  }

  private patch(callId: Id, change: Partial<PhoneCall>): void {
    const call = this.hub.calls.get(callId);
    if (call) this.hub.setCall({ ...call, ...change });
  }

  private play(callId: Id): void {
    const hub = this.hub;
    const say = (speaker: Parameters<MockHub['say']>[1], line: string) => (): void => void hub.say(callId, speaker, line);
    this.at(callId, 700, () => this.patch(callId, { state: 'dialing' }));
    this.at(callId, 1700, () => this.patch(callId, { state: 'ringing' }));
    this.at(callId, 4200, () => {
      const call = hub.calls.get(callId);
      this.patch(callId, { state: 'connected', answeredAt: new Date().toISOString() });
      hub.say(callId, 'system', 'The call connected.');
      if (call) hub.record('phone.call.answered', { callId }, call.botId);
      this.meter(callId);
    });
    this.at(callId, 5400, say('assistant', phoneConfig(hub).disclosure));
    this.at(callId, 8400, say('other', 'Cedar Dental, this is Maya. How can I help?'));
    this.at(callId, 10800, say('assistant', 'I’m calling to move Alex Rivera’s Thursday 3 PM appointment to Friday afternoon.'));
    this.at(callId, 14000, say('other', 'Sure, let me look at the schedule. Can you hold for a moment?'));
    this.at(callId, 14800, () => {
      this.patch(callId, { state: 'on_hold' });
      hub.say(callId, 'system', 'On hold. Hold music is playing.');
    });
    this.at(callId, 19800, () => {
      this.patch(callId, { state: 'connected' });
      hub.say(callId, 'system', 'Back on the line.');
    });
    this.at(callId, 20600, say('other', 'I have Friday at 4:30 PM. A change made within 24 hours has a $25 fee.'));
    this.at(callId, 23200, say('assistant', 'Thank you. I need to check with Alex about the fee. One moment, please.'));
    this.at(callId, 23800, () => this.ask(callId));
  }

  /** The estimated cost grows while the call is connected. */
  private meter(callId: Id): void {
    this.at(callId, 4000, () => {
      const call = this.hub.calls.get(callId);
      if (call?.answeredAt) this.patch(callId, { estimatedCostUsd: estimateCallCostUsd((Date.now() - Date.parse(call.answeredAt)) / 1000, LIMITS.phone.rates) });
      this.meter(callId);
    });
  }

  private ask(callId: Id): void {
    const hub = this.hub;
    const call = hub.calls.get(callId);
    if (!call) return;
    const question: PhoneCallQuestion = {
      id: hub.next('qst'),
      text: QUESTION,
      askedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + askSeconds() * 1000).toISOString(),
      status: 'pending',
    };
    hub.setCall({ ...call, question });
    hub.record('phone.call.question', { callId }, call.botId);
    hub.addMessage({
      conversationId: call.conversationId,
      authorKind: 'bot',
      authorId: call.botId,
      origin: 'system',
      parts: [text('I need your answer on the phone call. The caller is waiting.'), { type: 'call', callId }],
    });
    hub.notify({ kind: 'needs_approval', title: `${hub.bots.get(call.botId)?.name ?? 'Your Bot'} has a question on a phone call`, body: 'Open the chat to answer. The other party is waiting.', botId: call.botId });
    this.at(callId, askSeconds() * 1000, () => this.expire(callId, question.id));
  }

  private expire(callId: Id, questionId: Id): void {
    const call = this.hub.calls.get(callId);
    if (call?.question?.id !== questionId || call.question.status !== 'pending') return;
    this.hub.setCall({ ...call, question: { ...call.question, status: 'expired' } });
    this.at(callId, 2500, () => this.hub.say(callId, 'assistant', 'I’m sorry, I can’t confirm that right now. Alex will follow up. Thank you for your time.'));
    this.at(callId, 5500, () => this.finish(callId, 'completed', 'partly_achieved', 'Found a Friday 4:30 PM slot but did not book it: the $25 fee needed Alex’s OK and no answer came in time.'));
  }

  private afterAnswer(callId: Id, accepted: boolean): void {
    const say = (speaker: Parameters<MockHub['say']>[1], line: string) => (): void => void this.hub.say(callId, speaker, line);
    this.at(callId, 1500, say('assistant', accepted ? 'Alex says to go ahead with Friday at 4:30 PM, fee included.' : 'Alex would rather not pay the fee, so we’ll keep the Thursday appointment.'));
    this.at(callId, 4200, say('other', accepted ? 'All set. You’re booked for Friday at 4:30 PM.' : 'No problem. Thursday at 3 PM stays as it is.'));
    this.at(callId, 6500, say('assistant', 'Thank you, goodbye.'));
    this.at(callId, 7600, () =>
      accepted
        ? this.finish(callId, 'completed', 'achieved', 'Moved the appointment to Friday at 4:30 PM. Alex approved the $25 late-change fee.')
        : this.finish(callId, 'completed', 'not_achieved', 'Alex didn’t want to pay the $25 late-change fee, so the appointment stays on Thursday at 3 PM.'),
    );
  }

  private finish(callId: Id, endReason: PhoneCallEndReason, outcome: PhoneCallOutcome, summary: string): PhoneCall {
    const hub = this.hub;
    const call = hub.calls.get(callId);
    if (!call || !live(call)) throw new BotdeskError('conflict', 'This call has already ended.', 409);
    const seconds = call.answeredAt ? Math.max(0, Math.round((Date.now() - Date.parse(call.answeredAt)) / 1000)) : 0;
    const cost = call.answeredAt ? estimateCallCostUsd(seconds, LIMITS.phone.rates) : 0;
    const question = call.question?.status === 'pending' ? { ...call.question, status: 'expired' as const } : call.question;
    const ended = hub.setCall({
      ...call,
      state: 'ended',
      endReason,
      outcome,
      summary,
      endedAt: new Date().toISOString(),
      durationSeconds: seconds,
      estimatedCostUsd: cost,
      ...(question ? { question } : {}),
    });
    hub.record('phone.call.ended', { callId, to: maskPhoneNumber(call.to), durationSeconds: seconds, outcome, endReason, estimatedCostUsd: cost }, call.botId);
    hub.after(1200, () => {
      hub.addMessage({
        conversationId: call.conversationId,
        authorKind: 'bot',
        authorId: call.botId,
        parts: [text(`The call to ${call.to} is over. ${summary}`)],
      });
      hub.notify({ kind: 'done', title: `${hub.bots.get(call.botId)?.name ?? 'Your Bot'}’s phone call ended`, body: summary, botId: call.botId });
    });
    return ended;
  }
}
