import { z } from 'zod';
import { BotdeskError, type ApprovalStatus, type RuleInput } from '@botdesk/shared';
import { safeAudit } from '../services/audit';
import { core } from '../services/registry';
import type { RouteTable } from './define';

const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['pending', 'allowed', 'denied', 'expired'];

const DecisionSchema = z.object({ decision: z.enum(['allow_once', 'always_allow', 'deny']) });

// The text is capped generously here; the agent's validator produces the friendly "at most 1000 characters" message.
const RuleInputSchema: z.ZodType<RuleInput> = z.object({
  text: z.string().max(10_000),
  effect: z.enum(['ask', 'allow']),
});
const RulePatchSchema: z.ZodType<Partial<RuleInput>> = z.object({
  text: z.string().max(10_000).optional(),
  effect: z.enum(['ask', 'allow']).optional(),
});

/** Approval cards and Auto Review rules. */
export function approvalRoutes(): RouteTable {
  return {
    'GET /api/approvals': {
      handler: async ({ hub, user, query }) => {
        const status = query.status;
        if (status !== undefined && !APPROVAL_STATUSES.includes(status)) {
          throw new BotdeskError('bad_request', `"status" must be one of ${APPROVAL_STATUSES.join(', ')}`, 400);
        }
        return { approvals: await core(hub).approvals.list(user.id, status) };
      },
    },
    'POST /api/approvals/:approvalId/decision': {
      body: DecisionSchema,
      handler: async ({ hub, user, params, body }) => ({
        approval: await core(hub).approvals.decide(user.id, params['approvalId'] as string, body.decision),
      }),
    },

    'GET /api/rules': {
      handler: async ({ hub, user }) => ({ rules: await core(hub).rules.list(user.id) }),
    },
    'POST /api/rules': {
      body: RuleInputSchema,
      handler: async ({ hub, user, body }) => {
        const s = core(hub);
        const rule = await s.rules.create(user.id, body);
        void safeAudit(s.audit, user.id, 'rule.created', { ruleId: rule.id, effect: rule.effect });
        return { rule };
      },
    },
    'PATCH /api/rules/:ruleId': {
      body: RulePatchSchema,
      handler: async ({ hub, user, params, body }) => {
        const s = core(hub);
        const rule = await s.rules.update(user.id, params['ruleId'] as string, body);
        void safeAudit(s.audit, user.id, 'rule.updated', { ruleId: rule.id, effect: rule.effect });
        return { rule };
      },
    },
    'DELETE /api/rules/:ruleId': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const ruleId = params['ruleId'] as string;
        await s.rules.delete(user.id, ruleId);
        void safeAudit(s.audit, user.id, 'rule.deleted', { ruleId });
        return { ok: true as const };
      },
    },
  };
}
