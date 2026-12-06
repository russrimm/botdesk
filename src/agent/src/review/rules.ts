import { LIMITS } from '@botdesk/shared';
import type { Rule, RuleInput } from '@botdesk/shared';

export interface SelectedRules {
  ask: Rule[];
  allow: Rule[];
  /** More rules exist than the reviewer may consider; callers must not trust an `allow` in that case. */
  clipped: boolean;
}

function clip(text: string): string {
  const t = text.trim();
  return t.length > LIMITS.autoReview.maxRuleChars ? t.slice(0, LIMITS.autoReview.maxRuleChars) : t;
}

/**
 * Rules the reviewer may see: oldest first, at most `LIMITS.autoReview.maxAskRules` / `maxAllowRules`,
 * each clipped to `maxRuleChars`. The hub enforces the same limits on creation (see `validateRuleInput`).
 */
export function selectRules(rules: readonly Rule[]): SelectedRules {
  const byAge = [...rules].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ask = byAge.filter((r) => r.effect === 'ask');
  const allow = byAge.filter((r) => r.effect === 'allow');
  const clipped =
    ask.length > LIMITS.autoReview.maxAskRules || allow.length > LIMITS.autoReview.maxAllowRules;
  return {
    ask: ask.slice(0, LIMITS.autoReview.maxAskRules).map((r) => ({ ...r, text: clip(r.text) })),
    allow: allow
      .slice(0, LIMITS.autoReview.maxAllowRules)
      .map((r) => ({ ...r, text: clip(r.text) })),
    clipped,
  };
}

/** Creation-time check the hub can call before saving a rule. */
export function validateRuleInput(
  existing: readonly Rule[],
  input: RuleInput,
): { ok: true } | { ok: false; error: string } {
  const text = input.text.trim();
  if (!text) return { ok: false, error: 'A rule needs a description.' };
  if (text.length > LIMITS.autoReview.maxRuleChars) {
    return {
      ok: false,
      error: `A rule can be at most ${LIMITS.autoReview.maxRuleChars} characters.`,
    };
  }
  if (input.effect !== 'ask' && input.effect !== 'allow')
    return { ok: false, error: 'A rule must be Ask first or Allow.' };
  const max =
    input.effect === 'ask' ? LIMITS.autoReview.maxAskRules : LIMITS.autoReview.maxAllowRules;
  const count = existing.filter((r) => r.effect === input.effect).length;
  if (count >= max) {
    return {
      ok: false,
      error: `You can have at most ${max} ${input.effect === 'ask' ? 'Ask first' : 'Allow'} rules.`,
    };
  }
  return { ok: true };
}
