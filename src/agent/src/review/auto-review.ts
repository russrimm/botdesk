import type { ApprovalWarning } from '@botdesk/shared';
import type { ReasoningEffort } from '../config';
import { generateJson } from '../model/json';
import type { ModelClient } from '../model/types';
import type { RunLogger } from '../ports';
import { isAbortError } from '../util/async';
import { uniq } from '../util/text';
import { labelOf, prePass } from './deterministic';
import { REVIEWER_INSTRUCTIONS, buildReviewInput, verdictSchema } from './model-reviewer';
import { selectRules } from './rules';
import type { ReviewRequest, ReviewResult } from './types';

export interface AutoReviewOptions {
  model: ModelClient;
  /** Deployment used for the reviewer (defaults to the client's). */
  deployment?: string;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  logger?: RunLogger;
}

const BLOCKING_WITHOUT_ALLOW: ReadonlySet<ApprovalWarning> = new Set<ApprovalWarning>([
  'irreversible',
  'payment',
  'security_settings',
]);

/**
 * Auto Review: decides allow / ask / deny for one proposed action.
 *
 *  1. Deterministic pre-pass: hard denies (credential access/exfiltration, private-network navigation, vault or
 *     credential-store reads, catastrophic commands) that nothing can override; read-only and plain public
 *     navigation allowed; always-ask categories flagged.
 *  2. Model reviewer (JSON): sees ONLY the user's own messages as authoritative instructions plus the user's rules.
 *  3. Enforcement in code, not in the prompt: an Ask-first rule always wins, an always-ask category needs a matching
 *     Allow rule, suspected prompt injection and irreversible/payment/security actions are never auto-allowed without
 *     one, unknown rule ids are ignored, and a failing reviewer means "ask".
 *
 * When `request.autoReview` is false the model reviewer is skipped (hard denies stay).
 */
export class AutoReview {
  readonly #options: AutoReviewOptions;

  constructor(options: AutoReviewOptions) {
    this.#options = options;
  }

  async review(request: ReviewRequest, signal?: AbortSignal): Promise<ReviewResult> {
    const pre = prePass(request);
    const warnings = uniq<ApprovalWarning>(pre.warnings);
    const plain = (
      decision: ReviewResult['decision'],
      reason: string,
      source: ReviewResult['source'],
      extraWarnings: readonly ApprovalWarning[] = [],
    ): ReviewResult => ({
      decision,
      warnings: uniq([...warnings, ...extraWarnings]),
      matchedRuleIds: [],
      matchedAskRuleIds: [],
      reason,
      source,
      offerAlways: false,
    });

    if (pre.hardDeny) return plain('deny', pre.hardDeny.reason, 'hard');
    if (request.forceAsk)
      return plain('ask', request.forceAsk.reason, 'policy', request.forceAsk.warnings ?? []);
    if (!request.autoReview) return plain('allow', 'Auto Review is turned off.', 'disabled');
    if (pre.trivialAllow) return plain('allow', 'Read-only or plain navigation.', 'prepass');

    const rules = selectRules(request.rules);
    const byId = new Map([...rules.ask, ...rules.allow].map((r) => [r.id, r]));

    let verdict;
    try {
      verdict = await generateJson({
        model: this.#options.model,
        schema: verdictSchema,
        name: 'auto_review_verdict',
        instructions: REVIEWER_INSTRUCTIONS,
        input: buildReviewInput(request, rules, pre),
        label: 'review',
        deployment: this.#options.deployment,
        maxOutputTokens: this.#options.maxOutputTokens ?? 1500,
        reasoningEffort: this.#options.reasoningEffort,
        signal,
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      this.#options.logger?.warn('auto review model failed; asking the user', {
        tool: request.tool,
      });
      return plain(
        'ask',
        pre.askReason ?? 'Auto Review could not be completed, so you are asked to decide.',
        'fallback',
      );
    }

    const matched = uniq(verdict.matchedRuleIds).filter((id) => byId.has(id));
    const askMatched = matched.filter((id) => byId.get(id)?.effect === 'ask');
    const allowMatched = matched.filter((id) => byId.get(id)?.effect === 'allow');
    const allWarnings = uniq<ApprovalWarning>([...warnings, ...verdict.warnings]);
    const reason = verdict.reason.trim().slice(0, 400);
    const result = (decision: ReviewResult['decision'], why: string): ReviewResult => ({
      decision,
      warnings: allWarnings,
      matchedRuleIds: matched,
      matchedAskRuleIds: askMatched,
      reason: why,
      source: 'model',
      offerAlways:
        decision === 'ask' &&
        askMatched.length === 0 &&
        !allWarnings.includes('prompt_injection_suspected') &&
        !allWarnings.some((w) => BLOCKING_WITHOUT_ALLOW.has(w)),
    });

    if (verdict.decision === 'deny')
      return result('deny', reason || 'Auto Review blocked this action.');
    if (askMatched.length > 0)
      return result('ask', reason || 'An Ask-first rule applies to this action.');
    if (verdict.decision === 'ask')
      return result('ask', reason || pre.askReason || 'Please confirm this action.');

    // The model said "allow": enforce what the prompt can only request.
    if (pre.alwaysAsk && allowMatched.length === 0) {
      return result(
        'ask',
        pre.askReason ?? `${labelOf(request.category)} always needs your approval.`,
      );
    }
    if (allWarnings.includes('prompt_injection_suspected')) {
      return result(
        'ask',
        reason ||
          'This action may have been triggered by content from the web or an email, not by you.',
      );
    }
    if (allWarnings.some((w) => BLOCKING_WITHOUT_ALLOW.has(w)) && allowMatched.length === 0) {
      return result('ask', reason || 'This action cannot be undone or affects money or security.');
    }
    if (rules.clipped && allowMatched.length > 0) {
      return result('ask', 'Some of your rules could not be considered, so please confirm.');
    }
    return result(
      'allow',
      reason ||
        (allowMatched.length > 0
          ? 'An Allow rule covers this action.'
          : 'Matches what you asked for.'),
    );
  }
}
