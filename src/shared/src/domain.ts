/**
 * Domain model shared by hub, agent and web. Plain interfaces (compile-time contract);
 * the hub validates request bodies at runtime with zod.
 */
import type { BackendKind, ComputerState, NetworkPolicy, ScreenController } from './computer';
import type { Id, IsoTime } from './ids';

// --- users & settings -------------------------------------------------------
export interface User {
  id: Id;
  /** Entra object id (oid) or `dev-user` in dev mode. */
  externalId: string;
  name: string;
  email?: string;
  createdAt: IsoTime;
}

export type LocalExecutionPolicy = 'ask' | 'allow' | 'never';

/**
 * Outbound phone calls (docs/VOICE-CALLS.md). Off by default; the hub's own settings (`VOICE_CALLS_ENABLED`, the allowed
 * countries, the hard limits) are the ceiling for everything here.
 */
export interface PhoneSettings {
  enabled: boolean;
  /** Calling codes without "+" ("1" = United States and Canada). */
  allowedCountries: string[];
  /** Longest a call may last, in minutes. */
  maxMinutesPerCall: number;
  maxCallsPerDay: number;
  /** Estimated spend per rolling 24 hours, in USD. */
  dailySpendCapUsd: number;
  /** E.164 numbers that routines, incoming mail, webhooks and other Bots may call without asking again. */
  backgroundNumbers: string[];
}

export interface UserSettings {
  /** IANA time zone used for routine schedules. */
  timezone: string;
  /** When false the bot runs actions without model review (custom rules are kept but unused). */
  autoReview: boolean;
  /** Execution on the user's own machine (local-chromium shell etc.); default `ask`. */
  localExecution: LocalExecutionPolicy;
  notifications: boolean;
  defaultBackend: BackendKind;
  networkPolicy: NetworkPolicy;
  /** Facts about the user shared by every bot (name, time zone, ...). */
  facts: Record<string, string>;
  phone: PhoneSettings;
}

// --- bots & memory ----------------------------------------------------------
export interface BotAvatar {
  shape: 'circle' | 'square' | 'hex' | 'diamond' | 'star';
  color: string;
  imageUrl?: string;
}

export type BotStatus = 'idle' | 'thinking' | 'working' | 'waiting';

export interface Bot {
  id: Id;
  userId: Id;
  name: string;
  /** Short title shown under the name. */
  label?: string;
  /** The one job this bot owns (first message / duplicate scope). */
  job?: string;
  avatar: BotAvatar;
  isPrimary: boolean;
  pinned: boolean;
  section?: string;
  hidden: boolean;
  notifications: boolean;
  /** Outgoing messages are saved as drafts for review (default true). */
  draftsFirst: boolean;
  enabledSkillIds: Id[];
  status: BotStatus;
  createdAt: IsoTime;
  updatedAt: IsoTime;
}

export type MemoryKind = 'preference' | 'rule' | 'fact' | 'worklog';

export interface MemoryEntry {
  id: Id;
  userId: Id;
  /** `bot` entries belong to one bot; `user` entries are shared by all bots. */
  scope: 'bot' | 'user';
  botId?: Id;
  kind: MemoryKind;
  text: string;
  createdAt: IsoTime;
  source: 'bot' | 'user';
}

// --- conversations ----------------------------------------------------------
export type MessageOrigin = 'user' | 'routine' | 'bot' | 'email' | 'webhook' | 'system';

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'attachment'; name: string; mime: string; url: string; size: number }
  | {
      type: 'tool';
      toolName: string;
      summary: string;
      status: 'running' | 'ok' | 'error';
      detail?: string;
    }
  | {
      type: 'computer';
      screenId: string;
      runId: Id;
      summary?: string;
      status: 'running' | 'done' | 'blocked' | 'error';
      /** URLs of thumbnails captured during the task. */
      frames: string[];
    }
  | { type: 'approval'; approvalId: Id }
  | { type: 'secure_form'; formId: Id }
  | { type: 'takeover'; takeoverId: Id }
  | { type: 'draft'; draftId: Id }
  | { type: 'suggestion'; suggestionId: Id }
  | { type: 'call'; callId: Id }
  | { type: 'voice_memo'; url: string; transcript?: string };

export interface Message {
  id: Id;
  conversationId: Id;
  /** `user` = the human; `bot` = a bot; `system` = platform notices. */
  authorKind: 'user' | 'bot' | 'system';
  /** User id or bot id. */
  authorId: Id;
  parts: MessagePart[];
  origin: MessageOrigin;
  replyToId?: Id;
  reactions: { emoji: string; by: Id }[];
  createdAt: IsoTime;
  updatedAt: IsoTime;
}

export interface Conversation {
  id: Id;
  userId: Id;
  kind: 'bot' | 'group';
  botId?: Id;
  groupId?: Id;
  updatedAt: IsoTime;
  unread: number;
}

export interface Group {
  id: Id;
  userId: Id;
  name: string;
  botIds: Id[];
  conversationId: Id;
  createdAt: IsoTime;
}

// --- computer ---------------------------------------------------------------
export interface ComputerRecord {
  id: Id;
  userId: Id;
  backend: BackendKind;
  state: ComputerState;
  startedAt?: IsoTime;
  lastActiveAt?: IsoTime;
  detail?: string;
  networkPolicy: NetworkPolicy;
  /** Backend resource handles (sandbox id, session id, WSL distro, ...). Never secrets. */
  resource?: Record<string, string>;
  /** Vendor viewer embed (Playwright Workspaces live view, W365 screen share). */
  embed?: {
    kind: 'iframe' | 'w365-screenshare';
    url: string;
    /** W365 ScreenShare viewer inputs. */
    computerUrl?: string;
    computerId?: string;
  };
  capabilities?: {
    pixel: boolean;
    semantic: boolean;
    shell: boolean;
    files: boolean;
    desktopApps: boolean;
    takeover: 'forward-input' | 'embed' | 'none';
    state: 'persistent' | 'suspendable' | 'ephemeral';
  };
}

export interface ScreenState {
  id: Id;
  computerId: Id;
  botId: Id;
  label: string;
  kind?: 'browser' | 'desktop';
  /** Per-screen vendor viewer URL (overrides the computer-level embed). */
  embedUrl?: string;
  width: number;
  height: number;
  url?: string;
  title?: string;
  controller: ScreenController;
  /** The computer-use task currently running on this screen (one at a time). */
  task?: { runId: Id; summary: string; startedAt: IsoTime };
}

// --- approvals (Auto Review) ------------------------------------------------
export type ApprovalDecision = 'allow_once' | 'always_allow' | 'deny';
export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'expired';
export type ApprovalWarning =
  | 'irreversible'
  | 'security_settings'
  | 'shares_data'
  | 'payment'
  | 'send_message'
  | 'prompt_injection_suspected';

export interface Approval {
  id: Id;
  userId: Id;
  botId: Id;
  conversationId: Id;
  runId: Id;
  /** `safety_check` = model-raised pending_safety_checks; `rule` = matched an Ask-first rule. */
  kind: 'action' | 'safety_check' | 'terminal' | 'rule';
  action: {
    tool: string;
    /** Human readable one-liner of what will happen. */
    summary: string;
    /** Sanitized arguments (secrets removed). */
    args?: Record<string, unknown>;
    /** Page URL or app the action targets. */
    target?: string;
  };
  warnings: ApprovalWarning[];
  matchedRuleId?: Id;
  /** `Always allow` can be offered (saves an Allow rule). */
  offerAlways: boolean;
  status: ApprovalStatus;
  /** Raised by background work (routine/incoming message): expires after 30 minutes. */
  background: boolean;
  decision?: ApprovalDecision;
  createdAt: IsoTime;
  expiresAt?: IsoTime;
  decidedAt?: IsoTime;
}

export interface Rule {
  id: Id;
  userId: Id;
  /** Plain-language description of an action, e.g. "send an email". */
  text: string;
  effect: 'ask' | 'allow';
  source: 'user' | 'always_allow';
  createdAt: IsoTime;
}

// --- vault & secure forms ---------------------------------------------------
export type VaultItemType = 'login' | 'contact' | 'secret';

export interface ContactInfo {
  fullName?: string;
  email?: string;
  phone?: string;
  address1?: string;
  address2?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

/** What the UI and the bot may see about a vault item: never passwords, TOTP seeds, or secret values. */
export interface VaultItemMeta {
  id: Id;
  userId: Id;
  type: VaultItemType;
  nickname?: string;
  /** "Use for work purchases." Followed by the bot when choosing between entries. */
  hints?: string;
  login?: {
    site: string;
    username: string;
    hasPassword: boolean;
    hasTotp: boolean;
    /** Registrable domains the credential may be entered on (defaults to the site's domain). */
    allowedDomains: string[];
  };
  /** Contact info is visible to the bot (it types it into forms). */
  contact?: ContactInfo;
  secret?: { name: string; description?: string };
  createdAt: IsoTime;
  updatedAt: IsoTime;
}

export type VaultItemInput =
  | {
      type: 'login';
      site: string;
      username: string;
      password: string;
      totpSecret?: string;
      allowedDomains?: string[];
      nickname?: string;
      hints?: string;
    }
  | { type: 'contact'; contact: ContactInfo; nickname?: string; hints?: string }
  | { type: 'secret'; name: string; description?: string; value: string; nickname?: string };

export type VaultItemPatch = {
  nickname?: string;
  hints?: string;
  contact?: ContactInfo;
  /** Replace-only: values are write-only and can never be read back. */
  password?: string;
  totpSecret?: string;
  username?: string;
  site?: string;
  allowedDomains?: string[];
  secretValue?: string;
  description?: string;
};

export interface SecureFormField {
  name: string;
  label: string;
  type: 'text' | 'password' | 'otp' | 'email' | 'tel' | 'secret';
  required?: boolean;
  placeholder?: string;
}

export interface SecureFormRequest {
  id: Id;
  userId: Id;
  botId: Id;
  conversationId: Id;
  runId: Id;
  screenId?: Id;
  /** Site the values will be filled into ("Never shown to your Bot. Filled directly to example.com."). */
  site: string;
  title: string;
  description?: string;
  fields: SecureFormField[];
  /** Offer "Securely save to Bot's vault". */
  offerSave: boolean;
  saveAs?: 'login' | 'contact' | 'secret';
  status: 'pending' | 'submitted' | 'cancelled' | 'expired';
  createdAt: IsoTime;
  expiresAt: IsoTime;
}

// --- human take-over --------------------------------------------------------
export type TakeoverKind = 'sso' | 'passkey' | 'captcha' | 'qr' | 'verification' | 'manual' | 'other';

export interface Takeover {
  id: Id;
  userId: Id;
  botId: Id;
  conversationId: Id;
  screenId: Id;
  runId?: Id;
  kind: TakeoverKind;
  /** Plain-language reason shown on the request ("Complete the SSO prompt, then click I'm done"). */
  reason: string;
  /** `requested` (bot asked) -> `active` (human has control) -> `done` | `cancelled` | `expired`. */
  status: 'requested' | 'active' | 'done' | 'cancelled' | 'expired';
  background: boolean;
  createdAt: IsoTime;
  acceptedAt?: IsoTime;
  doneAt?: IsoTime;
  note?: string;
}

// --- skills, routines, suggestions ------------------------------------------
/** Where an imported skill came from. It stays with the skill so the owner can always trace and re-check the text. */
export interface SkillOrigin {
  /** GitHub `owner/repo`, spelled as GitHub spells it. */
  repository: string;
  /** Folder of the skill in the repository (`skills/pdf`); empty when SKILL.md sits at the root. */
  folder: string;
  /** The commit the text was read at: 40 hexadecimal characters. */
  commit: string;
  /** License as far as it is known: what the skill declares, else what GitHub detected for the repository. Never guessed. */
  license?: string;
  importedAt: IsoTime;
}

export interface Skill {
  id: Id;
  userId: Id;
  name: string;
  /** Used by bots to decide when the skill applies; required. */
  description: string;
  /** Markdown: when to use, inputs/access, steps, validation, what to return, what requires approval. */
  instructions: string;
  /** `catalog`: imported from a GitHub catalog (`origin` says where). The text is third-party and untrusted. */
  source: 'user' | 'bot' | 'taught' | 'catalog';
  /** Skills created by teach-by-demonstration, and skills imported from a catalog, start as drafts. */
  draft: boolean;
  /** Set on skills imported from a catalog. */
  origin?: SkillOrigin;
  createdAt: IsoTime;
  updatedAt: IsoTime;
}


export type RoutineTrigger =
  | { type: 'schedule'; cron?: string; everyMinutes?: number; timezone: string }
  | { type: 'webhook'; filter?: string }
  | {
      type: 'email';
      senders?: string[];
      subjectContains?: string;
      alias?: string;
      includeUnauthenticated?: boolean;
    }
  | {
      type: 'watch';
      target:
        | { kind: 'web'; url: string; selector?: string }
        | { kind: 'app'; connectorId: Id; query: string };
      intervalMinutes: number;
      /** Natural-language description of the change that counts ("a price drop"). */
      change?: string;
    }
  | {
      type: 'event';
      source: 'github' | 'slack' | 'teams' | 'linear' | 'sentry' | 'pagerduty' | 'gmail' | 'other';
      description?: string;
      filter?: Record<string, string>;
    };

export interface Routine {
  id: Id;
  userId: Id;
  botId: Id;
  name: string;
  /** What the bot does on each run. */
  instruction: string;
  skillIds: Id[];
  triggers: RoutineTrigger[];
  paused: boolean;
  createdAt: IsoTime;
  updatedAt: IsoTime;
  lastRunAt?: IsoTime;
  nextRunAt?: IsoTime;
}

export interface RoutineRun {
  id: Id;
  routineId: Id;
  botId: Id;
  trigger: string;
  status: 'running' | 'succeeded' | 'failed' | 'needs_approval' | 'skipped';
  startedAt: IsoTime;
  finishedAt?: IsoTime;
  summary?: string;
  error?: string;
  /** True when started with "Test". */
  test: boolean;
}

export interface Suggestion {
  id: Id;
  userId: Id;
  botId: Id;
  kind: 'routine' | 'connector' | 'skill';
  title: string;
  description: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'accepted' | 'dismissed';
  createdAt: IsoTime;
}

// --- connectors -------------------------------------------------------------
export interface ConnectorToolInfo {
  name: string;
  description?: string;
}

export interface Connector {
  id: Id;
  userId: Id;
  name: string;
  kind: 'mcp-remote' | 'mcp-command' | 'catalog';
  catalogId?: string;
  /** Remote MCP server URL. */
  url?: string;
  /** Header NAMES only; values live in the hub's secret store and never reach the computer or model. */
  headerNames?: string[];
  command?: { command: string; args: string[] };
  authType: 'none' | 'headers' | 'oauth';
  status: 'connected' | 'needs_auth' | 'error' | 'disabled';
  error?: string;
  tools: ConnectorToolInfo[];
  /** Additional accounts ("work", "personal"). */
  accounts: { id: Id; label: string }[];
  createdAt: IsoTime;
}

export interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  kind: 'mcp-remote';
  url: string;
  authType: 'none' | 'headers' | 'oauth';
  category: string;
}

// --- mail -------------------------------------------------------------------
export interface MailAddress {
  userId: Id;
  /** Full address, e.g. `alex@mail.botdesk.local`. */
  address: string;
  claimedAt: IsoTime;
}

export interface MailMessage {
  id: Id;
  userId: Id;
  direction: 'in' | 'out';
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  html?: string;
  /** Plus-alias the message was sent to (`alex+receipts@...` -> `receipts`). */
  alias?: string;
  authentication: { passed: boolean; details?: string };
  attachments: { name: string; mime: string; size: number; url: string }[];
  receivedAt: IsoTime;
}

export interface Draft {
  id: Id;
  userId: Id;
  botId: Id;
  kind: 'email' | 'message';
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  attachments: { name: string; mime: string; size: number; url: string }[];
  status: 'pending' | 'sent' | 'discarded';
  /** Email created by a routine / incoming message always waits as a draft until you press Send. */
  origin: 'chat' | 'routine' | 'incoming';
  createdAt: IsoTime;
}

// --- teach by demonstration -------------------------------------------------
export interface Recording {
  id: Id;
  userId: Id;
  botId: Id;
  screenId: Id;
  description: string;
  status: 'recording' | 'processing' | 'ready' | 'failed';
  startedAt: IsoTime;
  maxMs: number;
  skillId?: Id;
  error?: string;
}

// --- phone calls ------------------------------------------------------------
export type PhoneCallState = 'queued' | 'dialing' | 'ringing' | 'connected' | 'on_hold' | 'ended' | 'failed';

/** Why a call ended. `completed` is the normal ending: the assistant finished and said goodbye. */
export type PhoneCallEndReason =
  | 'completed'
  | 'other_party_hung_up'
  | 'owner_hung_up'
  | 'owner_turned_off'
  | 'no_answer'
  | 'busy'
  | 'voicemail'
  | 'time_limit'
  | 'hold_limit'
  | 'silence_limit'
  | 'spend_cap'
  | 'carrier_error'
  | 'model_error'
  | 'connection_lost'
  | 'hub_shutdown';

/** How the voice model says the call went. It is the model's own report, so its wording is untrusted. */
export type PhoneCallOutcome = 'achieved' | 'partly_achieved' | 'not_achieved' | 'unknown';

/** A question the voice model put to the owner in the middle of a call. */
export interface PhoneCallQuestion {
  id: Id;
  text: string;
  askedAt: IsoTime;
  expiresAt: IsoTime;
  status: 'pending' | 'answered' | 'expired';
}

export interface PhoneCall {
  id: Id;
  userId: Id;
  botId: Id;
  conversationId: Id;
  /** The run that placed the call. */
  runId: Id;
  /** The number dialed, in E.164. The owner sees it in full; audit entries and logs only ever carry a masked form. */
  to: string;
  purpose: string;
  askFor?: string;
  /** The only facts the voice model was given. */
  facts: string[];
  state: PhoneCallState;
  /** Placed by background work (a routine, incoming mail, a webhook, another Bot) with the owner's standing permission for this number. */
  background: boolean;
  /** A scripted call with fake carrier and model, played from the dev-mode demo. Never touches a real carrier. */
  demo?: boolean;
  maxMinutes: number;
  /** What the call could cost at the longest allowed length: shown on the approval card. */
  estimatedMaxCostUsd: number;
  /** Estimated spend so far (final once the call ended). An estimate from seconds and configured rates. */
  estimatedCostUsd: number;
  createdAt: IsoTime;
  answeredAt?: IsoTime;
  endedAt?: IsoTime;
  durationSeconds?: number;
  /** The open question to the owner, or the last one that was answered or expired. */
  question?: PhoneCallQuestion;
  endReason?: PhoneCallEndReason;
  outcome?: PhoneCallOutcome;
  /** The voice model's one-line report of the call. Untrusted text. */
  summary?: string;
}

export interface PhoneTranscriptEntry {
  /** Position in the transcript, starting at 1. */
  seq: number;
  at: IsoTime;
  speaker: 'assistant' | 'other' | 'owner' | 'system';
  text: string;
}

// --- notifications & audit --------------------------------------------------
export interface AppNotification {
  id: Id;
  userId: Id;
  botId?: Id;
  kind: 'done' | 'needs_approval' | 'needs_takeover' | 'secure_form' | 'error' | 'suggestion';
  title: string;
  body: string;
  read: boolean;
  createdAt: IsoTime;
}

export interface AuditEvent {
  id: Id;
  userId: Id;
  botId?: Id;
  ts: IsoTime;
  kind: string;
  /** Never contains secrets. */
  detail: Record<string, unknown>;
}
