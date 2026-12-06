/**
 * The production `PlaywrightMcpClient`: MCP over Streamable HTTP with the official SDK.
 *
 *  - Static headers (`x-api-key`, `x-ms-secret-store-id`) travel in `requestInit`; Entra bearer tokens are added by a
 *    `fetch` wrapper on EVERY request, so token refresh is handled by the credential's own cache.
 *  - Tool-level failures (`isError: true`) resolve as results; transport and protocol failures reject with `McpCallError`.
 *  - `tools/list` is sent as a raw request so the SDK does not cache output-schema validators: the service's results are
 *    not documented to match its schemas, and validation failures must not break a working flow.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { McpCallError, httpError } from './errors';
import type { PlaywrightMcpClient, PlaywrightMcpClientConfig, ToolCallOptions, ToolContent, ToolResult } from './types';
import { clip, isRecord } from './util';

const CLIENT_INFO = { name: 'botdesk-foundry-browser', version: '0.1.0' } as const;
const CONNECT_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 30_000;
/** Socket errors that prove the request never reached the service. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT']);

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const direct = error['code'];
  if (typeof direct === 'string') return direct;
  const cause = error['cause'];
  return isRecord(cause) && typeof cause['code'] === 'string' ? cause['code'] : undefined;
}

/** Maps anything the SDK or `fetch` can throw to an `McpCallError` without echoing request or response bodies. */
export function mapSdkError(tool: string, error: unknown): McpCallError {
  if (error instanceof McpCallError) return error;
  if (error instanceof StreamableHTTPError) {
    const status = error.code;
    if (typeof status === 'number' && status >= 100) return httpError(tool, status);
    return new McpCallError('The browser service sent an unexpected response.', { kind: 'unavailable', tool, executed: 'maybe' });
  }
  if (error instanceof McpError) {
    switch (error.code) {
      case ErrorCode.RequestTimeout:
        return new McpCallError('The browser service did not answer in time.', { kind: 'timeout', tool, code: 'ToolTimeout', executed: 'maybe' });
      case ErrorCode.ConnectionClosed:
        return new McpCallError('The connection to the browser service closed.', { kind: 'unavailable', tool, executed: 'maybe' });
      case ErrorCode.MethodNotFound:
      case ErrorCode.InvalidParams: {
        // A tool the workspace does not offer (for example `browser_evaluate` when it is turned off) is an unsupported
        // operation, not a malformed call.
        const unknownTool = /tool\b.*\b(not found|unknown|not (?:enabled|available))|unknown tool|no such tool/i.test(error.message);
        return new McpCallError(`The browser service rejected ${tool}: ${clip(error.message, 160)}`, {
          kind: 'rejected',
          tool,
          executed: 'no',
          ...(unknownTool ? { code: 'UnsupportedOperation' } : {}),
        });
      }
      default:
        return new McpCallError(`The browser service failed on ${tool}.`, { kind: 'unavailable', tool, executed: 'maybe' });
    }
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new McpCallError('The request was cancelled or timed out.', { kind: 'timeout', tool, executed: 'maybe' });
  }
  const code = errorCode(error);
  if (code && NEVER_SENT.has(code)) {
    return new McpCallError('The browser service could not be reached.', { kind: 'unavailable', tool, executed: 'no' });
  }
  return new McpCallError('The connection to the browser service failed.', { kind: 'unavailable', tool, executed: 'maybe' });
}

function toToolResult(raw: Record<string, unknown>): ToolResult {
  const content: ToolContent[] = Array.isArray(raw['content'])
    ? raw['content'].filter(isRecord).map((part) => ({ ...part, type: typeof part['type'] === 'string' ? part['type'] : 'unknown' }))
    : [];
  const result: ToolResult = { isError: raw['isError'] === true, content };
  if (isRecord(raw['structuredContent'])) result.structuredContent = raw['structuredContent'];
  return result;
}

export class SdkPlaywrightMcpClient implements PlaywrightMcpClient {
  private client: Client | undefined;
  private connecting: Promise<void> | undefined;

  constructor(private readonly config: PlaywrightMcpClientConfig) {}

  private readonly authFetch: FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers);
    if (this.config.authorization) {
      let authorization: string | undefined;
      try {
        authorization = await this.config.authorization();
      } catch {
        // The credential library's message can name tenants and accounts; keep it out of errors.
        throw new McpCallError('Could not acquire a Microsoft Entra token for the Playwright Workspaces service.', {
          kind: 'unauthorized',
          tool: 'auth',
          code: 'Unauthorized',
          executed: 'no',
        });
      }
      if (authorization) headers.set('authorization', authorization);
    }
    return fetch(url, { ...init, headers });
  };

  connect(): Promise<void> {
    if (this.client) return Promise.resolve();
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<void> {
    const transport = new StreamableHTTPClientTransport(this.config.endpoint, {
      requestInit: { headers: this.config.headers },
      fetch: this.authFetch,
      // A broken session is terminal for the browser, so the SSE stream is not resumed behind our back.
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    client.onerror = (error) => this.config.logger('debug', 'MCP client error', { message: clip(error.message, 120) });
    client.onclose = () => {
      if (this.client === client) this.client = undefined;
    };
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw mapSdkError('initialize', error);
    }
    this.client = client;
  }

  private async ready(): Promise<Client> {
    await this.connect();
    if (!this.client) throw new McpCallError('The connection to the browser service closed.', { kind: 'unavailable', tool: 'connect', executed: 'no' });
    return this.client;
  }

  async listTools(): Promise<string[]> {
    const client = await this.ready();
    try {
      const result = await client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema, { timeout: LIST_TIMEOUT_MS });
      return result.tools.map((tool) => tool.name);
    } catch (error) {
      throw mapSdkError('tools/list', error);
    }
  }

  async callTool(name: string, args: Record<string, unknown>, options: ToolCallOptions = {}): Promise<ToolResult> {
    const client = await this.ready();
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout: options.timeoutMs ?? this.config.requestTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return toToolResult(result);
    } catch (error) {
      throw mapSdkError(name, error);
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    await client.close().catch(() => undefined);
  }
}

export const createSdkClient = (config: PlaywrightMcpClientConfig): PlaywrightMcpClient => new SdkPlaywrightMcpClient(config);
