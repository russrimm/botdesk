/**
 * Test double: the Computer-Use MCP server of the Agent 365 Tooling Gateway (`mcp_W365ComputerUse`) in front of the fake Cloud PC
 * (`FakeCloudPc`). It is mounted by `FakeW365Service` (`fake.gateway`, `fake.gatewayUrl`). Behavior as observed on the live gateway
 * (2026-12-06 and 2026-12-07):
 *  - Streamable HTTP at `/agents/tenants/{tenantId}/servers/mcp_W365ComputerUse`: POST carries one JSON-RPC message and is answered
 *    with JSON or one server-sent event; `initialize` issues an `Mcp-Session-Id` that later requests must repeat (404 once the
 *    session is unknown or ended, 400 when it is missing); GET answers 405 (no server-initiated stream); DELETE ends the MCP session.
 *  - `tools/list` names only the three session tools, before and after a session starts: `mcp_W365ComputerUse_StartSession`
 *    (optional `sessionKind` and `sessionProperties`), `_EndSession` and `_GetSessionDetails` (take `sessionId`). The Cloud PC tools
 *    (the desktop and Edge tools) are not listed but callable by name, and every call needs the `sessionId` that StartSession returned
 *    (`listRemoteTools` makes the fake list them, with that parameter, for the schema-driven paths of the client).
 *  - `StartSession` answers a JSON text part (message, sessionId, createdAt, lastUsedAt, environment, screenShareUrl,
 *    mcpProtocolVersion, instruction) and a correlation id line.
 *  - Failures are results with `isError` (HTTP 200): an unknown session says "No W365 session found", a call without a session id says
 *    that the remote tools require one, and a pool without a free Cloud PC says "No free W365 sessions are currently available".
 * What nobody has seen yet is a guess: the schemas of the Cloud PC tools, and what a session that the gateway evicted answers.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { UnknownToolError } from './fake-desktop';
import type { ToolOutput } from './fake-desktop';
import type { FakeSession, RecordedMcp } from './fake-server';

export interface FakeGatewayOptions {
  /** Tenant id of the server URL. */
  tenantId?: string;
  /**
   * How `StartSession` reports the id: the shape of the live gateway (`live`, default: a JSON text part with the session details,
   * then a correlation id line), structured content, a JSON text part with only the id, plain text, or not at all (`none`).
   */
  startSessionFormat?: 'live' | 'structured' | 'json' | 'text' | 'none';
  /** `tools/list` also names the Cloud PC tools once a session exists. The live gateway lists only its three session tools. */
  listRemoteTools?: boolean;
  /** Successful results end with a part that only carries a correlation id, as on the live gateway (default true). */
  correlationParts?: boolean;
  /** No `Mcp-Session-Id` is issued. */
  stateless?: boolean;
  /** `sse`: every answer is a single server-sent event. */
  format?: 'json' | 'sse';
}

export interface GatewayContext {
  origin: string;
  /** The accepted bearer token. */
  token: () => string;
  /** Allocates a Cloud PC session (what `StartSession` does). */
  newSession: () => FakeSession;
  /** Shared with the service so `calls()` and `methods()` cover both routes. */
  messages: RecordedMcp[];
}

export interface GatewayMcpSession {
  id: string;
  /** 0: nothing, 1: initialize received, 2: initialized notification received. */
  handshake: 0 | 1 | 2;
  ended: boolean;
  /** The Cloud PC session started on this MCP session. */
  session: FakeSession | undefined;
}

interface JsonRpc {
  id?: number | string;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string };
}

interface StartFailure {
  text: string;
  times: number;
}

interface HttpRule {
  status: number;
  times: number;
  when?: (message: { method: string; tool?: string }) => boolean;
}

const NO_SESSION_START = 'Error: Error executing tool: Error (-32000): No W365 session found. Call mcp_W365ComputerUse_StartSession first.';
const NO_SESSION_END = 'Error: Error executing tool: Error (-32000): No W365 session found. It may already be ended or expired.';
const MISSING_SESSION_ID =
  "W365 remote tools require a string 'sessionId' argument. Call mcp_W365ComputerUse_StartSession first, then pass its sessionId on every remote W365 tool call.";

const SESSION_TOOLS = [
  {
    name: 'mcp_W365ComputerUse_StartSession',
    description: 'Starts a W365 Computer Use session and returns a sessionId.',
    inputSchema: {
      type: 'object',
      properties: { sessionKind: { type: 'string', enum: ['local', 'human', 'agentic'] }, sessionProperties: { type: 'object' } },
      required: [],
    },
  },
  {
    name: 'mcp_W365ComputerUse_EndSession',
    description: 'Ends the specified W365 Computer Use session and releases its Cloud PC resources.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
  },
  {
    name: 'mcp_W365ComputerUse_GetSessionDetails',
    description: 'Returns metadata for one W365 Computer Use session identified by sessionId.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
  },
];

type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };

/** A remote tool as the gateway lists it: the tool of the Cloud PC, with the session id it needs. */
function withSessionId(tool: ToolSpec): ToolSpec {
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  return { ...tool, inputSchema: { ...schema, type: 'object', properties: { sessionId: { type: 'string' }, ...schema.properties }, required: [...(schema.required ?? []), 'sessionId'] } };
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function toMcpResult(output: ToolOutput): { content: Record<string, unknown>[]; isError?: boolean } {
  const content: Record<string, unknown>[] = [];
  if (output.json !== undefined) content.push({ type: 'text', text: JSON.stringify(output.json) });
  else if (output.text !== undefined) content.push({ type: 'text', text: output.text });
  if (output.image) content.push({ type: 'image', data: Buffer.from(output.image.data).toString('base64'), mimeType: output.image.mimeType });
  return { content, ...(output.isError ? { isError: true } : {}) };
}

const errorResult = (text: string): { content: Record<string, unknown>[]; isError: true } => ({ content: [{ type: 'text', text }], isError: true });

/** Every successful result of the live gateway ends with a text part that only carries the correlation id (and a time stamp). */
export const CORRELATION_PART = { type: 'text', text: 'CorrelationId: 961745c9-c7ea-4389-a6b0-6666cf7b2ee4, TimeStamp: 2026-12-08_04:12:51' } as const;

export class FakeGateway {
  /** Every MCP session the server issued, in order. */
  readonly mcpSessions: GatewayMcpSession[] = [];
  /** `Mcp-Session-Id` of every DELETE received. */
  readonly deletes: string[] = [];
  /** Cloud PC sessions started through `StartSession`, in order. */
  readonly started: FakeSession[] = [];
  /** `sessionId` argument of every `EndSession` call. */
  readonly endCalls: string[] = [];

  private readonly startFailures: StartFailure[] = [];
  private readonly httpRules: HttpRule[] = [];
  private readonly delays = new Map<string, number>();
  private statelessSession: GatewayMcpSession | undefined;

  constructor(
    private readonly context: GatewayContext,
    private readonly options: FakeGatewayOptions = {},
  ) {}

  get tenantId(): string {
    return this.options.tenantId ?? 'tenant-test-1';
  }

  /** Path of the Computer-Use MCP server. */
  get path(): string {
    return `/agents/tenants/${encodeURIComponent(this.tenantId)}/servers/mcp_W365ComputerUse`;
  }

  get url(): string {
    return `${this.context.origin}${this.path}`;
  }

  /** The next `times` `StartSession` calls come back as a tool error with this text. */
  failStart(text: string, times = 1): this {
    this.startFailures.push({ text, times });
    return this;
  }

  /** The next `times` matching POSTs (after authentication) answer this HTTP status. */
  failRequests(status: number, options: { times?: number; when?: HttpRule['when'] } = {}): this {
    this.httpRules.push({ status, times: options.times ?? 1, ...(options.when ? { when: options.when } : {}) });
    return this;
  }

  /** Every call to `tool` takes this long. */
  delay(tool: string, ms: number): this {
    this.delays.set(tool, ms);
    return this;
  }

  latest(): GatewayMcpSession {
    const session = this.mcpSessions[this.mcpSessions.length - 1];
    if (!session) throw new Error('No MCP session yet');
    return session;
  }

  /** The gateway forgets an MCP session (default: the latest): its next request answers 404. */
  evictMcpSession(index = this.mcpSessions.length - 1): GatewayMcpSession {
    const session = this.mcpSessions[index];
    if (!session) throw new Error('No MCP session to evict');
    session.ended = true;
    return session;
  }

  /** Returns false for paths that are not the gateway's. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> {
    const method = req.method ?? 'GET';
    if (!/^\/agents\/tenants\/[^/]+\/servers\/mcp_W365ComputerUse$/.test(url.pathname)) return false;
    if (url.pathname !== this.path) {
      this.json(res, 404, { error: 'unknown tenant or server' });
      return true;
    }
    if (method === 'POST') await this.post(req, res, headers);
    else if (method === 'DELETE') this.delete(res, headers);
    else res.writeHead(405, { allow: 'POST, DELETE' }).end();
    return true;
  }

  // -------------------------------------------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------------------------------------------

  private json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', ...extra }).end(JSON.stringify(body));
  }

  private authorized(headers: Record<string, string>): boolean {
    return headers['authorization'] === `Bearer ${this.context.token()}`;
  }

  private unauthorized(res: ServerResponse): void {
    this.json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
  }

  private reply(res: ServerResponse, id: number | string | undefined, payload: { result: unknown } | { error: { code: number; message: string } }, extra: Record<string, string> = {}): void {
    const body = { jsonrpc: '2.0', id, ...payload };
    if (this.options.format === 'sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...extra }).end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
      return;
    }
    this.json(res, 200, body, extra);
  }

  private delete(res: ServerResponse, headers: Record<string, string>): void {
    if (!this.authorized(headers)) return this.unauthorized(res);
    if (this.options.stateless) {
      res.writeHead(405).end();
      return;
    }
    const id = headers['mcp-session-id'] ?? '';
    this.deletes.push(id);
    const session = this.mcpSessions.find((candidate) => candidate.id === id);
    if (!session || session.ended) {
      res.writeHead(404).end();
      return;
    }
    session.ended = true;
    res.writeHead(200).end();
  }

  private newMcpSession(): GatewayMcpSession {
    const session: GatewayMcpSession = { id: randomUUID(), handshake: 0, ended: false, session: undefined };
    this.mcpSessions.push(session);
    return session;
  }

  private async post(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): Promise<void> {
    const raw = await readBody(req);
    let body: JsonRpc;
    try {
      body = JSON.parse(raw) as JsonRpc;
    } catch {
      return this.json(res, 400, { error: 'not JSON' });
    }
    const message: RecordedMcp = { computerId: '', method: body.method ?? '', headers };
    if (body.method === 'tools/call') {
      message.tool = body.params?.name ?? '';
      message.args = body.params?.arguments ?? {};
    }
    this.context.messages.push(message);
    if (!this.authorized(headers)) return this.unauthorized(res);
    const rule = this.httpRules.find((candidate) => candidate.times > 0 && (!candidate.when || candidate.when({ method: message.method, ...(message.tool ? { tool: message.tool } : {}) })));
    if (rule) {
      rule.times -= 1;
      return this.json(res, rule.status, { error: `fake ${rule.status}` });
    }

    let state: GatewayMcpSession | undefined;
    if (body.method === 'initialize') {
      state = this.newMcpSession();
      if (this.options.stateless) this.statelessSession = state;
    } else if (this.options.stateless) {
      state = this.statelessSession;
    } else {
      const id = headers['mcp-session-id'];
      if (!id) return this.json(res, 400, { error: 'Mcp-Session-Id is required' });
      state = this.mcpSessions.find((candidate) => candidate.id === id);
      if (!state || state.ended) return this.json(res, 404, { error: 'session not found' });
    }
    if (!state) return this.json(res, 400, { error: 'not initialized' });
    if (state.session) message.computerId = state.session.computerId;
    await this.dispatch(res, state, body, message);
  }

  private async dispatch(res: ServerResponse, state: GatewayMcpSession, body: JsonRpc, message: RecordedMcp): Promise<void> {
    const id = body.id;
    switch (body.method) {
      case 'initialize': {
        state.handshake = 1;
        const requested = body.params?.protocolVersion;
        return this.reply(
          res,
          id,
          {
            result: {
              protocolVersion: requested === '2025-03-26' || requested === '2025-06-18' || requested === '2025-11-25' ? requested : '2025-06-18',
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'fake-agent365-w365-computer-use', version: '0.0.0' },
            },
          },
          this.options.stateless ? {} : { 'mcp-session-id': state.id },
        );
      }
      case 'notifications/initialized':
        if (state.handshake === 1) state.handshake = 2;
        res.writeHead(202).end();
        return;
      case 'ping':
        return this.reply(res, id, { result: {} });
      case 'tools/list': {
        if (state.handshake < 2) return this.reply(res, id, { error: { code: -32002, message: 'The session is not initialized.' } });
        // The live gateway lists only its three session tools, before and after StartSession: the Cloud PC tools are callable by name.
        const remote = this.options.listRemoteTools && state.session && !state.session.released ? state.session.pc.list().map(withSessionId) : [];
        return this.reply(res, id, { result: { tools: [...SESSION_TOOLS, ...remote] } });
      }
      case 'tools/call': {
        if (state.handshake < 2) return this.reply(res, id, { error: { code: -32002, message: 'The session is not initialized.' } });
        try {
          return this.reply(res, id, { result: await this.callTool(state, message) });
        } catch (error) {
          if (error instanceof UnknownToolError) return this.reply(res, id, { error: { code: -32602, message: `Unknown tool: ${message.tool ?? ''}` } });
          throw error;
        }
      }
      default:
        return this.reply(res, id, { error: { code: -32601, message: `Method not found: ${body.method ?? ''}` } });
    }
  }

  private async callTool(state: GatewayMcpSession, message: RecordedMcp): Promise<{ content: Record<string, unknown>[]; isError?: boolean; structuredContent?: Record<string, unknown> }> {
    const tool = message.tool ?? '';
    const args = message.args ?? {};
    switch (tool) {
      case 'mcp_W365ComputerUse_StartSession': {
        const failure = this.startFailures.find((candidate) => candidate.times > 0);
        if (failure) {
          failure.times -= 1;
          return errorResult(failure.text);
        }
        const session = this.context.newSession();
        state.session = session;
        this.started.push(session);
        message.computerId = session.computerId;
        switch (this.options.startSessionFormat ?? 'live') {
          case 'live':
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    message: 'W365 session started successfully.',
                    sessionId: session.id,
                    createdAt: '2026-12-08T04:12:51.2684013Z',
                    lastUsedAt: '2026-12-08T04:12:51.2684013Z',
                    environment: 'PROD',
                    screenShareUrl: `${this.context.origin}/computers/${session.id}/screenshare?api-version=1.0`,
                    mcpProtocolVersion: '1.0',
                    instruction: 'Pass this sessionId to every remote W365 computer-use tool call and to EndSession when finished.',
                  }),
                },
                { ...CORRELATION_PART },
              ],
            };
          case 'json':
            return { content: [{ type: 'text', text: JSON.stringify({ sessionId: session.id }) }] };
          case 'text':
            return { content: [{ type: 'text', text: `Session started. Your session id is ${session.id}.` }] };
          case 'none':
            return { content: [{ type: 'text', text: 'Session started.' }] };
          default:
            return { content: [{ type: 'text', text: 'Session started.' }], structuredContent: { sessionId: session.id } };
        }
      }
      case 'mcp_W365ComputerUse_EndSession': {
        const sessionId = typeof args['sessionId'] === 'string' ? args['sessionId'] : '';
        this.endCalls.push(sessionId);
        const session = this.started.find((candidate) => candidate.id === sessionId);
        if (!session || session.released || session.evicted) return errorResult(NO_SESSION_END);
        session.released = true;
        if (state.session === session) state.session = undefined;
        return this.withCorrelation({ content: [{ type: 'text', text: 'Session ended.' }] });
      }
      case 'mcp_W365ComputerUse_GetSessionDetails': {
        const sessionId = typeof args['sessionId'] === 'string' ? args['sessionId'] : '';
        const session = this.started.find((candidate) => candidate.id === sessionId);
        if (!session || session.evicted) return errorResult(NO_SESSION_START);
        return this.withCorrelation({ content: [{ type: 'text', text: JSON.stringify({ sessionId, status: session.released ? 'Ended' : 'Active' }) }] });
      }
      default: {
        // The remote tools take the session id; the connection does not tie them to a session.
        const { sessionId, ...rest } = args;
        if (typeof sessionId !== 'string') return errorResult(MISSING_SESSION_ID);
        const session = this.started.find((candidate) => candidate.id === sessionId);
        if (!session || session.released || session.evicted) return errorResult(NO_SESSION_START);
        message.computerId = session.computerId;
        const wait = this.delays.get(tool);
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        const output = toMcpResult(await session.pc.call(tool, rest));
        return output.isError ? output : this.withCorrelation(output);
      }
    }
  }

  private withCorrelation<T extends { content: Record<string, unknown>[] }>(result: T): T {
    return this.options.correlationParts === false ? result : { ...result, content: [...result.content, { ...CORRELATION_PART }] };
  }
}
