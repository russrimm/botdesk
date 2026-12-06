import { z } from 'zod';
import { BotdeskError, type Takeover } from '@botdesk/shared';
import { core } from '../services/registry';
import { isTakeoverStatus } from '../services/takeovers';
import type { RouteTable } from './define';

const SubmitSchema = z.object({
  // Field name -> value. Values are never echoed: validation failures report field names only.
  values: z.record(z.string().min(1).max(60), z.string().max(8192)),
  saveToVault: z.boolean().optional(),
});

/** Secure forms, bot-requested take-overs and proactive take-control. */
export function interactionRoutes(): RouteTable {
  return {
    'GET /api/secure-forms/:formId': {
      handler: async ({ hub, user, params }) => ({ form: await core(hub).secureForms.get(user.id, params['formId'] as string) }),
    },
    'POST /api/secure-forms/:formId/submit': {
      body: SubmitSchema,
      handler: async ({ hub, user, params, body }) => ({
        form: await core(hub).secureForms.submit(user.id, params['formId'] as string, body),
      }),
    },
    'POST /api/secure-forms/:formId/cancel': {
      handler: async ({ hub, user, params }) => ({ form: await core(hub).secureForms.cancel(user.id, params['formId'] as string) }),
    },

    'GET /api/takeovers': {
      handler: async ({ hub, user, query }) => {
        const raw = query.status;
        let status: Takeover['status'] | undefined;
        if (raw !== undefined) {
          if (!isTakeoverStatus(raw)) {
            throw new BotdeskError('bad_request', '"status" must be requested, active, done, cancelled or expired', 400);
          }
          status = raw;
        }
        return { takeovers: await core(hub).takeovers.list(user.id, status) };
      },
    },
    'POST /api/takeovers/:takeoverId/accept': {
      handler: async ({ hub, user, params }) => ({ takeover: await core(hub).takeovers.accept(user.id, params['takeoverId'] as string) }),
    },
    'POST /api/takeovers/:takeoverId/done': {
      body: z.object({ note: z.string().max(2000).optional() }),
      handler: async ({ hub, user, params, body }) => ({
        takeover: await core(hub).takeovers.done(user.id, params['takeoverId'] as string, body.note),
      }),
    },
    'POST /api/takeovers/:takeoverId/cancel': {
      handler: async ({ hub, user, params }) => ({ takeover: await core(hub).takeovers.cancel(user.id, params['takeoverId'] as string) }),
    },
    'POST /api/screens/:screenId/take-control': {
      handler: async ({ hub, user, params }) => ({ screen: await core(hub).takeovers.takeControl(user.id, params['screenId'] as string) }),
    },
    'POST /api/screens/:screenId/release-control': {
      handler: async ({ hub, user, params }) => ({ screen: await core(hub).takeovers.releaseControl(user.id, params['screenId'] as string) }),
    },
  };
}
