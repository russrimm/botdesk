import { findCredentialPatterns } from './patterns';

const MAX_STRING = 200;
const MAX_ITEMS = 20;
const SENSITIVE_KEY =
  /pass(?:word|code|wd)?|secret|token|api[_-]?key|authorization|cookie|credential|otp|totp|cvv|cvc|private[_-]?key/i;

/** Copy of a value that is safe to show on an approval card or in a log: long strings cut, credential-shaped data masked. */
export function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (findCredentialPatterns(value).length > 0) return '[redacted]';
    const plain = redactUrl(value);
    return plain.length > MAX_STRING ? `${plain.slice(0, MAX_STRING)}…` : plain;
  }
  if (depth >= 3) return '[…]';
  if (Array.isArray(value))
    return value.slice(0, MAX_ITEMS).map((v) => sanitizeValue(v, depth + 1));
  if (typeof value === 'object' && value !== undefined) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>).slice(0, MAX_ITEMS)) {
      out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

export function sanitizeArgs(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!args) return undefined;
  const clean = sanitizeValue(args);
  return clean && typeof clean === 'object' && !Array.isArray(clean)
    ? (clean as Record<string, unknown>)
    : undefined;
}

/** `https://host/path?token=abc#x` -> `https://host/path`. Non-URLs (commands, file paths) are returned unchanged. */
export function redactUrl(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  try {
    const u = new URL(value);
    return `${u.origin}${u.pathname}${u.search || u.hash ? '?…' : ''}`;
  } catch {
    return value;
  }
}

const SECRET_WORD =
  /(?:pass(?:word|code|wd)?|secret|token|api[ _-]?key|\botp\b|one[- ]time|verification code|security code|\bcvv\b|\bcvc\b|\bpin\b|card number)/i;
const INPUT_ROLE = /\b(?:textbox|searchbox|input|combobox|spinbutton)\b/i;
const LABELED_VALUE = /^(\s*(?:[-*]\s*)?[A-Za-z][A-Za-z0-9 _/-]{0,40}:\s*)\S.*$/;

/**
 * Mask the value part of input-control lines (accessibility snapshots, extracted form text) whose label says they hold
 * a secret. Backends should already mask password inputs; this is defense in depth so a leaky adapter cannot put a
 * password in front of the model.
 */
export function maskSecretInputs(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!SECRET_WORD.test(line)) return line;
      if (INPUT_ROLE.test(line)) {
        // `- textbox "Password" [ref=e2]: value` -> keep everything up to the colon that precedes the value
        const afterLabel = Math.max(line.lastIndexOf('"'), line.lastIndexOf(']'));
        const colon = line.indexOf(':', Math.max(0, afterLabel));
        return colon >= 0 ? `${line.slice(0, colon + 1)} [hidden]` : line;
      }
      const labeled = LABELED_VALUE.exec(line);
      if (labeled?.[1] && SECRET_WORD.test(labeled[1])) return `${labeled[1]}[hidden]`;
      return line;
    })
    .join('\n');
}
