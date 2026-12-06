import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  BotdeskError,
  newId,
  type CatalogEntry,
  type Connector,
  type ConnectorToolInfo,
  type CustomConnectorInput,
  type Id,
} from '@botdesk/shared';
import {
  connectorToolName,
  type ConnectorCallRequest,
  type ConnectorCallResult,
  type ConnectorToolSpec,
} from '@botdesk/agent';
import type { HubContext } from '../context';
import type { ConnectorService, ConnectorToolDef } from '../services/types';
import { audit, publish } from '../ports/features/core-services';
import { createSafeFetch, type SafeFetch } from '../ports/features/safe-http';
import { errorMessage, isoAt, oneLine, systemNow, type Now } from '../ports/features/util';
import { CATALOG, findCatalogEntry } from './catalog';
import { McpConnection, UnauthorizedError, type McpTarget, type McpToolInfo } from './mcp-client';
import { HubOAuthProvider, FLOW_COLLECTION, takeFlow } from './oauth';
import { ConnectorSecrets, DEFAULT_ACCOUNT } from './secrets';
import {
  MAX_ACCOUNTS_PER_CONNECTOR,
  MAX_CONNECTORS_PER_USER,
  assertConnectorUrl,
  normalizeHeaders,
  redactSecrets,
  validateCommand,
  validateLabel,
  validateName,
} from './validation';

export const CONNECTOR_COLLECTION = 'connectors';

const TOOL_CACHE_MS = 5 * 60_000;
/** After a failed connection, `listToolSpecs` does not retry for this long (an explicit refresh always retries). */
const FAILURE_BACKOFF_MS = 60_000;
const MAX_DESCRIPTION_CHARS = 1000;

interface AccountState {
  status: Connector['status'];
  error?: string;
}

/** Stored connector: the public `Connector` plus per-account state. Secrets live in `connector_secrets`, never here. */
interface ConnectorDoc extends Connector {
  updatedAt: string;
  accountStates?: Record<string, AccountState>;
}

interface PoolEntry {
  connection: McpConnection;
  tools?: { at: number; list: McpToolInfo[] };
}

export interface ConnectorServiceOptions {
  now?: Now;
  /** Allow private/loopback connector URLs and plain http (tests; `ALLOW_PRIVATE_CONNECTOR_URLS` in development). */
  allowPrivateUrls?: boolean;
  /** Allow `mcp-command` connectors (`ALLOW_LOCAL_COMMAND_CONNECTORS`, development only). */
  allowLocalCommands?: boolean;
  fetch?: SafeFetch;
}

const STUB_REDIRECT = 'http://localhost/api/connectors/oauth/callback';

const publicConnector = (doc: ConnectorDoc): Connector => ({
  id: doc.id,
  userId: doc.userId,
  name: doc.name,
  kind: doc.kind,
  ...(doc.catalogId ? { catalogId: doc.catalogId } : {}),
  ...(doc.url ? { url: doc.url } : {}),
  ...(doc.headerNames?.length ? { headerNames: doc.headerNames } : {}),
  ...(doc.command ? { command: doc.command } : {}),
  authType: doc.authType,
  status: doc.status,
  ...(doc.error ? { error: doc.error } : {}),
  tools: doc.tools,
  accounts: doc.accounts,
  createdAt: doc.createdAt,
});

const statusCode = (err: unknown): number | undefined => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
};

export class ConnectorServiceImpl implements ConnectorService {
  readonly #ctx: HubContext;
  readonly #now: Now;
  readonly #allowPrivate: boolean;
  readonly #allowCommands: boolean;
  readonly #fetch: SafeFetch;
  readonly #secrets: ConnectorSecrets;
  readonly #pool = new Map<string, PoolEntry>();
  readonly #connecting = new Map<string, Promise<McpConnection>>();
  readonly #failedAt = new Map<string, number>();

  constructor(ctx: HubContext, options: ConnectorServiceOptions = {}) {
    this.#ctx = ctx;
    this.#now = options.now ?? systemNow;
    this.#allowPrivate = options.allowPrivateUrls ?? false;
    this.#allowCommands = options.allowLocalCommands ?? false;
    this.#fetch =
      options.fetch ??
      createSafeFetch({
        allowPrivate: this.#allowPrivate,
        protocols: this.#allowPrivate ? ['https:', 'http:'] : ['https:'],
      });
    this.#secrets = new ConnectorSecrets(ctx, this.#now);
  }

  // --- catalog and listing --------------------------------------------------

  catalog(): CatalogEntry[] {
    return CATALOG.map((entry) => ({ ...entry }));
  }

  async list(userId: Id): Promise<Connector[]> {
    return (await this.#docs(userId)).map(publicConnector);
  }

  async get(userId: Id, connectorId: Id): Promise<Connector> {
    return publicConnector(await this.#doc(userId, connectorId));
  }

  async #docs(userId: Id): Promise<ConnectorDoc[]> {
    return this.#ctx.store.list<ConnectorDoc>(CONNECTOR_COLLECTION, {
      userId,
      orderBy: { field: 'createdAt' },
    });
  }

  async #doc(userId: Id, connectorId: Id): Promise<ConnectorDoc> {
    const doc = await this.#ctx.store.get<ConnectorDoc>(CONNECTOR_COLLECTION, connectorId);
    if (!doc || doc.userId !== userId)
      throw new BotdeskError('not_found', 'Connector not found', 404);
    return doc;
  }

  async #save(doc: ConnectorDoc, publishEvent = true): Promise<ConnectorDoc> {
    const next = { ...doc, updatedAt: isoAt(this.#now()) };
    await this.#ctx.store.put(CONNECTOR_COLLECTION, next);
    if (publishEvent)
      publish(this.#ctx, doc.userId, {
        type: 'connector.updated',
        connector: publicConnector(next),
      });
    return next;
  }

  // --- creation -------------------------------------------------------------

  async #checkQuota(userId: Id, name: string, catalogId?: string): Promise<void> {
    const existing = await this.#docs(userId);
    if (existing.length >= MAX_CONNECTORS_PER_USER) {
      throw new BotdeskError(
        'limit_exceeded',
        `You can add at most ${MAX_CONNECTORS_PER_USER} connectors.`,
        400,
      );
    }
    if (existing.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      throw new BotdeskError('conflict', `You already have a connector named "${name}".`, 409);
    }
    if (catalogId && existing.some((c) => c.catalogId === catalogId)) {
      throw new BotdeskError('conflict', 'That connector is already installed.', 409);
    }
  }

  async installCatalog(userId: Id, catalogId: string): Promise<Connector> {
    const entry: CatalogEntry | undefined = findCatalogEntry(catalogId);
    if (!entry) throw new BotdeskError('not_found', 'That connector is not in the catalog.', 404);
    await this.#checkQuota(userId, entry.name, entry.id);
    return this.#create(userId, {
      name: entry.name,
      kind: 'catalog',
      catalogId: entry.id,
      url: assertConnectorUrl(entry.url, { allowPrivate: this.#allowPrivate }).href,
      authType: entry.authType,
    });
  }

  async createCustom(userId: Id, input: CustomConnectorInput): Promise<Connector> {
    const name = validateName(input.name);
    await this.#checkQuota(userId, name);
    if (input.kind === 'mcp-command') {
      if (!this.#allowCommands) {
        throw new BotdeskError(
          'policy_denied',
          'Local command connectors are not supported in this build: they would run a program on the hub host. Use a remote MCP server URL instead.',
          403,
        );
      }
      if (!input.command)
        throw new BotdeskError('bad_request', 'A command connector needs a command.', 400);
      return this.#create(userId, {
        name,
        kind: 'mcp-command',
        command: validateCommand(input.command),
        authType: 'none',
      });
    }
    if (!input.url) throw new BotdeskError('bad_request', 'A remote connector needs a URL.', 400);
    const url = assertConnectorUrl(input.url, { allowPrivate: this.#allowPrivate }).href;
    const headers =
      input.headers && Object.keys(input.headers).length > 0
        ? normalizeHeaders(input.headers)
        : undefined;
    return this.#create(userId, {
      name,
      kind: 'mcp-remote',
      url,
      authType: headers ? 'headers' : input.oauth ? 'oauth' : 'none',
      ...(headers ? { headers } : {}),
      ...(input.oauth && !headers ? { oauth: input.oauth } : {}),
    });
  }

  async #create(
    userId: Id,
    spec: {
      name: string;
      kind: Connector['kind'];
      catalogId?: string;
      url?: string;
      command?: { command: string; args: string[] };
      authType: Connector['authType'];
      headers?: Record<string, string>;
      oauth?: { clientId?: string; clientSecret?: string };
    },
  ): Promise<Connector> {
    const at = isoAt(this.#now());
    const id = newId('con');
    let doc: ConnectorDoc = {
      id,
      userId,
      name: spec.name,
      kind: spec.kind,
      ...(spec.catalogId ? { catalogId: spec.catalogId } : {}),
      ...(spec.url ? { url: spec.url } : {}),
      ...(spec.headers ? { headerNames: Object.keys(spec.headers) } : {}),
      ...(spec.command ? { command: spec.command } : {}),
      authType: spec.authType,
      status: spec.authType === 'none' ? 'connected' : 'needs_auth',
      tools: [],
      accounts: [],
      createdAt: at,
      updatedAt: at,
    };
    if (spec.headers) await this.#secrets.putHeaders(userId, id, DEFAULT_ACCOUNT, spec.headers);
    if (spec.oauth?.clientId) {
      await this.#secrets.putClient(userId, id, {
        client_id: spec.oauth.clientId,
        ...(spec.oauth.clientSecret ? { client_secret: spec.oauth.clientSecret } : {}),
      });
    }
    await this.#ctx.store.put(CONNECTOR_COLLECTION, doc);
    await audit(this.#ctx, userId, 'connector.created', {
      connectorId: id,
      kind: spec.kind,
      authType: spec.authType,
      ...(spec.catalogId ? { catalogId: spec.catalogId } : {}),
    });
    // Connect right away when the credentials are in place, so the user sees the real status and tool list.
    if (spec.authType === 'none' || spec.headers) doc = await this.#probe(doc);
    else publish(this.#ctx, userId, { type: 'connector.updated', connector: publicConnector(doc) });
    return publicConnector(doc);
  }

  // --- connections ----------------------------------------------------------

  #key(connectorId: Id, accountId: string): string {
    return `${connectorId}:${accountId}`;
  }

  async #target(doc: ConnectorDoc, accountId: string): Promise<McpTarget> {
    if (doc.kind === 'mcp-command') {
      if (!this.#allowCommands || !doc.command) {
        throw new BotdeskError(
          'policy_denied',
          'Local command connectors are disabled in this build.',
          403,
        );
      }
      return { command: doc.command };
    }
    if (!doc.url) throw new BotdeskError('bad_request', 'This connector has no URL.', 400);
    // Validated again on every connect: policy may have changed since the connector was saved.
    const url = assertConnectorUrl(doc.url, { allowPrivate: this.#allowPrivate });
    if (doc.authType === 'headers') {
      const headers = await this.#secrets.getHeaders(doc.userId, doc.id, accountId);
      if (!headers) throw new UnauthorizedError('No credentials are stored for this account.');
      return { url, headers };
    }
    if (doc.authType === 'oauth') {
      if (!(await this.#secrets.getTokens(doc.userId, doc.id, accountId)))
        throw new UnauthorizedError('Sign-in required.');
      const authProvider = new HubOAuthProvider({
        ctx: this.#ctx,
        secrets: this.#secrets,
        now: this.#now,
        userId: doc.userId,
        connectorId: doc.id,
        accountId,
        redirectUri: STUB_REDIRECT,
        mode: 'passive',
      });
      return { url, authProvider };
    }
    return { url };
  }

  async #connection(doc: ConnectorDoc, accountId: string): Promise<PoolEntry> {
    const key = this.#key(doc.id, accountId);
    const existing = this.#pool.get(key);
    if (existing && !existing.connection.closed) return existing;
    let pending = this.#connecting.get(key);
    if (!pending) {
      pending = (async () =>
        McpConnection.connect(await this.#target(doc, accountId), {
          fetch: this.#fetch,
        }))().finally(() => {
        this.#connecting.delete(key);
      });
      this.#connecting.set(key, pending);
    }
    const connection = await pending;
    const entry: PoolEntry = { connection };
    this.#pool.set(key, entry);
    connection.onClose = () => {
      if (this.#pool.get(key) === entry) this.#pool.delete(key);
    };
    return entry;
  }

  async #drop(connectorId: Id, accountId?: string): Promise<void> {
    for (const [key, entry] of [...this.#pool]) {
      if (
        key.startsWith(`${connectorId}:`) &&
        (accountId === undefined || key === this.#key(connectorId, accountId))
      ) {
        this.#pool.delete(key);
        await entry.connection.close();
      }
    }
  }

  #secretsOf(headers: Record<string, string> | undefined): string[] {
    return headers ? Object.values(headers).flatMap((v) => [v, v.replace(/^Bearer\s+/i, '')]) : [];
  }

  /** Map a failure to a connector status and a safe message (server text can echo credentials, so it is redacted). */
  async #classify(doc: ConnectorDoc, accountId: string, err: unknown): Promise<AccountState> {
    const headers =
      doc.authType === 'headers'
        ? await this.#secrets.getHeaders(doc.userId, doc.id, accountId).catch(() => undefined)
        : undefined;
    const code = statusCode(err);
    if (err instanceof UnauthorizedError || code === 401 || code === 403) {
      return {
        status: 'needs_auth',
        error:
          doc.authType === 'oauth'
            ? 'Sign in again to keep using this connector.'
            : 'The server rejected the credentials.',
      };
    }
    if (err instanceof BotdeskError && err.code === 'policy_denied')
      return { status: 'disabled', error: err.message };
    return {
      status: 'error',
      error: oneLine(redactSecrets(errorMessage(err, 300), this.#secretsOf(headers)), 200),
    };
  }

  /** Connect, list tools and record the outcome on the connector (status, error, tool list). */
  async #probe(doc: ConnectorDoc): Promise<ConnectorDoc> {
    const states: Record<string, AccountState> = { ...(doc.accountStates ?? {}) };
    let tools: ConnectorToolInfo[] = doc.tools;
    let authType = doc.authType;
    for (const accountId of [DEFAULT_ACCOUNT, ...doc.accounts.map((a) => a.id)]) {
      try {
        const entry = await this.#connection(doc, accountId);
        const list = await entry.connection.listTools();
        entry.tools = { at: this.#now(), list };
        states[accountId] = { status: 'connected' };
        this.#failedAt.delete(this.#key(doc.id, accountId));
        if (accountId === DEFAULT_ACCOUNT)
          tools = list.map((t) => ({
            name: t.name,
            ...(t.description ? { description: oneLine(t.description, 300) } : {}),
          }));
      } catch (err) {
        await this.#drop(doc.id, accountId);
        const state = await this.#classify(doc, accountId, err);
        // A server that demands credentials from a connector saved as "none" speaks OAuth (MCP authorization spec).
        if (
          state.status === 'needs_auth' &&
          doc.authType === 'none' &&
          accountId === DEFAULT_ACCOUNT
        )
          authType = 'oauth';
        states[accountId] = state;
        this.#failedAt.set(this.#key(doc.id, accountId), this.#now());
      }
    }
    const primary = states[DEFAULT_ACCOUNT] ?? { status: 'connected' as const };
    const { error: _old, ...rest } = doc;
    return this.#save({
      ...rest,
      authType,
      tools,
      status: primary.status,
      ...(primary.error ? { error: primary.error } : {}),
      accountStates: states,
    });
  }

  async refresh(userId: Id, connectorId: Id): Promise<Connector> {
    const doc = await this.#doc(userId, connectorId);
    await this.#drop(connectorId);
    for (const accountId of [DEFAULT_ACCOUNT, ...doc.accounts.map((a) => a.id)])
      this.#failedAt.delete(this.#key(connectorId, accountId));
    return publicConnector(await this.#probe(doc));
  }

  async remove(userId: Id, connectorId: Id): Promise<void> {
    const doc = await this.#doc(userId, connectorId);
    await this.#drop(connectorId);
    await this.#secrets.deleteConnector(
      userId,
      connectorId,
      doc.accounts.map((a) => a.id),
    );
    await this.#ctx.store.deleteWhere(FLOW_COLLECTION, { where: { connectorId } });
    await this.#ctx.store.delete(CONNECTOR_COLLECTION, connectorId);
    publish(this.#ctx, userId, { type: 'connector.deleted', connectorId });
    await audit(this.#ctx, userId, 'connector.deleted', { connectorId });
  }

  async closeAll(): Promise<void> {
    const entries = [...this.#pool.values()];
    this.#pool.clear();
    await Promise.all(entries.map((e) => e.connection.close()));
  }

  // --- accounts and OAuth ---------------------------------------------------

  async addAccount(
    userId: Id,
    connectorId: Id,
    rawLabel: string,
    headers?: Record<string, string>,
  ): Promise<Connector> {
    const doc = await this.#doc(userId, connectorId);
    if (doc.authType === 'none') {
      throw new BotdeskError(
        'bad_request',
        'This connector does not use sign-in, so it has no extra accounts.',
        400,
      );
    }
    const label = validateLabel(rawLabel);
    if (doc.accounts.length >= MAX_ACCOUNTS_PER_CONNECTOR) {
      throw new BotdeskError(
        'limit_exceeded',
        `A connector can have at most ${MAX_ACCOUNTS_PER_CONNECTOR} extra accounts.`,
        400,
      );
    }
    if (doc.accounts.some((a) => a.label.toLowerCase() === label.toLowerCase())) {
      throw new BotdeskError('conflict', `There is already an account labeled "${label}".`, 409);
    }
    const accountId = newId('acct');
    const clean = doc.authType === 'headers' && headers ? normalizeHeaders(headers) : undefined;
    if (clean) await this.#secrets.putHeaders(userId, connectorId, accountId, clean);
    const states = { ...(doc.accountStates ?? {}), [accountId]: { status: 'needs_auth' as const } };
    const saved = await this.#save({
      ...doc,
      accounts: [...doc.accounts, { id: accountId, label }],
      accountStates: states,
    });
    await audit(this.#ctx, userId, 'connector.account.added', { connectorId });
    return publicConnector(clean ? await this.#probe(saved) : saved);
  }

  /**
   * Begin the OAuth authorization-code flow. `redirectUri` is the hub's callback URL as the browser reaches it.
   * Without `accountId` the first account that has no tokens yet is signed in (the connector's own account first, then
   * extra accounts in the order they were added); when every account has tokens, the connector's own account signs in again.
   * This lets the PWA's single "Sign in" button serve extra accounts too.
   */
  async startAuth(
    userId: Id,
    connectorId: Id,
    options: { redirectUri: string; accountId?: string },
  ): Promise<{ authUrl: string }> {
    const doc = await this.#doc(userId, connectorId);
    if (doc.authType === 'headers') {
      throw new BotdeskError(
        'bad_request',
        `${doc.name} uses an API key, not OAuth. Remove it and add it again as a custom connector with the key in a header.`,
        400,
      );
    }
    if (doc.authType !== 'oauth' || !doc.url) {
      throw new BotdeskError('bad_request', 'This connector does not use sign-in.', 400);
    }
    let accountId = options.accountId;
    if (accountId === undefined) {
      accountId = DEFAULT_ACCOUNT;
      for (const candidate of [DEFAULT_ACCOUNT, ...doc.accounts.map((a) => a.id)]) {
        if (!(await this.#secrets.getTokens(userId, connectorId, candidate))) {
          accountId = candidate;
          break;
        }
      }
    } else if (accountId !== DEFAULT_ACCOUNT && !doc.accounts.some((a) => a.id === accountId)) {
      throw new BotdeskError('not_found', 'Account not found', 404);
    }
    const url = assertConnectorUrl(doc.url, { allowPrivate: this.#allowPrivate });
    // Signing in again starts a fresh flow; existing tokens stay in place until the new ones arrive.
    const provider = new HubOAuthProvider({
      ctx: this.#ctx,
      secrets: this.#secrets,
      now: this.#now,
      userId,
      connectorId,
      accountId,
      redirectUri: options.redirectUri,
      mode: 'interactive',
      ignoreExistingTokens: true,
    });
    let result: Awaited<ReturnType<typeof auth>>;
    try {
      result = await auth(provider, { serverUrl: url, fetchFn: this.#fetch });
    } catch (err) {
      throw new BotdeskError(
        'bad_request',
        `Sign-in could not be started: ${oneLine(errorMessage(err, 200), 200)}. If the server does not support automatic registration, add the connector with a client ID and secret.`,
        400,
      );
    }
    if (result !== 'REDIRECT' || !provider.authorizationUrl) {
      throw new BotdeskError('internal', 'The server did not return an authorization URL.', 502);
    }
    await audit(this.#ctx, userId, 'connector.auth.started', { connectorId });
    return { authUrl: provider.authorizationUrl.toString() };
  }

  /**
   * Finish the flow from the browser callback. `state` is validated (known, unexpired, unused, same user) BEFORE the code is
   * exchanged; the flow is consumed even when the exchange fails.
   */
  async completeAuth(args: {
    state: string;
    code?: string;
    error?: string;
    userId?: Id;
  }): Promise<Connector> {
    const flow = await takeFlow(this.#ctx, args.state, this.#now);
    if (!flow)
      throw new BotdeskError(
        'bad_request',
        'This sign-in link is invalid or has expired. Start again from BotDesk.',
        400,
      );
    if (args.userId && args.userId !== flow.userId) {
      throw new BotdeskError('forbidden', 'This sign-in was started by a different user.', 403);
    }
    const doc = await this.#doc(flow.userId, flow.connectorId);
    if (args.error || !args.code) {
      await this.#save({ ...doc, status: 'needs_auth', error: 'Sign-in was cancelled or denied.' });
      throw new BotdeskError('bad_request', 'Sign-in was cancelled or denied.', 400);
    }
    if (!doc.url) throw new BotdeskError('bad_request', 'This connector has no URL.', 400);
    const provider = new HubOAuthProvider({
      ctx: this.#ctx,
      secrets: this.#secrets,
      now: this.#now,
      userId: flow.userId,
      connectorId: flow.connectorId,
      accountId: flow.accountId,
      redirectUri: flow.redirectUri,
      mode: 'interactive',
      ...(flow.verifierPlain ? { verifier: flow.verifierPlain } : {}),
    });
    try {
      const result = await auth(provider, {
        serverUrl: assertConnectorUrl(doc.url, { allowPrivate: this.#allowPrivate }),
        authorizationCode: args.code,
        fetchFn: this.#fetch,
      });
      if (result !== 'AUTHORIZED')
        throw new Error('The server did not accept the authorization code.');
    } catch (err) {
      await this.#save({ ...doc, status: 'needs_auth', error: 'Sign-in failed. Try again.' });
      throw new BotdeskError(
        'bad_request',
        `Sign-in failed: ${oneLine(errorMessage(err, 160), 160)}`,
        400,
      );
    }
    await this.#drop(doc.id, flow.accountId);
    await audit(this.#ctx, flow.userId, 'connector.auth.completed', { connectorId: doc.id });
    const fresh = await this.#doc(flow.userId, flow.connectorId);
    return publicConnector(await this.#probe(fresh));
  }

  // --- tools ----------------------------------------------------------------

  async #accountTools(doc: ConnectorDoc, accountId: string, force = false): Promise<McpToolInfo[]> {
    const key = this.#key(doc.id, accountId);
    const failedAt = this.#failedAt.get(key);
    if (!force && failedAt !== undefined && this.#now() - failedAt < FAILURE_BACKOFF_MS) {
      throw new BotdeskError(
        'computer_unavailable',
        'This connector is not reachable right now.',
        503,
      );
    }
    try {
      const entry = await this.#connection(doc, accountId);
      if (!force && entry.tools && this.#now() - entry.tools.at < TOOL_CACHE_MS)
        return entry.tools.list;
      const list = await entry.connection.listTools();
      entry.tools = { at: this.#now(), list };
      return list;
    } catch (err) {
      this.#failedAt.set(key, this.#now());
      await this.#drop(doc.id, accountId);
      const state = await this.#classify(doc, accountId, err);
      const current = await this.#ctx.store.get<ConnectorDoc>(CONNECTOR_COLLECTION, doc.id);
      if (current) {
        const states = { ...(current.accountStates ?? {}), [accountId]: state };
        const primary =
          accountId === DEFAULT_ACCOUNT
            ? state
            : (states[DEFAULT_ACCOUNT] ?? { status: current.status });
        const { error: _old, ...rest } = current;
        if (primary.status !== current.status || accountId === DEFAULT_ACCOUNT) {
          await this.#save({
            ...rest,
            status: primary.status,
            ...(primary.error ? { error: primary.error } : {}),
            accountStates: states,
          });
        }
      }
      throw err;
    }
  }

  /** Tool specs of every connected connector account, for the agent (`ConnectorsPort.listTools`). */
  async listToolSpecs(userId: Id): Promise<ConnectorToolSpec[]> {
    const docs = (await this.#docs(userId)).filter((d) => d.status !== 'disabled');
    const perAccount: { doc: ConnectorDoc; accountId: string; label?: string }[] = docs.flatMap(
      (doc) => [
        { doc, accountId: DEFAULT_ACCOUNT },
        ...doc.accounts.map((a) => ({ doc, accountId: a.id, label: a.label })),
      ],
    );
    const settled = await Promise.allSettled(
      perAccount.map((p) => this.#accountTools(p.doc, p.accountId)),
    );
    const specs: ConnectorToolSpec[] = [];
    settled.forEach((result, i) => {
      const target = perAccount[i];
      if (!target || result.status !== 'fulfilled') return;
      for (const tool of result.value) {
        specs.push({
          connectorId: target.doc.id,
          connectorName: target.label ? `${target.doc.name} (${target.label})` : target.doc.name,
          ...(target.accountId !== DEFAULT_ACCOUNT ? { accountId: target.accountId } : {}),
          name: tool.name,
          ...(tool.description
            ? { description: oneLine(tool.description, MAX_DESCRIPTION_CHARS) }
            : {}),
          inputSchema: tool.inputSchema,
          ...(tool.readOnly ? { readOnly: true } : {}),
          ...(tool.destructive !== undefined ? { destructive: tool.destructive } : {}),
        });
      }
    });
    return specs;
  }

  /** Contract view (`ConnectorService.listTools`): fully qualified `mcp__<connector>__<tool>` names. */
  async listTools(userId: Id): Promise<ConnectorToolDef[]> {
    return this.#qualified(await this.listToolSpecs(userId)).map(({ name, spec }) => ({
      name,
      ...(spec.description ? { description: spec.description } : {}),
      inputSchema: spec.inputSchema,
    }));
  }

  #qualified(specs: ConnectorToolSpec[]): { name: string; spec: ConnectorToolSpec }[] {
    const taken = new Set<string>();
    return specs.map((spec) => {
      const name = connectorToolName(spec.connectorName, spec.name, taken);
      taken.add(name);
      return { name, spec };
    });
  }

  async call(
    userId: Id,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }> {
    const match = this.#qualified(await this.listToolSpecs(userId)).find(
      (q) => q.name === toolName,
    );
    if (!match)
      throw new BotdeskError(
        'not_found',
        `Unknown connector tool "${oneLine(toolName, 80)}".`,
        404,
      );
    return this.callTool(userId, {
      connectorId: match.spec.connectorId,
      tool: match.spec.name,
      args,
      ...(match.spec.accountId ? { accountId: match.spec.accountId } : {}),
    });
  }

  /** Call one tool (`ConnectorsPort.call`). Tool failures come back as `isError` text; sign-in problems throw. */
  async callTool(
    userId: Id,
    request: ConnectorCallRequest,
    signal?: AbortSignal,
  ): Promise<ConnectorCallResult> {
    const doc = await this.#doc(userId, request.connectorId);
    if (doc.status === 'disabled')
      throw new BotdeskError('forbidden', `${doc.name} is disabled.`, 403);
    const accountId = request.accountId ?? DEFAULT_ACCOUNT;
    if (accountId !== DEFAULT_ACCOUNT && !doc.accounts.some((a) => a.id === accountId)) {
      throw new BotdeskError('not_found', 'Account not found', 404);
    }
    const attempt = async (): Promise<ConnectorCallResult> => {
      const entry = await this.#connection(doc, accountId);
      return entry.connection.callTool(request.tool, request.args, {
        ...(signal ? { signal } : {}),
      });
    };
    let result: ConnectorCallResult;
    try {
      try {
        result = await attempt();
      } catch (err) {
        if (err instanceof McpError || signal?.aborted) throw err;
        // The connection may have gone stale (server restart, expired session): reconnect once.
        await this.#drop(doc.id, accountId);
        result = await attempt();
      }
    } catch (err) {
      if (err instanceof McpError) {
        return {
          text: `${doc.name} returned an error: ${oneLine(err.message, 300)}`,
          isError: true,
        };
      }
      if (signal?.aborted) throw err;
      await this.#drop(doc.id, accountId);
      const state = await this.#classify(doc, accountId, err);
      if (state.status === 'needs_auth') {
        await this.#save({
          ...doc,
          status: accountId === DEFAULT_ACCOUNT ? 'needs_auth' : doc.status,
          ...(state.error ? { error: state.error } : {}),
        });
        throw new BotdeskError(
          'forbidden',
          `${doc.name} needs to be signed in again. Ask the user to reconnect it in Connectors.`,
          403,
        );
      }
      throw new BotdeskError(
        'computer_unavailable',
        `${doc.name} could not be reached: ${state.error ?? 'unknown error'}`,
        503,
      );
    }
    await audit(this.#ctx, userId, 'connector.tool.called', {
      connectorId: doc.id,
      tool: request.tool,
      isError: result.isError,
    });
    return result;
  }

  /**
   * Run a READ-ONLY tool for a routine's app watch. Refuses tools that are not annotated `readOnlyHint` so a watch can never
   * change anything in the app.
   */
  async callReadOnly(
    userId: Id,
    connectorId: Id,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<ConnectorCallResult> {
    const doc = await this.#doc(userId, connectorId);
    const tools = await this.#accountTools(doc, DEFAULT_ACCOUNT);
    const info = tools.find((t) => t.name === tool);
    if (!info)
      throw new BotdeskError('not_found', `${doc.name} has no tool "${oneLine(tool, 60)}".`, 404);
    if (!info.readOnly)
      throw new BotdeskError(
        'policy_denied',
        `"${tool}" is not a read-only tool, so it cannot be used to watch an app.`,
        403,
      );
    return this.callTool(userId, { connectorId, tool, args });
  }

  /** Read-only tools of a connector (for resolving a watch query). */
  async readOnlyTools(userId: Id, connectorId: Id): Promise<McpToolInfo[]> {
    const doc = await this.#doc(userId, connectorId);
    return (await this.#accountTools(doc, DEFAULT_ACCOUNT)).filter((t) => t.readOnly);
  }
}
