/**
 * OAuth for remote MCP connectors, following the MCP authorization specification (OAuth 2.1 authorization-code flow with
 * PKCE, RFC 9728 protected-resource discovery, RFC 8414 server metadata, RFC 7591 dynamic client registration and refresh
 * tokens) through the SDK's `OAuthClientProvider`. The SDK's `auth()` does discovery, registration, PKCE and token exchange;
 * this file supplies the storage and the CSRF protection the SDK leaves to the application:
 *
 *  - `state` is random (192 bits), bound to (user, connector, account, redirect URI), single use and short lived. Only its
 *    SHA-256 is stored. The callback rejects unknown, expired, replayed and cross-user states before any token exchange.
 *  - the PKCE code verifier is sealed with `ctx.crypto` while the flow is pending and deleted with the flow;
 *  - client registrations and tokens are sealed (see `secrets.ts`) and never leave the hub.
 */
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Id } from '@botdesk/shared';
import type { HubContext } from '../context';
import type { SealedBlob } from '../security/crypto';
import { isoAt, randomToken, sha256Hex, type Now } from '../ports/features/util';
import type { ConnectorSecrets } from './secrets';

export const FLOW_COLLECTION = 'connector_oauth_flows';
export const FLOW_TTL_SECONDS = 10 * 60;
export const OAUTH_CLIENT_NAME = 'BotDesk';

export interface OAuthFlowDoc {
  /** SHA-256 of the `state` value. */
  id: string;
  userId: Id;
  connectorId: Id;
  accountId: string;
  redirectUri: string;
  verifier?: SealedBlob;
  createdAt: string;
  expiresAt: string;
}

export const hashState = (state: string): string => sha256Hex(state);

export interface ProviderArgs {
  ctx: HubContext;
  secrets: ConnectorSecrets;
  now: Now;
  userId: Id;
  connectorId: Id;
  accountId: string;
  redirectUri: string;
  /**
   * `interactive`: starts a flow (state + verifier are persisted, the authorization URL is captured).
   * `passive`: used for ordinary connections; it only lets the SDK refresh tokens and records that sign-in is needed.
   */
  mode: 'interactive' | 'passive';
  /** The code verifier of a pending flow, when completing it. */
  verifier?: string;
  /** Start a fresh sign-in even though tokens exist (they stay until the new ones arrive). */
  ignoreExistingTokens?: boolean;
}

export class HubOAuthProvider implements OAuthClientProvider {
  /** Set when the SDK asked to send the user to the authorization server. */
  authorizationUrl?: URL;
  /** Set (passive mode) when the SDK found that the user must sign in again. */
  needsAuth = false;
  readonly #a: ProviderArgs;
  #stateHash?: string;

  constructor(args: ProviderArgs) {
    this.#a = args;
  }

  get redirectUrl(): string {
    return this.#a.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: OAUTH_CLIENT_NAME,
      redirect_uris: [this.#a.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // A public client protected by PKCE; a pre-registered confidential client brings its own secret.
      token_endpoint_auth_method: 'none',
    };
  }

  async state(): Promise<string> {
    const state = randomToken(24);
    if (this.#a.mode === 'interactive') {
      this.#stateHash = hashState(state);
      const at = this.#a.now();
      await this.#a.ctx.store.put<OAuthFlowDoc>(
        FLOW_COLLECTION,
        {
          id: this.#stateHash,
          userId: this.#a.userId,
          connectorId: this.#a.connectorId,
          accountId: this.#a.accountId,
          redirectUri: this.#a.redirectUri,
          createdAt: isoAt(at),
          expiresAt: isoAt(at + FLOW_TTL_SECONDS * 1000),
        },
        { ttlSeconds: FLOW_TTL_SECONDS },
      );
    }
    return state;
  }

  clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return this.#a.secrets.getClient(this.#a.userId, this.#a.connectorId);
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    if (this.#a.mode === 'interactive')
      await this.#a.secrets.putClient(this.#a.userId, this.#a.connectorId, info);
  }

  tokens(): Promise<OAuthTokens | undefined> {
    if (this.#a.ignoreExistingTokens) return Promise.resolve(undefined);
    return this.#a.secrets.getTokens(this.#a.userId, this.#a.connectorId, this.#a.accountId);
  }

  saveTokens(tokens: OAuthTokens): Promise<void> {
    return this.#a.secrets.putTokens(
      this.#a.userId,
      this.#a.connectorId,
      this.#a.accountId,
      tokens,
    );
  }

  redirectToAuthorization(url: URL): void {
    if (this.#a.mode === 'interactive') this.authorizationUrl = url;
    else this.needsAuth = true;
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    if (this.#a.mode !== 'interactive' || !this.#stateHash) return;
    const { ctx, userId, connectorId, accountId } = this.#a;
    const flow = await ctx.store.get<OAuthFlowDoc>(FLOW_COLLECTION, this.#stateHash);
    if (!flow) return;
    const sealed = await ctx.crypto.seal(
      verifier,
      `${userId}:${connectorId}:${accountId}:verifier`,
    );
    await ctx.store.put<OAuthFlowDoc>(
      FLOW_COLLECTION,
      { ...flow, verifier: sealed },
      { ttlSeconds: FLOW_TTL_SECONDS },
    );
  }

  codeVerifier(): string {
    if (!this.#a.verifier) throw new Error('No sign-in is in progress for this connector.');
    return this.#a.verifier;
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    const { secrets, userId, connectorId, accountId } = this.#a;
    if (scope === 'all' || scope === 'tokens')
      await secrets.dropTokens(userId, connectorId, accountId);
    if (scope === 'all' || scope === 'client') await secrets.dropClient(userId, connectorId);
  }
}

/**
 * Load and consume a pending flow by its `state`. Returns undefined for unknown, expired or already used states.
 * The flow is deleted first, so a replayed callback can never exchange the same code twice.
 */
export async function takeFlow(
  ctx: HubContext,
  state: string,
  now: Now,
): Promise<(OAuthFlowDoc & { verifierPlain?: string }) | undefined> {
  if (!state || state.length > 200) return undefined;
  const id = hashState(state);
  const flow = await ctx.store.get<OAuthFlowDoc>(FLOW_COLLECTION, id);
  if (!flow) return undefined;
  await ctx.store.delete(FLOW_COLLECTION, id);
  if (Date.parse(flow.expiresAt) < now()) return undefined;
  if (!flow.verifier) return flow;
  const verifier = await ctx.crypto.open(
    flow.verifier,
    `${flow.userId}:${flow.connectorId}:${flow.accountId}:verifier`,
  );
  return { ...flow, verifierPlain: verifier.reveal() };
}
