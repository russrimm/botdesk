/**
 * Lazy access to hub-core (H1) services and records. Everything here is resolved at CALL time, never at
 * registration time, so service registration order does not matter.
 *
 * hub-core contracts used (see `services/types.ts`): `bots` (BotService), `computers` (ComputerService), `takeovers`
 * (TakeoverService), `runs`, `conversations`, `notifications`, `audit`, `artifacts`, `skills`, `web` (WebPort) and the
 * optional `modelFactory`. Persisted records read directly: collection `bots` (Bot) and `memory` (MemoryEntry).
 */
import {
  BotdeskError,
  newId,
  type Bot,
  type Id,
  type MemoryEntry,
  type ServerEvent,
  type UserSettings,
} from '@botdesk/shared';
import { noopLogger, type RunContext, type WebPort } from '@botdesk/agent';
import type { HubContext } from '../../context';
import {
  SERVICE_KEYS,
  type ArtifactService,
  type AuditService,
  type BotService,
  type ComputerService,
  type ConversationService,
  type NotificationService,
  type RunService,
  type SkillService,
  type TakeoverService,
} from '../../services/types';
import { errorMessage } from './util';

export const BOTS_COLLECTION = 'bots';
export const MEMORY_COLLECTION = 'memory';

export function optionalService<T>(ctx: HubContext, key: string): T | undefined {
  return ctx.services.get(key) as T | undefined;
}

function required<T>(ctx: HubContext, key: string, what: string): T {
  const service = ctx.services.get(key);
  if (!service) throw new BotdeskError('internal', `${what} is not available yet.`, 503);
  return service as T;
}

export const runService = (ctx: HubContext): RunService =>
  required(ctx, SERVICE_KEYS.runs, 'The run service');
export const conversationService = (ctx: HubContext): ConversationService =>
  required(ctx, SERVICE_KEYS.conversations, 'The conversation service');
export const artifactService = (ctx: HubContext): ArtifactService =>
  required(ctx, SERVICE_KEYS.artifacts, 'The artifact service');
export const skillService = (ctx: HubContext): SkillService =>
  required(ctx, SERVICE_KEYS.skills, 'The skill service');
export const computerService = (ctx: HubContext): ComputerService =>
  required(ctx, SERVICE_KEYS.computers, 'The computer service');
export const takeoverService = (ctx: HubContext): TakeoverService =>
  required(ctx, SERVICE_KEYS.takeovers, 'The take-over service');

/** Hub-core's server-side web access (SSRF-protected), when registered. */
export const webService = (ctx: HubContext): WebPort | undefined => {
  const candidate =
    optionalService<WebPort>(ctx, SERVICE_KEYS.web) ?? optionalService<WebPort>(ctx, 'webPort');
  return candidate && typeof candidate.fetchReadable === 'function' ? candidate : undefined;
};

/** Notifications must never break the caller: failures are logged and swallowed. */
export async function notifyUser(
  ctx: HubContext,
  args: Parameters<NotificationService['notify']>[0],
): Promise<void> {
  const service = optionalService<NotificationService>(ctx, SERVICE_KEYS.notifications);
  if (!service) return;
  try {
    await service.notify(args);
  } catch (err) {
    ctx.log.warn({ err: errorMessage(err) }, 'notification failed');
  }
}

/** Audit records carry metadata only and must never break the caller. */
export async function audit(
  ctx: HubContext,
  userId: Id,
  kind: string,
  detail: Record<string, unknown>,
  botId?: Id,
): Promise<void> {
  const service = optionalService<AuditService>(ctx, SERVICE_KEYS.audit);
  if (!service) return;
  try {
    await service.record(userId, kind, detail, botId);
  } catch (err) {
    ctx.log.warn({ err: errorMessage(err) }, 'audit record failed');
  }
}

export const publish = (ctx: HubContext, userId: Id, event: ServerEvent): void =>
  ctx.bus.publish(userId, event);

export async function getBot(ctx: HubContext, userId: Id, botId: Id): Promise<Bot | undefined> {
  const bots = optionalService<BotService>(ctx, SERVICE_KEYS.bots);
  if (bots) return bots.get(userId, botId);
  const bot = await ctx.store.get<Bot>(BOTS_COLLECTION, botId);
  return bot && bot.userId === userId ? bot : undefined;
}

export async function requireBot(ctx: HubContext, userId: Id, botId: Id): Promise<Bot> {
  const bot = await getBot(ctx, userId, botId);
  if (!bot) throw new BotdeskError('not_found', 'Bot not found', 404);
  return bot;
}

export async function primaryBot(ctx: HubContext, userId: Id): Promise<Bot | undefined> {
  const bots = optionalService<BotService>(ctx, SERVICE_KEYS.bots);
  if (bots) return bots.primary(userId);
  const [primary] = await ctx.store.list<Bot>(BOTS_COLLECTION, {
    userId,
    where: { isPrimary: true },
    limit: 1,
  });
  return primary;
}

/** Users that own a primary bot (the population of the initiative job). */
export async function usersWithBots(ctx: HubContext): Promise<Id[]> {
  const primaries = await ctx.store.list<Bot>(BOTS_COLLECTION, {
    where: { isPrimary: true },
    limit: 5000,
  });
  return [...new Set(primaries.map((bot) => bot.userId))];
}

/** Newest first. */
export async function recentWorklog(
  ctx: HubContext,
  userId: Id,
  botId: Id,
  limit = 20,
): Promise<MemoryEntry[]> {
  return ctx.store.list<MemoryEntry>(MEMORY_COLLECTION, {
    userId,
    where: { botId, kind: 'worklog' },
    orderBy: { field: 'createdAt', dir: 'desc' },
    limit,
  });
}

export const userSettings = (ctx: HubContext, userId: Id): Promise<UserSettings> =>
  ctx.users.getSettings(userId);

/** A `RunContext` for hub-initiated work outside a bot run (watch checks, connector calls from a watch). */
export function systemRunContext(
  userId: Id,
  botId: Id,
  signal: AbortSignal = new AbortController().signal,
): RunContext {
  return {
    runId: newId('sys'),
    userId,
    botId,
    conversationId: '',
    trigger: 'system',
    background: true,
    signal,
    logger: noopLogger,
  };
}
