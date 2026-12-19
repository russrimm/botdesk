import type { RouteTable, HubPlugin } from './define';
import { approvalRoutes } from './approvals';
import { botRoutes } from './bots';
import { computerRoutes } from './computer';
import { coreRoutes } from './core';
import { conversationRoutes } from './conversations';
import { devPlugin } from './dev';
import { featurePlugins, featureRouteTables } from './features';
import { filesPlugin } from './files';
import { interactionRoutes } from './interactions';
import { miscRoutes } from './misc';
import { screenSocketPlugin } from './screen-socket';
import { vaultRoutes } from './vault';
import { speechPlugin } from './speech';
import { liveChatPlugin } from './liveChat';

export type { HubPlugin } from './define';

/**
 * Every route module contributes a `RouteTable`. hub-core (H1) owns the tables below;
 * feature routes come from `routes/features.ts` (owned by hub-features, H2).
 * Goal: every key of `ApiEndpoints` (src/shared/src/api.ts) is implemented by exactly one table.
 */
export function allRouteTables(): RouteTable[] {
  return [
    coreRoutes(),
    botRoutes(),
    conversationRoutes(),
    approvalRoutes(),
    interactionRoutes(),
    computerRoutes(),
    vaultRoutes(),
    miscRoutes(),
    ...featureRouteTables(),
  ];
}

/** Non-`ApiEndpoints` routes (`/ws/screens/:id`, `/hooks/:id`, `/files/:id`, OAuth callback, dev model script). */
export function allPlugins(): HubPlugin[] {
  return [filesPlugin, screenSocketPlugin, devPlugin, speechPlugin, liveChatPlugin, ...featurePlugins()];
}
