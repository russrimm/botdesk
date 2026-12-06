/**
 * A thin, testable wrapper over the MCP SDK client: Streamable HTTP first with a fallback to the legacy HTTP+SSE transport
 * (per the MCP backwards-compatibility guidance: when the initial POST is answered with 400/404/405), plus an optional
 * stdio transport for development. Credentials are passed in by the caller and only used for requests to the server.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { SafeFetch } from '../ports/features/safe-http';

export { UnauthorizedError };

export type McpTransportKind = 'streamable-http' | 'sse' | 'stdio';

export interface McpToolInfo {
  name: string;
  description?: string;
  /** JSON Schema of the arguments (an object schema). */
  inputSchema: Record<string, unknown>;
  /** MCP `readOnlyHint`. Annotations are hints from the server: a tool that also claims `destructiveHint` is not read-only. */
  readOnly?: boolean;
  destructive?: boolean;
}

export interface McpCallResult {
  text: string;
  isError: boolean;
}

export interface McpTarget {
  url?: URL;
  /** Extra request headers (secrets). Never logged. */
  headers?: Record<string, string>;
  authProvider?: OAuthClientProvider;
  /** stdio servers (development only). */
  command?: { command: string; args: string[] };
}

export interface McpConnectOptions {
  fetch: SafeFetch;
  connectTimeoutMs?: number;
}

const MAX_TOOLS = 100;
const MAX_RESULT_CHARS = 200_000;
const CLIENT_INFO = { name: 'botdesk-hub', version: '0.1.0' };

/** Servers that predate Streamable HTTP answer the initial POST with one of these. */
function shouldFallBackToSse(err: unknown): boolean {
  return err instanceof StreamableHTTPError && [400, 404, 405].includes(err.code ?? 0);
}

interface ContentItem {
  type?: string;
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; blob?: string; mimeType?: string };
}

/** Flatten an MCP tool result into text the model can read (binary parts become short placeholders). */
export function flattenResult(result: {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  toolResult?: unknown;
}): McpCallResult {
  const parts: string[] = [];
  for (const item of (Array.isArray(result.content) ? result.content : []) as ContentItem[]) {
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'image')
      parts.push(
        `[image: ${item.mimeType ?? 'unknown type'}, ${Math.round(((item.data ?? '').length * 3) / 4)} bytes]`,
      );
    else if (item.type === 'audio') parts.push(`[audio: ${item.mimeType ?? 'unknown type'}]`);
    else if (item.type === 'resource_link')
      parts.push(`[resource: ${item.name ?? ''} ${item.uri ?? ''}]`.replace(/\s+\]/, ']'));
    else if (item.type === 'resource' && item.resource) {
      parts.push(
        item.resource.text ??
          `[resource: ${item.resource.uri ?? 'embedded'}${item.resource.mimeType ? ` (${item.resource.mimeType})` : ''}]`,
      );
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined)
    parts.push(JSON.stringify(result.structuredContent));
  if (parts.length === 0 && result.toolResult !== undefined)
    parts.push(JSON.stringify(result.toolResult));
  const text = parts.join('\n');
  return {
    text: text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated]` : text,
    isError: result.isError === true,
  };
}

export class McpConnection {
  readonly transportKind: McpTransportKind;
  readonly #client: Client;
  #closed = false;
  /** Called once when the connection closes (the transport dropped or `close()` was called). */
  onClose?: () => void;

  private constructor(client: Client, kind: McpTransportKind) {
    this.#client = client;
    this.transportKind = kind;
    client.onclose = () => {
      if (this.#closed) return;
      this.#closed = true;
      this.onClose?.();
    };
  }

  get closed(): boolean {
    return this.#closed;
  }

  static async connect(target: McpTarget, options: McpConnectOptions): Promise<McpConnection> {
    if (target.command) {
      const transport = new StdioClientTransport({
        command: target.command.command,
        args: target.command.args,
        env: { ...getDefaultEnvironment() },
        stderr: 'ignore',
      });
      return McpConnection.#attempt(transport, 'stdio', options);
    }
    const url = target.url;
    if (!url) throw new Error('A connector needs a URL or a command.');
    const common = {
      fetch: options.fetch,
      ...(target.authProvider ? { authProvider: target.authProvider } : {}),
      ...(target.headers ? { requestInit: { headers: target.headers } } : {}),
    };
    try {
      return await McpConnection.#attempt(
        new StreamableHTTPClientTransport(url, common),
        'streamable-http',
        options,
      );
    } catch (err) {
      if (!shouldFallBackToSse(err)) throw err;
    }
    return McpConnection.#attempt(new SSEClientTransport(url, common), 'sse', options);
  }

  static async #attempt(
    transport: Transport,
    kind: McpTransportKind,
    options: McpConnectOptions,
  ): Promise<McpConnection> {
    // No capabilities are declared: servers cannot ask this client for sampling, roots or elicitation.
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    try {
      await client.connect(transport, { timeout: options.connectTimeoutMs ?? 20_000 });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    return new McpConnection(client, kind);
  }

  async listTools(timeoutMs = 20_000): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10 && tools.length < MAX_TOOLS; page += 1) {
      const result = await this.#client.listTools(cursor ? { cursor } : undefined, {
        timeout: timeoutMs,
      });
      for (const tool of result.tools) {
        if (!tool.name || tool.name.length > 128) continue;
        const annotations = tool.annotations;
        const destructive = annotations?.destructiveHint;
        tools.push({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema as Record<string, unknown>,
          ...(annotations?.readOnlyHint === true && destructive !== true ? { readOnly: true } : {}),
          ...(destructive === undefined ? {} : { destructive }),
        });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools.slice(0, MAX_TOOLS);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<McpCallResult> {
    const result = await this.#client.callTool({ name, arguments: args }, undefined, {
      timeout: options.timeoutMs ?? 60_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return flattenResult(result);
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#client.close().catch(() => undefined);
  }
}
