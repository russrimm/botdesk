/** Errors of the Windows 365 for Agents session API and per-session MCP endpoint. */
import { BotdeskError } from '@botdesk/shared';
import { clip } from './util';

export type W365FailureKind =
  | 'unauthorized'
  | 'forbidden'
  /** HTTP 404 on the MCP endpoint: the session was evicted or released. Re-acquire. */
  | 'session_lost'
  /** HTTP 503: the device is not ready yet (the call did not run). */
  | 'not_ready'
  | 'rate_limited'
  | 'conflict'
  | 'unavailable'
  | 'timeout'
  | 'rejected'
  /** A lost session was replaced; the failed action did not run on the new desktop. */
  | 'session_reset';

export interface W365ErrorDetail {
  kind: W365FailureKind;
  status?: number;
  tool?: string;
  /** `no`: known to have failed before the operation ran. `maybe`: it may have had an effect. */
  executed: 'no' | 'maybe';
}

/** A failed call. `message` is short and never carries request arguments or tokens. */
export class W365Error extends Error {
  readonly detail: W365ErrorDetail;

  constructor(message: string, detail: W365ErrorDetail) {
    super(clip(message));
    this.name = 'W365Error';
    this.detail = detail;
  }

  get kind(): W365FailureKind {
    return this.detail.kind;
  }
}

/** Error for an HTTP status. `context` tells a missing pool (checkout 404) from a lost session (MCP 404). */
export function httpFailure(status: number, context: 'checkout' | 'checkin' | 'mcp', tool?: string): W365Error {
  const base = { status, ...(tool ? { tool } : {}) };
  switch (status) {
    case 401:
      return new W365Error('The Windows 365 for Agents service rejected the credentials (401).', { ...base, kind: 'unauthorized', executed: 'no' });
    case 403:
      return new W365Error('The Windows 365 for Agents service denied access (403). Check that the caller is registered and assigned to the pool.', { ...base, kind: 'forbidden', executed: 'no' });
    case 404:
      return context === 'mcp'
        ? new W365Error('The Cloud PC session was not found (404): it was evicted or released.', { ...base, kind: 'session_lost', executed: 'no' })
        : new W365Error('The Cloud PC pool or session was not found (404).', { ...base, kind: 'rejected', executed: 'no' });
    case 409:
      return new W365Error('The session is in a conflicting state (409).', { ...base, kind: 'conflict', executed: 'no' });
    case 429:
      return new W365Error('The Windows 365 for Agents service is rate limiting requests (429).', { ...base, kind: 'rate_limited', executed: 'no' });
    case 503:
      return new W365Error(
        context === 'mcp' ? 'The Cloud PC is not ready yet (503).' : 'The Windows 365 for Agents service is temporarily unavailable (503).',
        { ...base, kind: context === 'mcp' ? 'not_ready' : 'unavailable', executed: 'no' },
      );
    default:
      if (status >= 500) return new W365Error(`The Windows 365 for Agents service failed (${status}).`, { ...base, kind: 'unavailable', executed: 'maybe' });
      return new W365Error(`The Windows 365 for Agents service rejected the request (${status}).`, { ...base, kind: 'rejected', executed: 'no' });
  }
}

/** Whether repeating the request is worthwhile (`idempotent` requests may repeat after ambiguous failures). */
export function isRetryable(error: W365Error, idempotent: boolean): boolean {
  switch (error.kind) {
    case 'rate_limited':
    case 'not_ready':
      return true;
    case 'unavailable':
    case 'timeout':
      return error.detail.executed === 'no' || idempotent;
    default:
      return false;
  }
}

/** A refusal with a message that is safe to show to a model (validation, unsupported combinations). */
export class ActionRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionRejected';
  }
}

/** The error that public methods throw (those that do not return result objects). */
export function toBotdeskError(error: unknown, what: string): BotdeskError {
  if (error instanceof BotdeskError) return error;
  if (error instanceof ActionRejected) return new BotdeskError('bad_request', error.message, 400);
  if (error instanceof W365Error) {
    const message = `${what} failed: ${error.message}`;
    switch (error.kind) {
      case 'unauthorized':
        return new BotdeskError('unauthorized', message, 401);
      case 'forbidden':
        return new BotdeskError('forbidden', message, 403);
      case 'rate_limited':
        return new BotdeskError('rate_limited', message, 429);
      default:
        return new BotdeskError('computer_unavailable', message, 503);
    }
  }
  return new BotdeskError('internal', `${what} failed.`, 500);
}

/** Text for result objects (`ActResult.error`, `SemanticResult.error`). */
export function failureText(error: unknown): string {
  if (error instanceof ActionRejected || error instanceof BotdeskError || error instanceof W365Error) return error.message;
  return 'The action failed.';
}
