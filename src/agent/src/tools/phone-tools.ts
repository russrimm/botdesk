import { BotdeskError, LIMITS, maskPhoneNumber, normalizePhoneNumber } from '@botdesk/shared';
import { z } from 'zod';
import type { PhoneCallBrief, PhoneCallPlan } from '../ports';
import { oneLine } from '../util/text';
import { deniedResult } from './helpers';
import type { Tool, ToolResult, ToolRuntime } from './types';
import { defineTool, failure } from './types';

const schema = z.object({
  number: z.string().min(3).max(40).describe('The number to call in international format, for example +15555550123.'),
  purpose: z
    .string()
    .min(3)
    .max(LIMITS.phone.maxPurposeChars)
    .describe('What the call is for and what you want out of it, in one or two plain sentences.'),
  ask_for: z.string().max(LIMITS.phone.maxAskForChars).optional().describe('Who or which department to ask for, if you know.'),
  facts: z
    .array(z.string().min(1).max(LIMITS.phone.maxFactChars))
    .max(LIMITS.phone.maxFacts)
    .optional()
    .describe(
      'The ONLY facts the voice assistant may share on the call (name for the booking, dates, an order number the other party needs). It knows nothing else about the user. Never include passwords, one-time codes, card numbers or anything else secret.',
    ),
  authorized: z
    .array(z.string().min(1).max(LIMITS.phone.maxAuthorizedChars))
    .max(LIMITS.phone.maxAuthorized)
    .optional()
    .describe(
      'Narrow, exact things the assistant may agree to without checking with the user first, for example "book the 3:30 pm slot on Tuesday". Leave empty unless the user said so: otherwise it asks the user before agreeing to anything with a fee, payment, contract or cancellation.',
    ),
  max_minutes: z
    .number()
    .int()
    .min(1)
    .max(LIMITS.phone.hardMaxMinutes)
    .optional()
    .describe(`Longest the call may last. Default ${LIMITS.phone.defaultMaxMinutes}; the user's settings can lower it.`),
});

const briefOf = (a: z.infer<typeof schema>): PhoneCallBrief => ({
  number: a.number,
  purpose: a.purpose.trim(),
  ...(a.ask_for?.trim() ? { askFor: a.ask_for.trim() } : {}),
  facts: (a.facts ?? []).map((f) => f.trim()).filter(Boolean),
  authorized: (a.authorized ?? []).map((f) => f.trim()).filter(Boolean),
  ...(a.max_minutes ? { maxMinutes: a.max_minutes } : {}),
});

const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** The hub's refusal, as text the model can act on (never a stack). */
function refusal(err: unknown): ToolResult | undefined {
  if (!(err instanceof BotdeskError)) return undefined;
  return failure(`The call was NOT placed: ${err.message} Do not try to work around this; tell the user what is needed.`);
}

const phoneCall = defineTool({
  name: 'phone_call',
  description:
    "Place a phone call to a business for the user and talk to them through a voice assistant. The user ALWAYS approves each call first on a card that shows the number, the purpose, every fact the assistant may share, the limits and the estimated maximum cost. " +
    'The assistant says it is an AI calling on the user\'s behalf, handles hold music, phone menus and transfers, asks the user when it needs a fact or a decision it does not have, and stops before commitments it is not authorized for. ' +
    'It runs on its own once placed: you cannot hear or steer it. When it ends you receive the outcome and the transcript in a follow-up. After placing a call tell the user you have started it and end your turn; do not wait. ' +
    'Use it only for calls the user asked for, to businesses or services, never for emergency services, marketing or mass calls, or to impersonate anyone.',
  schema,
  describe: (a) => {
    const number = normalizePhoneNumber(a.number);
    return `Calling ${number ? maskPhoneNumber(number) : 'a number'}: ${oneLine(a.purpose, 60)}`;
  },
  async run(a, rt: ToolRuntime): Promise<ToolResult> {
    const phone = rt.ports.phone;
    if (!phone) return failure('Phone calls are not available.');

    let plan: PhoneCallPlan;
    try {
      plan = await phone.plan(rt.ctx, briefOf(a));
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }

    // The summary lands in the audit trail and in notifications: the number is masked there. The card itself shows the full
    // number, the purpose and every fact from `args`.
    const summary = `Phone call to ${maskPhoneNumber(plan.number)}`;
    const text = [plan.purpose, plan.askFor ?? '', ...plan.facts, ...plan.authorized].join('\n');
    // Everything the card shows. The fingerprint is how the hub knows, at dial time, that this is what was approved.
    const args = {
      number: plan.number,
      purpose: plan.purpose,
      ...(plan.askFor ? { askFor: plan.askFor } : {}),
      facts: plan.facts,
      ...(plan.authorized.length > 0 ? { authorized: plan.authorized } : {}),
      maxMinutes: plan.maxMinutes,
      estimatedMaxCostUsd: plan.estimatedMaxCostUsd,
      disclosure: plan.disclosure,
      plan: plan.fingerprint,
    };

    let approvalId: string | undefined;
    if (rt.ctx.background) {
      // Nobody is watching a routine, a webhook, incoming mail or another Bot: only a number the owner already allowed.
      if (!plan.standingAllowed) {
        return failure(
          'The call was NOT placed: this is background work, and the user has not allowed their Bots to call this number without asking. Do not try again. Say in your report that you need the user to ask for this call in chat, where they can approve it.',
        );
      }
      const guard = await rt.gate.guard({
        tool: 'phone_call',
        category: 'phone_call',
        summary,
        text,
        outgoing: true,
        args,
        target: plan.number,
      });
      if (!guard.allowed) return deniedResult(guard, summary);
    } else {
      const outcome = await rt.gate.check({
        tool: 'phone_call',
        category: 'phone_call',
        summary,
        text,
        outgoing: true,
        args,
        target: plan.number,
        forceAsk: {
          reason: `Phone calls always need your approval. It can cost up to ${money(plan.estimatedMaxCostUsd)} and the other party will hear what the assistant says.`,
          warnings: ['shares_data'],
        },
      });
      if (!outcome.allowed) return deniedResult(outcome, summary);
      approvalId = outcome.approvalId;
    }

    let placed: { callId: string; state: string };
    try {
      placed = await phone.place(rt.ctx, plan, approvalId ? { approvalId } : {});
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
    rt.transcript.add({ type: 'call', callId: placed.callId });
    return {
      text: `The call to ${maskPhoneNumber(plan.number)} is being placed (call ${placed.callId}). It runs on its own for at most ${plan.maxMinutes} minutes; the user can watch the live transcript and hang up from the chat. You will get a follow-up with the outcome and transcript when it ends. Tell the user the call has started and end your turn now; do not wait or poll.`,
      summary: `Placed a call to ${maskPhoneNumber(plan.number)}`,
    };
  },
});

export const phoneTools: Tool[] = [phoneCall];
