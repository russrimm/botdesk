/**
 * `AcaSessionProvisioner`: the computer-server in an ACA dynamic session (custom container pool). Sessions are ephemeral:
 * the pool allocates one on the first request that carries an `identifier`, destroys it after the cooldown without
 * requests, and drops its disk. State survives only through `persistAroundSession` (export before stop, import after start).
 * (unvalidated live: the pool exists in infra/modules/session-pool.bicep, but nothing was allocated against it here.)
 */
import { createHash } from 'node:crypto';
import { BotdeskError } from '@botdesk/shared';
import { createFetchTransport } from '../../remote/transport';
import type { Transport } from '../../remote/transport';
import type { AzureCredential } from '../aca-sandbox/sandbox-api';
import { cachedToken } from '../aca-sandbox/aca-sandbox-provisioner';
import type { ComputerProvisioner, ProvisionResult, ProvisionerStatus, ResetOptions } from '../types';
import { SESSION_API_VERSION, SESSION_SCOPE, deriveSessionIdentifier, isValidSessionIdentifier, managementUrl } from './session-api';

export interface AcaSessionProvisionerOptions {
  /** Pool management endpoint (env `SESSION_POOL_ENDPOINT`), for example `https://pool.env.eastus.azurecontainerapps.io`. */
  poolEndpoint: string;
  /** Explicit session identifier, or derive one from `userId`, `computerId` and `identifierSalt`. */
  identifier?: string;
  userId?: string;
  computerId?: string;
  /** Secret salt for the derived identifier (at least 16 characters). */
  identifierSalt?: string;
  /** Default: `DefaultAzureCredential`. The identity needs the "Azure ContainerApps Session Executor" role on the pool. */
  credential?: AzureCredential;
  /** `api-version` of the management calls. Default `2025-02-02-preview`. */
  apiVersion?: string;
  /** Extend the session's lifetime by calling /health at this interval while started (idle handling). Default off. */
  keepAliveMs?: number;
  /** Wait for allocation + container start. Default 240000 ms. */
  readyTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** What `getSession` answers (Learn: sessions-custom-container, "SessionView"). */
export interface SessionView {
  identifier: string;
  etag?: string;
  expiresAt?: string;
  createdAt?: string;
  lastAccessedAt?: string;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class AcaSessionProvisioner implements ComputerProvisioner {
  readonly kind = 'aca-session' as const;
  readonly identifier: string;

  private readonly options: AcaSessionProvisionerOptions;
  private readonly endpoint: string;
  private readonly apiVersion: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private credential: AzureCredential | undefined;
  private token: (() => Promise<string>) | undefined;
  private transport: Transport | undefined;
  private keepAlive: ReturnType<typeof setInterval> | undefined;
  private starting: Promise<ProvisionResult> | undefined;

  constructor(options: AcaSessionProvisionerOptions) {
    this.options = options;
    this.endpoint = options.poolEndpoint.replace(/\/+$/, '');
    const url = new URL(this.endpoint);
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    if (url.protocol !== 'https:' && !loopback) throw new BotdeskError('bad_request', 'The session pool endpoint must be https.', 400);
    this.apiVersion = options.apiVersion ?? SESSION_API_VERSION;
    this.doFetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.credential = options.credential;
    const identifier =
      options.identifier ??
      (options.userId && options.computerId && options.identifierSalt ? deriveSessionIdentifier(options.identifierSalt, options.userId, options.computerId) : undefined);
    if (!identifier) throw new BotdeskError('bad_request', 'Provide identifier, or userId + computerId + identifierSalt to derive one.', 400);
    if (!isValidSessionIdentifier(identifier)) {
      throw new BotdeskError('bad_request', 'The session identifier must be 4-128 characters: alphanumerics and | - & ^ % $ # ( ) { } [ ] ; < >.', 400);
    }
    this.identifier = identifier;
  }

  /** A non-reversible handle for logs and `ComputerRecord.resource`; the identifier itself grants access and stays private. */
  get sessionRef(): string {
    return createHash('sha256').update(this.identifier).digest('hex').slice(0, 12);
  }

  private async bearer(): Promise<string> {
    if (!this.token) {
      this.credential ??= new (await import('@azure/identity')).DefaultAzureCredential();
      this.token = cachedToken(this.credential, SESSION_SCOPE);
    }
    return this.token();
  }

  private makeTransport(): Transport {
    return createFetchTransport({
      baseUrl: this.endpoint,
      // The pool routes by `identifier`; everything after the endpoint is forwarded to the container's target port.
      query: { identifier: this.identifier },
      headers: async () => ({ authorization: `Bearer ${await this.bearer()}` }),
      fetch: this.doFetch,
      retries: 3,
      timeoutMs: 60_000,
    });
  }

  private async management(operation: 'getSession' | 'stopSession'): Promise<Response> {
    const response = await this.doFetch(managementUrl(this.endpoint, operation, this.identifier, this.apiVersion), {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.bearer()}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    return response;
  }

  /** The session, or undefined when it does not exist (never allocated, expired or stopped). */
  async getSession(): Promise<SessionView | undefined> {
    const response = await this.management('getSession');
    if (response.ok) return (await response.json()) as SessionView;
    const text = await response.text().catch(() => '');
    if (response.status === 400 && /SessionWithIdentifierNotFound/.test(text)) return undefined;
    if (response.status === 404) return undefined;
    throw new BotdeskError(response.status === 401 || response.status === 403 ? 'unauthorized' : 'computer_unavailable', `getSession failed (HTTP ${response.status}).`, response.status >= 500 ? 503 : response.status);
  }

  start(): Promise<ProvisionResult> {
    this.starting ??= this.doStart().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async doStart(): Promise<ProvisionResult> {
    const transport = this.makeTransport();
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? 240_000);
    // The first request allocates the session; until the container answers the pool or ingress returns 4xx/5xx.
    for (;;) {
      try {
        const response = await transport.fetch('/health', { timeoutMs: 20_000, retry: 'never' });
        if (response.ok) break;
        if (response.status === 401 || response.status === 403) {
          throw new BotdeskError('unauthorized', 'The pool refused the token. The Hub identity needs the "Azure ContainerApps Session Executor" role on the session pool.', 401);
        }
      } catch (error) {
        if (error instanceof BotdeskError && error.code === 'unauthorized') throw error;
      }
      if (Date.now() > deadline) throw new BotdeskError('computer_unavailable', 'The session did not become healthy in time (is the pool image running the computer-server on the target port?).', 503);
      await this.sleep(2000);
    }
    this.transport = transport;
    this.startKeepAlive();
    return { transport, resource: this.resource() };
  }

  private resource(): Record<string, string> {
    return { pool: new URL(this.endpoint).host, sessionRef: this.sessionRef };
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    const interval = this.options.keepAliveMs;
    if (!interval || interval <= 0 || !this.transport) return;
    const transport = this.transport;
    this.keepAlive = setInterval(() => {
      // Any request counts as activity; /health is the cheapest.
      void transport.fetch('/health', { timeoutMs: 15_000, retry: 'never' }).catch(() => undefined);
    }, interval);
    this.keepAlive.unref?.();
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = undefined;
  }

  /** Destroys the session and its disk. Export the state first (`persistAroundSession`) when it matters. */
  async stop(_opts?: { suspend?: boolean }): Promise<void> {
    this.stopKeepAlive();
    this.transport = undefined;
    const response = await this.management('stopSession');
    if (response.ok) return;
    const text = await response.text().catch(() => '');
    // Stopping a session that is already gone is not an error.
    if ((response.status === 400 && /SessionWithIdentifierNotFound/.test(text)) || response.status === 404) return;
    throw new BotdeskError('computer_unavailable', `stopSession failed (HTTP ${response.status}).`, 503);
  }

  async status(): Promise<ProvisionerStatus> {
    try {
      const session = await this.getSession();
      if (!session) return { state: 'stopped', detail: 'No session is allocated.', resource: this.resource() };
      return { state: 'running', ...(session.expiresAt ? { detail: `Session expires at ${session.expiresAt} unless it receives requests.` } : {}), resource: this.resource() };
    } catch (error) {
      return { state: 'error', detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** A fresh session: stops the current one and allocates a new one. Requires `confirm: true`. */
  async reset(opts: ResetOptions): Promise<ProvisionResult> {
    if (!opts?.confirm) throw new BotdeskError('bad_request', 'Resetting the computer destroys its session. Pass { confirm: true }.', 400);
    await this.stop();
    return this.start();
  }
}
