/**
 * MCP over plain HTTP POST, the way the per-session Computer-Do endpoint works (verified):
 * https://learn.microsoft.com/windows-365/agents/mcp-tool-overview#computer-do-in-session-operation
 *
 *   POST {computerUrl}/mcp?api-version=1.0      header x-ms-computerId: {computerId}
 *   one JSON-RPC message per POST, one response per POST
 *   initialize -> notifications/initialized -> tools/list | tools/call
 *
 * HTTP 503 means the device is not ready yet (the request did not run): retried for a while. HTTP 404 means the session
 * is gone (evicted after 30 minutes of silence, or released): the caller re-acquires. Responses are plain JSON; a single
 * SSE `data:` event is accepted too in case the endpoint answers that way. (unvalidated)
 */
import { W365Error, httpFailure } from './errors';
import { httpSend, readText } from './http';
import type { McpPostClient, McpPostConfig, McpToolInfo, ToolContent, ToolResult } from './types';
import { clip, isRecord, sleep } from './util';

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'botdesk-w365', version: '0.1.0' } as const;

function parseSse(text: string, id: number): unknown {
  let match: unknown;
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (isRecord(parsed) && parsed['id'] === id) match = parsed;
    } catch {
      /* not a JSON event */
    }
  }
  return match;
}

export function toToolResult(raw: unknown): ToolResult {
  const record = isRecord(raw) ? raw : {};
  const content: ToolContent[] = Array.isArray(record['content'])
    ? record['content'].filter(isRecord).map((part) => ({ ...part, type: typeof part['type'] === 'string' ? part['type'] : 'unknown' }))
    : [];
  const result: ToolResult = { isError: record['isError'] === true, content };
  if (isRecord(record['structuredContent'])) result.structuredContent = record['structuredContent'];
  return result;
}

export class HttpMcpPostClient implements McpPostClient {
  private nextId = 1;

  constructor(
    private readonly config: McpPostConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async initialize(): Promise<void> {
    await this.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, undefined, this.config.timeoutMs);
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.request('tools/list', {});
    const tools = isRecord(result) && Array.isArray(result['tools']) ? result['tools'] : [];
    const infos: McpToolInfo[] = [];
    for (const tool of tools) {
      if (!isRecord(tool) || typeof tool['name'] !== 'string') continue;
      const schema = isRecord(tool['inputSchema']) ? tool['inputSchema'] : undefined;
      const info: McpToolInfo = { name: tool['name'] };
      if (schema && isRecord(schema['properties'])) info.properties = Object.keys(schema['properties']);
      if (schema && Array.isArray(schema['required'])) info.required = schema['required'].filter((name): name is string => typeof name === 'string');
      infos.push(info);
    }
    return infos;
  }

  async callTool(name: string, args: Record<string, unknown>, options: { timeoutMs?: number } = {}): Promise<ToolResult> {
    return toToolResult(await this.request('tools/call', { name, arguments: args }, options.timeoutMs, name));
  }

  /** Sends a request and returns its `result`. */
  private async request(method: string, params: Record<string, unknown>, timeoutMs = this.config.timeoutMs, tool?: string): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: '2.0', id, method, params }, id, timeoutMs, tool);
    if (isRecord(response['error'])) {
      const message = typeof response['error']['message'] === 'string' ? response['error']['message'] : 'The request was rejected.';
      throw new W365Error(`The Cloud PC rejected ${tool ?? method}: ${clip(message, 160)}`, { kind: 'rejected', executed: 'no', ...(tool ? { tool } : {}) });
    }
    return response['result'];
  }

  private async bearer(): Promise<string> {
    try {
      return `Bearer ${await this.config.getToken()}`;
    } catch {
      throw new W365Error('Could not acquire a token for the Cloud PC.', { kind: 'unauthorized', executed: 'no' });
    }
  }

  private async post(message: Record<string, unknown>, id: number | undefined, timeoutMs: number, tool?: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + this.config.deviceReadyTimeoutMs;
    for (;;) {
      const response = await httpSend(
        {
          method: 'POST',
          url: this.config.url,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: await this.bearer(),
            'x-ms-computerId': this.config.computerId,
          },
          body: JSON.stringify(message),
          timeoutMs,
          ...(tool ? { tool } : {}),
        },
        this.fetchImpl,
      );
      // 503: the device is not ready, so the request did not run. Retry after 2-5 s for about 30 s (docs).
      if (response.status === 503 && Date.now() + this.config.deviceReadyPollMs < deadline) {
        await response.body?.cancel().catch(() => undefined);
        this.config.logger('debug', 'The Cloud PC is not ready; waiting', { status: 503 });
        await sleep(this.config.deviceReadyPollMs);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw httpFailure(response.status, 'mcp', tool);
      }
      if (id === undefined) {
        // A notification: no response is expected.
        await response.body?.cancel().catch(() => undefined);
        return {};
      }
      const text = await readText(response);
      let parsed: unknown;
      if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
        parsed = parseSse(text, id);
      } else {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
      }
      if (!isRecord(parsed)) {
        throw new W365Error('The Cloud PC sent an unreadable response.', { kind: 'unavailable', executed: 'maybe', ...(tool ? { tool } : {}) });
      }
      return parsed;
    }
  }
}
