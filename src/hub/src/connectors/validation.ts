import { BotdeskError } from '@botdesk/shared';
import { assertSafeUrl } from '../ports/features/safe-http';

export const MAX_CONNECTORS_PER_USER = 25;
export const MAX_ACCOUNTS_PER_CONNECTOR = 10;
export const MAX_HEADERS = 20;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
/** Transport-level headers the MCP client manages itself. */
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);
/** Query parameters that smell like credentials: those belong in a header, which is stored encrypted and never shown. */
const SECRET_QUERY = /(?:key|token|secret|sig|signature|auth|password|passwd|pwd|credential)/i;

function bad(message: string): BotdeskError {
  return new BotdeskError('bad_request', message, 400);
}

/** Validate header names and values; values may be secrets, so errors never echo them. */
export function normalizeHeaders(
  input: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(input ?? {});
  if (entries.length > MAX_HEADERS)
    throw bad(`A connector can have at most ${MAX_HEADERS} headers.`);
  const seen = new Set<string>();
  for (const [name, raw] of entries) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name)) throw bad(`"${name.slice(0, 40)}" is not a valid header name.`);
    if (RESERVED_HEADERS.has(lower))
      throw bad(`The header "${name}" is managed by BotDesk and cannot be set.`);
    if (seen.has(lower)) throw bad(`The header "${name}" is listed twice.`);
    seen.add(lower);
    if (typeof raw !== 'string') throw bad(`The value of the header "${name}" must be text.`);
    let value = raw.trim();
    if (value.length === 0 || value.length > 4096)
      throw bad(`The value of the header "${name}" must be 1-4096 characters.`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(value))
      throw bad(`The value of the header "${name}" has invalid characters.`);
    // A bare token for Authorization means a bearer token.
    if (lower === 'authorization' && /^[A-Za-z0-9._~+/=-]+$/.test(value)) value = `Bearer ${value}`;
    out[name] = value;
  }
  return out;
}

export interface UrlPolicy {
  /** Allow private/loopback hosts and plain http (development and tests). */
  allowPrivate: boolean;
}

/** Validate a remote MCP server URL (https, public host, no embedded credentials or secret-looking query). */
export function assertConnectorUrl(raw: string, policy: UrlPolicy): URL {
  const url = assertSafeUrl(raw, {
    allowPrivate: policy.allowPrivate,
    protocols: policy.allowPrivate ? ['https:', 'http:'] : ['https:'],
  });
  for (const key of url.searchParams.keys()) {
    if (SECRET_QUERY.test(key)) {
      throw bad(
        'Put credentials in a header, not in the URL: headers are stored encrypted and never shown.',
      );
    }
  }
  if (url.hash) throw bad('The URL must not contain a fragment.');
  return url;
}

export function validateName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > 80) throw bad('The connector name must be 1-80 characters.');
  return name;
}

export function validateLabel(raw: string): string {
  const label = raw.trim().replace(/\s+/g, ' ');
  if (label.length < 1 || label.length > 40)
    throw bad('The account label must be 1-40 characters.');
  return label;
}

export function validateCommand(command: { command: string; args: string[] }): {
  command: string;
  args: string[];
} {
  const executable = command.command.trim();
  if (!executable || executable.length > 500) throw bad('The command must be 1-500 characters.');
  if (command.args.length > 50 || command.args.some((a) => a.length > 1000))
    throw bad('Too many or too long command arguments.');
  return { command: executable, args: [...command.args] };
}

/** Remove known secret values from text before it is stored or returned (server error messages can echo them). */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  return out;
}
