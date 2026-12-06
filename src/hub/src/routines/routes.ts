import { z } from 'zod';
import type { RouteTable } from '../routes/define';
import { getService, SERVICE_KEYS } from '../services/types';
import { publicBaseUrl } from '../ports/features/http';
import type { RoutineServiceImpl } from './service';

// Structural validation only: every limit and semantic rule (and its friendly message) lives in `validation.ts`.
const TriggerSchema = z.looseObject({
  type: z.enum(['schedule', 'webhook', 'email', 'watch', 'event']),
});

const CreateSchema = z.object({
  botId: z.string().min(1).max(100),
  name: z.string().max(500),
  instruction: z.string().max(20_000),
  skillIds: z.array(z.string().max(100)).max(200).optional(),
  triggers: z.array(TriggerSchema).max(50),
});

const UpdateSchema = z.object({
  botId: z.string().min(1).max(100).optional(),
  name: z.string().max(500).optional(),
  instruction: z.string().max(20_000).optional(),
  skillIds: z.array(z.string().max(100)).max(200).optional(),
  triggers: z.array(TriggerSchema).max(50).optional(),
});

export function routineRoutes(): RouteTable {
  const svc = (hub: Parameters<typeof getService>[0]): RoutineServiceImpl =>
    getService<RoutineServiceImpl>(hub, SERVICE_KEYS.routines);
  const id = (params: Record<string, string>): string => params['routineId'] ?? '';
  return {
    'GET /api/routines': {
      handler: async ({ hub, user, query }) => ({
        routines: await svc(hub).list(user.id, query.botId || undefined),
      }),
    },
    'POST /api/routines': {
      body: CreateSchema as never,
      handler: async ({ hub, user, body }) => ({ routine: await svc(hub).create(user.id, body) }),
    },
    'PATCH /api/routines/:routineId': {
      body: UpdateSchema as never,
      handler: async ({ hub, user, params, body }) => ({
        routine: await svc(hub).update(user.id, id(params), body),
      }),
    },
    'DELETE /api/routines/:routineId': {
      handler: async ({ hub, user, params }) => {
        await svc(hub).remove(user.id, id(params));
        return { ok: true as const };
      },
    },
    'POST /api/routines/:routineId/pause': {
      handler: async ({ hub, user, params }) => ({
        routine: await svc(hub).pause(user.id, id(params)),
      }),
    },
    'POST /api/routines/:routineId/resume': {
      handler: async ({ hub, user, params }) => ({
        routine: await svc(hub).resume(user.id, id(params)),
      }),
    },
    'POST /api/routines/:routineId/test': {
      handler: async ({ hub, user, params }) => ({ run: await svc(hub).test(user.id, id(params)) }),
    },
    'GET /api/routines/:routineId/runs': {
      handler: async ({ hub, user, params }) => ({
        runs: await svc(hub).runs(user.id, id(params)),
      }),
    },
    'GET /api/routines/:routineId/webhook': {
      // Never returns the key: it exists only in the response to a rotation.
      handler: ({ hub, user, params, req }) =>
        svc(hub).webhookInfo(user.id, id(params), publicBaseUrl(hub, req)),
    },
    'POST /api/routines/:routineId/webhook/rotate': {
      handler: ({ hub, user, params, req }) =>
        svc(hub).rotateWebhookKey(user.id, id(params), publicBaseUrl(hub, req)),
    },
  };
}
