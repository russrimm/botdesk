import { createHmac } from 'node:crypto';
import { safeEqual } from '../ports/features/util';

const hmacHex = (secret: string, data: string | Uint8Array): string =>
  createHmac('sha256', secret).update(data).digest('hex');

/** GitHub: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`. */
export function verifyGithubSignature(
  secret: string,
  rawBody: Uint8Array,
  header: string | undefined,
): boolean {
  if (!header?.startsWith('sha256=')) return false;
  return safeEqual(header, `sha256=${hmacHex(secret, rawBody)}`);
}

export const SLACK_MAX_AGE_SECONDS = 5 * 60;

/**
 * Slack: `X-Slack-Signature: v0=<hex HMAC-SHA256 of "v0:<timestamp>:<raw body>">` with `X-Slack-Request-Timestamp`.
 * Requests older (or newer) than five minutes are rejected so a captured request cannot be replayed later.
 */
export function verifySlackSignature(
  secret: string,
  rawBody: Uint8Array,
  timestamp: string | undefined,
  signature: string | undefined,
  nowMs: number,
): boolean {
  if (!timestamp || !signature?.startsWith('v0=') || !/^\d{9,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SLACK_MAX_AGE_SECONDS) return false;
  const base = Buffer.concat([Buffer.from(`v0:${timestamp}:`), Buffer.from(rawBody)]);
  return safeEqual(signature, `v0=${hmacHex(secret, base)}`);
}
