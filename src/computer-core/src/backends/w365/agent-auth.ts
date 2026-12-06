/**
 * Tokens for an Entra agent user, for resources that act on the user's behalf (the Agent 365 Tooling Gateway).
 *
 * The documented credential for the Computer-Use MCP server is the token of an agent user: an Entra identity that is allowed to use a
 * Cloud PC agent pool. The exchange has three steps (the multi-instance protocol: the blueprint impersonates its child agent
 * identity), all `POST`s of a form-encoded body to `{authority}/{tenant}/oauth2/v2.0/token`:
 *  1. Blueprint token: the blueprint is the client; its credential is a managed identity token for `api://AzureADTokenExchange`, set up
 *     as a federated identity credential on the blueprint; `fmi_path` names the agent identity.
 *  2. Agent identity exchange token: the agent identity is the client and the blueprint token is its client assertion.
 *  3. Agent user token: `grant_type=user_fic` with the agent identity as the client, the blueprint token as its assertion, the agent
 *     user (`user_id` or `username`), and the exchange token as `user_federated_identity_credential`.
 * Sources:
 *  - https://learn.microsoft.com/microsoftteams/platform/concepts/agentic-identity/agent-factory/route-messages (appendix "Get an
 *    Agentic User token yourself")
 *  - https://learn.microsoft.com/entra/agent-id/agent-autonomous-app-oauth-flow
 *  - https://microsoft.github.io/entrabot/architecture/identity-and-token-flow/ (a Microsoft reference implementation, which also sends
 *    `requested_token_use=on_behalf_of` in step 3; Microsoft Entra ID does not need it, so it is left out.)
 * Microsoft recommends its SDKs (Microsoft.Identity.Web, the Entra ID Auth SDK sidecar) over hand-built requests. This module exists
 * because the hub is Node.js and the Teams appendix documents the requests for self-implementers; any other provider with the same
 * `() => Promise<string>` shape (for example one backed by the sidecar) can replace it. A single-instance blueprint (its client id is
 * the agent identity's) uses a different request and is refused. A delegated grant must authorize the agent identity to act as the
 * agent user for the resource.
 * Validated on 2026-12-06 against a live tenant: all three requests, for the scope of the Windows 365 for Agents MCP application
 * (`{audience}/Tools.ListInvoke.All`), with a temporary client secret in place of the managed identity assertion in the first one. The
 * managed identity as the blueprint's federated credential has not been exercised yet. (docs/BACKENDS-MICROSOFT.md)
 *
 * Tokens are never logged and never appear in errors.
 */
import { BotdeskError } from '@botdesk/shared';
import { W365Error } from './errors';
import type { W365FailureKind } from './errors';
import { NEVER_SENT, causeCode } from './http';
import { clip, isLoopbackHost, isRecord, sleep } from './util';

/** Scope of the two exchange tokens, and the audience of the managed identity assertion (public cloud). */
export const TOKEN_EXCHANGE_SCOPE = 'api://AzureADTokenExchange/.default';
export const DEFAULT_AUTHORITY = 'https://login.microsoftonline.com';
const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
/** Refreshed this long before expiry (or half the lifetime, for short tokens) so a call never carries a token about to expire. */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** A token this close to expiry is not served as a fallback when a refresh fails. */
const EXPIRY_GUARD_MS = 30_000;
/** After a failed refresh the still-valid token is served for this long before the next attempt. */
const RETRY_AFTER_FAILURE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_CHARS = 64 * 1024;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

export interface AgentUserTokenConfig {
  /** Directory (tenant) id, or a verified domain. */
  tenantId: string;
  /** Application (client) id of the agent identity blueprint. */
  blueprintId: string;
  /** Application (client) id of the agent identity created from the blueprint. */
  agentIdentityId: string;
  /** The agent user: its object id (a GUID) or its user principal name. */
  agentUser: string;
  /** Scope of the resource the token is for, for example `{audience}/.default` (see `ToolingManifest.json`). */
  scope: string;
  /**
   * The blueprint's credential: a managed identity token for `api://AzureADTokenExchange/.default`, with the managed identity added
   * as a federated identity credential on the blueprint (issuer `https://login.microsoftonline.com/{tenant}/v2.0`, subject the
   * identity's principal id, audience `api://AzureADTokenExchange`). Called for every exchange, so cache inside it.
   */
  getAssertion: () => Promise<string>;
  /** Default `https://login.microsoftonline.com`. Must be https unless it points at loopback (tests). */
  authority?: string;
  /** Replaces `fetch` (tests). */
  fetch?: typeof fetch;
  /** Replaces `Date.now` (tests). */
  now?: () => number;
  /** Deadline of one token request. Default 20 s. */
  timeoutMs?: number;
  /** Receives refresh diagnostics. Never carries tokens. */
  logger?: (level: 'debug' | 'warn', message: string, meta?: Record<string, unknown>) => void;
}

type Step = 'blueprint' | 'agent identity' | 'agent user';

/** A token provider that can drop a token the service rejected. */
export interface AgentUserTokenProvider {
  (): Promise<string>;
  /** Forgets the cached token (only when it is `rejected`, if given), so the next call runs the exchange again. */
  invalidate(rejected?: string): void;
}

interface IssuedToken {
  token: string;
  /** Lifetime in milliseconds. */
  lifetimeMs: number;
}

function requireGuid(name: string, value: string): string {
  if (!GUID.test(value.trim())) throw new BotdeskError('bad_request', `${name} must be a GUID.`, 400);
  return value.trim();
}

function validate(config: AgentUserTokenConfig): { tenantId: string; blueprintId: string; agentIdentityId: string; userParam: 'user_id' | 'username'; agentUser: string; scope: string; authority: string } {
  const tenantId = config.tenantId.trim();
  if (!TENANT.test(tenantId)) throw new BotdeskError('bad_request', 'The tenant id must be a GUID or a domain name.', 400);
  const blueprintId = requireGuid('The agent blueprint id', config.blueprintId);
  const agentIdentityId = requireGuid('The agent identity id', config.agentIdentityId);
  if (blueprintId.toLowerCase() === agentIdentityId.toLowerCase()) {
    throw new BotdeskError('bad_request', 'The blueprint and the agent identity must be different applications: a single-instance blueprint is not supported.', 400);
  }
  const agentUser = config.agentUser.trim();
  const isGuid = GUID.test(agentUser);
  if (!isGuid && !/^[^@\s]+@[^@\s]+$/.test(agentUser)) {
    throw new BotdeskError('bad_request', 'The agent user must be an object id (GUID) or a user principal name.', 400);
  }
  const scope = config.scope.trim();
  if (!scope || /\s/.test(scope)) throw new BotdeskError('bad_request', 'The token scope must be a single scope, for example {audience}/.default.', 400);
  const authority = (config.authority ?? DEFAULT_AUTHORITY).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(authority);
  } catch {
    throw new BotdeskError('bad_request', 'The token authority is not a valid URL.', 400);
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new BotdeskError('bad_request', 'The token authority must use https.', 400);
  }
  return { tenantId, blueprintId, agentIdentityId, userParam: isGuid ? 'user_id' : 'username', agentUser, scope, authority };
}

/** A message without tokens: the AADSTS code, the first sentence of the description, and the correlation id support asks for. */
function tokenFailure(step: Step, status: number, body: unknown): W365Error {
  const record = isRecord(body) ? body : {};
  const error = typeof record['error'] === 'string' ? record['error'] : undefined;
  const description = typeof record['error_description'] === 'string' ? record['error_description'] : '';
  const code = /AADSTS\d+/.exec(description)?.[0];
  const reason = clip((description.split(/\s*Trace ID:/i)[0] ?? '').replace(/^AADSTS\d+:\s*/, ''), 200);
  const correlation = typeof record['correlation_id'] === 'string' && GUID.test(record['correlation_id']) ? record['correlation_id'] : undefined;
  const label = code ?? error ?? `HTTP ${status}`;
  const message = `Microsoft Entra ID refused the ${step} token request (${label})${reason ? `: ${reason}` : '.'}${correlation ? ` Correlation ID ${correlation}.` : ''}`;
  const kind: W365FailureKind = status === 429 ? 'rate_limited' : status >= 500 ? 'unavailable' : 'unauthorized';
  return new W365Error(message, { kind, status, executed: 'no' });
}

/** Returns a function that yields a bearer token for the agent user, cached and refreshed before it expires. */
export function agentUserTokens(config: AgentUserTokenConfig): AgentUserTokenProvider {
  const settings = validate(config);
  const fetchImpl = config.fetch ?? fetch;
  const now = config.now ?? Date.now;
  const timeoutMs = config.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const log = config.logger ?? (() => undefined);
  const endpoint = `${settings.authority}/${encodeURIComponent(settings.tenantId)}/oauth2/v2.0/token`;

  async function post(step: Step, form: Record<string, string>): Promise<IssuedToken> {
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      text = await response.text();
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new W365Error(`Microsoft Entra ID did not answer the ${step} token request in time.`, { kind: 'timeout', executed: 'no' });
      }
      const code = causeCode(error);
      throw new W365Error(
        code && NEVER_SENT.has(code) ? 'Microsoft Entra ID could not be reached.' : `The ${step} token request to Microsoft Entra ID failed.`,
        { kind: 'unavailable', executed: 'no' },
      );
    }
    let body: unknown;
    try {
      body = text.length <= MAX_BODY_CHARS ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    // Entra can answer an error body without an error status, so a body with an error and no token is a failure either way.
    const failed = !response.ok || (isRecord(body) && typeof body['error'] === 'string' && typeof body['access_token'] !== 'string');
    if (failed) throw tokenFailure(step, response.status, body);
    const record = isRecord(body) ? body : {};
    const token = record['access_token'];
    const expiresIn = Number(record['expires_in']);
    if (typeof token !== 'string' || token === '' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new W365Error(`Microsoft Entra ID returned no usable ${step} token.`, { kind: 'unavailable', executed: 'no' });
    }
    return { token, lifetimeMs: expiresIn * 1000 };
  }

  async function exchange(): Promise<IssuedToken> {
    // The credential gets the same deadline as a token request: a stuck one must not hold every caller (the exchange is shared).
    let timedOut = false;
    const deadline = sleep(timeoutMs).then((): never => {
      timedOut = true;
      throw new Error('deadline');
    });
    // Whichever settles first, the other must never surface as an unhandled rejection (a credential may even throw synchronously).
    deadline.catch(() => undefined);
    let assertion: string;
    try {
      assertion = await Promise.race([config.getAssertion(), deadline]);
    } catch {
      throw new W365Error(
        timedOut ? `Timed out getting the managed identity token for ${TOKEN_EXCHANGE_SCOPE}.` : `Could not get the managed identity token for ${TOKEN_EXCHANGE_SCOPE}.`,
        { kind: timedOut ? 'timeout' : 'unauthorized', executed: 'no' },
      );
    }
    const blueprint = await post('blueprint', {
      client_id: settings.blueprintId,
      scope: TOKEN_EXCHANGE_SCOPE,
      fmi_path: settings.agentIdentityId,
      grant_type: 'client_credentials',
      client_assertion_type: JWT_BEARER,
      client_assertion: assertion,
    });
    const agentIdentity = await post('agent identity', {
      client_id: settings.agentIdentityId,
      scope: TOKEN_EXCHANGE_SCOPE,
      grant_type: 'client_credentials',
      client_assertion_type: JWT_BEARER,
      client_assertion: blueprint.token,
    });
    return post('agent user', {
      client_id: settings.agentIdentityId,
      scope: settings.scope,
      grant_type: 'user_fic',
      client_assertion_type: JWT_BEARER,
      client_assertion: blueprint.token,
      [settings.userParam]: settings.agentUser,
      user_federated_identity_credential: agentIdentity.token,
    });
  }

  let cached: { token: string; refreshAtMs: number; expiresAtMs: number } | undefined;
  let inflight: Promise<string> | undefined;

  async function refresh(): Promise<string> {
    try {
      const issued = await exchange();
      const issuedAt = now();
      const margin = Math.min(REFRESH_MARGIN_MS, issued.lifetimeMs / 2);
      cached = { token: issued.token, refreshAtMs: issuedAt + issued.lifetimeMs - margin, expiresAtMs: issuedAt + issued.lifetimeMs };
      log('debug', 'Refreshed the agent user token.', { lifetimeSeconds: Math.round(issued.lifetimeMs / 1000) });
      return issued.token;
    } catch (error) {
      const at = now();
      // An outage at Entra ID must not break a live session while its token is still good: keep serving it, and retry shortly.
      if (cached && at < cached.expiresAtMs - EXPIRY_GUARD_MS) {
        cached.refreshAtMs = Math.min(at + RETRY_AFTER_FAILURE_MS, cached.expiresAtMs - EXPIRY_GUARD_MS);
        log('warn', 'Refreshing the agent user token failed; serving the current one.', { reason: error instanceof Error ? clip(error.message, 160) : 'unknown' });
        return cached.token;
      }
      throw error;
    }
  }

  const get = (): Promise<string> => {
    const at = now();
    if (cached && at < cached.refreshAtMs) return Promise.resolve(cached.token);
    const flight = (inflight ??= refresh().finally(() => {
      inflight = undefined;
    }));
    // While the token is still good the refresh runs in the background and nobody waits for it (a slow or failing Microsoft Entra ID
    // must not stall live sessions); without a usable token the caller waits for the exchange.
    if (cached && at < cached.expiresAtMs - EXPIRY_GUARD_MS) {
      flight.catch(() => undefined);
      return Promise.resolve(cached.token);
    }
    return flight;
  };
  return Object.assign(get, {
    invalidate: (rejected?: string): void => {
      // A late rejection of an old token must not discard the replacement that other requests already use.
      if (cached && (rejected === undefined || cached.token === rejected)) cached = undefined;
    },
  });
}
