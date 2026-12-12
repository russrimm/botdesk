/**
 * Ports: the only way the bot runtime touches the outside world. The agent package defines these interfaces;
 * the hub implements them (database, vault, approvals, mail, connectors, push, blob storage, computer hosting).
 *
 * Conventions
 *  - Every method takes the `RunContext` first. Honor `ctx.signal`: long waits (approval, take-over, secure form)
 *    must settle promptly with a rejected `AbortError`-style error (or an `expired`/`cancelled` outcome) when it aborts.
 *  - Throw `BotdeskError` for expected failures (`not_found`, `forbidden`, `policy_denied`, `limit_exceeded`,
 *    `computer_unavailable`, ...). The runtime shows the message (never a stack) to the model so it can adapt.
 *  - Secrets never cross these interfaces as plain strings. Vault and Secure-Form values are resolved INSIDE the hub
 *    and handed to `Computer.fillSecret` as a `Secret`; the runtime only ever receives a `SecretFillResult`.
 *  - Nothing returned by a port may contain a password, TOTP seed, or secret value.
 */
import type {
  ApprovalDecision,
  ApprovalWarning,
  BackendKind,
  Approval,
  Computer,
  ComputerCapabilities,
  ContactInfo,
  Draft,
  Id,
  MailAddress,
  MailMessage,
  MemoryEntry,
  MemoryKind,
  MessagePart,
  PhoneCallState,
  Routine,
  RoutineInput,
  Rule,
  ScreenKind,
  SecretFillResult,
  SecureFormField,
  Skill,
  SkillInput,
  TakeoverKind,
  UserSettings,
  VaultItemMeta,
} from '@botdesk/shared';

// ---------------------------------------------------------------------------
// Run context
// ---------------------------------------------------------------------------
export type RunTrigger = 'user' | 'routine' | 'bot' | 'webhook' | 'email' | 'system';

/** Structured logger. Never pass secrets, page contents, or typed values. */
export interface RunLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const noopLogger: RunLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Everything a port needs to know about the run that is calling it. */
export interface RunContext {
  readonly runId: Id;
  readonly userId: Id;
  readonly botId: Id;
  readonly conversationId: Id;
  /** What started the run. */
  readonly trigger: RunTrigger;
  /**
   * True for work nobody is watching (routines, incoming email/webhooks, bot-to-bot messages, system runs).
   * Background runs turn outgoing email into drafts and raise approvals with `background: true` (30-minute expiry).
   */
  readonly background: boolean;
  /** Aborts the run ("Stop now"). */
  readonly signal: AbortSignal;
  readonly logger: RunLogger;
}

// ---------------------------------------------------------------------------
// Computer
// ---------------------------------------------------------------------------
export interface ComputerDescriptor {
  backend: BackendKind;
  capabilities: ComputerCapabilities;
  /** True when commands/files run on the user's own machine (gated by `UserSettings.localExecution`). */
  executesLocally: boolean;
}

/** Exclusive use of one Screen of the user's Computer. Exactly one computer-use task may hold a screen at a time. */
export interface ScreenLease {
  readonly screenId: Id;
  readonly computer: Computer;
  /** Give the screen back. Idempotent. The runtime calls it when the run ends, in a `finally`. */
  release(): Promise<void> | void;
}

export interface AcquireScreenOptions {
  /** Page to open on a fresh browser screen. */
  url?: string;
  /**
   * `browser` (default): a browser tab/window, DOM-aware. `desktop`: the whole desktop for non-browser apps (single seat,
   * pixel mode only), offered only when `capabilities.desktopApps`. Reject with `BotdeskError('computer_unavailable')`
   * when the backend has no desktop.
   */
  kind?: ScreenKind;
  /** Wait up to this long for a busy screen before failing with `BotdeskError('conflict')`. Default 0. */
  waitMs?: number;
}

export interface ComputerPort {
  /**
   * Describe the user's computer WITHOUT starting it, so the runtime knows which tools to offer.
   * Return null when the user has no usable computer (computer tools are then not offered).
   */
  describe(ctx: RunContext): Promise<ComputerDescriptor | null>;
  /**
   * Start/resume the computer if needed, open (or reuse) the bot's Screen of the requested `kind` and lease it exclusively.
   * Reject with `BotdeskError('conflict')` when another task holds the screen, `computer_unavailable` when it cannot start
   * (or has no desktop). The runtime acquires lazily on first use of each kind and holds the lease(s) until the run ends.
   */
  acquireScreen(ctx: RunContext, options?: AcquireScreenOptions): Promise<ScreenLease>;
}

// ---------------------------------------------------------------------------
// Vault, secure forms, take-over
// ---------------------------------------------------------------------------
export interface VaultLoginFillRequest {
  /** Site hint (hostname or URL) when several logins exist. The hub still binds the fill to the page's registrable domain. */
  site?: string;
  /** Explicit vault item id (from `VaultPort.list`). */
  itemId?: Id;
  field: 'username' | 'password' | 'totp';
  /** Semantic ref of the element to fill; omit to fill the focused element. */
  ref?: string;
  /** Press Enter after typing. */
  submit?: boolean;
}

export interface VaultContactFillRequest {
  itemId?: Id;
  field: keyof ContactInfo;
  ref?: string;
}

export interface VaultPort {
  /** Metadata for logins, contacts and secrets (`VaultItemMeta`). Never passwords, TOTP seeds or secret values. */
  list(ctx: RunContext): Promise<VaultItemMeta[]>;
  /**
   * Resolve the login for the page the lease's screen currently shows (Vault -> connected password manager -> none),
   * build a `Secret`, and call `lease.computer.fillSecret(...)` with `allowedDomains`. Return the adapter's
   * `SecretFillResult` unchanged (`domain_mismatch`, `not_password_field`, ...). TOTP codes are generated server-side.
   * Throw `BotdeskError('not_found')` when no vault item matches: the runtime tells the bot to ask via `secure_form`.
   */
  fillLogin(
    ctx: RunContext,
    lease: ScreenLease,
    request: VaultLoginFillRequest,
  ): Promise<SecretFillResult>;
  /** Type one field of a contact item (contact info is visible to the bot, but typing it here saves steps). */
  fillContact(
    ctx: RunContext,
    lease: ScreenLease,
    request: VaultContactFillRequest,
  ): Promise<SecretFillResult>;
}

export interface SecureFormSpec {
  /** Site the values will be filled into. */
  site: string;
  title: string;
  description?: string;
  fields: SecureFormField[];
  /** Offer "Securely save to the Bot's vault". */
  offerSave: boolean;
  saveAs?: 'login' | 'contact' | 'secret';
  screenId?: Id;
}

/** Contains field NAMES only, never values. */
export type SecureFormOutcome =
  | { status: 'submitted'; fields: string[] }
  | { status: 'cancelled' | 'expired' };

export interface SecureFormTicket {
  formId: Id;
  /** Settles when the human submits, cancels, or the form expires (`LIMITS.secureForm.valueTtlMs`). */
  outcome: Promise<SecureFormOutcome>;
}

export interface SecureFormFillRequest {
  formId: Id;
  /** Field name from the form spec. */
  field: string;
  ref?: string;
  submit?: boolean;
}

export interface SecureFormPort {
  /** Create the card (`secureform.updated`), notify the human, and return immediately. */
  request(ctx: RunContext, spec: SecureFormSpec): Promise<SecureFormTicket>;
  /** Fill one submitted value into the lease's screen with `Computer.fillSecret`. Values stay in the hub. */
  fill(
    ctx: RunContext,
    lease: ScreenLease,
    request: SecureFormFillRequest,
  ): Promise<SecretFillResult>;
}

export interface TakeoverSpec {
  screenId: Id;
  kind: TakeoverKind;
  /** Plain-language reason shown on the request. */
  reason: string;
}

export type TakeoverOutcome =
  | { status: 'done'; note?: string }
  | { status: 'cancelled' | 'expired' };

export interface TakeoverTicket {
  takeoverId: Id;
  /**
   * Settles when the human clicks "I'm done" (the hub has already handed the screen back to the agent), cancels, or
   * the request expires. While the human holds control the agent is paused on that screen.
   */
  outcome: Promise<TakeoverOutcome>;
}

export interface TakeoverPort {
  /** Create the `Takeover(requested)` card + notification and return immediately. */
  request(ctx: RunContext, spec: TakeoverSpec): Promise<TakeoverTicket>;
}

// ---------------------------------------------------------------------------
// Approvals, rules, settings
// ---------------------------------------------------------------------------
export interface ApprovalRequest {
  kind: Approval['kind'];
  action: Approval['action'];
  warnings: ApprovalWarning[];
  /** Ask-first / Allow rule that triggered the card. */
  matchedRuleId?: Id;
  /** `Always allow` may be offered (the hub saves an Allow rule if chosen). */
  offerAlways: boolean;
  /** Raised by background work: the card expires after `LIMITS.autoReview.backgroundApprovalTtlMs`. */
  background: boolean;
  screenId?: Id;
  /** Why Auto Review asked (plain language). */
  reason?: string;
}

/** `expired` means nobody answered in time; it must be treated as a denial. */
export type ApprovalResolution = ApprovalDecision | 'expired';

export interface ApprovalTicket {
  approvalId: Id;
  /** Settles when the human decides or the card expires. */
  outcome: Promise<{ decision: ApprovalResolution }>;
}

export interface ApprovalPort {
  /** Create the card (`approval.updated`) + notification and return immediately. */
  request(ctx: RunContext, request: ApprovalRequest): Promise<ApprovalTicket>;
}

export interface RulesPort {
  /** All of the user's Auto Review rules (Ask first and Allow). */
  list(ctx: RunContext): Promise<Rule[]>;
}

export interface SettingsPort {
  /** Time zone, `autoReview`, `localExecution`, `networkPolicy`, shared `facts`. Read fresh each time (it can change mid-run). */
  get(ctx: RunContext): Promise<UserSettings>;
}

// ---------------------------------------------------------------------------
// Memory, skills, routines
// ---------------------------------------------------------------------------
export interface MemoryPort {
  /** Entries visible to `ctx.botId`: its own plus the user-level ones. */
  list(ctx: RunContext): Promise<MemoryEntry[]>;
  add(
    ctx: RunContext,
    entry: { scope: 'bot' | 'user'; kind: MemoryKind; text: string },
  ): Promise<MemoryEntry>;
  remove(ctx: RunContext, entryId: Id): Promise<boolean>;
}

export interface SkillsPort {
  /** Every skill of the user (the runtime filters by the bot's `enabledSkillIds`). */
  list(ctx: RunContext): Promise<Skill[]>;
  /** Persist a bot-authored skill. `draft: true` means it waits for the user's review. */
  save(ctx: RunContext, input: SkillInput & { draft: boolean }): Promise<Skill>;
}

export interface RoutinesPort {
  /** Routines owned by `ctx.botId`. */
  list(ctx: RunContext): Promise<Routine[]>;
  /** Enforce `LIMITS.routines` and throw `BotdeskError('limit_exceeded')` when exceeded. */
  create(ctx: RunContext, input: RoutineInput): Promise<Routine>;
  update(
    ctx: RunContext,
    routineId: Id,
    patch: Partial<RoutineInput> & { paused?: boolean },
  ): Promise<Routine>;
}

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------
export interface MailSearchQuery {
  text?: string;
  from?: string;
  subject?: string;
  /** ISO timestamp; only newer messages. */
  since?: string;
  limit?: number;
}

export interface OutgoingMail {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
}

export interface MailPort {
  /** The bot's inbox address, or null when none is claimed yet. */
  getAddress(ctx: RunContext): Promise<MailAddress | null>;
  /** Claim the user's single bot address. Enforce `LIMITS.mail` (length, reserved names, uniqueness). */
  claimAddress(ctx: RunContext, name: string): Promise<MailAddress>;
  /** Newest first. Messages carry `authentication` so the bot can distrust spoofed senders. */
  search(ctx: RunContext, query: MailSearchQuery): Promise<MailMessage[]>;
  read(ctx: RunContext, messageId: Id): Promise<MailMessage | null>;
  /** Save a draft (`draft.updated`). Nothing is sent. */
  createDraft(ctx: RunContext, mail: OutgoingMail & { origin: Draft['origin'] }): Promise<Draft>;
  /** Actually send. The runtime calls this only in a foreground run for a bot with `draftsFirst: false`, after Auto Review. */
  send(ctx: RunContext, mail: OutgoingMail): Promise<{ messageId: Id }>;
}

// ---------------------------------------------------------------------------
// Phone calls
// ---------------------------------------------------------------------------
/** What a Bot wants a phone call to do. Everything here ends up on the approval card. */
export interface PhoneCallBrief {
  /** Any common formatting; the hub normalizes it to E.164 and refuses what it cannot. */
  number: string;
  purpose: string;
  /** Who or which department to ask for. */
  askFor?: string;
  /** The ONLY facts the voice model may share. Never vault values, passwords or card numbers. */
  facts: string[];
  /** Exact, narrow things the voice model may agree to without asking the owner first. */
  authorized: string[];
  maxMinutes?: number;
}

/** A brief that passed the hub's policy, priced. The approval card shows this and nothing else is dialed. */
export interface PhoneCallPlan {
  /** E.164. */
  number: string;
  purpose: string;
  askFor?: string;
  facts: string[];
  authorized: string[];
  maxMinutes: number;
  /** Estimated cost of a call of `maxMinutes`, in USD. */
  estimatedMaxCostUsd: number;
  /** The first thing the voice model says on the call. Fixed by the hub. */
  disclosure: string;
  /** The owner already allowed calls to exactly this number from background work. */
  standingAllowed: boolean;
  /** Fingerprint of the fields above. The approval card carries it and `place` checks it, so what is dialed is what was approved. */
  fingerprint: string;
}

export interface PhonePort {
  /**
   * Check the brief against the owner's phone settings and the hub's policy (number format, countries, blocked numbers,
   * limits, spend cap, concurrency) and price it. Nothing is dialed. Throws `BotdeskError('policy_denied' | 'limit_exceeded'
   * | 'conflict' | 'bad_request')` with a message the model can act on.
   */
  plan(ctx: RunContext, brief: PhoneCallBrief): Promise<PhoneCallPlan>;
  /**
   * Dial. The hub checks everything again and refuses unless `approvalId` is an allowed approval of this run for exactly
   * this plan (single use), or the run is a background run and the number is standing-allowed. Returns as soon as dialing
   * has started: the call continues on its own and the hub starts a follow-up run when it ends.
   */
  place(ctx: RunContext, plan: PhoneCallPlan, evidence: { approvalId?: Id }): Promise<{ callId: Id; state: PhoneCallState }>;
}

// ---------------------------------------------------------------------------
// Connectors (MCP)
// ---------------------------------------------------------------------------
export interface ConnectorToolSpec {
  connectorId: Id;
  connectorName: string;
  /** Account label when the connector has several ("work", "personal"). */
  accountId?: Id;
  name: string;
  description?: string;
  /** JSON Schema of the tool's arguments (an object schema). */
  inputSchema: Record<string, unknown>;
  /** MCP annotation `readOnlyHint`. Read-only tools skip review. */
  readOnly?: boolean;
  /** MCP annotation `destructiveHint`. */
  destructive?: boolean;
}

export interface ConnectorCallRequest {
  connectorId: Id;
  tool: string;
  args: Record<string, unknown>;
  accountId?: Id;
}

export interface ConnectorCallResult {
  /** Flattened text content of the MCP result. */
  text: string;
  isError: boolean;
}

export interface ConnectorsPort {
  /** Tools of every connected connector. Connector credentials never leave the hub. */
  listTools(ctx: RunContext): Promise<ConnectorToolSpec[]>;
  call(ctx: RunContext, request: ConnectorCallRequest): Promise<ConnectorCallResult>;
}

// ---------------------------------------------------------------------------
// Messaging, artifacts, web
// ---------------------------------------------------------------------------
export interface BotPeer {
  id: Id;
  name: string;
  label?: string;
  job?: string;
}

export interface GroupPeer {
  id: Id;
  name: string;
  botIds: Id[];
}

export interface MessagingPort {
  /**
   * Create the bot's reply message in `ctx.conversationId` (author = `ctx.botId`; origin derived from `ctx.trigger`).
   * The runtime builds ONE message per run and keeps it current with `update` as tools run and approvals/cards appear.
   */
  post(ctx: RunContext, parts: MessagePart[]): Promise<{ messageId: Id }>;
  /** Replace the parts of a message created by `post` (emit `message.updated`). Called often; keep it cheap. */
  update(ctx: RunContext, messageId: Id, parts: MessagePart[]): Promise<void>;
  /** Deliver a message to another bot (it starts a run with `trigger: 'bot'`). `bot` is a name or id. */
  sendToBot(
    ctx: RunContext,
    request: { bot: string; text: string },
  ): Promise<{ messageId: Id; botId: Id; botName: string }>;
  /** Post into a group conversation. `group` is a name or id. */
  postToGroup(
    ctx: RunContext,
    request: { group: string; text: string },
  ): Promise<{ messageId: Id; groupId: Id }>;
  /** In-app notification + web push to the human. */
  notify(ctx: RunContext, notification: { title: string; body: string }): Promise<void>;
  /** The user's other bots and groups, so the bot knows who it can talk to. */
  listPeers(ctx: RunContext): Promise<{ bots: BotPeer[]; groups: GroupPeer[] }>;
}

export interface ArtifactImage {
  data: Uint8Array;
  mime: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  /** `thumbnail`: shown in the transcript (the hub may downscale/re-encode). */
  purpose: 'thumbnail' | 'screenshot';
  screenId?: Id;
}

export interface ArtifactsPort {
  /** Store an image and return a per-user signed URL usable in `MessagePart`s. */
  saveImage(ctx: RunContext, image: ArtifactImage): Promise<{ url: string }>;
}

export interface WebPage {
  /** Requested URL. */
  url: string;
  /** URL after redirects. */
  finalUrl: string;
  title: string;
  /** Readable content as Markdown. */
  markdown: string;
  links: { text: string; href: string }[];
  truncated: boolean;
  status: number;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebPort {
  /**
   * Fetch and extract a page. The HUB enforces SSRF protection (scheme, private ranges, redirects, size/time limits)
   * and the user's network policy; the runtime's checks are only an early guard.
   */
  fetchReadable(ctx: RunContext, url: string, options?: { maxChars?: number }): Promise<WebPage>;
  /** Omit when no search provider is configured: `web_search` is then not offered. */
  search?(ctx: RunContext, query: string, options?: { limit?: number }): Promise<WebSearchResult[]>;
}

// ---------------------------------------------------------------------------
// All ports
// ---------------------------------------------------------------------------
export interface AgentPorts {
  computer: ComputerPort;
  vault: VaultPort;
  secureForm: SecureFormPort;
  takeover: TakeoverPort;
  approval: ApprovalPort;
  rules: RulesPort;
  settings: SettingsPort;
  memory: MemoryPort;
  skills: SkillsPort;
  messaging: MessagingPort;
  artifacts: ArtifactsPort;
  /** Optional capabilities: their tools are only offered when the port is present. */
  web?: WebPort;
  mail?: MailPort;
  connectors?: ConnectorsPort;
  routines?: RoutinesPort;
  /** Present only when the hub can place calls (`VOICE_CALLS_ENABLED` and a configured carrier and voice model). */
  phone?: PhonePort;
}
