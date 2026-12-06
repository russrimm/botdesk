import { BotdeskError, LIMITS, newId, type Id, type Rule, type RuleInput } from '@botdesk/shared';
import { validateRuleInput } from '@botdesk/agent';
import type { HubContext } from '../context';
import { KeyedQueue } from '../util/async';
import { createMonotonicClock, getOwned } from '../util/docs';

export const RULES_COLLECTION = 'rules';

/** Auto Review rules (Ask first / Allow) with the `LIMITS.autoReview` caps enforced through the agent's validator. */
export class RulesServiceImpl {
  readonly #clock = createMonotonicClock();
  readonly #queue = new KeyedQueue();

  constructor(private readonly hub: HubContext) {}

  /** Oldest first. */
  list(userId: Id): Promise<Rule[]> {
    return this.hub.store.list<Rule>(RULES_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
  }

  create(userId: Id, input: RuleInput, source: Rule['source'] = 'user'): Promise<Rule> {
    return this.#queue.run(userId, async () => {
      const rule = await this.#insert(userId, await this.list(userId), input, source);
      this.hub.bus.publish(userId, { type: 'rules.changed' });
      return rule;
    });
  }

  update(userId: Id, ruleId: Id, patch: Partial<RuleInput>): Promise<Rule> {
    return this.#queue.run(userId, async () => {
      const current = await getOwned<Rule>(this.hub.store, RULES_COLLECTION, userId, ruleId, 'Rule');
      const next: RuleInput = { text: patch.text ?? current.text, effect: patch.effect ?? current.effect };
      this.#validate((await this.list(userId)).filter((r) => r.id !== ruleId), next);
      const updated: Rule = { ...current, text: next.text.trim(), effect: next.effect };
      await this.hub.store.put(RULES_COLLECTION, updated);
      this.hub.bus.publish(userId, { type: 'rules.changed' });
      return updated;
    });
  }

  delete(userId: Id, ruleId: Id): Promise<void> {
    return this.#queue.run(userId, async () => {
      await getOwned<Rule>(this.hub.store, RULES_COLLECTION, userId, ruleId, 'Rule');
      await this.hub.store.delete(RULES_COLLECTION, ruleId);
      this.hub.bus.publish(userId, { type: 'rules.changed' });
    });
  }

  /**
   * "Always allow" from an approval card. Stays within the cap by replacing the OLDEST Allow rule, and never saves the same
   * text twice.
   */
  addAlwaysAllow(userId: Id, text: string): Promise<Rule> {
    return this.#queue.run(userId, async () => {
      const clipped = text.replace(/\s+/g, ' ').trim().slice(0, LIMITS.autoReview.maxRuleChars);
      const existing = await this.list(userId);
      const same = existing.find((r) => r.effect === 'allow' && r.text === clipped);
      if (same) return same;
      const allow = existing.filter((r) => r.effect === 'allow');
      let remaining = existing;
      if (allow.length >= LIMITS.autoReview.maxAllowRules) {
        const oldest = allow[0];
        if (oldest) {
          await this.hub.store.delete(RULES_COLLECTION, oldest.id);
          remaining = existing.filter((r) => r.id !== oldest.id);
        }
      }
      const rule = await this.#insert(userId, remaining, { text: clipped, effect: 'allow' }, 'always_allow');
      this.hub.bus.publish(userId, { type: 'rules.changed' });
      return rule;
    });
  }

  #validate(existing: Rule[], input: RuleInput): void {
    const check = validateRuleInput(existing, input);
    if (check.ok) return;
    const max = input.effect === 'ask' ? LIMITS.autoReview.maxAskRules : LIMITS.autoReview.maxAllowRules;
    const atCap = existing.filter((r) => r.effect === input.effect).length >= max;
    throw new BotdeskError(atCap ? 'limit_exceeded' : 'bad_request', check.error, atCap ? 422 : 400);
  }

  async #insert(userId: Id, existing: Rule[], input: RuleInput, source: Rule['source']): Promise<Rule> {
    this.#validate(existing, input);
    const rule: Rule = {
      id: newId('rul'),
      userId,
      text: input.text.trim(),
      effect: input.effect,
      source,
      createdAt: this.#clock(),
    };
    await this.hub.store.put(RULES_COLLECTION, rule);
    return rule;
  }
}
