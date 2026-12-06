/** Bearer-token authentication for the computer-server. */
import { createHash, timingSafeEqual } from 'node:crypto';

/** Constant-time equality of two strings of any length (both are hashed first, so the length does not leak). */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

type HeaderValue = string | string[] | undefined;

/**
 * The tokens a request presents: `Authorization: Bearer <token>`, and `X-Computer-Token: <token>` for hosts whose
 * ingress consumes the Authorization header (the sandbox port's Entra authentication, the session pool).
 */
export function presentedTokens(headers: Record<string, HeaderValue>): string[] {
  const first = (value: HeaderValue): string | undefined => (Array.isArray(value) ? value[0] : value);
  const tokens: string[] = [];
  const authorization = first(headers.authorization);
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) tokens.push(match[1].trim());
  }
  const direct = first(headers['x-computer-token']);
  if (direct?.trim()) tokens.push(direct.trim());
  return tokens;
}

/** True when no token is configured (the platform authenticates) or one of the presented tokens matches. */
export function isAuthorized(expected: string | undefined, headers: Record<string, HeaderValue>): boolean {
  if (!expected) return true;
  let ok = false;
  for (const token of presentedTokens(headers)) ok = safeEqual(token, expected) || ok;
  return ok;
}
