import { z } from 'zod';
import type { SkillInput } from '@botdesk/shared';
import { safeAudit } from '../services/audit';
import { core } from '../services/registry';
import { parseLimit } from '../util/docs';
import type { RouteTable } from './define';
import { IdSchema } from './schemas';

const SkillInputSchema: z.ZodType<SkillInput> = z.object({
  name: z.string().max(500),
  description: z.string().max(5000),
  instructions: z.string().max(100_000),
});

const SkillPatchSchema: z.ZodType<Partial<SkillInput> & { draft?: boolean }> = z.object({
  name: z.string().max(500).optional(),
  description: z.string().max(5000).optional(),
  instructions: z.string().max(100_000).optional(),
  draft: z.boolean().optional(),
});

/** Skills, notifications and the audit log. */
export function miscRoutes(): RouteTable {
  return {
    'GET /api/skills': {
      handler: async ({ hub, user }) => ({ skills: await core(hub).skills.list(user.id) }),
    },
    'POST /api/skills': {
      body: SkillInputSchema,
      handler: async ({ hub, user, body }) => {
        const s = core(hub);
        const skill = await s.skills.save(user.id, { ...body, source: 'user', draft: false });
        void safeAudit(s.audit, user.id, 'skill.created', { skillId: skill.id, name: skill.name });
        return { skill };
      },
    },
    'PATCH /api/skills/:skillId': {
      body: SkillPatchSchema,
      handler: async ({ hub, user, params, body }) => {
        const s = core(hub);
        const skill = await s.skills.update(user.id, params['skillId'] as string, body);
        void safeAudit(s.audit, user.id, 'skill.updated', { skillId: skill.id, draft: skill.draft });
        return { skill };
      },
    },
    'DELETE /api/skills/:skillId': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const skillId = params['skillId'] as string;
        await s.skills.delete(user.id, skillId);
        void safeAudit(s.audit, user.id, 'skill.deleted', { skillId });
        return { ok: true as const };
      },
    },

    'GET /api/notifications': {
      handler: async ({ hub, user }) => ({ notifications: await core(hub).notifications.list(user.id) }),
    },
    'POST /api/notifications/:notificationId/read': {
      handler: async ({ hub, user, params }) => {
        await core(hub).notifications.markRead(user.id, params['notificationId'] as string);
        return { ok: true as const };
      },
    },

    'GET /api/audit': {
      handler: async ({ hub, user, query }) => {
        const s = core(hub);
        if (query.botId !== undefined) await s.bots.require(user.id, IdSchema.parse(query.botId));
        return {
          events: await s.audit.list(user.id, {
            limit: parseLimit(query.limit, 100, 500),
            ...(query.botId ? { botId: query.botId } : {}),
          }),
        };
      },
    },
  };
}
