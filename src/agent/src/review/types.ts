import type { ApprovalWarning, Id, NetworkPolicy, Rule } from '@botdesk/shared';

/** What kind of effect an action has. Drives the deterministic pre-pass and the approval card. */
export type ReviewCategory =
  /** Reads data only (search, fetch, list, snapshot). */
  | 'read'
  /** Opens a page or follows a link. */
  | 'navigate'
  /** Changes state without leaving the user's own scope (write a file, type into a field). */
  | 'write'
  /** Submits a form / confirms a dialog. */
  | 'form_submit'
  /** Sends an email or message to someone. */
  | 'send_message'
  | 'delete'
  | 'publish'
  | 'payment'
  | 'security_settings'
  /** Uploads a file to a website. */
  | 'upload'
  /** Runs a shell command. */
  | 'terminal'
  /** Creates or changes a routine / skill / other durable automation. */
  | 'automation'
  /** Places a phone call: shares facts with a third party, costs money and cannot be unsaid. Always needs the owner's approval. */
  | 'phone_call'
  /** Tries to reveal, copy or read credentials. Always denied. */
  | 'credential_access';

export type ReviewDecision = 'allow' | 'ask' | 'deny';

/** Where the decision came from (for audit and tests). */
export type ReviewSource = 'hard' | 'prepass' | 'model' | 'fallback' | 'disabled' | 'policy';

export interface ReviewRequest {
  /** Tool or action id, e.g. `email_send`, `computer.click`, `mcp__github__create_issue`. */
  tool: string;
  /** One human-readable line: what will happen. */
  summary: string;
  category: ReviewCategory;
  /** Sanitized arguments (never secrets). */
  args?: Record<string, unknown>;
  /** Page URL, host, path or command the action targets. */
  target?: string;
  /** URLs the action will navigate to or send data to. */
  urls?: string[];
  /** Outgoing content (email body, message text, shell command, typed text) scanned for credential exfiltration. */
  text?: string;
  /** True when `text` or `urls` leave the computer boundary (email, message, network request). */
  outgoing?: boolean;
  /** The user's own messages: the ONLY authoritative instructions. */
  userInstructions: string[];
  /** Names of outside sources ingested during this run (never their content). */
  untrustedSources: string[];
  /** Instruction-like text was seen in outside content during this run. */
  injectionSuspected?: boolean;
  background: boolean;
  /** `UserSettings.autoReview`. When false the model review is skipped; hard denies still apply. */
  autoReview: boolean;
  /** All of the user's rules (Ask first + Allow). */
  rules: Rule[];
  networkPolicy?: NetworkPolicy;
  /** A settings-level policy that always requires approval (for example `localExecution: 'ask'`). */
  forceAsk?: { reason: string; warnings?: ApprovalWarning[] };
}

export interface ReviewResult {
  decision: ReviewDecision;
  warnings: ApprovalWarning[];
  /** Every rule the reviewer matched (Ask first and Allow), restricted to rules that exist. */
  matchedRuleIds: Id[];
  /** The matched rules whose effect is Ask first. */
  matchedAskRuleIds: Id[];
  reason: string;
  source: ReviewSource;
  /** Whether the approval card may offer "Always allow". */
  offerAlways: boolean;
}
