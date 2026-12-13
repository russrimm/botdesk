import { connectorOAuthPlugin, connectorRoutes } from '../connectors/routes';
import { mailRoutes } from '../mail/routes';
import { pushRoutes } from '../push/routes';
import { routineRoutes } from '../routines/routes';
import { webhookPlugin } from '../routines/webhooks';
import { skillImportRoutes } from '../skill-import/routes';
import { devInitiativePlugin, suggestionRoutes } from '../suggestions/routes';
import { teachRoutes } from '../teach/routes';
import { phoneRoutes, telephonyPlugin } from '../telephony/routes';
import type { HubPlugin, RouteTable } from './define';

/**
 * Feature routes (routines, webhooks, connectors, mail/drafts, push, suggestions, teach, skill import, phone calls).
 * OWNED BY hub-features (H2). hub-core calls these from `routes/index.ts`; do not rename the exports.
 */
export function featureRouteTables(): RouteTable[] {
  return [
    routineRoutes(),
    suggestionRoutes(),
    teachRoutes(),
    connectorRoutes(),
    skillImportRoutes(),
    mailRoutes(),
    pushRoutes(),
    phoneRoutes(),
  ];
}

/**
 * Untyped feature routes: `POST /hooks/:routineId` (webhook and event triggers, authenticated by the routine's own key or a
 * signature, never by the user session), the connector OAuth callback, the dev-only `POST /api/dev/initiative/run`, and
 * the carrier's phone-call hooks under `/hooks/telephony/` (signature only, see `telephony/routes.ts`).
 */
export function featurePlugins(): HubPlugin[] {
  return [webhookPlugin, connectorOAuthPlugin, devInitiativePlugin, telephonyPlugin];
}
