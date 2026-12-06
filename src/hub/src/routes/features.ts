import { connectorOAuthPlugin, connectorRoutes } from '../connectors/routes';
import { mailRoutes } from '../mail/routes';
import { pushRoutes } from '../push/routes';
import { routineRoutes } from '../routines/routes';
import { webhookPlugin } from '../routines/webhooks';
import { devInitiativePlugin, suggestionRoutes } from '../suggestions/routes';
import { teachRoutes } from '../teach/routes';
import type { HubPlugin, RouteTable } from './define';

/**
 * Feature routes (routines, webhooks, connectors, mail/drafts, push, suggestions, teach).
 * OWNED BY hub-features (H2). hub-core calls these from `routes/index.ts`; do not rename the exports.
 */
export function featureRouteTables(): RouteTable[] {
  return [
    routineRoutes(),
    suggestionRoutes(),
    teachRoutes(),
    connectorRoutes(),
    mailRoutes(),
    pushRoutes(),
  ];
}

/**
 * Untyped feature routes: `POST /hooks/:routineId` (webhook and event triggers, authenticated by the routine's own key or a
 * signature, never by the user session), the connector OAuth callback, and the dev-only `POST /api/dev/initiative/run`.
 */
export function featurePlugins(): HubPlugin[] {
  return [webhookPlugin, connectorOAuthPlugin, devInitiativePlugin];
}
