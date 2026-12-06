/**
 * ACA dynamic-session helpers: the session identifier and the management API paths.
 * Verified on Learn (sessions-usage, sessions-custom-container, Dec 2026): requests go to the pool management endpoint
 * with `?identifier=<id>`, the path after the endpoint is forwarded to the container's target port, management calls live
 * under `/.management/*` with an `api-version`, and the token audience is `https://dynamicsessions.io`.
 */
import { createHmac } from 'node:crypto';
import { BotdeskError } from '@botdesk/shared';

export const SESSION_SCOPE = 'https://dynamicsessions.io/.default';
export const SESSION_API_VERSION = '2025-02-02-preview';

/** 4 to 128 characters: alphanumerics and | - & ^ % $ # ( ) { } [ ] ; < > */
const IDENTIFIER = /^[A-Za-z0-9|\-&^%$#(){}[\];<>]{4,128}$/;

export function isValidSessionIdentifier(identifier: string): boolean {
  return IDENTIFIER.test(identifier);
}

/**
 * An unguessable, stable identifier for a user's computer: HMAC-SHA-256 of the user and computer ids under a secret salt,
 * as hex (`bd-` + 64 hex characters). Sessions are reached by identifier, so it must not be derivable from public ids.
 */
export function deriveSessionIdentifier(salt: string, userId: string, computerId: string): string {
  if (salt.length < 16) throw new BotdeskError('bad_request', 'The session identifier salt must be a secret of at least 16 characters.', 400);
  const digest = createHmac('sha256', salt).update(`${userId}\n${computerId}`).digest('hex');
  return `bd-${digest}`;
}

export function managementUrl(endpoint: string, operation: 'getSession' | 'stopSession' | 'listSessions', identifier: string | undefined, apiVersion: string): string {
  const url = new URL(`${endpoint.replace(/\/+$/, '')}/.management/${operation}`);
  if (identifier !== undefined) url.searchParams.set('identifier', identifier);
  url.searchParams.set('api-version', apiVersion);
  return url.toString();
}
