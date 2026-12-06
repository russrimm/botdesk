/**
 * Test fixtures for the feature modules: a hub context on in-memory stores plus small in-test fakes of the hub-core
 * services the features call (runs, conversations, notifications, artifacts, skills, audit). Not imported by production code.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  newId,
  nowIso,
  type Bot,
  type Message,
  type ServerEvent,
  type User,
} from '@botdesk/shared';
import { noopLogger, type RunContext } from '@botdesk/agent';
import { pino } from 'pino';
import { DEV_PRINCIPAL } from '../../auth';
import { loadConfig, type HubConfig } from '../../config';
import { createContext, type ContextOverrides, type HubContext } from '../../context';
import {
  registerService,
  SERVICE_KEYS,
  type ArtifactService,
  type AuditService,
  type BotService,
  type ConversationService,
  type NotificationService,
  type RunHandle,
  type RunOutcome,
  type RunRequest,
  type RunService,
  type SkillService,
} from '../../services/types';
import { BOTS_COLLECTION } from './core-services';

export class FakeRunService implements RunService {
  readonly requests: RunRequest[] = [];
  /** Decides the outcome of every started run (default: success). */
  outcome: (request: RunRequest) => RunOutcome | Promise<RunOutcome> = () => ({
    status: 'succeeded',
    summary: 'Done.',
  });
  /** Throw this from `start` (simulates a busy bot or an unavailable runtime). */
  failStart?: Error;
  running = new Set<string>();

  async start(request: RunRequest): Promise<RunHandle> {
    if (this.failStart) throw this.failStart;
    this.requests.push(request);
    const runId = newId('run');
    this.running.add(request.botId);
    const done = Promise.resolve(this.outcome(request)).finally(() =>
      this.running.delete(request.botId),
    );
    return { runId, conversationId: request.conversationId ?? `conv_${request.botId}`, done };
  }

  async stop(): Promise<void> {}

  isRunning(botId: string): boolean {
    return this.running.has(botId);
  }
}

export class FakeNotifications implements NotificationService {
  readonly sent: Parameters<NotificationService['notify']>[0][] = [];

  async notify(args: Parameters<NotificationService['notify']>[0]) {
    this.sent.push(args);
    return { id: newId('ntf'), read: false, createdAt: nowIso(), ...args };
  }
}

export class FakeArtifacts implements ArtifactService {
  readonly files = new Map<
    string,
    { userId: string; bytes: Uint8Array; mime: string; name?: string }
  >();

  async save(userId: string, bytes: Uint8Array, mime: string, name?: string) {
    const id = newId('art');
    this.files.set(id, { userId, bytes, mime, ...(name ? { name } : {}) });
    return { id, url: `/files/${id}` };
  }

  async read(userId: string, id: string) {
    const file = this.files.get(id);
    return file && file.userId === userId ? file : undefined;
  }
}

export class FakeConversations implements ConversationService {
  readonly messages: Message[] = [];

  async botConversationId(_userId: string, botId: string): Promise<string> {
    return `conv_${botId}`;
  }

  async appendMessage(args: Parameters<ConversationService['appendMessage']>[0]): Promise<Message> {
    const message: Message = {
      id: newId('msg'),
      conversationId: args.conversationId,
      authorKind: args.authorKind,
      authorId: args.authorId,
      parts: args.parts,
      origin: args.origin,
      ...(args.replyToId ? { replyToId: args.replyToId } : {}),
      reactions: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.messages.push(message);
    return message;
  }

  async updateMessage(
    _userId: string,
    messageId: string,
    parts: Message['parts'],
  ): Promise<Message> {
    const message = this.messages.find((m) => m.id === messageId);
    if (!message) throw new Error('no such message');
    message.parts = parts;
    return message;
  }
}

export class FakeSkills implements SkillService {
  readonly items: Awaited<ReturnType<SkillService['save']>>[] = [];

  async list(userId: string) {
    return this.items.filter((s) => s.userId === userId);
  }

  async get(userId: string, skillId: string) {
    return this.items.find((s) => s.userId === userId && s.id === skillId);
  }

  async save(userId: string, input: Parameters<SkillService['save']>[1]) {
    const skill = {
      id: newId('skl'),
      userId,
      name: input.name,
      description: input.description,
      instructions: input.instructions,
      source: input.source,
      draft: input.draft ?? false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.items.push(skill);
    return skill;
  }
}

export class FakeAudit implements AuditService {
  readonly records: {
    userId: string;
    kind: string;
    detail: Record<string, unknown>;
    botId?: string;
  }[] = [];

  async record(
    userId: string,
    kind: string,
    detail: Record<string, unknown>,
    botId?: string,
  ): Promise<void> {
    this.records.push({ userId, kind, detail, ...(botId ? { botId } : {}) });
  }
}

/** `BotService` over the `bots` collection, with a `remove` that fires `onDeleted` listeners like hub-core does. */
export class FakeBots implements BotService {
  readonly #listeners = new Set<(bot: Bot) => void | Promise<void>>();

  constructor(private readonly ctx: HubContext) {}

  async get(userId: string, botId: string): Promise<Bot | undefined> {
    const bot = await this.ctx.store.get<Bot>(BOTS_COLLECTION, botId);
    return bot && bot.userId === userId ? bot : undefined;
  }

  async require(userId: string, botId: string): Promise<Bot> {
    const bot = await this.get(userId, botId);
    if (!bot) throw new Error('Bot not found');
    return bot;
  }

  list(userId: string): Promise<Bot[]> {
    return this.ctx.store.list<Bot>(BOTS_COLLECTION, { userId });
  }

  async primary(userId: string): Promise<Bot | undefined> {
    return (await this.list(userId)).find((b) => b.isPrimary);
  }

  onDeleted(listener: (bot: Bot) => void | Promise<void>): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async remove(bot: Bot): Promise<void> {
    await this.ctx.store.delete(BOTS_COLLECTION, bot.id);
    for (const listener of this.#listeners) await listener(bot);
  }
}

export interface FeatureTestEnv {
  ctx: HubContext;
  user: User;
  /** The user's primary bot. */
  bot: Bot;
  home: string;
  runs: FakeRunService;
  notifications: FakeNotifications;
  artifacts: FakeArtifacts;
  conversations: FakeConversations;
  skills: FakeSkills;
  audit: FakeAudit;
  bots: FakeBots;
  /** Every bus event published for `user`. */
  events: ServerEvent[];
  addBot(name: string, patch?: Partial<Bot>): Promise<Bot>;
  /** A second user (own bot) for isolation tests. */
  otherUser(alias: string): Promise<{ user: User; bot: Bot }>;
  close(): Promise<void>;
}

/** A hub logger that records every line, so tests can assert that secrets never reach the logs. */
export function captureLogger(): { log: NonNullable<ContextOverrides['log']>; lines: string[] } {
  const lines: string[] = [];
  const log = pino({ level: 'trace' }, { write: (chunk: string) => void lines.push(chunk) });
  return { log, lines };
}

/** A foreground `RunContext` for the user's primary bot (override fields for background runs). */
export function runContext(
  env: Pick<FeatureTestEnv, 'user' | 'bot'>,
  overrides: Partial<RunContext> = {},
): RunContext {
  return {
    runId: newId('run'),
    userId: env.user.id,
    botId: env.bot.id,
    conversationId: `conv_${env.bot.id}`,
    trigger: 'user',
    background: false,
    signal: new AbortController().signal,
    logger: noopLogger,
    ...overrides,
  };
}

export async function makeFeatureEnv(
  config: Partial<HubConfig> = {},
  overrides: ContextOverrides = {},
): Promise<FeatureTestEnv> {
  const home = mkdtempSync(join(tmpdir(), 'botdesk-features-'));
  const ctx = await createContext(loadConfig({}, { testMode: true, home, ...config }), overrides);
  const user = await ctx.users.ensureUser(DEV_PRINCIPAL);
  await ctx.users.updateSettings(user.id, { timezone: 'America/Chicago' });

  const runs = new FakeRunService();
  const notifications = new FakeNotifications();
  const artifacts = new FakeArtifacts();
  const conversations = new FakeConversations();
  const skills = new FakeSkills();
  const audit = new FakeAudit();
  const bots = new FakeBots(ctx);
  registerService(ctx, SERVICE_KEYS.runs, runs);
  registerService(ctx, SERVICE_KEYS.notifications, notifications);
  registerService(ctx, SERVICE_KEYS.artifacts, artifacts);
  registerService(ctx, SERVICE_KEYS.conversations, conversations);
  registerService(ctx, SERVICE_KEYS.skills, skills);
  registerService(ctx, SERVICE_KEYS.audit, audit);
  registerService(ctx, SERVICE_KEYS.bots, bots);

  const events: ServerEvent[] = [];
  ctx.bus.subscribe(user.id, (event) => events.push(event));

  const addBot = async (
    name: string,
    patch: Partial<Bot> = {},
    owner: User = user,
  ): Promise<Bot> => {
    const now = nowIso();
    return ctx.store.put<Bot>(BOTS_COLLECTION, {
      id: newId('bot'),
      userId: owner.id,
      name,
      avatar: { shape: 'circle', color: '#4f46e5' },
      isPrimary: false,
      pinned: false,
      hidden: false,
      notifications: true,
      draftsFirst: true,
      enabledSkillIds: [],
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      ...patch,
    });
  };
  const bot = await addBot('Ada', { isPrimary: true });

  return {
    ctx,
    user,
    bot,
    home,
    runs,
    notifications,
    artifacts,
    conversations,
    skills,
    audit,
    bots,
    events,
    addBot: (name, patch) => addBot(name, patch),
    async otherUser(alias) {
      const other = await ctx.users.ensureUser({
        externalId: `dev-${alias}`,
        name: `Dev ${alias}`,
      });
      return { user: other, bot: await addBot(`${alias}-bot`, { isPrimary: true }, other) };
    },
    async close() {
      await ctx.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
