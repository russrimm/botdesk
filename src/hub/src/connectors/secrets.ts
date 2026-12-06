/**
 * Sealed credential storage for connectors. Header values, OAuth client registrations and tokens are encrypted with
 * `ctx.crypto` (envelope encryption, AAD `${userId}:${connectorId}:${accountId}:<field>`) and are only ever decrypted inside
 * the hub, at the moment a request to the MCP server is made. Nothing here is returned by an API, event or log.
 */
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Id } from '@botdesk/shared';
import type { HubContext } from '../context';
import type { SealedBlob } from '../security/crypto';
import { isoAt, type Now } from '../ports/features/util';

export const SECRET_COLLECTION = 'connector_secrets';
/** The account id of the connector's own (primary) credentials. */
export const DEFAULT_ACCOUNT = 'default';
/** Pseudo account holding the OAuth client registration shared by all accounts of a connector. */
const CLIENT_SLOT = '_client';

interface SecretDoc {
  id: string;
  userId: Id;
  connectorId: Id;
  accountId: string;
  headers?: SealedBlob;
  tokens?: SealedBlob;
  client?: SealedBlob;
  createdAt: string;
  updatedAt: string;
}

type Field = 'headers' | 'tokens' | 'client';

export class ConnectorSecrets {
  readonly #ctx: HubContext;
  readonly #now: Now;

  constructor(ctx: HubContext, now: Now) {
    this.#ctx = ctx;
    this.#now = now;
  }

  #id(connectorId: Id, accountId: string): string {
    return `${connectorId}:${accountId}`;
  }

  async #read<T>(
    userId: Id,
    connectorId: Id,
    accountId: string,
    field: Field,
  ): Promise<T | undefined> {
    const doc = await this.#ctx.store.get<SecretDoc>(
      SECRET_COLLECTION,
      this.#id(connectorId, accountId),
    );
    const blob = doc?.[field];
    if (!doc || doc.userId !== userId || !blob) return undefined;
    const secret = await this.#ctx.crypto.open(
      blob,
      `${userId}:${connectorId}:${accountId}:${field}`,
    );
    return JSON.parse(secret.reveal()) as T;
  }

  async #write(
    userId: Id,
    connectorId: Id,
    accountId: string,
    field: Field,
    value: unknown,
  ): Promise<void> {
    const id = this.#id(connectorId, accountId);
    const existing = await this.#ctx.store.get<SecretDoc>(SECRET_COLLECTION, id);
    const at = isoAt(this.#now());
    const sealed = await this.#ctx.crypto.seal(
      JSON.stringify(value),
      `${userId}:${connectorId}:${accountId}:${field}`,
    );
    await this.#ctx.store.put<SecretDoc>(SECRET_COLLECTION, {
      ...(existing ?? { id, userId, connectorId, accountId, createdAt: at }),
      [field]: sealed,
      updatedAt: at,
    });
  }

  async #drop(userId: Id, connectorId: Id, accountId: string, field: Field): Promise<void> {
    const id = this.#id(connectorId, accountId);
    const doc = await this.#ctx.store.get<SecretDoc>(SECRET_COLLECTION, id);
    if (!doc || doc.userId !== userId) return;
    const { [field]: _removed, ...rest } = doc;
    await this.#ctx.store.put<SecretDoc>(SECRET_COLLECTION, {
      ...rest,
      updatedAt: isoAt(this.#now()),
    });
  }

  getHeaders(
    userId: Id,
    connectorId: Id,
    accountId = DEFAULT_ACCOUNT,
  ): Promise<Record<string, string> | undefined> {
    return this.#read(userId, connectorId, accountId, 'headers');
  }

  putHeaders(
    userId: Id,
    connectorId: Id,
    accountId: string,
    headers: Record<string, string>,
  ): Promise<void> {
    return this.#write(userId, connectorId, accountId, 'headers', headers);
  }

  getTokens(
    userId: Id,
    connectorId: Id,
    accountId = DEFAULT_ACCOUNT,
  ): Promise<OAuthTokens | undefined> {
    return this.#read(userId, connectorId, accountId, 'tokens');
  }

  putTokens(userId: Id, connectorId: Id, accountId: string, tokens: OAuthTokens): Promise<void> {
    return this.#write(userId, connectorId, accountId, 'tokens', tokens);
  }

  dropTokens(userId: Id, connectorId: Id, accountId: string): Promise<void> {
    return this.#drop(userId, connectorId, accountId, 'tokens');
  }

  getClient(userId: Id, connectorId: Id): Promise<OAuthClientInformationMixed | undefined> {
    return this.#read(userId, connectorId, CLIENT_SLOT, 'client');
  }

  putClient(userId: Id, connectorId: Id, client: OAuthClientInformationMixed): Promise<void> {
    return this.#write(userId, connectorId, CLIENT_SLOT, 'client', client);
  }

  dropClient(userId: Id, connectorId: Id): Promise<void> {
    return this.#drop(userId, connectorId, CLIENT_SLOT, 'client');
  }

  /** Remove every credential of an account (or of the whole connector when `accountId` is omitted). */
  async deleteAccount(userId: Id, connectorId: Id, accountId: string): Promise<void> {
    await this.#ctx.store.delete(SECRET_COLLECTION, this.#id(connectorId, accountId));
  }

  async deleteConnector(userId: Id, connectorId: Id, accountIds: readonly string[]): Promise<void> {
    for (const accountId of [DEFAULT_ACCOUNT, CLIENT_SLOT, ...accountIds]) {
      await this.deleteAccount(userId, connectorId, accountId);
    }
  }
}
