import { z } from 'zod';
import { type Bot, type CreateBotRequest, type UpdateBotRequest } from '@botdesk/shared';
import { safeAudit } from '../services/audit';
import { core } from '../services/registry';
import type { RouteTable } from './define';
import { IdSchema } from './schemas';

const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;

const AvatarSchema = z.object({
  shape: z.enum(['circle', 'square', 'hex', 'diamond', 'star']).optional(),
  color: z.string().regex(HEX_COLOR, 'Use a hex color like #4f46e5').optional(),
  imageUrl: z.string().max(2048).optional(),
});

const CreateBotSchema: z.ZodType<CreateBotRequest> = z.object({
  name: z.string().min(1).max(200),
  job: z.string().max(2000).optional(),
  label: z.string().max(200).optional(),
  avatar: AvatarSchema.optional(),
});

const UpdateBotSchema: z.ZodType<UpdateBotRequest> = z.object({
  name: z.string().min(1).max(200).optional(),
  label: z.string().max(200).optional(),
  job: z.string().max(2000).optional(),
  avatar: AvatarSchema.optional(),
  pinned: z.boolean().optional(),
  section: z.string().max(200).nullable().optional(),
  hidden: z.boolean().optional(),
  notifications: z.boolean().optional(),
  draftsFirst: z.boolean().optional(),
  enabledSkillIds: z.array(IdSchema).max(200).optional(),
});

const MemoryInputSchema = z.object({
  kind: z.enum(['preference', 'rule', 'fact', 'worklog']),
  text: z.string().min(1).max(5000),
});

/** Bots (create, update, delete, primary, duplicate) and their memory. */
export function botRoutes(): RouteTable {
  return {
    'GET /api/bots': {
      handler: async ({ hub, user }) => ({ bots: await core(hub).bots.list(user.id) }),
    },
    'POST /api/bots': {
      body: CreateBotSchema,
      handler: async ({ hub, user, body }) => {
        const s = core(hub);
        const bot = await s.bots.create(user.id, body);
        void safeAudit(s.audit, user.id, 'bot.created', { botId: bot.id, name: bot.name }, bot.id);
        return { bot };
      },
    },
    'PATCH /api/bots/:botId': {
      body: UpdateBotSchema,
      handler: async ({ hub, user, params, body }) => {
        const s = core(hub);
        const bot = await s.bots.update(user.id, params['botId'] as string, body);
        void safeAudit(s.audit, user.id, 'bot.updated', { botId: bot.id, fields: Object.keys(body) }, bot.id);
        return { bot };
      },
    },
    'DELETE /api/bots/:botId': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const botId = params['botId'] as string;
        const bot: Bot = await s.bots.require(user.id, botId);
        await s.bots.delete(user.id, botId);
        void safeAudit(s.audit, user.id, 'bot.deleted', { botId, name: bot.name }, botId);
        return { ok: true as const };
      },
    },
    'POST /api/bots/:botId/make-primary': {
      handler: async ({ hub, user, params }) => ({ bot: await core(hub).bots.makePrimary(user.id, params['botId'] as string) }),
    },
    'POST /api/bots/:botId/duplicate': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const source = params['botId'] as string;
        const bot = await s.bots.duplicate(user.id, source);
        await s.memory.copyBot(user.id, source, bot.id);
        void safeAudit(s.audit, user.id, 'bot.duplicated', { botId: bot.id, from: source }, bot.id);
        return { bot };
      },
    },

    'GET /api/bots/:botId/memory': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const bot = await s.bots.require(user.id, params['botId'] as string);
        return { entries: await s.memory.list(user.id, bot.id) };
      },
    },
    'POST /api/bots/:botId/memory': {
      body: MemoryInputSchema,
      handler: async ({ hub, user, params, body }) => {
        const s = core(hub);
        const bot = await s.bots.require(user.id, params['botId'] as string);
        const entry = await s.memory.add(user.id, { scope: 'bot', botId: bot.id, kind: body.kind, text: body.text, source: 'user' });
        return { entry };
      },
    },
    'DELETE /api/memory/:entryId': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const entryId = params['entryId'] as string;
        await s.memory.require(user.id, entryId);
        await s.memory.remove(user.id, entryId);
        return { ok: true as const };
      },
    },
  };
}
