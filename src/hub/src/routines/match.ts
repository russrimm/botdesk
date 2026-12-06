import type { RoutineTrigger } from '@botdesk/shared';
import { addressOf } from '../ports/features/util';

type EmailTrigger = Extract<RoutineTrigger, { type: 'email' }>;

export interface EmailFacts {
  from: string;
  subject: string;
  alias?: string;
  authenticated: boolean;
}

/** Normalize a sender pattern: `alice@x.com`, `*@x.com`, `@x.com` or a bare domain `x.com`. Returns null when unusable. */
export function normalizeSenderPattern(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 254 || /[\s<>"',;]/.test(value)) return null;
  if (value.startsWith('*@') || value.startsWith('@')) {
    const domain = value.slice(value.indexOf('@') + 1);
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? `*@${domain}` : null;
  }
  if (value.includes('@')) return addressOf(value);
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(value) ? `*@${value}` : null;
}

/** True when `from` (a header value) matches one normalized sender pattern. */
export function senderMatches(pattern: string, from: string): boolean {
  const address = addressOf(from);
  if (!address) return false;
  if (pattern.startsWith('*@')) return address.endsWith(pattern.slice(1));
  return address === pattern;
}

/**
 * Does an inbound message fire this email trigger?
 *  - mail whose sender could not be authenticated is ignored unless the trigger opts in (`includeUnauthenticated`);
 *  - `senders` (up to 50): exact address, `*@domain`, `@domain` or a bare domain; none listed means any sender;
 *  - `subjectContains`: case-insensitive substring;
 *  - `alias`: the plus-alias the mail was sent to (`name+alias@`), case-insensitive.
 */
export function emailTriggerMatches(trigger: EmailTrigger, mail: EmailFacts): boolean {
  if (!mail.authenticated && !trigger.includeUnauthenticated) return false;
  if (trigger.senders && trigger.senders.length > 0) {
    const patterns = trigger.senders
      .map(normalizeSenderPattern)
      .filter((p): p is string => p !== null);
    if (!patterns.some((p) => senderMatches(p, mail.from))) return false;
  }
  if (
    trigger.subjectContains &&
    !mail.subject.toLowerCase().includes(trigger.subjectContains.toLowerCase())
  )
    return false;
  if (trigger.alias && (mail.alias ?? '').toLowerCase() !== trigger.alias.toLowerCase())
    return false;
  return true;
}

/** `*` matches any run of characters; everything else is literal. */
export function globMatches(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) return pattern === value;
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 's').test(value);
}

function lookup(subject: unknown, path: string): unknown {
  let current: unknown = subject;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * Structured `event` filter: every `path = pattern` pair must match. Paths are dotted lookups into the JSON payload plus the
 * pseudo-fields `event` (the event type) and `action`. Values compare as text; `*` is a wildcard.
 */
export function eventFilterMatches(
  filter: Record<string, string> | undefined,
  payload: unknown,
  pseudo: { event?: string; action?: string },
): boolean {
  for (const [path, pattern] of Object.entries(filter ?? {})) {
    let actual: unknown =
      path === 'event'
        ? pseudo.event
        : path === 'action'
          ? (pseudo.action ?? lookup(payload, 'action'))
          : lookup(payload, path);
    if (actual !== undefined && actual !== null && typeof actual === 'object')
      actual = JSON.stringify(actual);
    if (actual === undefined || actual === null || !globMatches(pattern, String(actual)))
      return false;
  }
  return true;
}
