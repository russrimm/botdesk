/**
 * The dev-mode demo: a scripted phone call played through the REAL call bridge (service, session, webhooks, media stream,
 * Realtime client, approvals, events) against a fake carrier and a fake voice model that run inside this process on
 * loopback. It lets the owner watch the approval card, the live transcript, a phone menu, hold, a question to the owner
 * and the end of a call in the UI with no real call and no cost. Only `AUTH_MODE=dev` reaches it, and calls it creates are
 * marked `demo`: they never touch a real carrier.
 */
import { Secret, maskPhoneNumber, nowIso, type Id, type User } from '@botdesk/shared';
import type { PhoneCallBrief, RunContext } from '@botdesk/agent';
import type { HubContext } from '../context';
import { conversationService, primaryBot, requireBot } from '../ports/features/core-services';
import { errorMessage } from '../ports/features/util';
import { core } from '../services/registry';
import { SERVICE_KEYS } from '../services/types';
import { TwilioProvider } from './providers/twilio';
import { createRealtimeClient } from './realtime-client';
import type { TelephonyService } from './service';
import type { FakeCall, FakeCarrier, FakeRealtimeServer } from './testing';

const FROM_NUMBER = '+15555550100';
const PHARMACY_NUMBER = '+15555550142';

interface Rig {
  carrier: FakeCarrier;
  realtime: FakeRealtimeServer;
}

const rigs = new WeakMap<HubContext, Promise<Rig>>();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const REALTIME_TOKEN = 'demo-realtime-token';

/** The demo plays at the pace of a person; tests (`testMode`) run the same story at a fraction of the time. */
const paceOf = (hub: HubContext): number => (hub.config.testMode ? 0.03 : 1);
const scaled = (ms: number, pace: number): number => Math.max(30, Math.round(ms * pace));

/** Starts the fake carrier and fake voice model once per hub and installs them as the `demo` backend of the phone service. */
async function ensureRig(hub: HubContext, phone: TelephonyService): Promise<Rig> {
  const existing = rigs.get(hub);
  if (existing) return existing;
  const started = (async (): Promise<Rig> => {
    const { FakeCarrier, FakeRealtimeServer } = await import('./testing');
    // The fake carrier lives in this process and calls this hub back directly: on the port it listens on (tests set the
    // public URL to their ephemeral port; `PORT` is never guessed there, so a test can never reach another app).
    const base = hub.config.testMode ? hub.config.publicBaseUrl : hub.config.port > 0 ? `http://127.0.0.1:${hub.config.port}` : undefined;
    if (!base) throw new Error('The demo needs the hub to listen on a known port (PORT).');
    const carrier = await FakeCarrier.start({ authToken: 'demo-carrier-auth-token' });
    const rig: Rig = { carrier, realtime: await FakeRealtimeServer.start({ token: REALTIME_TOKEN }) };
    const provider = new TwilioProvider({
      accountSid: carrier.accountSid,
      authToken: new Secret(carrier.authToken),
      fromNumber: FROM_NUMBER,
      apiBase: carrier.url,
      publicBaseUrl: () => base,
    });
    const pace = paceOf(hub);
    phone.setBackends('demo', {
      kind: 'demo',
      provider,
      publicBaseUrl: () => base,
      fromNumber: FROM_NUMBER,
      limits: {
        disclosureQuietMs: scaled(900, pace),
        disclosureMaxWaitMs: scaled(2500, pace),
        afterDisclosureMs: scaled(900, pace),
        ...(hub.config.testMode ? { tickMs: 50, ringGraceMs: 200 } : {}),
      },
      realtime: (handlers, config) =>
        createRealtimeClient({
          endpoint: rig.realtime.url,
          deployment: 'demo-realtime',
          tokenProvider: async () => REALTIME_TOKEN,
          carrierFormat: provider.audioFormat,
          modelAudio: 'g711_ulaw',
          config,
          handlers,
        }),
    });
    hub.onClose.push(async () => {
      phone.setBackends('demo', undefined);
      await carrier.stop();
      await rig.realtime.stop();
    });
    return rig;
  })();
  rigs.set(hub, started);
  started.catch(() => rigs.delete(hub));
  return started;
}

/** What the fake voice model does, turn by turn. Each `respond` is the model's answer to the next thing that happens. */
function scriptModel(realtime: FakeRealtimeServer, disclosure: string, ownerName: string): void {
  // 1. The AI disclosure, spoken first by the hub's own request.
  realtime.respond((r) => r.say(disclosure));
  // 2. The hub nudges the model after the disclosure. A phone menu is playing, so it waits and listens.
  realtime.respond((r) => r.usage({ inputAudioTokens: 20 }));
  // 3. After the phone menu: press 2.
  realtime.respond((r) => r.toolCall('send_dtmf', { digits: '2' }));
  // 4. On hold: the model stays silent.
  realtime.respond((r) => r.usage({ inputAudioTokens: 40 }));
  // 5. A person answers: state the objective.
  realtime.respond((r) =>
    r.say(`Hi Sam. I'm calling to check whether a prescription is ready for pickup under the name ${ownerName}.`, { ms: 3500 }),
  );
  // 6. They ask for the date of birth, which the brief does not have: ask the owner.
  realtime.respond((r) => r.toolCall('ask_owner', { question: 'The pharmacy asks for the date of birth on the prescription. What should I tell them?' }));
  // 7. The tool's output makes the model continue at once: it asks the other party to wait while the owner answers.
  realtime.respond((r) => r.say('One moment, please, while I check.', { ms: 1500 }));
  // 8. The owner answered (or did not): relay it, or say goodbye.
  realtime.respond((r) => {
    const note = lastSystemNote(realtime);
    const answer = /Their answer: "([^"]*)"/.exec(note)?.[1];
    if (answer) {
      r.say(`Thanks for waiting. ${answer}`, { ms: 3000 });
    } else {
      r.say("I'm sorry, I can't confirm that right now. The owner will follow up. Thank you, goodbye.", { ms: 4000 });
      r.toolCall('end_call', { reason: 'The pharmacy needed information I could not get in time.', outcome: 'partly_achieved' });
    }
  });
  // 9. They say it is ready: thank them and hang up.
  realtime.respond((r) => {
    r.say('Perfect, thank you very much. Goodbye!', { ms: 2500 });
    r.toolCall('end_call', { reason: 'The prescription will be ready for pickup after 3 pm today.', outcome: 'achieved' });
  });
}

function lastSystemNote(realtime: FakeRealtimeServer): string {
  for (const event of [...realtime.received].reverse()) {
    const item = (event as { item?: { role?: string; content?: { text?: string }[] } }).item;
    if (item?.role === 'system') return item.content?.[0]?.text ?? '';
  }
  return '';
}

/** The fake pharmacy: plays the other side of the call and waits for the hub where the story depends on it. */
async function playPharmacy(call: FakeCall, realtime: FakeRealtimeServer, phone: TelephonyService, userId: Id, callId: Id, pace: number): Promise<void> {
  const pause = (ms: number): Promise<void> => sleep(scaled(ms, pace));
  const responsesAsked = (): number => realtime.received.filter((event) => event['type'] === 'response.create').length;
  await pause(1200);
  await call.ring();
  await pause(2500);
  await call.answer({ answeredBy: 'human' });
  // The hub speaks the AI disclosure first and then nudges the model once: the story starts after both, so each scripted
  // answer below lands on the thing it was written for, however fast the demo runs.
  await waitFor(() => responsesAsked() >= 2, 20_000);
  await pause(500);
  await realtime.hear('Thank you for calling Riverside Pharmacy. For refills, press 2. For store hours, press 3.');
  await waitFor(() => call.stream?.digits.includes('2'), 15_000);
  await pause(1200);
  await realtime.hear('Please hold while we connect you to the next available pharmacist.');
  await pause(3500);
  await realtime.hear('Riverside Pharmacy, this is Sam. How can I help you today?');
  await pause(4500);
  await realtime.hear('Sure, I can check that. I just need the date of birth on the prescription.');
  // The owner answers in the chat (or the question times out); the model relays it either way.
  await waitFor(async () => {
    const found = await phone.find(userId, callId);
    return found !== undefined && found.question !== undefined && found.question.status !== 'pending';
  }, 120_000);
  const afterQuestion = await phone.find(userId, callId);
  if (afterQuestion?.question?.status === 'answered') {
    await pause(4500);
    await realtime.hear('Thank you. Your prescription will be ready for pickup after 3 pm today.');
  }
  await waitFor(async () => {
    const found = await phone.find(userId, callId);
    return found !== undefined && (found.state === 'ended' || found.state === 'failed');
  }, 60_000);
}

async function waitFor(check: () => unknown, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error('The demo timed out waiting for the call.');
}

/**
 * Starts the demo: the Bot posts an approval card for a call (what the real tool does), and once the owner allows it the
 * scripted call is placed and played. Returns as soon as the card is shown.
 */
export async function runPhoneDemo(hub: HubContext, user: User, botId?: Id): Promise<{ ok: true; botId: Id }> {
  const phone = hub.services.get(SERVICE_KEYS.phone) as TelephonyService | undefined;
  if (!phone) throw new Error('Phone calls are not available on this hub.');
  const bot = botId ? await requireBot(hub, user.id, botId) : await primaryBot(hub, user.id);
  if (!bot) throw new Error('Create a Bot first: the demo call is placed by one of your Bots.');
  const rig = await ensureRig(hub, phone);
  // A fresh scripted model for every run, so an abandoned demo cannot leave turns queued for the next one.
  if (phone.liveCount() === 0) {
    const { FakeRealtimeServer } = await import('./testing');
    await rig.realtime.stop();
    rig.realtime = await FakeRealtimeServer.start({ token: REALTIME_TOKEN });
  }

  const brief: PhoneCallBrief = {
    number: PHARMACY_NUMBER,
    purpose: 'Ask whether the prescription is ready for pickup.',
    askFor: 'the pharmacy counter',
    facts: [`The prescription is under the name ${user.name}.`, 'Pickup would be this afternoon.'],
    authorized: [],
    maxMinutes: 5,
  };
  const plan = await phone.plan(user.id, brief, { botId: bot.id, demo: true });
  const conversationId = await conversationService(hub).botConversationId(user.id, bot.id);
  const controller = new AbortController();
  const ctx: RunContext = {
    runId: `run_demo_${Date.now().toString(36)}`,
    userId: user.id,
    botId: bot.id,
    conversationId,
    trigger: 'user',
    background: false,
    signal: controller.signal,
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
  };
  const ticket = await core(hub).approvals.request(ctx, {
    kind: 'action',
    action: {
      tool: 'phone_call',
      summary: `Phone call to ${maskPhoneNumber(plan.number)}`,
      args: {
        number: plan.number,
        purpose: plan.purpose,
        ...(plan.askFor ? { askFor: plan.askFor } : {}),
        facts: plan.facts,
        maxMinutes: plan.maxMinutes,
        estimatedMaxCostUsd: plan.estimatedMaxCostUsd,
        disclosure: plan.disclosure,
        plan: plan.fingerprint,
      },
      target: plan.number,
    },
    warnings: ['shares_data'],
    offerAlways: false,
    background: false,
    reason: 'Demo: phone calls always need your approval. This call is scripted and never reaches a real carrier.',
  });
  await conversationService(hub).appendMessage({
    userId: user.id,
    conversationId,
    authorKind: 'bot',
    authorId: bot.id,
    parts: [
      { type: 'text', text: '**Demo:** a scripted phone call with a fake carrier and a fake voice model. No real call is placed. Approve the call to watch it.' },
      { type: 'approval', approvalId: ticket.approvalId },
    ],
    origin: 'system',
  });

  void (async () => {
    try {
      const { decision } = await ticket.outcome;
      if (decision !== 'allow_once' && decision !== 'always_allow') return;
      scriptModel(rig.realtime, plan.disclosure, user.name);
      const placed = await phone.place(ctx, plan, { approvalId: ticket.approvalId }, { demo: true });
      await conversationService(hub).appendMessage({
        userId: user.id,
        conversationId,
        authorKind: 'bot',
        authorId: bot.id,
        parts: [{ type: 'call', callId: placed.callId }],
        origin: 'system',
      });
      const call = rig.carrier.calls.at(-1);
      if (!call) throw new Error('The fake carrier did not receive the call.');
      await playPharmacy(call, rig.realtime, phone, user.id, placed.callId, paceOf(hub));
    } catch (error) {
      hub.log.warn({ err: errorMessage(error), at: nowIso() }, 'the demo call stopped');
    }
  })();
  return { ok: true, botId: bot.id };
}
