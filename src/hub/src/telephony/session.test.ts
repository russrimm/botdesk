/**
 * The call session against stand-ins for the carrier and the voice model, with fake timers: every rule the session
 * enforces (disclosure first, barge-in, touch tones, owner questions, hold, limits, clean endings) without any network.
 * The wiring through real sockets is covered by `e2e.test.ts` and `security.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { BotdeskError, LIMITS } from '@botdesk/shared';
import { sha256Hex } from '../ports/features/util';
import type {
  AudioFormat,
  CarrierStream,
  CarrierStreamHandlers,
  PlaceCallRequest,
  PlacedCall,
  ProviderEvent,
  TelephonyProvider,
} from './provider';
import type { RealtimeClient, RealtimeHandlers, RealtimeSessionConfig, RealtimeUsage } from './realtime-client';
import { CallSession, DEFAULT_SESSION_LIMITS, type SessionHooks, type SessionLimits, type SessionPatch, type SessionResult } from './session';

const DISCLOSURE = 'Hello, this is an AI assistant calling on behalf of Alex. This call is being transcribed.';
const TOKEN = 'tok-FAKE-per-call-secret-1234';
const PROVIDER_ID = 'CA_stub';

const FAST: SessionLimits = {
  ...DEFAULT_SESSION_LIMITS,
  ringTimeoutMs: 1000,
  ringGraceMs: 200,
  disclosureQuietMs: 100,
  disclosureMaxWaitMs: 500,
  disclosurePlaybackGraceMs: 300,
  afterDisclosureMs: 100,
  endDrainMs: 800,
  tickMs: 100,
};

class StubStream implements CarrierStream {
  readonly format: AudioFormat = { encoding: 'mulaw', sampleRate: 8000 };
  readonly audio: Buffer[] = [];
  readonly marks: string[] = [];
  readonly digits: string[] = [];
  clears = 0;
  constructor(private readonly order: string[]) {}
  sendAudio(payload: Buffer): void {
    this.audio.push(payload);
  }
  clearAudio(): void {
    this.clears += 1;
  }
  sendMark(name: string): void {
    this.marks.push(name);
  }
  sendDigits(digits: string): void {
    this.digits.push(digits);
  }
  close(): void {
    this.order.push('stream.close');
  }
}

class StubProvider implements TelephonyProvider {
  readonly kind = 'twilio';
  readonly audioFormat: AudioFormat = { encoding: 'mulaw', sampleRate: 8000 };
  readonly hangups: string[] = [];
  readonly stream: StubStream;
  handlers: CarrierStreamHandlers | undefined;
  /** Holds `placeCall` open, like a slow carrier. */
  placeGate: Promise<void> | undefined;
  placeError: Error | undefined;
  constructor(private readonly order: string[]) {
    this.stream = new StubStream(order);
  }
  async placeCall(_request: PlaceCallRequest): Promise<PlacedCall> {
    if (this.placeError) throw this.placeError;
    await this.placeGate;
    return { providerCallId: PROVIDER_ID };
  }
  hangup(providerCallId: string): Promise<void> {
    this.hangups.push(providerCallId);
    this.order.push('carrier.hangup');
    return Promise.resolve();
  }
  verifyWebhook = (): boolean => true;
  verifyStream = (): boolean => true;
  parseEvent = (): ProviderEvent | undefined => undefined;
  openStream(_socket: WebSocket, handlers: CarrierStreamHandlers): CarrierStream {
    this.handlers = handlers;
    return this.stream;
  }
}

class StubModel implements RealtimeClient {
  handlers!: RealtimeHandlers;
  config!: RealtimeSessionConfig;
  readonly responses: { instructions?: string; tag?: string }[] = [];
  readonly truncations: { itemId: string; audioEndMs: number }[] = [];
  readonly systemMessages: string[] = [];
  readonly toolOutputs: { callId: string; output: string; respond: boolean | undefined }[] = [];
  readonly autoResponse: boolean[] = [];
  readonly audioIn: Buffer[] = [];
  cancels = 0;
  closed = false;
  connectError: Error | undefined;
  #toolCalls = 0;
  constructor(private readonly order: string[]) {}
  connect(): Promise<void> {
    return this.connectError ? Promise.reject(this.connectError) : Promise.resolve();
  }
  appendAudio(chunk: Buffer): void {
    this.audioIn.push(chunk);
  }
  createResponse(options: { instructions?: string; tag?: string } = {}): void {
    this.responses.push(options);
  }
  cancelResponse(): void {
    this.cancels += 1;
  }
  truncate(itemId: string, audioEndMs: number): void {
    this.truncations.push({ itemId, audioEndMs });
  }
  addSystemMessage(text: string): void {
    this.systemMessages.push(text);
  }
  submitToolOutput(callId: string, output: string, options?: { respond?: boolean }): void {
    this.toolOutputs.push({ callId, output, respond: options?.respond });
  }
  setAutoResponse(enabled: boolean): void {
    this.autoResponse.push(enabled);
  }
  close(): void {
    this.closed = true;
    this.order.push('model.close');
  }

  // what the service tells the session
  created(responseId: string, tag?: string): void {
    this.handlers.onResponseCreated(responseId, tag ? { tag } : {});
  }
  audio(responseId: string, itemId: string, bytes = 160): void {
    this.handlers.onAudio(Buffer.alloc(bytes, 0x7f), { responseId, itemId });
  }
  done(responseId: string, status: 'completed' | 'cancelled' | 'failed' | 'incomplete' = 'completed', tag?: string, usage?: RealtimeUsage): void {
    this.handlers.onResponseDone({ responseId, status, ...(tag ? { tag } : {}), ...(usage ? { usage } : {}) });
  }
  heard(text: string): void {
    this.handlers.onCallerTranscript(text, { itemId: 'user_item' });
  }
  tool(name: string, args: unknown): string {
    const callId = `call_${(this.#toolCalls += 1)}`;
    this.handlers.onToolCall({ callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) });
    return callId;
  }
}

function setup(over: { limits?: Partial<SessionLimits>; transcribes?: boolean; budgetUsd?: number } = {}) {
  const order: string[] = [];
  const provider = new StubProvider(order);
  const model = new StubModel(order);
  const patches: SessionPatch[] = [];
  const lines: { speaker: string; text: string }[] = [];
  const closedQuestions: { id: string; status: string }[] = [];
  const results: SessionResult[] = [];
  let budgetUsd = over.budgetUsd ?? 100;
  const hooks: SessionHooks = {
    changed: (patch) => void patches.push(patch),
    transcript: (speaker, text) => void lines.push({ speaker, text }),
    askOwner: () => ({ questionId: 'qst_1', expiresAt: new Date(Date.now() + 90_000).toISOString() }),
    questionClosed: (id, status) => void closedQuestions.push({ id, status }),
    ended: (result) => void results.push(result),
    remainingBudgetUsd: () => budgetUsd,
  };
  const session = new CallSession({
    callId: 'call_1',
    tokenHash: sha256Hex(TOKEN),
    provider,
    realtime: (handlers, config) => {
      model.handlers = handlers;
      model.config = config;
      return model;
    },
    realtimeConfig: { instructions: 'test instructions', tools: [], voice: 'alloy', autoResponse: false },
    disclosure: DISCLOSURE,
    dial: {
      callId: 'call_1',
      to: '+15555550123',
      token: TOKEN,
      maxSeconds: 700,
      ringTimeoutSeconds: 1,
      streamUrl: 'wss://hub.example.test/hooks/telephony/stream/call_1',
      statusUrl: 'https://hub.example.test/hooks/telephony/status/call_1',
      amdUrl: 'https://hub.example.test/hooks/telephony/amd/call_1',
      detectAnsweringMachine: true,
    },
    limits: { ...FAST, ...over.limits },
    rates: LIMITS.phone.rates,
    machineDetection: true,
    transcribes: over.transcribes ?? true,
    hooks,
    log: { info: () => undefined, warn: () => undefined },
    now: () => Date.now(),
  });
  const states = (): string[] => patches.flatMap((p) => (p.state ? [p.state] : []));
  return { session, provider, model, order, patches, lines, closedQuestions, results, states, setBudget: (usd: number) => void (budgetUsd = usd) };
}

type Rig = ReturnType<typeof setup>;

const status = (s: Extract<ProviderEvent, { type: 'status' }>['status'], sequence: number): ProviderEvent => ({ type: 'status', providerCallId: PROVIDER_ID, status: s, sequence });
const socket = (): WebSocket => ({ close: vi.fn() }) as unknown as WebSocket;
/** The carrier reports that everything sent to it so far has been played. */
const playAll = (t: Rig): void => {
  for (const mark of [...t.provider.stream.marks]) t.provider.handlers?.onMark(mark);
};

/** Dialed, answered, the media stream accepted and the model connected. The disclosure has not been requested yet. */
async function connected(over: Parameters<typeof setup>[0] = {}): Promise<Rig> {
  const t = setup(over);
  await t.session.start();
  t.session.handleProviderEvent(status('ringing', 1));
  t.session.handleProviderEvent(status('answered', 2));
  t.session.attachStream(socket());
  expect(t.provider.handlers?.onStart({ streamId: 'MZ1', parameters: { token: TOKEN, callId: 'call_1' } })).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  return t;
}

/** The same, with the disclosure played to the end and the first plain response out of the way. */
async function greeted(over: Parameters<typeof setup>[0] = {}): Promise<Rig> {
  const t = await connected(over);
  await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
  t.model.created('resp_d', 'disclosure');
  t.model.audio('resp_d', 'item_d');
  t.model.done('resp_d', 'completed', 'disclosure');
  playAll(t);
  await vi.advanceTimersByTimeAsync(FAST.afterDisclosureMs + 10);
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the AI disclosure', () => {
  it('is the first thing said: a dedicated response with the exact sentence, and no automatic answering before it is done', async () => {
    const t = await connected();
    expect(t.model.responses).toEqual([]);
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
    expect(t.model.responses).toHaveLength(1);
    expect(t.model.responses[0]).toMatchObject({ tag: 'disclosure', instructions: expect.stringContaining(DISCLOSURE) });
    expect(t.model.autoResponse).toEqual([]);

    t.model.created('resp_d', 'disclosure');
    t.model.audio('resp_d', 'item_d');
    expect(t.provider.stream.audio).toHaveLength(1);
    // Anything else the model starts before the disclosure is done is cancelled and never reaches the call.
    t.model.created('resp_x');
    t.model.audio('resp_x', 'item_x');
    expect(t.model.cancels).toBe(1);
    expect(t.provider.stream.audio).toHaveLength(1);
    t.model.done('resp_x', 'cancelled');

    t.model.done('resp_d', 'completed', 'disclosure');
    // Generated is not said: answering by itself starts only once the carrier has played all of it.
    expect(t.model.autoResponse).toEqual([]);
    playAll(t);
    expect(t.model.autoResponse).toEqual([true]);
    await vi.advanceTimersByTimeAsync(FAST.afterDisclosureMs + 10);
    expect(t.model.responses).toHaveLength(2);
    expect(t.model.responses[1]).toEqual({});
  });

  it('waits for a quiet moment, but speaks after the maximum wait even if the other party keeps talking', async () => {
    const t = await connected();
    t.model.handlers.onSpeechStarted();
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 50);
    expect(t.model.responses).toEqual([]);
    await vi.advanceTimersByTimeAsync(FAST.disclosureMaxWaitMs);
    expect(t.model.responses).toHaveLength(1);
  });

  it('is not cut off by the other party talking, and is said again if the service cancels it', async () => {
    const t = await connected();
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
    t.model.created('resp_d', 'disclosure');
    t.model.audio('resp_d', 'item_d');
    t.model.handlers.onSpeechStarted();
    expect(t.provider.stream.clears).toBe(0);
    expect(t.model.cancels).toBe(0);

    t.model.handlers.onSpeechStopped();
    t.model.done('resp_d', 'cancelled', 'disclosure');
    await vi.advanceTimersByTimeAsync(300);
    const disclosures = t.model.responses.filter((r) => r.tag === 'disclosure');
    expect(disclosures).toHaveLength(2);
    expect(t.model.autoResponse).toEqual([]);
    expect(t.session.live).toBe(true);
  });

  it('is not cut off while the carrier is still playing it, even after the model finished generating it', async () => {
    const t = await connected();
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
    t.model.created('resp_d', 'disclosure');
    for (let i = 0; i < 5; i += 1) t.model.audio('resp_d', 'item_d');
    t.model.done('resp_d', 'completed', 'disclosure');

    // The model is far ahead of the phone line: none of it has played when the other party talks over it.
    t.model.handlers.onSpeechStarted();
    t.model.handlers.onSpeechStopped();
    expect(t.provider.stream.clears).toBe(0);
    expect(t.model.cancels).toBe(0);
    expect(t.model.truncations).toEqual([]);
    expect(t.model.autoResponse).toEqual([]);

    // Once all of it has played the call goes on, and from then on barge-in works as usual.
    playAll(t);
    expect(t.model.autoResponse).toEqual([true]);
    await vi.advanceTimersByTimeAsync(FAST.afterDisclosureMs + 10);
    expect(t.model.responses.filter((r) => r.tag !== 'disclosure')).toHaveLength(1);
    t.model.created('resp_1');
    t.model.audio('resp_1', 'item_1');
    t.model.handlers.onSpeechStarted();
    expect(t.provider.stream.clears).toBe(1);
  });

  it('goes on after a grace period when the carrier never reports that it played the disclosure', async () => {
    const t = await connected();
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
    t.model.created('resp_d', 'disclosure');
    t.model.audio('resp_d', 'item_d');
    t.model.done('resp_d', 'completed', 'disclosure');
    expect(t.model.autoResponse).toEqual([]);
    // 160 bytes of mu-law are 20 ms of audio; the grace period comes on top.
    await vi.advanceTimersByTimeAsync(20 + FAST.disclosurePlaybackGraceMs + 10);
    expect(t.model.autoResponse).toEqual([true]);
  });

  it('does not count a disclosure response that carried no audio', async () => {
    const t = await connected();
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
    t.model.created('resp_1', 'disclosure');
    t.model.done('resp_1', 'completed', 'disclosure');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.model.autoResponse).toEqual([]);
    expect(t.model.responses.filter((r) => r.tag === 'disclosure')).toHaveLength(2);
  });

  it('ends the call as a model failure when it cannot be said after three attempts', async () => {
    const t = await connected();
    await vi.advanceTimersByTimeAsync(FAST.disclosureQuietMs + 10);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      t.model.created(`resp_${attempt}`, 'disclosure');
      t.model.done(`resp_${attempt}`, 'failed', 'disclosure');
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results).toHaveLength(1);
    expect(t.results[0]).toMatchObject({ state: 'failed', endReason: 'model_error', outcome: 'not_achieved' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });
});

describe('barge-in', () => {
  it('clears the carrier queue, cancels the response and truncates it to what was really played', async () => {
    const t = await greeted();
    t.model.created('resp_1');
    for (let i = 0; i < 3; i += 1) t.model.audio('resp_1', 'item_1');
    // Only the first 20 ms chunk (160 bytes of mu-law) was played when the other party spoke.
    const firstMark = t.provider.stream.marks.at(-3);
    t.provider.handlers?.onMark(firstMark ?? '');
    t.model.handlers.onSpeechStarted();
    expect(t.provider.stream.clears).toBe(1);
    expect(t.model.cancels).toBe(1);
    expect(t.model.truncations).toEqual([{ itemId: 'item_1', audioEndMs: 20 }]);

    // What the model keeps sending after the cancel is dropped.
    const before = t.provider.stream.audio.length;
    t.model.audio('resp_1', 'item_1');
    expect(t.provider.stream.audio).toHaveLength(before);
  });

  it('does nothing when the assistant is not speaking', async () => {
    const t = await greeted();
    t.provider.handlers?.onMark('a1');
    t.model.handlers.onSpeechStarted();
    expect(t.provider.stream.clears).toBe(0);
    expect(t.model.cancels).toBe(0);
    expect(t.model.truncations).toEqual([]);
  });
});

describe('the voice model tools', () => {
  it('presses touch-tone keys, upper-casing A-D', async () => {
    const t = await greeted();
    const id = t.model.tool('send_dtmf', { digits: '1w2a' });
    expect(t.provider.stream.digits).toEqual(['1w2A']);
    expect(t.model.toolOutputs).toEqual([{ callId: id, output: expect.stringContaining('Pressed 1w2A'), respond: false }]);
    expect(t.lines).toContainEqual({ speaker: 'system', text: 'Pressed 1w2A' });
  });

  it('refuses bad keys, bad JSON, unknown tools and more than 40 key presses, telling the model why', async () => {
    const t = await greeted();
    t.model.tool('send_dtmf', { digits: '12x' });
    t.model.tool('send_dtmf', '{not json');
    t.model.tool('hack_the_planet', {});
    expect(t.provider.stream.digits).toEqual([]);
    expect(t.model.toolOutputs.map((o) => o.output)).toEqual([
      expect.stringContaining('Invalid keys'),
      'The arguments were not valid JSON.',
      expect.stringContaining('There is no tool called hack_the_planet'),
    ]);
    for (let i = 0; i < 40; i += 1) t.model.tool('send_dtmf', { digits: '1' });
    expect(t.provider.stream.digits).toHaveLength(40);
    t.model.tool('send_dtmf', { digits: '1' });
    expect(t.provider.stream.digits).toHaveLength(40);
    expect(t.model.toolOutputs.at(-1)?.output).toBe('No more keys can be pressed on this call.');
  });

  it('ends the call after the farewell has been played, with the outcome the model reported', async () => {
    const t = await greeted();
    t.model.created('resp_bye');
    t.model.audio('resp_bye', 'item_bye');
    t.model.tool('end_call', { reason: 'The prescription is ready for pickup after 3 pm.', outcome: 'achieved' });
    t.model.done('resp_bye');
    expect(t.results).toEqual([]);

    for (const mark of [...t.provider.stream.marks]) t.provider.handlers?.onMark(mark);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results).toHaveLength(1);
    expect(t.results[0]).toMatchObject({
      state: 'ended',
      endReason: 'completed',
      outcome: 'achieved',
      summary: 'The prescription is ready for pickup after 3 pm.',
    });
    expect(t.order).toEqual(['carrier.hangup', 'model.close', 'stream.close']);
  });

  it('does not wait forever for a farewell that never finishes playing', async () => {
    const t = await greeted();
    t.model.created('resp_bye');
    t.model.audio('resp_bye', 'item_bye');
    t.model.tool('end_call', { reason: 'Done.', outcome: 'partly_achieved' });
    await vi.advanceTimersByTimeAsync(FAST.endDrainMs + 10);
    expect(t.results[0]).toMatchObject({ endReason: 'completed', outcome: 'partly_achieved' });
  });

  it('asks the owner once, relays the answer, and tells the model when the owner does not answer in time', async () => {
    const t = await greeted({ limits: { askOwnerTimeoutMs: 5000 } });
    t.model.tool('ask_owner', { question: 'Do you want the 3:30 pm slot?' });
    expect(t.model.toolOutputs.at(-1)).toMatchObject({ respond: true, output: expect.stringContaining('The owner was asked') });
    t.model.tool('ask_owner', { question: 'Another question?' });
    expect(t.model.toolOutputs.at(-1)?.output).toContain('already been asked');
    expect(t.session.pendingQuestionId).toBe('qst_1');

    expect(() => t.session.answerQuestion('qst_other', 'No')).toThrow(BotdeskError);
    t.session.answerQuestion('qst_1', 'Yes, 3:30 pm is fine.');
    expect(t.closedQuestions).toEqual([{ id: 'qst_1', status: 'answered' }]);
    expect(t.lines).toContainEqual({ speaker: 'owner', text: 'Yes, 3:30 pm is fine.' });
    expect(t.model.systemMessages.at(-1)).toContain('Yes, 3:30 pm is fine.');
    expect(t.model.responses.at(-1)).toEqual({});
    expect(() => t.session.answerQuestion('qst_1', 'Again')).toThrow(/no longer waiting/);

    t.model.tool('ask_owner', { question: 'What is the insurance member id?' });
    await vi.advanceTimersByTimeAsync(5100);
    expect(t.closedQuestions.at(-1)).toEqual({ id: 'qst_1', status: 'expired' });
    expect(t.model.systemMessages.at(-1)).toContain('did not answer in time');
  });
});

describe('hold, silence and limits', () => {
  it('goes on hold when the line says so and comes back when a person speaks', async () => {
    const t = await greeted();
    t.model.heard('Your call is important to us. Please stay on the line.');
    expect(t.session.state).toBe('on_hold');
    t.model.heard('Thank you.');
    expect(t.session.state).toBe('on_hold');
    t.model.heard('Riverside Pharmacy, this is Dana. How can I help?');
    expect(t.session.state).toBe('connected');
    expect(t.states()).toEqual(['dialing', 'ringing', 'connected', 'on_hold', 'connected']);
  });

  it('hangs up when the call has been on hold too long', async () => {
    const t = await greeted({ limits: { maxHoldMs: 1000 } });
    t.model.heard('Please hold while we connect you to the next available representative.');
    await vi.advanceTimersByTimeAsync(1200);
    expect(t.results).toHaveLength(1);
    expect(t.results[0]).toMatchObject({ endReason: 'hold_limit', state: 'ended' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });

  it('hangs up when nobody has said anything for too long', async () => {
    const t = await greeted({ limits: { maxSilenceMs: 1000 } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.results[0]).toMatchObject({ endReason: 'silence_limit' });
  });

  it('does not count silence while the owner is being asked', async () => {
    const t = await greeted({ limits: { maxSilenceMs: 1000, askOwnerTimeoutMs: 5000 } });
    t.model.tool('ask_owner', { question: 'May I confirm the date of birth?' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.results).toEqual([]);
  });

  it('hangs up at the maximum call length, and warns the model before', async () => {
    const t = await greeted({ limits: { maxDurationMs: 40_000, warnBeforeEndMs: 10_000, maxSilenceMs: 600_000 } });
    await vi.advanceTimersByTimeAsync(30_500);
    expect(t.model.systemMessages.at(-1)).toContain('cut off in about 10 seconds');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.results[0]).toMatchObject({ endReason: 'time_limit' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });

  it('hangs up when the estimated cost reaches what the daily budget allows', async () => {
    const t = await greeted({ budgetUsd: 0.05, limits: { maxSilenceMs: 600_000 } });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(t.results).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.results[0]).toMatchObject({ endReason: 'spend_cap' });
    expect(t.results[0]?.estimatedCostUsd).toBeLessThanOrEqual(0.06);
  });

  it('adds up what the model used', async () => {
    const t = await greeted();
    t.model.created('resp_1');
    t.model.done('resp_1', 'completed', undefined, { inputAudioTokens: 100, outputAudioTokens: 200, inputTextTokens: 10, outputTextTokens: 20 });
    t.model.created('resp_2');
    t.model.done('resp_2', 'completed', undefined, { inputAudioTokens: 1, outputAudioTokens: 2, inputTextTokens: 3, outputTextTokens: 4 });
    expect(t.session.usage).toEqual({ inputAudioTokens: 101, outputAudioTokens: 202, inputTextTokens: 13, outputTextTokens: 24 });
  });
});

describe('what the carrier reports', () => {
  it.each(['machine', 'fax'] as const)('hangs up without a word when %s answers', async (answeredBy) => {
    const t = await greeted();
    t.session.handleProviderEvent({ type: 'answered_by', providerCallId: PROVIDER_ID, answeredBy });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: 'voicemail', outcome: 'not_achieved' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });

  it('keeps going when a person answers, and ignores events about another call', async () => {
    const t = await greeted();
    t.session.handleProviderEvent({ type: 'answered_by', providerCallId: PROVIDER_ID, answeredBy: 'human' });
    expect(t.session.handleProviderEvent({ type: 'status', providerCallId: 'CA_other', status: 'completed' })).toBe(false);
    expect(t.session.live).toBe(true);
  });

  it.each([
    ['busy', 'busy'],
    ['no_answer', 'no_answer'],
    ['failed', 'carrier_error'],
  ] as const)('a carrier report of %s ends the call as %s without asking the carrier to hang up again', async (carrierStatus, reason) => {
    const t = setup();
    await t.session.start();
    t.session.handleProviderEvent(status(carrierStatus, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: reason, outcome: 'not_achieved' });
    expect(t.provider.hangups).toEqual([]);
  });

  it('gives up on a call nobody answers and cancels it at the carrier', async () => {
    const t = setup();
    await t.session.start();
    await vi.advanceTimersByTimeAsync(FAST.ringTimeoutMs + FAST.ringGraceMs + 50);
    expect(t.results[0]).toMatchObject({ endReason: 'no_answer', durationSeconds: 0, estimatedCostUsd: 0 });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });

  it('ignores a repeated or out-of-order status callback', async () => {
    const t = setup();
    await t.session.start();
    t.session.handleProviderEvent(status('ringing', 1));
    t.session.handleProviderEvent(status('answered', 3));
    expect(t.session.state).toBe('connected');
    t.session.handleProviderEvent(status('completed', 2));
    t.session.handleProviderEvent(status('ringing', 3));
    expect(t.session.live).toBe(true);
    t.session.handleProviderEvent(status('completed', 4));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: 'other_party_hung_up' });
    expect(t.provider.hangups).toEqual([]);
  });

  it('ends cleanly when the other party hangs up on the media stream', async () => {
    const t = await greeted();
    t.provider.handlers?.onStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: 'other_party_hung_up', state: 'ended' });
  });

  it('does not bill when the carrier answers but never opens the media stream', async () => {
    const t = setup({ limits: { streamAttachTimeoutMs: 1000 } });
    await t.session.start();
    t.session.handleProviderEvent(status('answered', 1));
    await vi.advanceTimersByTimeAsync(1100);
    expect(t.results[0]).toMatchObject({ endReason: 'carrier_error', state: 'failed' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });
});

describe('the media stream', () => {
  it('is accepted only with the per-call token and the call id it was created with, and only once', async () => {
    const t = setup();
    await t.session.start();
    t.session.handleProviderEvent(status('answered', 1));

    t.session.attachStream(socket());
    expect(t.provider.handlers?.onStart({ streamId: 'MZ1', parameters: { token: 'tok-wrong', callId: 'call_1' } })).toBe(false);
    t.session.attachStream(socket());
    expect(t.provider.handlers?.onStart({ streamId: 'MZ1', parameters: { callId: 'call_1' } })).toBe(false);
    t.session.attachStream(socket());
    expect(t.provider.handlers?.onStart({ streamId: 'MZ1', parameters: { token: TOKEN, callId: 'call_2' } })).toBe(false);
    expect(t.model.config).toBeUndefined();

    t.session.attachStream(socket());
    expect(t.provider.handlers?.onStart({ streamId: 'MZ1', parameters: { token: TOKEN, callId: 'call_1' } })).toBe(true);
    const second = socket();
    t.session.attachStream(second);
    expect(second.close).toHaveBeenCalledWith(1008, 'not accepted');
  });

  it('passes the other party audio to the model', async () => {
    const t = await greeted();
    const speech = Buffer.alloc(160, 0x55);
    t.provider.handlers?.onAudio(speech);
    expect(t.model.audioIn).toEqual([speech]);
  });
});

describe('ending a call', () => {
  it('tells the carrier first, then closes the model and the stream, and reports once', async () => {
    const t = await greeted();
    await Promise.all([t.session.hangUp('owner_hung_up'), t.session.hangUp('hub_shutdown'), t.session.end('completed')]);
    expect(t.order).toEqual(['carrier.hangup', 'model.close', 'stream.close']);
    expect(t.results).toHaveLength(1);
    expect(t.results[0]).toMatchObject({ endReason: 'owner_hung_up', state: 'ended' });
    expect(t.session.live).toBe(false);
  });

  it('still hangs up at the carrier when the owner hangs up while the carrier is creating the call', async () => {
    const t = setup();
    let release: () => void = () => undefined;
    t.provider.placeGate = new Promise<void>((resolve) => (release = resolve));
    const started = t.session.start();
    await t.session.hangUp('owner_hung_up');
    expect(t.provider.hangups).toEqual([]);
    release();
    await started;
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
    expect(t.results).toHaveLength(1);
  });

  it('reports a model that cannot be reached, a fatal model error and a lost model socket as failures', async () => {
    const unreachable = setup();
    unreachable.model.connectError = new Error('handshake refused');
    await unreachable.session.start();
    unreachable.session.handleProviderEvent(status('answered', 1));
    unreachable.session.attachStream(socket());
    unreachable.provider.handlers?.onStart({ streamId: 'MZ1', parameters: { token: TOKEN, callId: 'call_1' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(unreachable.results[0]).toMatchObject({ endReason: 'model_error', state: 'failed' });
    expect(unreachable.provider.hangups).toEqual([PROVIDER_ID]);

    const fatal = await greeted();
    fatal.model.handlers.onError(new Error('socket error'), { fatal: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fatal.results[0]).toMatchObject({ endReason: 'model_error' });

    const lost = await greeted();
    lost.model.handlers.onClose({ code: 1011, reason: 'server error' });
    await vi.advanceTimersByTimeAsync(0);
    expect(lost.results[0]).toMatchObject({ endReason: 'model_error' });
  });

  it('puts up with a few model errors but not a stream of them', async () => {
    const t = await greeted();
    for (let i = 0; i < 11; i += 1) t.model.handlers.onError(new Error('bad event'), { fatal: false });
    expect(t.session.live).toBe(true);
    t.model.handlers.onError(new Error('bad event'), { fatal: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: 'model_error' });
  });

  it('ends the call instead of crashing the hub when a handler throws', async () => {
    const t = await greeted();
    t.provider.stream.sendAudio = () => {
      throw new Error('socket is gone');
    };
    t.model.created('resp_1');
    t.model.audio('resp_1', 'item_1');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: 'connection_lost', state: 'failed' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });

  it('tells the carrier to hang up even when the stream was lost first', async () => {
    const t = await greeted();
    t.provider.handlers?.onError(new Error('ECONNRESET'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.results[0]).toMatchObject({ endReason: 'connection_lost' });
    expect(t.provider.hangups).toEqual([PROVIDER_ID]);
  });
});
