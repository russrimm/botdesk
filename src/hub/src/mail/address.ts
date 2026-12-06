/**
 * Bot mailbox address rules (mirrors the Grok Bot "agent email" rules):
 *  - `<name>@${MAIL_DOMAIN}`, name = lowercase letters, digits, dots, hyphens, underscores
 *  - starts and ends with a letter or digit, at most `LIMITS.mail.maxNameLength` characters
 *  - reserved words are refused, names are globally unique, one address per user, never reissued after release
 *  - plus-aliases (`name+receipts@...`) land in the same inbox and are recorded as the message `alias`
 * Consecutive dots are also refused: they are not valid in an unquoted local part.
 */
import { LIMITS } from '@botdesk/shared';

const NAME = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const normalizeName = (raw: string): string => raw.trim().toLowerCase();

/** A human-readable reason the name cannot be used, or undefined when it is acceptable. */
export function nameProblem(raw: string): string | undefined {
  const name = normalizeName(raw);
  if (!name) return 'Choose a name for the address.';
  if (name.length > LIMITS.mail.maxNameLength) {
    return `The name can be at most ${LIMITS.mail.maxNameLength} characters.`;
  }
  if (!NAME.test(name) || name.includes('..')) {
    return 'Use lowercase letters, digits, dots, hyphens and underscores; start and end with a letter or digit.';
  }
  if ((LIMITS.mail.reservedNames as readonly string[]).includes(name)) {
    return `"${name}" is reserved. Pick another name.`;
  }
  return undefined;
}

export const formatAddress = (name: string, domain: string): string =>
  `${name}@${domain.toLowerCase()}`;

export interface ParsedRecipient {
  /** The mailbox name (the part before `+` and `@`). */
  name: string;
  /** The plus-alias, when present. */
  alias?: string;
}

/** Split `name[+alias]@domain` for our domain; null for other domains or malformed addresses. */
export function parseRecipient(address: string, domain: string): ParsedRecipient | null {
  const raw = address.trim().toLowerCase();
  const at = raw.lastIndexOf('@');
  if (at <= 0 || raw.slice(at + 1) !== domain.toLowerCase()) return null;
  const local = raw.slice(0, at);
  const plus = local.indexOf('+');
  const name = plus < 0 ? local : local.slice(0, plus);
  const alias = plus < 0 ? undefined : local.slice(plus + 1);
  if (!NAME.test(name)) return null;
  if (alias !== undefined && !ALIAS.test(alias)) return { name };
  return { name, ...(alias ? { alias } : {}) };
}
