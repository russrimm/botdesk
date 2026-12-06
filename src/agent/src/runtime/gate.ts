import type { Approval, ApprovalWarning, Id } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import type { AutoReview } from '../review/auto-review';
import type { ReviewCategory, ReviewRequest, ReviewSource } from '../review/types';
import type { AgentPorts, RunContext } from '../ports';
import type { RuntimeEvent } from '../types';
import { errorMessage, isAbortError, raceAbort, withTimeout } from '../util/async';
import { redactUrl, sanitizeArgs } from '../util/sanitize';
import { oneLine } from '../util/text';
import type { RunState } from './state';
import type { Transcript } from './transcript';

export interface GateInput {
  tool: string;
  summary: string;
  category: ReviewCategory;
  args?: Record<string, unknown>;
  target?: string;
  urls?: string[];
  text?: string;
  outgoing?: boolean;
  /** Approval card kind. Default `action`; shell commands use `terminal`. */
  approvalKind?: Approval['kind'];
  forceAsk?: ReviewRequest['forceAsk'];
  screenId?: Id;
}

export type GateOutcome =
  | { allowed: true; via: 'auto' | 'approval'; source: ReviewSource; approvalId?: Id }
  | {
      allowed: false;
      /** `repeat`: the same action was already denied in this run and is not asked again. */
      kind: 'review' | 'user' | 'expired' | 'repeat';
      reason: string;
      warnings: ApprovalWarning[];
    };

export interface GateDeps {
  ctx: RunContext;
  ports: Pick<AgentPorts, 'approval' | 'rules' | 'settings'>;
  review: AutoReview;
  state: RunState;
  transcript: Transcript;
  emit(event: RuntimeEvent): void;
  waitHuman<T>(work: Promise<T>): Promise<T>;
}

const signature = (input: GateInput): string =>
  `${input.tool}|${input.target ?? ''}|${oneLine(input.summary, 200)}`;

/**
 * Every consequential action goes through here: Auto Review decides allow / ask / deny; `ask` becomes an approval
 * card and the call blocks until the human decides (or the background card expires). Denials are remembered for the
 * rest of the run so the bot cannot retry the same action until the next user message.
 */
export class ReviewGate {
  readonly #d: GateDeps;

  constructor(deps: GateDeps) {
    this.#d = deps;
  }

  /** Hard denies only (no model review, no approval): for routine steps that merely must not touch credentials or private networks. */
  guard(input: GateInput): Promise<GateOutcome> {
    return this.check(input, false);
  }

  async check(input: GateInput, modelReview = true): Promise<GateOutcome> {
    const { ctx, ports, review, state } = this.#d;
    const key = signature(input);
    if (state.deniedKeys.has(key)) {
      return {
        allowed: false,
        kind: 'repeat',
        reason: 'This exact action was already denied during this conversation turn.',
        warnings: [],
      };
    }

    const [settings, rules] = await Promise.all([
      ports.settings.get(ctx).catch((err: unknown) => {
        if (isAbortError(err)) throw err;
        ctx.logger.warn('reading settings failed; using safe defaults', {
          error: errorMessage(err),
        });
        return undefined;
      }),
      modelReview
        ? ports.rules.list(ctx).catch((err: unknown) => {
            if (isAbortError(err)) throw err;
            ctx.logger.warn('reading rules failed', { error: errorMessage(err) });
            return [];
          })
        : Promise.resolve([]),
    ]);
    const autoReview = modelReview && (settings?.autoReview ?? true);

    const result = await review.review(
      {
        tool: input.tool,
        summary: input.summary,
        category: input.category,
        args: sanitizeArgs(input.args),
        target: input.target,
        urls: input.urls,
        text: input.text,
        outgoing: input.outgoing,
        userInstructions: state.userInstructions,
        untrustedSources: [...state.untrustedSources],
        injectionSuspected: state.injectionSuspected,
        background: ctx.background,
        autoReview,
        rules: autoReview ? rules : [],
        networkPolicy: settings?.networkPolicy,
        forceAsk: input.forceAsk,
      },
      ctx.signal,
    );

    if (result.decision === 'allow') return { allowed: true, via: 'auto', source: result.source };

    if (result.decision === 'deny') {
      this.#remember(key, input, 'auto_review');
      return { allowed: false, kind: 'review', reason: result.reason, warnings: result.warnings };
    }

    const kind: Approval['kind'] =
      result.matchedAskRuleIds.length > 0 && (input.approvalKind ?? 'action') === 'action'
        ? 'rule'
        : (input.approvalKind ?? 'action');
    const ruleId = result.matchedAskRuleIds[0] ?? result.matchedRuleIds[0];
    const args = sanitizeArgs(input.args);
    const ticket = await ports.approval.request(ctx, {
      kind,
      action: {
        tool: input.tool,
        summary: input.summary,
        ...(args ? { args } : {}),
        ...(input.target ? { target: redactUrl(input.target) } : {}),
      },
      warnings: result.warnings,
      ...(ruleId ? { matchedRuleId: ruleId } : {}),
      offerAlways: result.offerAlways,
      background: ctx.background,
      ...(input.screenId ? { screenId: input.screenId } : {}),
      reason: result.reason,
    });
    const resolution = await this.#await(
      ticket.approvalId,
      kind,
      input.summary,
      result.warnings,
      result.reason,
      ticket.outcome,
    );
    if (resolution === 'allow_once' || resolution === 'always_allow') {
      return {
        allowed: true,
        via: 'approval',
        source: result.source,
        approvalId: ticket.approvalId,
      };
    }
    this.#remember(key, input, resolution === 'expired' ? 'expired' : 'user');
    return {
      allowed: false,
      kind: resolution === 'expired' ? 'expired' : 'user',
      reason: resolution === 'expired' ? 'Nobody approved it in time.' : 'The user said no.',
      warnings: result.warnings,
    };
  }

  /**
   * Model-raised `pending_safety_checks` always need the human; there is no automatic path. Resolves true only when
   * the human allowed it.
   */
  async confirmSafetyChecks(input: {
    summary: string;
    target?: string;
    checks: { id: string; code?: string | null; message?: string | null }[];
    screenId?: Id;
  }): Promise<boolean> {
    const { ctx, ports, state } = this.#d;
    const gateInput: GateInput = {
      tool: 'computer.safety_check',
      summary: input.summary,
      category: 'form_submit',
      target: input.target,
      approvalKind: 'safety_check',
    };
    const key = signature(gateInput);
    if (state.deniedKeys.has(key)) return false;
    const warnings: ApprovalWarning[] = input.checks.some((c) =>
      /malicious|injection/i.test(`${c.code ?? ''} ${c.message ?? ''}`),
    )
      ? ['prompt_injection_suspected']
      : [];
    const ticket = await ports.approval.request(ctx, {
      kind: 'safety_check',
      action: {
        tool: 'computer',
        summary: input.summary,
        args: {
          checks: input.checks.map((c) => ({
            id: c.id,
            code: c.code ?? undefined,
            message: c.message ?? undefined,
          })),
        },
        ...(input.target ? { target: redactUrl(input.target) } : {}),
      },
      warnings,
      offerAlways: false,
      background: ctx.background,
      ...(input.screenId ? { screenId: input.screenId } : {}),
      reason:
        input.checks
          .map((c) => c.message)
          .filter(Boolean)
          .join(' ') || 'The model flagged a safety concern.',
    });
    const resolution = await this.#await(
      ticket.approvalId,
      'safety_check',
      input.summary,
      warnings,
      undefined,
      ticket.outcome,
    );
    const allowed = resolution === 'allow_once' || resolution === 'always_allow';
    if (!allowed) this.#remember(key, gateInput, resolution === 'expired' ? 'expired' : 'user');
    return allowed;
  }

  async #await(
    approvalId: Id,
    kind: Approval['kind'],
    summary: string,
    warnings: ApprovalWarning[],
    reason: string | undefined,
    outcome: Promise<{ decision: 'allow_once' | 'always_allow' | 'deny' | 'expired' }>,
  ): Promise<'allow_once' | 'always_allow' | 'deny' | 'expired'> {
    const { ctx, transcript, emit, waitHuman } = this.#d;
    transcript.add({ type: 'approval', approvalId });
    emit({
      type: 'approval.requested',
      approvalId,
      kind,
      summary,
      warnings,
      background: ctx.background,
      ...(reason ? { reason } : {}),
    });
    emit({ type: 'status', status: 'waiting' });
    // Background cards expire after LIMITS.autoReview.backgroundApprovalTtlMs. The hub owns the expiry; this is the
    // safety net that keeps an unattended run from hanging forever if a hub implementation forgets (one minute of grace).
    const guarded = ctx.background
      ? withTimeout(outcome, LIMITS.autoReview.backgroundApprovalTtlMs + 60_000, {
          decision: 'expired' as const,
        })
      : outcome;
    let decision: 'allow_once' | 'always_allow' | 'deny' | 'expired';
    try {
      decision = (await waitHuman(raceAbort(guarded, ctx.signal))).decision;
    } finally {
      emit({ type: 'status', status: 'working' });
    }
    emit({ type: 'approval.resolved', approvalId, decision });
    return decision;
  }

  #remember(key: string, input: GateInput, by: 'user' | 'auto_review' | 'expired'): void {
    const { state } = this.#d;
    state.deniedKeys.add(key);
    state.denied.push({ tool: input.tool, summary: input.summary, by });
  }
}

/** Text for the model after a denied action. Never invites a retry or a workaround. */
export function deniedMessage(
  outcome: Extract<GateOutcome, { allowed: false }>,
  summary: string,
): string {
  const what = `"${oneLine(summary, 160)}"`;
  switch (outcome.kind) {
    case 'user':
      return `The user denied this action: ${what}. It was NOT done. Do not retry it or look for a workaround. Tell the user what you did not do and wait for their next message.`;
    case 'expired':
      return `Nobody approved this action in time: ${what}. It was NOT done. Do not retry it. Tell the user it is waiting for their decision.`;
    case 'repeat':
      return `This action was already denied earlier in this turn: ${what}. It was NOT done and will not be asked again until the user sends a new message.`;
    default:
      return `Auto Review blocked this action: ${what}. Reason: ${outcome.reason} It was NOT done. Do not retry it or look for a workaround; explain to the user and wait for their next message.`;
  }
}
