/** `fetch` with a deadline and error mapping shared by the session API and MCP clients. */
import { W365Error } from './errors';
import { isRecord } from './util';

/** Socket errors that prove the request never reached the service. */
export const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT']);

/** The Node error code of a failed `fetch` (it sits on `cause`). */
export function causeCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error['code'] === 'string') return error['code'];
  const cause = error['cause'];
  return isRecord(cause) && typeof cause['code'] === 'string' ? cause['code'] : undefined;
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Used in error metadata. */
  tool?: string;
}

/** Sends the request; network failures and deadlines reject with `W365Error`. HTTP statuses are returned as they are. */
export async function httpSend(request: HttpRequest, fetchImpl: typeof fetch = fetch): Promise<Response> {
  try {
    return await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: AbortSignal.timeout(request.timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    if (error instanceof W365Error) throw error;
    const name = error instanceof Error ? error.name : '';
    const base = request.tool ? { tool: request.tool } : {};
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new W365Error('The Windows 365 for Agents service did not answer in time.', { ...base, kind: 'timeout', executed: 'maybe' });
    }
    const code = causeCode(error);
    if (code && NEVER_SENT.has(code)) {
      throw new W365Error('The Windows 365 for Agents service could not be reached.', { ...base, kind: 'unavailable', executed: 'no' });
    }
    throw new W365Error('The connection to the Windows 365 for Agents service failed.', { ...base, kind: 'unavailable', executed: 'maybe' });
  }
}

export async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
