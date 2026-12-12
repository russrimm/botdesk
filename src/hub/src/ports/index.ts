import { BotdeskError, type Id } from '@botdesk/shared';
import type {
  AgentPorts,
  ArtifactsPort,
  ComputerPort,
  ConnectorsPort,
  MailPort,
  MemoryPort,
  PhonePort,
  RoutinesPort,
  RulesPort,
  SettingsPort,
  SkillsPort,
} from '@botdesk/agent';
import type { HubContext } from '../context';
import { core } from '../services/registry';
import { PORT_KEYS } from '../services/types';

const IMAGE_EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg' };

/**
 * Every method of a port takes the `RunContext` first. Binding a port set to a user makes each call verify that the
 * context belongs to that user, so a port object handed to one user's run can never act for another user.
 */
export function bindToUser<T extends object>(port: T, userId: Id): T {
  return new Proxy(port, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        const ctx = args[0] as { userId?: unknown } | undefined;
        if (ctx?.userId !== userId) {
          throw new BotdeskError('forbidden', 'These ports belong to a different user.', 403);
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/**
 * Assembles the agent's `AgentPorts` for one user out of the hub services. `mail`, `routines` and `connectors` come from
 * services hub-features registers under `PORT_KEYS` and are included only when present (their tools stay hidden
 * otherwise). Each port is bound to `userId`.
 */
export function buildAgentPorts(hub: HubContext, userId: Id): AgentPorts {
  const s = core(hub);

  const computer: ComputerPort = {
    describe: (ctx) => s.computers.describe(ctx.userId),
    acquireScreen: (ctx, options) => s.computers.acquireScreen(ctx, options),
  };
  const rules: RulesPort = { list: (ctx) => s.rules.list(ctx.userId) };
  const settings: SettingsPort = { get: (ctx) => hub.users.getSettings(ctx.userId) };
  const memory: MemoryPort = {
    list: (ctx) => s.memory.list(ctx.userId, ctx.botId),
    add: (ctx, entry) => s.memory.add(ctx.userId, { ...entry, ...(entry.scope === 'bot' ? { botId: ctx.botId } : {}), source: 'bot' }),
    remove: (ctx, entryId) => s.memory.remove(ctx.userId, entryId, ctx.botId),
  };
  const skills: SkillsPort = {
    list: (ctx) => s.skills.list(ctx.userId),
    save: (ctx, input) =>
      s.skills.save(ctx.userId, {
        name: input.name,
        description: input.description,
        instructions: input.instructions,
        source: 'bot',
        draft: input.draft,
        botId: ctx.botId,
      }),
  };
  const artifacts: ArtifactsPort = {
    async saveImage(ctx, image) {
      const ext = IMAGE_EXTENSIONS[image.mime] ?? 'img';
      const saved = await s.artifacts.save(ctx.userId, image.data, image.mime, `${image.purpose}-${image.screenId ?? 'screen'}.${ext}`);
      return { url: saved.url };
    },
  };

  const optional = <T>(key: string): T | undefined => hub.services.get(key) as T | undefined;
  const mail = optional<MailPort>(PORT_KEYS.mail);
  const routines = optional<RoutinesPort>(PORT_KEYS.routines);
  const connectors = optional<ConnectorsPort>(PORT_KEYS.connectors);
  // Offered only while the hub can really place calls; the tool also needs the user's own setting.
  const phoneCandidate = optional<PhonePort & { available?: () => boolean }>(PORT_KEYS.phone);
  const phone = phoneCandidate && phoneCandidate.available?.() !== false ? phoneCandidate : undefined;

  const ports: AgentPorts = {
    computer: bindToUser(computer, userId),
    vault: bindToUser(s.vault, userId),
    secureForm: bindToUser(s.secureForms, userId),
    takeover: bindToUser(s.takeovers, userId),
    approval: bindToUser(s.approvals, userId),
    rules: bindToUser(rules, userId),
    settings: bindToUser(settings, userId),
    memory: bindToUser(memory, userId),
    skills: bindToUser(skills, userId),
    messaging: bindToUser(s.messaging, userId),
    artifacts: bindToUser(artifacts, userId),
    web: bindToUser(s.web, userId),
    ...(mail ? { mail: bindToUser(mail, userId) } : {}),
    ...(routines ? { routines: bindToUser(routines, userId) } : {}),
    ...(connectors ? { connectors: bindToUser(connectors, userId) } : {}),
    ...(phone ? { phone: bindToUser(phone as PhonePort, userId) } : {}),
  };
  return ports;
}
