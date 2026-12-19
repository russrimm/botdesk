/**
 * Hub-internal service contracts. The agent talks to the hub through *ports* (defined in @botdesk/agent);
 * ports are thin adapters over these services. Feature modules look services up with `getService`.
 *
 * Ownership (who implements): H1 = hub-core, H2 = hub-features.
 */
import type {
  AppNotification,
  Bot,
  Computer,
  Draft,
  HumanInputEvent,
  Id,
  MailAddress,
  MailMessage,
  MessageOrigin,
  MessagePart,
  Message,
  Routine,
  RoutineInput,
  ScreenController,
  ScreenKind,
  ScreenState,
  Skill,
} from '@botdesk/shared';
import type { HubContext } from '../context';

export const SERVICE_KEYS = {
  conversations: 'conversations',
  runs: 'runs',
  notifications: 'notifications',
  audit: 'audit',
  artifacts: 'artifacts',
  computers: 'computers',
  vault: 'vault',
  memory: 'memory',
  skills: 'skills',
  approvals: 'approvals',
  takeovers: 'takeovers',
  secureForms: 'secureForms',
  mail: 'mail',
  routines: 'routines',
  connectors: 'connectors',
  push: 'push',
  inputTap: 'inputTap',
  // Added by hub-core (H1), additive.
  bots: 'bots',
  groups: 'groups',
  rules: 'rules',
  messaging: 'messaging',
  web: 'web',
  models: 'models',
  /** Outbound phone calls (`telephony/service.ts`). */
  phone: 'phone',
} as const;

/**
 * Agent ports that hub-features (H2) provides. `buildAgentPorts` includes each one only when its service is registered
 * under the key. The objects implement `MailPort` / `RoutinesPort` / `ConnectorsPort` / `PhonePort` from `@botdesk/agent`.
 */
export const PORT_KEYS = {
  mail: 'port:mail',
  routines: 'port:routines',
  connectors: 'port:connectors',
  phone: 'port:phone',
} as const;

export function getService<T>(ctx: HubContext, key: string): T {
  const service = ctx.services.get(key);
  if (!service) throw new Error(`Service not registered: ${key}`);
  return service as T;
}

export function registerService(ctx: HubContext, key: string, service: unknown): void {
  ctx.services.set(key, service);
}

// --- H1 ---------------------------------------------------------------------

/** Conversations and messages; every write publishes `message.created|updated` on the bus. */
export interface ConversationService {
  /** The 1:1 conversation of a bot (created on first use). */
  botConversationId(userId: Id, botId: Id): Promise<Id>;
  appendMessage(args: {
    userId: Id;
    conversationId: Id;
    authorKind: 'user' | 'bot' | 'system';
    authorId: Id;
    parts: MessagePart[];
    origin: MessageOrigin;
    replyToId?: Id;
  }): Promise<Message>;
  /**
   * Replace the parts of a message (streaming tool activity, task progress). With `options.authorId`, the message must have
   * been written by that author (a run may only update its own message).
   */
  updateMessage(userId: Id, messageId: Id, parts: MessagePart[], options?: { authorId?: Id }): Promise<Message>;
}

export interface RunRequest {
  chatMode?: 'fast' | 'agent';
  userId: Id;
  botId: Id;
  /** The text handed to the bot (user message, routine instruction, incoming-mail summary...). */
  input: string;
  origin: MessageOrigin;
  /** Background work: drafts instead of sends; approval cards expire after 30 minutes. */
  background: boolean;
  /** Post replies into this conversation (default: the bot's 1:1 conversation). */
  conversationId?: Id;
  routineId?: Id;
  skillIds?: Id[];
  /** Free-form, non-secret context shown to the bot as untrusted data. */
  untrustedContext?: { source: string; text: string }[];
  /** Files attached to the triggering message (URLs are `/files/<id>`). */
  attachments?: { name: string; mime: string; url: string; size: number }[];
  /** The message that triggered the run: the history handed to the bot stops before it. */
  triggerMessageId?: Id;
  /** Bot-to-bot hops so far (loop protection, max 4). Omit for runs started by a human, a routine or a webhook. */
  depth?: number;
  /**
   * What to do when the bot already has a run: `redirect` aborts it and runs this one next (default for origin `user`),
   * `queue` waits for it (default for everything else).
   */
  onBusy?: 'redirect' | 'queue';
}

export interface RunOutcome {
  status: 'succeeded' | 'failed' | 'needs_approval' | 'cancelled';
  summary?: string;
  error?: string;
}

export interface RunHandle {
  runId: Id;
  conversationId: Id;
  done: Promise<RunOutcome>;
}

/** Starts and supervises bot runs (the only entry point to `BotRuntime`). */
export interface RunService {
  start(request: RunRequest): Promise<RunHandle>;
  /** "Stop now": abort the bot's current run. */
  stop(userId: Id, botId: Id): Promise<void>;
  isRunning(botId: Id): boolean;
}

export interface NotificationService {
  /** Stores, publishes `notification.created`, and sends Web Push when enabled for the bot/user. */
  notify(args: {
    userId: Id;
    botId?: Id;
    kind: AppNotification['kind'];
    title: string;
    body: string;
  }): Promise<AppNotification>;
}

export interface AuditService {
  /** Metadata only: never secrets, vault values, or page contents. */
  record(userId: Id, kind: string, detail: Record<string, unknown>, botId?: Id): Promise<void>;
}

export interface ArtifactService {
  save(userId: Id, bytes: Uint8Array, mime: string, name?: string): Promise<{ id: string; url: string }>;
  read(userId: Id, id: string): Promise<{ bytes: Uint8Array; mime: string; name?: string } | undefined>;
}

export interface SkillService {
  list(userId: Id): Promise<Skill[]>;
  get(userId: Id, skillId: Id): Promise<Skill | undefined>;
  /**
   * `botId` (optional): the bot that authored the skill. A non-draft skill is enabled for that bot right away; a draft is
   * enabled for it when the user publishes it.
   */
  save(
    userId: Id,
    input: { name: string; description: string; instructions: string; source: Skill['source']; draft?: boolean; botId?: Id },
  ): Promise<Skill>;
}

// --- H1 additions (read by H2) ------------------------------------------------

/** Bots live in the `bots` collection (`Bot` documents). `status` is overlaid from live runs on read. */
export interface BotService {
  get(userId: Id, botId: Id): Promise<Bot | undefined>;
  /** Throws `not_found` (404) when the bot does not exist or belongs to someone else. */
  require(userId: Id, botId: Id): Promise<Bot>;
  list(userId: Id): Promise<Bot[]>;
  primary(userId: Id): Promise<Bot | undefined>;
  /** Called after a bot (and its conversation, memory and screen) was deleted. Returns an unsubscribe function. */
  onDeleted(listener: (bot: Bot) => void | Promise<void>): () => void;
}

/** The user's computer as seen by other services. REST and the agent go through the same manager. */
export interface ComputerService {
  /** Open (or reuse) the bot's own screen WITHOUT leasing it: teach-by-demonstration, proactive take-control. Starts the computer. */
  ensureScreen(userId: Id, botId: Id, options?: { kind?: ScreenKind; url?: string }): Promise<ScreenState>;
  getScreen(userId: Id, screenId: Id): Promise<ScreenState | undefined>;
  controllerOf(userId: Id, screenId: Id): ScreenController | undefined;
  /**
   * The live backend object. Hub-internal trusted code only (it can change the controller and network policy);
   * never hand it to the agent (leases carry a restricted view).
   */
  rawComputer(userId: Id): Computer | undefined;
}

/** Human control of a screen (proactive take-control / release, bot-requested take-overs live behind REST). */
export interface TakeoverService {
  /** Sets the controller to `human` (the agent pauses on that screen). Accepts a pending take-over request for the screen. */
  takeControl(userId: Id, screenId: Id): Promise<ScreenState>;
  /** Hands the screen back (`agent` while a run holds it, else `idle`). Completes an active take-over without a note. */
  releaseControl(userId: Id, screenId: Id): Promise<ScreenState>;
}

// --- H2 ---------------------------------------------------------------------

export interface MailService {
  getAddress(userId: Id): Promise<MailAddress | null>;
  claimAddress(userId: Id, name: string): Promise<MailAddress>;
  search(userId: Id, query: string, limit?: number): Promise<MailMessage[]>;
  read(userId: Id, messageId: Id): Promise<MailMessage | undefined>;
  createDraft(args: {
    userId: Id;
    botId: Id;
    kind: Draft['kind'];
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    origin: Draft['origin'];
  }): Promise<Draft>;
  sendDraft(userId: Id, draftId: Id): Promise<Draft>;
  discardDraft(userId: Id, draftId: Id): Promise<Draft>;
}

export interface RoutineService {
  list(userId: Id, botId?: Id): Promise<Routine[]>;
  create(userId: Id, input: RoutineInput): Promise<Routine>;
  update(userId: Id, routineId: Id, patch: Partial<RoutineInput> & { paused?: boolean }): Promise<Routine>;
  /** Fire a routine now (`Test`) or from a trigger. */
  run(userId: Id, routineId: Id, trigger: string, test?: boolean): Promise<{ runId: Id }>;
}

/**
 * Optional tap on human take-over input (teach-by-demonstration). hub-core's screen socket calls
 * `onHumanInput` for every input event while the human controls a screen, if a tap is registered
 * under `SERVICE_KEYS.inputTap`. Must be fast and must never throw.
 */
export interface ScreenInputTap {
  onHumanInput(args: { userId: Id; screenId: Id; event: HumanInputEvent; computer: Computer }): void;
}

/** Optional Web Push delivery used by `NotificationService.notify` when registered under `SERVICE_KEYS.push`. */
export interface PushService {
  send(userId: Id, payload: { title: string; body: string; botId?: Id; url?: string }): Promise<void>;
}

export interface ConnectorToolDef {
  /** Fully qualified: `mcp__<connector>__<tool>`. */
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface ConnectorService {
  listTools(userId: Id): Promise<ConnectorToolDef[]>;
  call(userId: Id, toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}
