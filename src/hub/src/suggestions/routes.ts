import { BotdeskError } from '@botdesk/shared';
import type { HubPlugin, RouteTable } from '../routes/define';
import { getService } from '../services/types';
import type { InitiativeService } from './initiative';
import { SUGGESTION_SERVICE_KEY, type SuggestionServiceImpl } from './service';

export const INITIATIVE_SERVICE_KEY = 'initiative';

export function suggestionRoutes(): RouteTable {
  const svc = (hub: Parameters<typeof getService>[0]): SuggestionServiceImpl =>
    getService<SuggestionServiceImpl>(hub, SUGGESTION_SERVICE_KEY);
  const id = (params: Record<string, string>): string => params['suggestionId'] ?? '';
  return {
    // Every suggestion in every state, newest first: the PWA shows pending ones as cards and handled ones as history.
    'GET /api/suggestions': {
      handler: async ({ hub, user }) => ({ suggestions: await svc(hub).list(user.id) }),
    },
    'POST /api/suggestions/:suggestionId/accept': {
      handler: async ({ hub, user, params }) => ({
        suggestion: await svc(hub).accept(user.id, id(params)),
      }),
    },
    'POST /api/suggestions/:suggestionId/dismiss': {
      handler: async ({ hub, user, params }) => ({
        suggestion: await svc(hub).dismiss(user.id, id(params)),
      }),
    },
  };
}

/**
 * Dev only (`AUTH_MODE=dev`): run the initiative job once for the signed-in user instead of waiting for the daily run.
 * Not part of the public API contract.
 */
export const devInitiativePlugin: HubPlugin = (app, hub) => {
  if (hub.config.authMode !== 'dev') return;
  app.post('/api/dev/initiative/run', async (req, reply) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
    const result = await getService<InitiativeService>(hub, INITIATIVE_SERVICE_KEY).runForUser(
      req.user.id,
    );
    return reply.send({ created: result.created, notes: result.notes });
  });
};
