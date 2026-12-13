/**
 * REST contract. Every endpoint is `"<METHOD> <path>"` with `:params` in the path.
 *  - `req`   JSON body
 *  - `query` query-string parameters (all optional strings on the wire)
 *  - `res`   JSON response body
 * The hub implements each key; the web client calls them through a typed helper.
 * All `/api/*` routes require the signed-in user (Entra via Container Apps auth, or the dev user).
 */
import type { BackendKind, NetworkPolicy } from './computer';
import type {
  AppNotification,
  Approval,
  ApprovalDecision,
  ApprovalStatus,
  AuditEvent,
  Bot,
  BotAvatar,
  CatalogEntry,
  ComputerRecord,
  Connector,
  Draft,
  Group,
  MailAddress,
  MailMessage,
  MemoryEntry,
  MemoryKind,
  Message,
  PhoneCall,
  PhoneTranscriptEntry,
  Recording,
  Routine,
  RoutineRun,
  RoutineTrigger,
  Rule,
  ScreenState,
  SecureFormRequest,
  Skill,
  Suggestion,
  Takeover,
  User,
  UserSettings,
  VaultItemInput,
  VaultItemMeta,
  VaultItemPatch,
} from './domain';
import type { Id } from './ids';
import type { PhoneRates } from './phone';

export interface Ok {
  ok: true;
}

export interface Paged<T> {
  items: T[];
  /** Pass back as `before` to fetch the next (older) page. */
  nextCursor?: string;
}

export interface CreateBotRequest {
  name: string;
  job?: string;
  label?: string;
  avatar?: Partial<BotAvatar>;
}

export interface UpdateBotRequest {
  name?: string;
  label?: string;
  job?: string;
  avatar?: Partial<BotAvatar>;
  pinned?: boolean;
  section?: string | null;
  hidden?: boolean;
  notifications?: boolean;
  draftsFirst?: boolean;
  enabledSkillIds?: Id[];
}

export interface SendMessageRequest {
  text: string;
  attachments?: { name: string; mime: string; dataBase64: string }[];
  replyToId?: Id;
}

export interface ComputerSnapshot {
  computer: ComputerRecord;
  screens: ScreenState[];
}

/** Whether the hub can run one computer backend right now. It names settings, never their values. */
export interface BackendStatus {
  kind: BackendKind;
  available: boolean;
  /** Environment settings the hub still needs before it can use this backend (only when it is not available). */
  missing?: string[];
  /** Another reason it cannot be used here, for example the host's operating system (only when it is not available). */
  reason?: string;
}

export interface BackendsResponse {
  /** The hub's own default (`COMPUTER_BACKEND`): where a saved default that is not available falls back to. */
  default: BackendKind;
  backends: BackendStatus[];
}

export interface RuleInput {
  text: string;
  effect: 'ask' | 'allow';
}

export interface RoutineInput {
  botId: Id;
  name: string;
  instruction: string;
  skillIds?: Id[];
  triggers: RoutineTrigger[];
}

export interface SkillInput {
  name: string;
  description: string;
  instructions: string;
}

// -- importing skills from GitHub catalogs --------------------------------------------------------------------------

/** One entry of the "Import skills" source menu. */
export interface SkillSource {
  id: string;
  name: string;
  /** GitHub `owner/repo`. */
  repository: string;
  /** Where in the repository the skill folders live (`skills`); the whole repository when omitted. */
  folder?: string;
  description: string;
}

/** Which repository to read: a menu entry (`sourceId`), or any public GitHub repository. */
export interface SkillListRequest {
  sourceId?: string;
  /** `owner/repo`. Required without `sourceId`. */
  repository?: string;
  /** Branch or tag; the repository's default branch when omitted. */
  ref?: string;
  /** Folder to look in, such as `skills`; the whole repository when omitted. */
  folder?: string;
  /** Read GitHub again instead of using what the hub kept for the last few minutes. */
  refresh?: boolean;
}

/** A folder with a SKILL.md, as listed from the repository's file tree (nothing is downloaded for this). */
export interface SkillCandidate {
  /** Path of the skill's folder in the repository; unique, and the key of every later request. */
  folder: string;
  /** Size of SKILL.md in bytes. */
  bytes: number;
  /** Files next to SKILL.md (scripts, references, assets) that an import leaves out. */
  extraFiles: number;
  /** The user already imported this folder from this repository. */
  imported: boolean;
}

export interface SkillListing {
  /** Canonical `owner/repo`. */
  repository: string;
  /** The repository's page on GitHub. */
  url: string;
  /** The branch or tag that was read. */
  ref: string;
  /** The commit every later request is pinned to: the text previewed is the text imported. 40 hexadecimal characters. */
  commit: string;
  /** The folder that was looked in; empty for the whole repository. */
  folder: string;
  /** License GitHub detected for the repository (SPDX id or name). Absent when GitHub found none: each skill may then state its own. */
  license?: string;
  skills: SkillCandidate[];
  /** The repository has more skills than are listed. */
  truncated: boolean;
  /** How many more skills this user may still have. */
  room: number;
  /** How many skills can be imported at once. */
  maxSelect: number;
}

/** What the hub learned by reading one SKILL.md. */
export interface SkillDetail {
  folder: string;
  /** `ready`: can be imported. `blocked`: cannot be, see `reason`. `error`: SKILL.md could not be read just now; try again. */
  state: 'ready' | 'blocked' | 'error';
  reason?: string;
  name?: string;
  /** As it would be saved (shortened to the limit when it was longer). */
  description?: string;
  /** Characters of instructions that would be saved. */
  chars?: number;
  /** The user already has a skill with this name. */
  nameTaken?: boolean;
}

/** A pinned selection: the repository and commit from a listing. */
export interface SkillPin {
  /** Canonical `owner/repo` from the listing. */
  repository: string;
  commit: string;
}

export interface SkillNote {
  tone: 'info' | 'warn';
  text: string;
}

export interface SkillPreview {
  folder: string;
  state: 'ready' | 'blocked';
  reason?: string;
  name?: string;
  description?: string;
  /** What a Bot would read, as Markdown source (not rendered, so hidden comments show), with invisible characters removed. */
  instructions: string;
  /** `instructions` shows only the start of a longer text. */
  cut: boolean;
  chars: number;
  /** Size of SKILL.md in bytes. */
  bytes: number;
  /** Invisible characters taken out of the text. */
  removed: number;
  /** HTML comments in the instructions: a Markdown viewer hides them, a Bot reads them. */
  htmlComments: number;
  license?: string;
  notes: SkillNote[];
}

export interface SkillImportRequest extends SkillPin {
  folders: string[];
  /** A skill with the same name exists: leave the new one out, or save it with a number added to its name. */
  onNameTaken: 'skip' | 'number';
  /** Import a folder that was imported from this repository before. Off by default: it is skipped. */
  again?: boolean;
  /** Skip the review step and publish at once. Off by default: imported skills are drafts. */
  publish?: boolean;
}

export interface SkillImportOutcome {
  folder: string;
  status: 'imported' | 'skipped' | 'failed';
  skillId?: Id;
  /** The name it was saved under. */
  name?: string;
  reason?: string;
  notes: SkillNote[];
}

export interface SkillImportResult {
  repository: string;
  commit: string;
  results: SkillImportOutcome[];
  imported: number;
  skipped: number;
  failed: number;
}

export interface CustomConnectorInput {
  name: string;
  kind: 'mcp-remote' | 'mcp-command';
  url?: string;
  /** Header name -> value. Values are stored server-side and never returned. */
  headers?: Record<string, string>;
  oauth?: { clientId?: string; clientSecret?: string };
  command?: { command: string; args: string[] };
}

export interface CsvImportResult {
  imported: number;
  skipped: number;
  errors: { row: number; error: string }[];
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface HealthResponse {
  status: 'ok';
  version: string;
  devMode: boolean;
  backend: BackendKind;
  model: { configured: boolean; deployment?: string; mode: 'foundry' | 'scripted' };
}

/** What this hub can do about phone calls, for the settings card. It names settings, never their values. */
export interface PhoneConfig {
  /** The hub can place calls right now: turned on, with a carrier and a voice model configured. */
  available: boolean;
  /** Settings the hub still needs (only when it is not available). */
  missing?: string[];
  /** Another reason it is not available. */
  reason?: string;
  carrier: string;
  /** The countries this hub allows. A user's own list is a subset. */
  allowedCountries: { code: string; name: string }[];
  /** The first thing the assistant says on every answered call. It is fixed in code: no setting or Bot instruction changes or removes it. */
  disclosure: string;
  limits: {
    /** The hard ceiling for `maxMinutesPerCall`. */
    maxMinutesPerCall: number;
    maxCallsPerDay: number;
    dailySpendCapUsd: number;
    askOwnerTimeoutSeconds: number;
    maxHoldSeconds: number;
  };
  /** The estimated rates behind every cost shown. */
  rates: PhoneRates;
  /** What this user has used in the last 24 hours (an estimate). */
  usage: { callsPlaced: number; estimatedSpendUsd: number };
}

export interface ApiEndpoints {
  // -- platform ---------------------------------------------------------------
  'GET /api/health': { res: HealthResponse };
  'GET /api/me': { res: { user: User; settings: UserSettings; mail: MailAddress | null } };
  'PATCH /api/settings': { req: Partial<UserSettings>; res: { settings: UserSettings } };

  // -- bots & memory ----------------------------------------------------------
  'GET /api/bots': { res: { bots: Bot[] } };
  'POST /api/bots': { req: CreateBotRequest; res: { bot: Bot } };
  'PATCH /api/bots/:botId': { req: UpdateBotRequest; res: { bot: Bot } };
  'DELETE /api/bots/:botId': { res: Ok };
  'POST /api/bots/:botId/make-primary': { res: { bot: Bot } };
  'POST /api/bots/:botId/duplicate': { res: { bot: Bot } };
  'GET /api/bots/:botId/memory': { res: { entries: MemoryEntry[] } };
  'POST /api/bots/:botId/memory': { req: { kind: MemoryKind; text: string }; res: { entry: MemoryEntry } };
  'DELETE /api/memory/:entryId': { res: Ok };

  // -- conversations ----------------------------------------------------------
  'GET /api/bots/:botId/messages': {
    query: { before?: string; limit?: string };
    res: Paged<Message>;
  };
  'POST /api/bots/:botId/messages': { req: SendMessageRequest; res: { message: Message } };
  /** Stop the bot's current run ("Stop now"). Does not undo completed actions. */
  'POST /api/bots/:botId/stop': { res: Ok };
  'POST /api/messages/:messageId/reactions': { req: { emoji: string }; res: { message: Message } };

  // -- groups -----------------------------------------------------------------
  'GET /api/groups': { res: { groups: Group[] } };
  'POST /api/groups': { req: { name: string; botIds: Id[] }; res: { group: Group } };
  'PATCH /api/groups/:groupId': { req: { name?: string; botIds?: Id[] }; res: { group: Group } };
  'DELETE /api/groups/:groupId': { res: Ok };
  'GET /api/groups/:groupId/messages': {
    query: { before?: string; limit?: string };
    res: Paged<Message>;
  };
  /** `@botName` / `@everyone` mentions in `text` decide which bots respond. */
  'POST /api/groups/:groupId/messages': { req: SendMessageRequest; res: { message: Message } };

  // -- approvals & rules ------------------------------------------------------
  'GET /api/approvals': { query: { status?: ApprovalStatus }; res: { approvals: Approval[] } };
  'POST /api/approvals/:approvalId/decision': {
    req: { decision: ApprovalDecision };
    res: { approval: Approval };
  };
  'GET /api/rules': { res: { rules: Rule[] } };
  'POST /api/rules': { req: RuleInput; res: { rule: Rule } };
  'PATCH /api/rules/:ruleId': { req: Partial<RuleInput>; res: { rule: Rule } };
  'DELETE /api/rules/:ruleId': { res: Ok };

  // -- secure forms -----------------------------------------------------------
  'GET /api/secure-forms/:formId': { res: { form: SecureFormRequest } };
  /** Values go straight into the page; they are never shown to the bot. */
  'POST /api/secure-forms/:formId/submit': {
    req: { values: Record<string, string>; saveToVault?: boolean };
    res: { form: SecureFormRequest };
  };
  'POST /api/secure-forms/:formId/cancel': { res: { form: SecureFormRequest } };

  // -- take-over --------------------------------------------------------------
  'GET /api/takeovers': { query: { status?: string }; res: { takeovers: Takeover[] } };
  /** Human accepts a bot's take-over request and gets control of the screen. */
  'POST /api/takeovers/:takeoverId/accept': { res: { takeover: Takeover } };
  /** "I'm done": the bot continues. */
  'POST /api/takeovers/:takeoverId/done': { req: { note?: string }; res: { takeover: Takeover } };
  'POST /api/takeovers/:takeoverId/cancel': { res: { takeover: Takeover } };
  /** Proactive "Take control" with no bot request. */
  'POST /api/screens/:screenId/take-control': { res: { screen: ScreenState } };
  'POST /api/screens/:screenId/release-control': { res: { screen: ScreenState } };

  // -- computer ---------------------------------------------------------------
  'GET /api/computer': { res: ComputerSnapshot };
  /** Which backends this hub can run (the others need settings on the hub). Backends that are not available cannot be chosen. */
  'GET /api/computer/backends': { res: BackendsResponse };
  'POST /api/computer/start': { res: ComputerSnapshot };
  'POST /api/computer/stop': { req: { suspend?: boolean }; res: ComputerSnapshot };
  /** Rebuild from the last durable copy (running work is interrupted). */
  'POST /api/computer/recover': { res: ComputerSnapshot };
  /** Fresh computer from the last saved data (installed packages are dropped). */
  'POST /api/computer/reset': { res: ComputerSnapshot };
  'PUT /api/computer/network-policy': { req: NetworkPolicy; res: { networkPolicy: NetworkPolicy } };
  /** Also saves the backend as the user's default. Answers `computer_unavailable` for a backend this hub cannot run. */
  'PUT /api/computer/backend': { req: { backend: BackendKind }; res: ComputerSnapshot };

  // -- vault ------------------------------------------------------------------
  'GET /api/vault': { res: { items: VaultItemMeta[] } };
  'POST /api/vault': { req: VaultItemInput; res: { item: VaultItemMeta } };
  'PATCH /api/vault/:itemId': { req: VaultItemPatch; res: { item: VaultItemMeta } };
  'DELETE /api/vault/:itemId': { res: Ok };
  'POST /api/vault/import-csv': { req: { csv: string; source?: string }; res: CsvImportResult };

  // -- skills -----------------------------------------------------------------
  'GET /api/skills': { res: { skills: Skill[] } };
  'POST /api/skills': { req: SkillInput; res: { skill: Skill } };
  'PATCH /api/skills/:skillId': { req: Partial<SkillInput> & { draft?: boolean }; res: { skill: Skill } };
  'DELETE /api/skills/:skillId': { res: Ok };
  /** The menu of the "Import skills" dialog: GitHub repositories known to follow the Agent Skills layout. */
  'GET /api/skills/import/sources': { res: { sources: SkillSource[] } };
  /** Lists the skill folders of a repository (one GitHub tree call, cached for a few minutes) and pins them to a commit. */
  'POST /api/skills/import/list': { req: SkillListRequest; res: SkillListing };
  /** Reads up to `LIMITS.skillImport.maxPerDescribe` SKILL.md files at the pinned commit: names, descriptions, what blocks an import. */
  'POST /api/skills/import/describe': { req: SkillPin & { folders: string[] }; res: { skills: SkillDetail[] } };
  /** One skill's text as the Bot would read it, with what an import leaves out. */
  'POST /api/skills/import/preview': { req: SkillPin & { folder: string }; res: { preview: SkillPreview } };
  /** Imports the chosen folders as `source: 'catalog'` skills (drafts unless `publish`). */
  'POST /api/skills/import': { req: SkillImportRequest; res: SkillImportResult };

  // -- routines ---------------------------------------------------------------
  'GET /api/routines': { query: { botId?: string }; res: { routines: Routine[] } };
  'POST /api/routines': { req: RoutineInput; res: { routine: Routine } };
  'PATCH /api/routines/:routineId': { req: Partial<RoutineInput>; res: { routine: Routine } };
  'DELETE /api/routines/:routineId': { res: Ok };
  'POST /api/routines/:routineId/pause': { res: { routine: Routine } };
  'POST /api/routines/:routineId/resume': { res: { routine: Routine } };
  /** Performs real work: use safe inputs. */
  'POST /api/routines/:routineId/test': { res: { run: RoutineRun } };
  'GET /api/routines/:routineId/runs': { res: { runs: RoutineRun[] } };
  /** Webhook endpoint info; the key is shown only when (re)generated. */
  'GET /api/routines/:routineId/webhook': { res: { url: string; hasKey: boolean } };
  'POST /api/routines/:routineId/webhook/rotate': { res: { url: string; key: string } };
  'GET /api/suggestions': { res: { suggestions: Suggestion[] } };
  'POST /api/suggestions/:suggestionId/accept': { res: { suggestion: Suggestion } };
  'POST /api/suggestions/:suggestionId/dismiss': { res: { suggestion: Suggestion } };

  // -- teach by demonstration -------------------------------------------------
  'POST /api/bots/:botId/teach/start': {
    req: { description: string };
    res: { recording: Recording; screen: ScreenState };
  };
  'POST /api/teach/:recordingId/stop': { res: { recording: Recording; skill?: Skill } };

  // -- connectors -------------------------------------------------------------
  'GET /api/connectors/catalog': { res: { entries: CatalogEntry[] } };
  'GET /api/connectors': { res: { connectors: Connector[] } };
  'POST /api/connectors/install': { req: { catalogId: string }; res: { connector: Connector } };
  'POST /api/connectors': { req: CustomConnectorInput; res: { connector: Connector } };
  'DELETE /api/connectors/:connectorId': { res: Ok };
  'POST /api/connectors/:connectorId/auth/start': { res: { authUrl: string } };
  'POST /api/connectors/:connectorId/accounts': { req: { label: string }; res: { connector: Connector } };
  'POST /api/connectors/:connectorId/refresh': { res: { connector: Connector } };

  // -- mail & drafts ----------------------------------------------------------
  'GET /api/mail/address': { res: { address: MailAddress | null } };
  /** Claim the user's single bot address (name rules + reserved words enforced). */
  'POST /api/mail/address': { req: { name: string }; res: { address: MailAddress } };
  'GET /api/mail/messages': { query: { limit?: string }; res: { messages: MailMessage[] } };
  /** Dev only: simulate inbound mail when no real mailbox is connected. */
  'POST /api/dev/mail/inbound': {
    req: { from: string; to?: string; subject: string; text: string; authenticated?: boolean };
    res: { message: MailMessage };
  };
  'GET /api/drafts': { query: { status?: string }; res: { drafts: Draft[] } };
  'PATCH /api/drafts/:draftId': {
    req: Partial<Pick<Draft, 'to' | 'cc' | 'subject' | 'body'>>;
    res: { draft: Draft };
  };
  'POST /api/drafts/:draftId/send': { res: { draft: Draft } };
  'POST /api/drafts/:draftId/discard': { res: { draft: Draft } };

  // -- notifications & push ---------------------------------------------------
  'GET /api/notifications': { res: { notifications: AppNotification[] } };
  'POST /api/notifications/:notificationId/read': { res: Ok };
  'GET /api/push/vapid-key': { res: { publicKey: string | null } };
  'POST /api/push/subscribe': { req: PushSubscriptionInput; res: Ok };

  // -- phone calls ------------------------------------------------------------
  'GET /api/phone/config': { res: PhoneConfig };
  'GET /api/calls': { query: { limit?: string; botId?: string }; res: { calls: PhoneCall[] } };
  'GET /api/calls/:callId': { res: { call: PhoneCall; transcript: PhoneTranscriptEntry[] } };
  /** Hang up now. */
  'POST /api/calls/:callId/hangup': { res: { call: PhoneCall } };
  /** Answer the question the voice model asked in the middle of the call. */
  'POST /api/calls/:callId/answer': { req: { questionId: Id; answer: string }; res: { call: PhoneCall } };
  /** Dev only: plays a scripted call (fake carrier and fake model) so the UI can be watched without a real call. */
  'POST /api/dev/phone/demo': { req: { botId?: Id }; res: { ok: true; botId: Id } };

  // -- audit ------------------------------------------------------------------
  'GET /api/audit': { query: { limit?: string; botId?: string }; res: { events: AuditEvent[] } };
}

export type Endpoint = keyof ApiEndpoints;
export type ReqOf<K extends Endpoint> = ApiEndpoints[K] extends { req: infer R } ? R : undefined;
export type QueryOf<K extends Endpoint> = ApiEndpoints[K] extends { query: infer Q } ? Q : undefined;
export type ResOf<K extends Endpoint> = ApiEndpoints[K]['res'];

/** Split `"GET /api/bots/:botId"` into method + path. */
export function parseEndpoint(endpoint: string): { method: string; path: string } {
  const space = endpoint.indexOf(' ');
  return { method: endpoint.slice(0, space), path: endpoint.slice(space + 1) };
}

/**
 * Non-`/api` endpoints:
 *   POST /hooks/:routineId   Authorization: Bearer <routine webhook key>   body: any JSON  -> 202 { accepted: true, runId }
 *   GET  /api/connectors/oauth/callback?code&state  (browser redirect target)
 *   GET  /files/:id                                   attachment / thumbnail download (signed, per-user)
 *   POST /hooks/telephony/status/:callId              carrier call-status callback (signed by the carrier)
 *   POST /hooks/telephony/amd/:callId                 carrier answering-machine verdict (signed by the carrier)
 *   GET  /hooks/telephony/stream/:callId              WebSocket: the carrier's media stream (signed handshake + per-call token)
 */
export const WEBHOOK_PATH_PREFIX = '/hooks/';
