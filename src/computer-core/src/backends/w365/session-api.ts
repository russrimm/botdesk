/**
 * Windows 365 for Agents session API (Computer-Get): Checkout and Checkin. Verified against
 * https://learn.microsoft.com/windows-365/agents/mcp-tool-overview#computer-get-session-checkout-and-checkin
 *
 *   POST   /api/pools/{poolId}/sessions?api-version=2.0   -> { sessionId, status, computerUrl, screenshareUrl, connectivityUrl }
 *   DELETE /api/sessions/{sessionId}?api-version=2.0      -> 204 (fire-and-forget)
 *
 * `x-ms-sessionId` (a UUID v4) is the idempotency key of Checkout, so a retry never allocates a second device, and must
 * repeat the session id on Checkin. The session kind is chosen by headers (`user-object-id`, `x-ms-authorization-auxiliary`).
 * Checkout may take 30 s while a device is assigned; clients should allow at least 35 s (FAQ).
 */
import { W365Error, httpFailure } from './errors';
import { httpSend, readText } from './http';
import type { CheckoutResult, SessionApiConfig, W365SessionApi } from './types';
import { isRecord } from './util';

export class HttpSessionApi implements W365SessionApi {
  constructor(
    private readonly config: SessionApiConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string): string {
    return `${this.config.base.replace(/\/+$/, '')}${path}?api-version=${encodeURIComponent(this.config.apiVersion)}`;
  }

  private async bearer(): Promise<string> {
    try {
      return `Bearer ${await this.config.getToken()}`;
    } catch {
      // The identity library's message can name tenants and accounts.
      throw new W365Error('Could not acquire a token for the Windows 365 for Agents service.', { kind: 'unauthorized', executed: 'no' });
    }
  }

  /** Headers that choose the session kind. */
  private async kindHeaders(): Promise<Record<string, string>> {
    const kind = this.config.sessionKind;
    if (!kind) return {};
    if (kind.kind === 'human') return { 'user-object-id': kind.userObjectId };
    let token: string;
    try {
      token = await kind.getAgentIdentityToken();
    } catch {
      throw new W365Error('Could not acquire the agent identity token for the Windows 365 for Agents service.', { kind: 'unauthorized', executed: 'no' });
    }
    return { 'x-ms-authorization-auxiliary': /^Bearer\s/i.test(token) ? token : `Bearer ${token}`, 'user-object-id': kind.agentUserId };
  }

  async checkout({ idempotencyKey }: { idempotencyKey: string }): Promise<CheckoutResult> {
    const headers: Record<string, string> = {
      ...this.config.headers,
      accept: 'application/json',
      authorization: await this.bearer(),
      'x-ms-sessionId': idempotencyKey,
      ...(await this.kindHeaders()),
    };
    const response = await httpSend(
      { method: 'POST', url: this.url(`/api/pools/${encodeURIComponent(this.config.poolId)}/sessions`), headers, timeoutMs: this.config.timeoutMs },
      this.fetchImpl,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw httpFailure(response.status, 'checkout');
    }
    let body: unknown;
    try {
      body = JSON.parse(await readText(response));
    } catch {
      throw new W365Error('The Windows 365 for Agents service sent an unreadable checkout response.', { kind: 'unavailable', executed: 'maybe' });
    }
    if (!isRecord(body) || typeof body['sessionId'] !== 'string' || typeof body['computerUrl'] !== 'string' || body['sessionId'] === '' || body['computerUrl'] === '') {
      throw new W365Error('The checkout response has no session id or computer URL.', { kind: 'unavailable', executed: 'maybe' });
    }
    const status = typeof body['status'] === 'string' ? body['status'] : undefined;
    // `status` is the provisioning result (for example `Succeeded`); anything else is not a usable session.
    if (status !== undefined && status.toLowerCase() !== 'succeeded') {
      throw new W365Error(`Checkout did not succeed (status: ${status.slice(0, 40)}).`, { kind: 'rejected', executed: 'maybe' });
    }
    return {
      sessionId: body['sessionId'],
      computerUrl: body['computerUrl'],
      screenshareUrl: typeof body['screenshareUrl'] === 'string' ? body['screenshareUrl'] : undefined,
      status,
    };
  }

  async checkin({ sessionId }: { sessionId: string }): Promise<void> {
    const headers: Record<string, string> = {
      ...this.config.headers,
      authorization: await this.bearer(),
      'x-ms-sessionId': sessionId,
    };
    const response = await httpSend(
      { method: 'DELETE', url: this.url(`/api/sessions/${encodeURIComponent(sessionId)}`), headers, timeoutMs: this.config.timeoutMs },
      this.fetchImpl,
    );
    await response.body?.cancel().catch(() => undefined);
    // 204: accepted. 404: already released or evicted, which is the state we wanted.
    if (response.ok || response.status === 404) return;
    throw httpFailure(response.status, 'checkin');
  }
}
