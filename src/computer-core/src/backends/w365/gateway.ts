/**
 * The Agent 365 Tooling Gateway route to Windows 365 for Agents.
 *
 * The Computer-Use MCP server (`mcp_W365ComputerUse`) is a tool server on the Agent 365 Tooling Gateway, and it is the documented
 * way for a custom agent to get a Cloud PC without registering as a partner of the session API:
 *  - Server URL: `https://agent365.svc.cloud.microsoft/agents/tenants/{tenantId}/servers/mcp_W365ComputerUse`
 *  - Session tools: `mcp_W365ComputerUse_StartSession` (no parameters, returns `sessionId`), `_EndSession` and `_GetSessionDetails`
 *    (both take `sessionId`). The desktop and browser tools (`click`, `take_screenshot`, ...) take no session id, so the session is
 *    tied to something other than a parameter: the MCP connection or the caller's identity. (unvalidated which; this client keeps
 *    one connection per session and never reconnects behind the caller's back, which is right either way.) Any MCP request within
 *    30 minutes keeps the session alive.
 *  - The gateway is an OAuth 2.0 protected resource with anonymous discovery metadata (RFC 9728).
 * Sources:
 *  - https://learn.microsoft.com/microsoft-copilot-studio/mcp-windows-365-agents
 *  - https://learn.microsoft.com/windows-365/agents/agent-session-lifecycle
 *  - https://learn.microsoft.com/microsoft-agent-365/developer/tooling
 *
 * The transport is the official MCP SDK over Streamable HTTP (as for the Playwright Workspaces back-end), with the bearer token
 * added to every request so refresh stays in the caller's token provider. Nothing here has run against the live service:
 * it is built from the documentation and tested against an in-process fake. (unvalidated)
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { BotdeskError } from '@botdesk/shared';
import { W365Error, httpFailure } from './errors';
import { NEVER_SENT, causeCode } from './http';
import { toToolResult } from './mcp-post';
import { textOf } from './results';
import type { BackendLogger, McpPostClient, McpToolInfo, ToolResult } from './types';
import { clip, isLoopbackHost, isRecord, sleep } from './util';

export const GATEWAY_ORIGIN = 'https://agent365.svc.cloud.microsoft';
export const GATEWAY_SERVER_ID = 'mcp_W365ComputerUse';
export const START_SESSION_TOOL = 'mcp_W365ComputerUse_StartSession';
export const END_SESSION_TOOL = 'mcp_W365ComputerUse_EndSession';
export const GET_SESSION_DETAILS_TOOL = 'mcp_W365ComputerUse_GetSessionDetails';

const CLIENT_INFO = { name: 'botdesk-w365-gateway', version: '0.1.0' } as const;
const CONNECT_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

/** The Computer-Use MCP server URL of a tenant. */
export function gatewayUrlFor(tenantId: string, origin: string = GATEWAY_ORIGIN): string {
  if (!tenantId.trim()) throw new BotdeskError('bad_request', 'A tenant id is required to address the Agent 365 Tooling Gateway.', 400);
  return `${origin.replace(/\/+$/, '')}/agents/tenants/${encodeURIComponent(tenantId.trim())}/servers/${GATEWAY_SERVER_ID}`;
}

/** Bearer tokens go to this URL, so it must be https (loopback may use http for tests). */
export function assertGatewayUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BotdeskError('bad_request', 'The Agent 365 Tooling Gateway URL is not a valid URL.', 400);
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new BotdeskError('bad_request', 'The Agent 365 Tooling Gateway URL must use https.', 400);
  }
  return url.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------------------------------------------------
// MCP client
// ---------------------------------------------------------------------------------------------------------------------

export interface GatewayMcpConfig {
  url: string;
  /** A bearer token for the gateway; called before every request. */
  getToken: () => Promise<string>;
  /**
   * Called with a token the gateway refused (HTTP 401 or 403). The request is then repeated once with a fresh token from `getToken`:
   * a refusal means it did not run, and the grant behind a token may have changed since it was issued.
   */
  invalidateToken?: (rejected: string) => void;
  /** Default deadline of one tool call. */
  timeoutMs: number;
  logger: BackendLogger;
  /** Replaces `fetch` (tests). */
  fetch?: typeof fetch;
}

/** Maps anything the SDK or `fetch` can throw to a `W365Error` without echoing request or response bodies. */
export function mapGatewayError(error: unknown, phase: 'connect' | 'call', tool?: string): W365Error {
  if (error instanceof W365Error) return error;
  const base = tool ? { tool } : {};
  if (error instanceof StreamableHTTPError) {
    const status = error.code;
    if (typeof status !== 'number' || status < 100) {
      return new W365Error('The Agent 365 Tooling Gateway sent an unexpected response.', { ...base, kind: 'unavailable', executed: 'maybe' });
    }
    if (phase === 'connect' && status === 404) {
      return new W365Error(
        'The Agent 365 Tooling Gateway does not know this server (404). Check the tenant id and that mcp_W365ComputerUse is available in the tenant.',
        { ...base, status, kind: 'rejected', executed: 'no' },
      );
    }
    return httpFailure(status, 'mcp', tool);
  }
  if (error instanceof McpError) {
    switch (error.code) {
      case ErrorCode.RequestTimeout:
        return new W365Error('The Cloud PC did not answer in time.', { ...base, kind: 'timeout', executed: 'maybe' });
      case ErrorCode.ConnectionClosed:
        return new W365Error('The connection to the Agent 365 Tooling Gateway closed.', { ...base, kind: 'unavailable', executed: 'maybe' });
      default:
        return new W365Error(`The Cloud PC rejected ${tool ?? 'the request'}: ${clip(error.message, 160)}`, { ...base, kind: 'rejected', executed: 'no' });
    }
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new W365Error('The Agent 365 Tooling Gateway did not answer in time.', { ...base, kind: 'timeout', executed: 'maybe' });
  }
  const code = causeCode(error);
  if (code && NEVER_SENT.has(code)) {
    return new W365Error('The Agent 365 Tooling Gateway could not be reached.', { ...base, kind: 'unavailable', executed: 'no' });
  }
  return new W365Error('The connection to the Agent 365 Tooling Gateway failed.', { ...base, kind: 'unavailable', executed: 'maybe' });
}

export class GatewayMcpClient implements McpPostClient {
  private client: Client | undefined;
  private transport: StreamableHTTPClientTransport | undefined;
  private connecting: Promise<void> | undefined;
  /** The client whose handshake is in flight, so `close()` can abort it. */
  private opening: Client | undefined;
  /**
   * Set once the connection closed or was closed. It is never re-opened: a new MCP session would not hold the Cloud PC session
   * that `StartSession` created, so the caller must re-acquire (start a new connection and a new session) instead.
   */
  private ended = false;

  constructor(private readonly config: GatewayMcpConfig) {}

  private lost(tool?: string): W365Error {
    return new W365Error('The connection to the Cloud PC closed.', { kind: 'session_lost', ...(tool ? { tool } : {}), executed: 'no' });
  }

  private async bearer(): Promise<string> {
    try {
      return await this.config.getToken();
    } catch (error) {
      // A W365Error from the token provider already carries a short, safe message; anything else could name tenants or accounts.
      throw error instanceof W365Error
        ? error
        : new W365Error('Could not acquire a token for the Agent 365 Tooling Gateway.', { kind: 'unauthorized', executed: 'no' });
    }
  }

  private readonly authFetch: FetchLike = async (url, init) => {
    const send = async (): Promise<{ response: Response; token: string }> => {
      const token = await this.bearer();
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${token}`);
      return { response: await (this.config.fetch ?? fetch)(url, { ...init, headers, redirect: 'error' }), token };
    };
    let sent = await send();
    const { invalidateToken } = this.config;
    if (invalidateToken && (sent.response.status === 401 || sent.response.status === 403)) {
      invalidateToken(sent.token);
      await sent.response.body?.cancel().catch(() => undefined);
      sent = await send();
    }
    return sent.response;
  };

  /** The MCP handshake. */
  initialize(): Promise<void> {
    if (this.client) return Promise.resolve();
    if (this.ended) return Promise.reject(this.lost());
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<void> {
    const transport = new StreamableHTTPClientTransport(new URL(this.config.url), {
      fetch: this.authFetch,
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    // The SDK's error text embeds response bodies, so only its name and the HTTP status are logged.
    client.onerror = (error) =>
      this.config.logger('debug', 'MCP client error', { name: error.name, ...(error instanceof StreamableHTTPError && error.code !== undefined ? { status: error.code } : {}) });
    client.onclose = () => {
      if (this.client === client) {
        this.ended = true;
        this.client = undefined;
        this.transport = undefined;
      }
    };
    this.opening = client;
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (error) {
      await client.close().catch(() => undefined);
      // close() aborted the handshake: that is the caller's doing, not a failure of the gateway.
      throw this.ended ? this.lost() : mapGatewayError(error, 'connect');
    } finally {
      this.opening = undefined;
    }
    if (this.ended) {
      // close() ran while the handshake was finishing. It already aborted the transport, so the MCP session that was just created
      // cannot be ended from here (the gateway expires idle ones): only the local connection is torn down.
      await client.close().catch(() => undefined);
      throw this.lost();
    }
    this.client = client;
    this.transport = transport;
  }

  private async ready(tool: string): Promise<Client> {
    await this.initialize();
    if (!this.client) throw this.lost(tool);
    return this.client;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const client = await this.ready('tools/list');
    try {
      // A raw request: the SDK would otherwise cache each tool's output schema and reject results that do not match it.
      const result = await client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema, { timeout: LIST_TIMEOUT_MS });
      return result.tools.map((tool) => {
        const info: McpToolInfo = { name: tool.name };
        const properties = tool.inputSchema?.properties;
        if (isRecord(properties)) info.properties = Object.keys(properties);
        if (Array.isArray(tool.inputSchema?.required)) info.required = tool.inputSchema.required.filter((name): name is string => typeof name === 'string');
        return info;
      });
    } catch (error) {
      throw mapGatewayError(error, 'call', 'tools/list');
    }
  }

  async callTool(name: string, args: Record<string, unknown>, options: { timeoutMs?: number } = {}): Promise<ToolResult> {
    const client = await this.ready(name);
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: options.timeoutMs ?? this.config.timeoutMs });
      return toToolResult(result);
    } catch (error) {
      throw mapGatewayError(error, 'call', name);
    }
  }

  /**
   * Ends the MCP session (the spec's `DELETE`) and closes the connection. Never throws. A handshake in flight is aborted, and the
   * DELETE gets a few seconds at most before the transport is torn down.
   */
  async close(): Promise<void> {
    const { client, transport, opening } = this;
    this.ended = true;
    this.client = undefined;
    this.transport = undefined;
    if (opening) await opening.close().catch(() => undefined);
    if (!client) return;
    await Promise.race([transport?.terminateSession().catch(() => undefined), sleep(CLOSE_TIMEOUT_MS)]);
    await client.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// session tools
// ---------------------------------------------------------------------------------------------------------------------

/** The session id in a `StartSession` result: structured content, a JSON text part, or a bare UUID. */
export function parseSessionId(result: ToolResult): string | undefined {
  const fromRecord = (record: unknown): string | undefined => {
    if (!isRecord(record)) return undefined;
    for (const [key, value] of Object.entries(record)) {
      if (/^session_?id$/i.test(key) && typeof value === 'string' && value.trim() !== '') return value.trim();
    }
    return undefined;
  };
  const structured = fromRecord(result.structuredContent);
  if (structured) return structured;
  for (const part of result.content) {
    if (part.type !== 'text' || typeof part['text'] !== 'string') continue;
    try {
      const found = fromRecord(JSON.parse(part['text']));
      if (found) return found;
    } catch {
      /* not JSON */
    }
    const uuid = UUID.exec(part['text']);
    if (uuid) return uuid[0];
  }
  return undefined;
}

/**
 * Starts a session on an initialized gateway connection. The call has no idempotency key, so the caller must not repeat it after an
 * ambiguous failure (a timeout may have allocated a Cloud PC).
 */
export async function startGatewaySession(mcp: McpPostClient, timeoutMs: number): Promise<{ sessionId: string }> {
  const result = await mcp.callTool(START_SESSION_TOOL, {}, { timeoutMs });
  if (result.isError) {
    throw new W365Error(`Windows 365 for Agents could not start a session: ${clip(textOf(result) || 'no reason given', 160)}`, {
      tool: START_SESSION_TOOL,
      kind: 'rejected',
      executed: 'no',
    });
  }
  const sessionId = parseSessionId(result);
  if (!sessionId) {
    throw new W365Error('The StartSession result has no session id.', { tool: START_SESSION_TOOL, kind: 'unavailable', executed: 'maybe' });
  }
  return { sessionId };
}

/** Best effort: a session that cannot be ended is evicted after 30 minutes without activity. */
export async function endGatewaySession(mcp: McpPostClient, sessionId: string, timeoutMs: number): Promise<void> {
  const result = await mcp.callTool(END_SESSION_TOOL, { sessionId }, { timeoutMs });
  if (result.isError) {
    throw new W365Error(`Windows 365 for Agents could not end the session: ${clip(textOf(result) || 'no reason given', 160)}`, {
      tool: END_SESSION_TOOL,
      kind: 'rejected',
      executed: 'maybe',
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The token scope the gateway asks for, from its OAuth protected resource metadata (RFC 9728, `GET
 * {origin}/.well-known/oauth-protected-resource{path}`, anonymous): a fully qualified scope of `scopes_supported`, preferring
 * `.default`. It never guesses from `resource`, because the token audience is the gateway application, not the server URL. When the
 * metadata names no scope, set `W365_TOKEN_SCOPE` from `ToolingManifest.json` (`audience` + `/.default`). (unvalidated)
 */
export async function discoverGatewayScope(gatewayUrl: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<string> {
  const url = new URL(assertGatewayUrl(gatewayUrl));
  const metadataUrl = `${url.origin}/.well-known/oauth-protected-resource${url.pathname.replace(/\/+$/, '')}`;
  let body: unknown;
  try {
    const response = await (options.fetch ?? fetch)(metadataUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    body = await response.json();
  } catch {
    throw new W365Error('Could not read the Agent 365 Tooling Gateway discovery metadata. Set W365_TOKEN_SCOPE to the scope of the server.', {
      kind: 'unavailable',
      executed: 'no',
    });
  }
  const scopes = isRecord(body) && Array.isArray(body['scopes_supported']) ? body['scopes_supported'].filter((s): s is string => typeof s === 'string' && s.includes('/')) : [];
  const preferred = scopes.find((scope) => scope.endsWith('/.default')) ?? scopes[0];
  if (preferred) return preferred;
  throw new W365Error('The Agent 365 Tooling Gateway discovery metadata names no scope. Set W365_TOKEN_SCOPE to the scope of the server.', {
    kind: 'unavailable',
    executed: 'no',
  });
}
