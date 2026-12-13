/**
 * A hub wired to the fake carrier and the fake voice model, for the telephony tests: the real routes, service, call
 * session, Twilio adapter and Realtime client, with only the two outside servers replaced. Not imported by production code.
 */
import type { ApprovalRequest } from '@botdesk/agent';
import { Secret, defaultPhoneSettings, maskPhoneNumber, type Bot, type PhoneCall, type PhoneSettings, type User } from '@botdesk/shared';
import { createTestHub, makeRun, waitFor, type TestHub, type TestHubOptions, type TestRun } from '../test-harness';
import type { ConversationService } from '../services/types';
import { SERVICE_KEYS } from '../services/types';
import { TwilioProvider } from './providers/twilio';
import { createRealtimeClient } from './realtime-client';
import type { TelephonyService } from './service';
import type { SessionLimits } from './session';
import { FakeCarrier, FakeRealtimeServer, type FakeCall, type FakeCarrierOptions } from './testing';

export const FROM_NUMBER = '+15555550100';
export const PHARMACY_NUMBER = '+15555550123';

/** Timers short enough for tests. A test that needs a limit to trip overrides it. */
export const FAST_LIMITS: Partial<SessionLimits> = {
  ringTimeoutMs: 3000,
  ringGraceMs: 200,
  maxHoldMs: 60_000,
  maxSilenceMs: 60_000,
  askOwnerTimeoutMs: 60_000,
  streamAttachTimeoutMs: 2000,
  disclosureQuietMs: 40,
  disclosureMaxWaitMs: 400,
  afterDisclosureMs: 40,
  endDrainMs: 1500,
  tickMs: 40,
};

export interface VoiceTestOptions extends TestHubOptions {
  carrier?: FakeCarrierOptions;
  limits?: Partial<SessionLimits>;
  modelAudio?: 'g711_ulaw' | 'pcm16';
  /** Whether the hub is told a transcription deployment exists (it is, by default). */
  transcription?: boolean;
}

/** The approval card the agent's `phone_call` tool shows for a plan. `fingerprint` defaults to the plan's own. */
export function phoneApprovalCard(plan: Awaited<ReturnType<TelephonyService['plan']>>, fingerprint = plan.fingerprint): ApprovalRequest {
  return {
    kind: 'action',
    action: {
      tool: 'phone_call',
      summary: `Phone call to ${maskPhoneNumber(plan.number)}`,
      target: plan.number,
      args: {
        number: plan.number,
        purpose: plan.purpose,
        facts: plan.facts,
        maxMinutes: plan.maxMinutes,
        estimatedMaxCostUsd: plan.estimatedMaxCostUsd,
        disclosure: plan.disclosure,
        plan: fingerprint,
      },
    },
    warnings: ['shares_data'],
    offerAlways: false,
    background: false,
  };
}

export interface DialOptions {
  /** The dev-user alias that owns the call (default: the default dev user). */
  as?: string;
  bot?: Bot;
  number?: string;
  purpose?: string;
  askFor?: string;
  facts?: string[];
  authorized?: string[];
  maxMinutes?: number;
  background?: boolean;
  /** Does the owner allow the card? Default yes. */
  approve?: boolean;
  /** Runs after the approval and right before the call is placed (to arrange a race). */
  beforePlace?: () => void | Promise<void>;
}

export interface DialedCall {
  callId: string;
  /** The call as the fake carrier sees it. */
  call: FakeCall;
  plan: Awaited<ReturnType<TelephonyService['plan']>>;
  ctx: TestRun;
  user: User;
  bot: Bot;
  approvalId: string;
}

export interface VoiceTestHub extends TestHub {
  carrier: FakeCarrier;
  realtime: FakeRealtimeServer;
  phone: TelephonyService;
  /** The hub's public URL as the carrier sees it (loopback). */
  baseUrl: string;
  /** Turns phone calls on in a user's settings. */
  enablePhone(alias?: string, over?: Partial<PhoneSettings>): Promise<void>;
  /** What the agent's `phone_call` tool does, without the model: plan, a card the owner allows, dial. */
  dial(options?: DialOptions): Promise<DialedCall>;
  /** The stored record of a call. */
  record(callId: string): Promise<PhoneCall>;
  /** Waits until the call is in `state` (or one of them). */
  waitForState(callId: string, state: PhoneCall['state'] | PhoneCall['state'][], timeoutMs?: number): Promise<PhoneCall>;
  /** Answers the call, waits until the model is connected and the disclosure has been spoken. */
  answerAndGreet(dialed: DialedCall): Promise<void>;
}

export async function createVoiceTestHub(options: VoiceTestOptions = {}): Promise<VoiceTestHub> {
  const carrier = await FakeCarrier.start(options.carrier);
  const realtime = await FakeRealtimeServer.start();
  let th: TestHub;
  try {
    th = await createTestHub({
      ...options,
      env: {
        VOICE_CALLS_ENABLED: 'true',
        TWILIO_ACCOUNT_SID: carrier.accountSid,
        TWILIO_AUTH_TOKEN: carrier.authToken,
        TWILIO_FROM_NUMBER: FROM_NUMBER,
        TWILIO_API_BASE: carrier.url,
        VOICE_REALTIME_ENDPOINT: realtime.url,
        VOICE_REALTIME_DEPLOYMENT: 'fake-realtime',
        ...(options.transcription === false ? {} : { VOICE_TRANSCRIPTION_DEPLOYMENT: 'fake-transcribe' }),
        PUBLIC_BASE_URL: 'https://hub.example.test',
        ...options.env,
      },
    });
  } catch (error) {
    await carrier.stop();
    await realtime.stop();
    throw error;
  }

  const baseUrl = (await th.listen()).http;
  th.hub.config.publicBaseUrl = baseUrl;
  const phone = th.hub.services.get(SERVICE_KEYS.phone) as TelephonyService;
  const publicBaseUrl = (): string | undefined => th.hub.config.publicBaseUrl;
  const provider = new TwilioProvider({
    accountSid: carrier.accountSid,
    authToken: new Secret(carrier.authToken),
    fromNumber: FROM_NUMBER,
    apiBase: carrier.url,
    publicBaseUrl,
  });
  phone.setBackends('real', {
    kind: 'real',
    provider,
    publicBaseUrl,
    fromNumber: FROM_NUMBER,
    limits: { ...FAST_LIMITS, ...options.limits },
    realtime: (handlers, config) =>
      createRealtimeClient({
        endpoint: realtime.url,
        deployment: 'fake-realtime',
        tokenProvider: async () => realtime.token,
        carrierFormat: provider.audioFormat,
        modelAudio: options.modelAudio ?? 'g711_ulaw',
        config,
        handlers,
      }),
  });

  const conversations = th.hub.services.get(SERVICE_KEYS.conversations) as ConversationService;

  const vt: VoiceTestHub = {
    ...th,
    carrier,
    realtime,
    phone,
    baseUrl,
    async enablePhone(alias, over = {}) {
      const user = await th.user(alias);
      await th.hub.users.updateSettings(user.id, { phone: { ...defaultPhoneSettings(), enabled: true, ...over } });
    },
    async dial(dialOptions = {}) {
      const user = await th.user(dialOptions.as);
      const bot = dialOptions.bot ?? (await th.s.bots.primary(user.id)) ?? (await th.s.bots.create(user.id, { name: 'Ada' }));
      const conversationId = await conversations.botConversationId(user.id, bot.id);
      const ctx = makeRun(user.id, bot.id, { conversationId, background: dialOptions.background ?? false });
      const plan = await phone.plan(
        user.id,
        {
          number: dialOptions.number ?? PHARMACY_NUMBER,
          purpose: dialOptions.purpose ?? 'Ask whether the prescription is ready for pickup.',
          ...(dialOptions.askFor ? { askFor: dialOptions.askFor } : {}),
          facts: dialOptions.facts ?? ['The prescription is under the name Alex Rivera'],
          authorized: dialOptions.authorized ?? [],
          ...(dialOptions.maxMinutes ? { maxMinutes: dialOptions.maxMinutes } : {}),
        },
        { botId: bot.id },
      );
      const card = phoneApprovalCard(plan);
      const ticket = await th.s.approvals.request(ctx, card);
      if (dialOptions.approve !== false) await th.s.approvals.decide(user.id, ticket.approvalId, 'allow_once');
      await dialOptions.beforePlace?.();
      const placed = await phone.place(ctx, plan, { approvalId: ticket.approvalId });
      const call = carrier.calls.at(-1);
      if (!call) throw new Error('the fake carrier saw no call');
      return { callId: placed.callId, call, plan, ctx, user, bot, approvalId: ticket.approvalId };
    },
    async record(callId) {
      const found = await phone.peek(callId);
      if (!found) throw new Error(`no call ${callId}`);
      return found;
    },
    waitForState: (callId, state, timeoutMs = 8000) => {
      const wanted = Array.isArray(state) ? state : [state];
      return waitFor(async () => {
        const found = await phone.peek(callId);
        return found && wanted.includes(found.state) ? found : undefined;
      }, timeoutMs, `call ${callId} to be ${wanted.join(' or ')}`);
    },
    async answerAndGreet(dialed) {
      await dialed.call.ring();
      await dialed.call.answer();
      await realtime.waitFor((received) => received.some((e) => e['type'] === 'response.create'), 8000);
      await dialed.call.stream?.waitForMedia(1, 8000);
    },
    async close() {
      await phone.shutdown();
      await th.close();
      await carrier.stop();
      await realtime.stop();
    },
  };
  return vt;
}
