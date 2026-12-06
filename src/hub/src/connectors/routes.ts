import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BotdeskError } from '@botdesk/shared';
import type { HubContext } from '../context';
import type { HubPlugin, RouteTable } from '../routes/define';
import { getService, SERVICE_KEYS } from '../services/types';
import { publicBaseUrl } from '../ports/features/http';
import type { ConnectorServiceImpl } from './service';

const InstallSchema = z.object({ catalogId: z.string().min(1).max(100) });
const AccountSchema = z.object({ label: z.string().max(200) });
const CustomSchema = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(['mcp-remote', 'mcp-command']),
  url: z.string().max(2048).optional(),
  headers: z.record(z.string().max(100), z.string().max(4096)).optional(),
  oauth: z
    .object({
      clientId: z.string().max(500).optional(),
      clientSecret: z.string().max(2000).optional(),
    })
    .optional(),
  command: z
    .object({ command: z.string().max(500), args: z.array(z.string().max(1000)).max(50) })
    .optional(),
});

export const OAUTH_CALLBACK_PATH = '/api/connectors/oauth/callback';

/** The hub's callback URL as the browser reaches it (behind a proxy: `PUBLIC_BASE_URL` or the forwarded host). */
export function callbackUrl(hub: HubContext, req: FastifyRequest): string {
  return `${publicBaseUrl(hub, req)}${OAUTH_CALLBACK_PATH}`;
}

export function connectorRoutes(): RouteTable {
  const svc = (hub: HubContext): ConnectorServiceImpl =>
    getService<ConnectorServiceImpl>(hub, SERVICE_KEYS.connectors);
  return {
    'GET /api/connectors/catalog': { handler: ({ hub }) => ({ entries: svc(hub).catalog() }) },
    'GET /api/connectors': {
      handler: async ({ hub, user }) => ({ connectors: await svc(hub).list(user.id) }),
    },
    'POST /api/connectors/install': {
      body: InstallSchema as never,
      handler: async ({ hub, user, body }) => ({
        connector: await svc(hub).installCatalog(user.id, body.catalogId),
      }),
    },
    'POST /api/connectors': {
      body: CustomSchema as never,
      handler: async ({ hub, user, body }) => ({
        connector: await svc(hub).createCustom(user.id, body),
      }),
    },
    'DELETE /api/connectors/:connectorId': {
      handler: async ({ hub, user, params }) => {
        await svc(hub).remove(user.id, params['connectorId'] ?? '');
        return { ok: true as const };
      },
    },
    'POST /api/connectors/:connectorId/auth/start': {
      handler: async ({ hub, user, params, query, req }) => {
        const accountId = (query as { accountId?: string } | undefined)?.accountId;
        return svc(hub).startAuth(user.id, params['connectorId'] ?? '', {
          redirectUri: callbackUrl(hub, req),
          ...(accountId ? { accountId } : {}),
        });
      },
    },
    'POST /api/connectors/:connectorId/accounts': {
      body: AccountSchema as never,
      handler: async ({ hub, user, params, body }) => ({
        connector: await svc(hub).addAccount(user.id, params['connectorId'] ?? '', body.label),
      }),
    },
    'POST /api/connectors/:connectorId/refresh': {
      handler: async ({ hub, user, params }) => ({
        connector: await svc(hub).refresh(user.id, params['connectorId'] ?? ''),
      }),
    },
  };
}

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );

function page(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#1f2937}h1{font-size:1.25rem}a{color:#4f46e5}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/">Back to BotDesk</a></p></body></html>`;
}

/**
 * Browser redirect target of the OAuth flow. It shows a static page (no script, no secrets); the PWA learns the result from
 * the `connector.updated` event. The `state` is validated before anything else, and the signed-in user must be the one that
 * started the flow.
 */
export const connectorOAuthPlugin: HubPlugin = (app, hub) => {
  app.get(OAUTH_CALLBACK_PATH, async (req, reply) => {
    void reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
      .type('text/html; charset=utf-8');
    const query = req.query as { code?: string; state?: string; error?: string };
    if (!req.user)
      return reply
        .code(401)
        .send(page('Sign in required', 'Sign in to BotDesk, then start connecting again.'));
    try {
      const connector = await getService<ConnectorServiceImpl>(
        hub,
        SERVICE_KEYS.connectors,
      ).completeAuth({
        state: typeof query.state === 'string' ? query.state : '',
        ...(typeof query.code === 'string' ? { code: query.code } : {}),
        ...(typeof query.error === 'string' ? { error: query.error } : {}),
        userId: req.user.id,
      });
      return reply.send(
        page(
          'Connected',
          `${connector.name} is connected. You can close this tab and return to BotDesk.`,
        ),
      );
    } catch (err) {
      const status = err instanceof BotdeskError ? err.status : 500;
      const message =
        err instanceof BotdeskError ? err.message : 'Sign-in failed. Try again from BotDesk.';
      return reply.code(status).send(page('Sign-in failed', message));
    }
  });
};
