import type { HubContext } from './context';
import { ApprovalsServiceImpl } from './services/approvals';
import { ArtifactsServiceImpl } from './services/artifacts';
import { AuditServiceImpl } from './services/audit';
import { BotsServiceImpl } from './services/bots';
import { ComputerManager } from './services/computers/manager';
import { ConversationsServiceImpl } from './services/conversations';
import { GroupsServiceImpl } from './services/groups';
import { MemoryServiceImpl } from './services/memory';
import { MessagingServiceImpl } from './services/messaging';
import { NotificationsServiceImpl } from './services/notifications';
import { RulesServiceImpl } from './services/rules';
import { ModelProvider } from './services/runs/model';
import { RunServiceImpl } from './services/runs/service';
import { SecureFormsServiceImpl } from './services/secure-forms';
import { SkillsServiceImpl } from './services/skills';
import { TakeoversServiceImpl } from './services/takeovers';
import { SERVICE_KEYS, registerService } from './services/types';
import { VaultServiceImpl } from './services/vault/service';
import { WebServiceImpl } from './services/web/service';

/** Hub-features (H2) looks this up to reuse the shared Foundry client for cheap one-shot calls (absent in scripted mode). */
export const MODEL_FACTORY_KEY = 'modelFactory';

/**
 * Registers the core services (conversations, runs, computers, vault, approvals, ...) on `ctx.services`, in dependency
 * order, wires the hooks between them, and registers one shutdown hook. Runs before `registerFeatureServices`.
 * OWNED BY hub-core (H1).
 */
export async function registerCoreServices(ctx: HubContext): Promise<void> {
  const audit = new AuditServiceImpl(ctx.store);
  const notifications = new NotificationsServiceImpl(ctx);
  const artifacts = new ArtifactsServiceImpl(ctx.store, ctx.config);
  const conversations = new ConversationsServiceImpl(ctx);
  const bots = new BotsServiceImpl(ctx, conversations);
  const groups = new GroupsServiceImpl(ctx, conversations);
  const memory = new MemoryServiceImpl(ctx);
  const skills = new SkillsServiceImpl(ctx, bots);
  const rules = new RulesServiceImpl(ctx);
  const computers = new ComputerManager(ctx, bots);
  const vault = new VaultServiceImpl(ctx);
  const secureForms = new SecureFormsServiceImpl(ctx, { vault, bots, notifications });
  const takeovers = new TakeoversServiceImpl(ctx, { computers, bots, notifications });
  const approvals = new ApprovalsServiceImpl(ctx, { rules, bots, notifications });
  const web = new WebServiceImpl(ctx);
  const models = new ModelProvider(ctx);
  const runs = new RunServiceImpl(ctx, { bots, conversations, notifications, computers, models });
  const messaging = new MessagingServiceImpl({ bots, groups, conversations, notifications, runs: () => runs });

  registerService(ctx, SERVICE_KEYS.audit, audit);
  registerService(ctx, SERVICE_KEYS.notifications, notifications);
  registerService(ctx, SERVICE_KEYS.artifacts, artifacts);
  registerService(ctx, SERVICE_KEYS.conversations, conversations);
  registerService(ctx, SERVICE_KEYS.bots, bots);
  registerService(ctx, SERVICE_KEYS.groups, groups);
  registerService(ctx, SERVICE_KEYS.memory, memory);
  registerService(ctx, SERVICE_KEYS.skills, skills);
  registerService(ctx, SERVICE_KEYS.rules, rules);
  registerService(ctx, SERVICE_KEYS.computers, computers);
  registerService(ctx, SERVICE_KEYS.vault, vault);
  registerService(ctx, SERVICE_KEYS.secureForms, secureForms);
  registerService(ctx, SERVICE_KEYS.takeovers, takeovers);
  registerService(ctx, SERVICE_KEYS.approvals, approvals);
  registerService(ctx, SERVICE_KEYS.web, web);
  registerService(ctx, SERVICE_KEYS.models, models);
  registerService(ctx, SERVICE_KEYS.runs, runs);
  registerService(ctx, SERVICE_KEYS.messaging, messaging);

  // -- hooks between services ------------------------------------------------------------------------------------
  // A deleted bot: stop its run and close its screen first, then drop what hangs off it.
  bots.onDeleting(async (bot) => {
    await runs.stop(bot.userId, bot.id);
    await computers.closeBotScreens(bot.userId, bot.id);
  });
  bots.onDeleted(async (bot) => {
    await memory.removeForBot(bot.userId, bot.id);
    await groups.removeBot(bot.userId, bot.id);
    await approvals.removeForBot(bot.userId, bot.id);
  });
  // A finished run leaves nothing waiting: its approval cards expire and its secure-form values are dropped.
  runs.onRunFinished(async ({ runId }) => {
    await approvals.expireRun(runId);
    await secureForms.purgeRun(runId);
  });
  // Stopping, recovering, resetting or re-hosting the computer interrupts the bots that were using it.
  computers.onInterrupt(async (userId, botIds) => {
    for (const botId of botIds) await runs.stop(userId, botId);
  });

  // Nobody is waiting for the cards of a previous process: close them.
  await Promise.all([approvals.expireOrphans(), takeovers.expireOrphans(), secureForms.expireOrphans()]);
  computers.start();

  const foundry = models.foundryClient();
  if (foundry) registerService(ctx, MODEL_FACTORY_KEY, () => foundry);

  if (ctx.config.authMode === 'entra' && ctx.config.computer.allowPrivateHosts.length > 0) {
    ctx.log.warn(
      { hosts: ctx.config.computer.allowPrivateHosts },
      'COMPUTER_ALLOW_PRIVATE_HOSTS weakens SSRF protection; use it for local demos only',
    );
  }

  ctx.onClose.push(async () => {
    await runs.close();
    approvals.close();
    takeovers.close();
    secureForms.close();
    await computers.close();
  });
}
