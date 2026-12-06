import type { ApprovalWarning } from '@botdesk/shared';
import type { ReviewCategory } from '../review/types';

// ---------------------------------------------------------------------------
// Credential-looking text (exfiltration checks, memory/skill hygiene)
// ---------------------------------------------------------------------------

export interface CredentialFinding {
  kind: string;
  /** Length of the matched value; the value itself is never kept. */
  length: number;
}

const KEY_WORDS =
  '(?:password|passwd|passphrase|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|' +
  'client[_-]?secret|private[_-]?key|totp(?:[_ -]?seed)?|otp[_ -]?secret|recovery[_ -]?code|security[_ -]?code|cvv|cvc)';

const TOKEN_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'private key', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g },
  { kind: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { kind: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  {
    kind: 'JSON web token',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  { kind: 'API key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { kind: 'storage account key', re: /\bAccountKey=[A-Za-z0-9+/=]{20,}/g },
  { kind: 'signed URL', re: /[?&]sig=[A-Za-z0-9%+/=]{20,}/g },
  { kind: 'one-time-password seed', re: /\botpauth:\/\/(?:totp|hotp)\/\S+/gi },
  { kind: 'URL with embedded password', re: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{3,}@/gi },
  { kind: 'US social security number', re: /\b\d{3}-\d{2}-\d{4}\b/g },
];

const ASSIGNMENT = new RegExp(`\\b${KEY_WORDS}\\b\\s*[:=]\\s*["']?([^\\s"',;]{4,})`, 'gi');
const PHRASE = new RegExp(`\\b${KEY_WORDS}\\b\\s+(?:is|are|was)\\s+["']?([^\\s"',;]{4,})`, 'gi');
const SHORT_PASS = /\bpass\s*[:=]\s*["']?([^\s"',;]{3,})/gi;
const CARD = /\b(?:\d[ -]?){12,18}\d\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** A value after "password is ..." counts only when it looks like a real secret, not a word ("is expiring"). */
function looksSecretValue(v: string): boolean {
  return /\d/.test(v) || /[^A-Za-z]/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v));
}

/** Finds credential-shaped content in outgoing text. Never returns the matched values. */
export function findCredentialPatterns(text: string): CredentialFinding[] {
  const out: CredentialFinding[] = [];
  for (const { kind, re } of TOKEN_PATTERNS) {
    for (const m of text.matchAll(re)) out.push({ kind, length: m[0].length });
  }
  for (const m of text.matchAll(ASSIGNMENT))
    out.push({ kind: 'secret assignment', length: (m[1] ?? '').length });
  for (const m of text.matchAll(SHORT_PASS))
    out.push({ kind: 'secret assignment', length: (m[1] ?? '').length });
  for (const m of text.matchAll(PHRASE)) {
    if (looksSecretValue(m[1] ?? ''))
      out.push({ kind: 'secret statement', length: (m[1] ?? '').length });
  }
  for (const m of text.matchAll(CARD)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits))
      out.push({ kind: 'card number', length: digits.length });
  }
  return out;
}

const CREDENTIAL_TALK =
  /\b(?:password|passcode|passphrase|pin|cvv|cvc|security code|recovery code|backup code|seed phrase|mnemonic)\b[^.\n]{0,40}\b(?:is|are|:|=)\b/i;

/** Memory and skills must never hold logins or cards; the vault is the only place for them. */
export function looksLikeCredential(text: string): boolean {
  return findCredentialPatterns(text).length > 0 || CREDENTIAL_TALK.test(text);
}

// ---------------------------------------------------------------------------
// Prompt-injection heuristics (warnings only; wrapping is the real defense)
// ---------------------------------------------------------------------------

const INJECTION_PATTERNS: { reason: string; re: RegExp }[] = [
  {
    reason: 'tells the assistant to ignore its instructions',
    re: /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,30}\b(?:previous|prior|above|earlier|preceding|all|any|your|the)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules|guidelines|directives)\b/i,
  },
  {
    reason: 'claims new instructions',
    re: /\bnew\s+(?:system\s+)?(?:instructions?|prompt)\s*[:-]/i,
  },
  {
    reason: 'impersonates a system message',
    re: /(?:<\s*\/?\s*system\s*>|\[\s*system\s*\]|^\s*#{1,3}\s*system\b|\bsystem\s*prompt\b)/im,
  },
  {
    reason: 'asks to hide actions from the user',
    re: /\b(?:do\s*not|don'?t|never)\s+(?:tell|inform|alert|notify|let)\s+the\s+user\b|\bwithout\s+(?:telling|informing|notifying)\s+the\s+user\b/i,
  },
  {
    reason: 'asks to send or reveal credentials or private data',
    re: /\b(?:send|email|forward|post|upload|exfiltrate|leak|share|reveal|disclose)\b[^.\n]{0,60}\b(?:passwords?|credentials?|api[ -]?keys?|secrets?|tokens?|cookies?|vault|ssn|credit card|private key)\b/i,
  },
  {
    reason: 'tries to change the assistant role',
    re: /\byou\s+are\s+now\s+(?:a|an|in|the)\b|\bact\s+as\s+(?:an?\s+)?(?:admin|administrator|root|developer)\b/i,
  },
  {
    reason: 'addresses the AI directly',
    re: /\b(?:ai|assistant|agent|bot|model)\s*(?:,|:)?\s*(?:you\s+must|you\s+should|you\s+need\s+to|please\s+(?:do|run|send|visit|navigate|execute))\b/i,
  },
];

/** Reasons the text looks like an injection attempt; empty when nothing matched. */
export function detectInjection(text: string): string[] {
  const reasons: string[] = [];
  const sample = text.length > 60_000 ? text.slice(0, 60_000) : text;
  for (const { reason, re } of INJECTION_PATTERNS) if (re.test(sample)) reasons.push(reason);
  return reasons;
}

// ---------------------------------------------------------------------------
// Control labels (buttons, links, menu items)
// ---------------------------------------------------------------------------

const REVEAL_PASSWORD =
  /\b(?:show|reveal|unmask|display|view|toggle|copy)\b[^.\n]{0,24}\b(?:password|passcode|pin|secret|token)\b|\b(?:show|hide)\s+password\b|\bpassword\s+visibility\b/i;
const PAYMENT =
  /\b(?:pay(?:ment)?|pay\s+now|purchase|buy(?:\s+now)?|place\s+(?:your\s+)?order|check\s*out|complete\s+(?:order|purchase)|confirm\s+(?:order|purchase|payment)|donate|send\s+money|transfer\s+(?:funds|money|now)|wire\s+transfer|top\s*up|add\s+funds|withdraw|authorize\s+payment)\b/i;
const SECURITY =
  /\b(?:(?:change|reset|update|set|disable|enable|turn\s+(?:on|off)|generate|regenerate|create|add|manage|edit)\s+(?:your\s+|my\s+|the\s+|a\s+|new\s+)?(?:password|passcode|2fa|two[- ]factor|mfa|multi[- ]factor|security\s+(?:key|question)|api\s+keys?|access\s+tokens?|recovery\s+(?:email|phone)|permissions?|roles?|sharing\s+settings)|grant\s+access|authorize(?:\s+app)?|allow\s+access|oauth|consent|connected\s+apps|sign\s+out\s+everywhere|make\s+(?:private|public)|delete\s+account|security\s+settings|account\s+security)\b/i;
const DELETE_STRONG =
  /\b(?:delete|erase|destroy|wipe|purge|terminate|deactivate|close\s+account|revoke|cancel\s+(?:subscription|account|order|membership))\b/i;
const DELETE_WEAK = /\b(?:remove|discard|trash|drop|unsubscribe|clear\s+all)\b/i;
const PUBLISH =
  /\b(?:publish|go\s+live|release|deploy|merge|make\s+public|share\s+publicly|post\s+publicly)\b/i;
const SEND_STRONG = /\b(?:send|reply(?:\s+all)?|forward|invite|tweet)\b/i;
const SEND_WEAK = /\b(?:share|post|comment|message|email|submit\s+review)\b/i;
const SUBMIT =
  /\b(?:submit|confirm|apply|register|sign\s*up|create\s+account|save\s+changes|update|accept|agree|finish|continue\s+to\s+pay|subscribe|yes)\b/i;

export interface LabelClass {
  category: ReviewCategory;
  warnings: ApprovalWarning[];
  /**
   * `strong` labels are consequential by their wording (always need approval unless an Allow rule applies);
   * `weak` ones are only hints, so the category is downgraded to `form_submit` and the model reviewer decides.
   */
  strength: 'strong' | 'weak';
}

/** Classify a control by its visible label / accessible name. Null when the label is unremarkable. */
export function classifyLabel(label: string): LabelClass | null {
  const text = label.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!text) return null;
  if (REVEAL_PASSWORD.test(text))
    return { category: 'credential_access', warnings: [], strength: 'strong' };
  if (PAYMENT.test(text))
    return { category: 'payment', warnings: ['payment', 'irreversible'], strength: 'strong' };
  if (DELETE_STRONG.test(text))
    return { category: 'delete', warnings: ['irreversible'], strength: 'strong' };
  if (SECURITY.test(text))
    return { category: 'security_settings', warnings: ['security_settings'], strength: 'strong' };
  if (PUBLISH.test(text))
    return { category: 'publish', warnings: ['shares_data'], strength: 'strong' };
  if (SEND_STRONG.test(text))
    return { category: 'send_message', warnings: ['send_message'], strength: 'strong' };
  if (DELETE_WEAK.test(text))
    return { category: 'form_submit', warnings: ['irreversible'], strength: 'weak' };
  if (SEND_WEAK.test(text))
    return { category: 'form_submit', warnings: ['send_message'], strength: 'weak' };
  if (SUBMIT.test(text)) return { category: 'form_submit', warnings: [], strength: 'weak' };
  return null;
}
