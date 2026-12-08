/**
 * Test double: an in-process fake of the Windows 365 for Agents session API and per-session MCP endpoint (node:http, ephemeral
 * loopback port). Documented behavior implemented:
 *  - `POST /api/pools/{poolId}/sessions?api-version=2.0` (Checkout): bearer auth, `x-ms-sessionId` idempotency key (a repeated key
 *    returns the same session), session-kind headers recorded.
 *  - `DELETE /api/sessions/{id}?api-version=2.0` (Checkin): `x-ms-sessionId` must repeat the id; 204.
 *  - `POST /computers/{computerId}/mcp?api-version=1.0`: one JSON-RPC message per POST, `x-ms-computerId` header,
 *    initialize -> notifications/initialized (202) -> tools/list | tools/call; 404 once the session is evicted or released;
 *    503 while the device is not ready.
 * The Cloud PC itself is `FakeCloudPc` (`fake-desktop.ts`). Everything is recorded so tests can assert what was and was NOT sent.
 * Layouts the documentation does not define are guesses. (unvalidated)
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FakeElement, FakePageSpec } from '../foundry-browser/fake-pages';
import { defaultPages } from '../foundry-browser/fake-pages';
import { FakeCloudPc, UnknownToolError } from './fake-desktop';
import type { FakePythonOptions, ToolOutput, ToolStyle } from './fake-desktop';
import { FakeGateway, toMcpResult } from './fake-gateway';
import type { FakeGatewayOptions } from './fake-gateway';

export interface FakeW365Options {
  /** Accepted bearer token. */
  token?: string;
  poolId?: string;
  /** Which documented parameter spelling the tools use. */
  style?: ToolStyle;
  screen?: { width: number; height: number };
  /** Accounts of the fake login form: username -> password. */
  users?: Record<string, string>;
  /** Tools the server does not offer. */
  disabledTools?: string[];
  /** How a refused shell command is reported. */
  shellRefusal?: 'error' | 'result';
  /** Run the Hub's Python file scripts with a real interpreter instead of the in-memory interpretation. */
  python?: FakePythonOptions;
  /** The first Edge tool calls of each Cloud PC fail as on the live gateway while the browser automation starts (default 0). */
  edgeStartupFailures?: number;
  /** `execute_python_code` answers like the live Windows 11 image without Python (default false). */
  pythonMissing?: boolean;
  maxSnapshotNodes?: number;
  /** `sse`: every MCP answer is a single server-sent event. */
  mcpFormat?: 'json' | 'sse';
  /** `tools/list` answers a JSON-RPC error (the client falls back to the documented catalog). */
  toolsListFails?: boolean;
  /** Provisioning status in the Checkout response. */
  status?: string;
  screenshare?: boolean;
  /** The Agent 365 Tooling Gateway route (`fake.gateway`, `fake.gatewayUrl`). */
  gateway?: FakeGatewayOptions;
}

export interface RecordedHttp {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
}

export interface RecordedMcp {
  computerId: string;
  method: string;
  tool?: string;
  args?: Record<string, unknown>;
  headers: Record<string, string>;
}

export interface FakeSession {
  id: string;
  key: string;
  computerId: string;
  pc: FakeCloudPc;
  released: boolean;
  evicted: boolean;
  /** 0: nothing, 1: initialize received, 2: initialized notification received. */
  handshake: 0 | 1 | 2;
}

interface CheckoutRule {
  status?: number;
  /** Allocate the session, then drop the connection before answering. */
  dropAfterAllocate?: boolean;
  times: number;
}

interface McpRule {
  status: number;
  times: number;
  when?: (message: { method: string; tool?: string }) => boolean;
}

interface ToolRule {
  tool: string;
  text: string;
  times: number;
}

type JsonRpcMessage = { jsonrpc?: string; id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };

function headersOf(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers[name] = value;
    else if (Array.isArray(value)) headers[name] = value.join(', ');
  }
  return headers;
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export class FakeW365Service {
  /** Every HTTP request, in order. */
  readonly requests: RecordedHttp[] = [];
  readonly checkouts: RecordedHttp[] = [];
  readonly checkins: RecordedHttp[] = [];
  /** Every MCP message, in order (recorded before failures are injected). */
  readonly messages: RecordedMcp[] = [];
  readonly rawBodies: string[] = [];
  readonly sessions: FakeSession[] = [];

  /** Most tool calls that were being served at the same moment. The desktop has one seat, so tests expect 1. */
  maxInFlight = 0;

  /** The Agent 365 Tooling Gateway in front of the same Cloud PCs. */
  readonly gateway: FakeGateway;

  private readonly byKey = new Map<string, FakeSession>();
  private readonly byComputer = new Map<string, FakeSession>();
  private readonly pages = new Map<string, FakePageSpec>();
  private readonly checkoutRules: CheckoutRule[] = [];
  private readonly checkinStatuses: { status: number; times: number }[] = [];
  private readonly mcpRules: McpRule[] = [];
  private readonly toolRules: ToolRule[] = [];
  private readonly delays = new Map<string, number>();
  private notReadyRemaining = 0;
  private counter = 0;
  private inFlight = 0;

  private constructor(
    private readonly server: Server,
    private readonly options: FakeW365Options,
    readonly origin: string,
  ) {
    for (const [url, spec] of Object.entries(defaultPages())) this.pages.set(url, spec);
    this.gateway = new FakeGateway(
      {
        origin,
        token: () => this.token,
        newSession: () => this.allocate(randomUUID()),
        messages: this.messages,
      },
      options.gateway,
    );
  }

  static async start(options: FakeW365Options = {}): Promise<FakeW365Service> {
    const holder: { instance?: FakeW365Service } = {};
    const server = createServer((req, res) => {
      void holder.instance?.handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const instance = new FakeW365Service(server, options, `http://127.0.0.1:${port}`);
    holder.instance = instance;
    return instance;
  }

  get token(): string {
    return this.options.token ?? 'w365-test-token';
  }

  get poolId(): string {
    return this.options.poolId ?? 'pool-test-1';
  }

  /** Base URL for `W365Options.sessionApiBase`. */
  get sessionApiBase(): string {
    return this.origin;
  }

  /** URL for `W365Options.gateway.url`. */
  get gatewayUrl(): string {
    return this.gateway.url;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------------------------------------------
  // scripting and inspection
  // -------------------------------------------------------------------------------------------------------------

  addPage(url: string, spec: FakePageSpec): this {
    this.pages.set(url, spec);
    return this;
  }

  failCheckout(rule: Omit<CheckoutRule, 'times'> & { times?: number }): this {
    this.checkoutRules.push({ ...rule, times: rule.times ?? 1 });
    return this;
  }

  failCheckin(status: number, times = 1): this {
    this.checkinStatuses.push({ status, times });
    return this;
  }

  /** The next `times` MCP POSTs answer 503 ("device not ready"). */
  notReady(times: number): this {
    this.notReadyRemaining = times;
    return this;
  }

  failMcp(status: number, options: { times?: number; when?: McpRule['when'] } = {}): this {
    this.mcpRules.push({ status, times: options.times ?? 1, ...(options.when ? { when: options.when } : {}) });
    return this;
  }

  /** The next `times` calls to `tool` come back as a tool error with this text. */
  failTool(tool: string, text: string, times = 1): this {
    this.toolRules.push({ tool, text, times });
    return this;
  }

  /** Every call to `tool` takes this long. */
  delay(tool: string, ms: number): this {
    this.delays.set(tool, ms);
    return this;
  }

  /** The session behaves as if idle-evicted: MCP answers 404. Defaults to the most recent session. */
  evict(sessionId?: string): FakeSession {
    const session = sessionId ? this.sessions.find((candidate) => candidate.id === sessionId) : this.latest();
    if (!session) throw new Error('No fake session to evict');
    session.evicted = true;
    return session;
  }

  latest(): FakeSession {
    const session = this.sessions[this.sessions.length - 1];
    if (!session) throw new Error('No fake session yet');
    return session;
  }

  /** The Cloud PC of the most recent session. */
  get pc(): FakeCloudPc {
    return this.latest().pc;
  }

  /** An element of the active Edge page of the most recent session. */
  element(ref: string): FakeElement | undefined {
    return this.pc.element(ref);
  }

  calls(tool?: string): { computerId: string; tool: string; args: Record<string, unknown> }[] {
    return this.messages
      .filter((m) => m.method === 'tools/call' && m.tool !== undefined && (tool === undefined || m.tool === tool))
      .map((m) => ({ computerId: m.computerId, tool: m.tool as string, args: m.args ?? {} }));
  }

  /** JSON-RPC methods received, in order. */
  methods(): string[] {
    return this.messages.map((m) => m.method);
  }

  /** Every expression that reached `browser_eval_js` on any Cloud PC. */
  evaluated(): string[] {
    return this.sessions.flatMap((session) => session.pc.evaluated);
  }

  // -------------------------------------------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------------------------------------------

  private authorized(headers: Record<string, string>): boolean {
    return headers['authorization'] === `Bearer ${this.token}`;
  }

  private send(res: ServerResponse, status: number, body?: unknown, extra: Record<string, string> = {}): void {
    if (body === undefined) {
      res.writeHead(status, extra).end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', ...extra }).end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', this.origin);
      const headers = headersOf(req);
      const method = req.method ?? 'GET';
      this.requests.push({ method, path: url.pathname, query: url.search, headers });
      const checkout = /^\/api\/pools\/([^/]+)\/sessions$/.exec(url.pathname);
      const checkin = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      const mcp = /^\/computers\/([^/]+)\/mcp$/.exec(url.pathname);
      if (checkout && method === 'POST') return await this.handleCheckout(req, res, decodeURIComponent(checkout[1] ?? ''), headers, url);
      if (checkin && method === 'DELETE') return this.handleCheckin(res, decodeURIComponent(checkin[1] ?? ''), headers, url);
      if (mcp && method === 'POST') return await this.handleMcp(req, res, decodeURIComponent(mcp[1] ?? ''), headers, url);
      if (await this.gateway.handle(req, res, url, headers)) return;
      this.send(res, 404);
    } catch {
      if (!res.headersSent) this.send(res, 500);
    }
  }

  private async handleCheckout(req: IncomingMessage, res: ServerResponse, poolId: string, headers: Record<string, string>, url: URL): Promise<void> {
    this.checkouts.push({ method: 'POST', path: url.pathname, query: url.search, headers });
    if (!this.authorized(headers)) return this.send(res, 401, { error: 'unauthorized' });
    if (poolId !== this.poolId) return this.send(res, 404, { error: 'pool not found' });
    const key = headers['x-ms-sessionid'];
    if (!key || !/^[0-9a-f-]{36}$/i.test(key)) return this.send(res, 400, { error: 'x-ms-sessionId must be a UUID' });
    const rule = this.checkoutRules.find((candidate) => candidate.times > 0);
    if (rule) rule.times -= 1;
    if (rule?.status) return this.send(res, rule.status, { error: `fake ${rule.status}` });
    const session = this.byKey.get(key) ?? this.allocate(key);
    if (rule?.dropAfterAllocate) {
      req.socket.destroy();
      return;
    }
    const origin = this.origin;
    this.send(res, 200, {
      sessionId: session.id,
      status: this.options.status ?? 'Succeeded',
      computerUrl: `${origin}/computers/${session.computerId}`,
      ...(this.options.screenshare === false ? {} : { screenshareUrl: `${origin}/screenshare/${session.computerId}` }),
      connectivityUrl: `${origin}/connectivity/${session.computerId}`,
    });
  }

  private makePc(computerId: string): FakeCloudPc {
    return new FakeCloudPc(computerId, {
      style: this.options.style ?? 'learn',
      screen: this.options.screen ?? { width: 1280, height: 800 },
      users: this.options.users ?? { alice: 'fake-pw-1' },
      pages: this.pages,
      maxSnapshotNodes: this.options.maxSnapshotNodes ?? 500,
      shellRefusal: this.options.shellRefusal ?? 'error',
      python: this.options.python,
      disabledTools: new Set(this.options.disabledTools ?? []),
      edgeStartupFailures: this.options.edgeStartupFailures ?? 0,
      pythonMissing: this.options.pythonMissing ?? false,
    });
  }

  private allocate(key: string): FakeSession {
    this.counter += 1;
    const computerId = `cpc-${this.counter}`;
    const session: FakeSession = {
      id: randomUUID(),
      key,
      computerId,
      pc: this.makePc(computerId),
      released: false,
      evicted: false,
      handshake: 0,
    };
    this.sessions.push(session);
    this.byKey.set(key, session);
    this.byComputer.set(computerId, session);
    return session;
  }

  private handleCheckin(res: ServerResponse, sessionId: string, headers: Record<string, string>, url: URL): void {
    this.checkins.push({ method: 'DELETE', path: url.pathname, query: url.search, headers });
    if (!this.authorized(headers)) return this.send(res, 401, { error: 'unauthorized' });
    if (headers['x-ms-sessionid'] !== sessionId) return this.send(res, 400, { error: 'x-ms-sessionId must repeat the session id' });
    const injected = this.checkinStatuses.find((candidate) => candidate.times > 0);
    if (injected) {
      injected.times -= 1;
      return this.send(res, injected.status, { error: `fake ${injected.status}` });
    }
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session || session.released || session.evicted) return this.send(res, 404);
    session.released = true;
    this.send(res, 204);
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse, computerId: string, headers: Record<string, string>, url: URL): Promise<void> {
    const raw = await readBody(req);
    this.rawBodies.push(raw);
    let body: JsonRpcMessage;
    try {
      body = JSON.parse(raw) as JsonRpcMessage;
    } catch {
      return this.send(res, 400, { error: 'not JSON' });
    }
    const message: RecordedMcp = { computerId, method: body.method ?? '', headers };
    if (body.method === 'tools/call') {
      message.tool = body.params?.name ?? '';
      message.args = body.params?.arguments ?? {};
    }
    this.messages.push(message);
    if (!this.authorized(headers)) return this.send(res, 401, { error: 'unauthorized' });
    const session = this.byComputer.get(computerId);
    if (!session || session.released || session.evicted) return this.send(res, 404, { error: 'session not found' });
    if (headers['x-ms-computerid'] !== computerId) return this.send(res, 400, { error: 'x-ms-computerId must match the computer URL' });
    if (url.searchParams.get('api-version') !== '1.0') return this.send(res, 400, { error: 'unsupported api-version' });
    if (this.notReadyRemaining > 0) {
      this.notReadyRemaining -= 1;
      return this.send(res, 503, { error: 'device not ready' });
    }
    const rule = this.mcpRules.find((candidate) => candidate.times > 0 && (!candidate.when || candidate.when({ method: message.method, ...(message.tool ? { tool: message.tool } : {}) })));
    if (rule) {
      rule.times -= 1;
      return this.send(res, rule.status, { error: `fake ${rule.status}` });
    }
    await this.dispatch(res, session, body, message);
  }

  private reply(res: ServerResponse, id: number | string | undefined, payload: { result: unknown } | { error: { code: number; message: string } }): void {
    const body = { jsonrpc: '2.0', id, ...payload };
    if (this.options.mcpFormat === 'sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
      return;
    }
    this.send(res, 200, body);
  }

  private async dispatch(res: ServerResponse, session: FakeSession, body: JsonRpcMessage, message: RecordedMcp): Promise<void> {
    const id = body.id;
    switch (body.method) {
      case 'initialize':
        session.handshake = 1;
        return this.reply(res, id, {
          result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'fake-w365-computer-use', version: '0.0.0' } },
        });
      case 'notifications/initialized':
        if (session.handshake === 1) session.handshake = 2;
        return this.send(res, 202);
      case 'ping':
        return this.reply(res, id, { result: {} });
      case 'tools/list':
        if (session.handshake < 2) return this.reply(res, id, { error: { code: -32002, message: 'The session is not initialized.' } });
        if (this.options.toolsListFails) return this.reply(res, id, { error: { code: -32603, message: 'tools/list failed' } });
        return this.reply(res, id, { result: { tools: session.pc.list() } });
      case 'tools/call': {
        if (session.handshake < 2) return this.reply(res, id, { error: { code: -32002, message: 'The session is not initialized.' } });
        const tool = message.tool ?? '';
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        try {
          const wait = this.delays.get(tool);
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          const injected = this.toolRules.find((candidate) => candidate.tool === tool && candidate.times > 0);
          let output: ToolOutput;
          if (injected) {
            injected.times -= 1;
            output = { isError: true, text: injected.text };
          } else {
            try {
              output = await session.pc.call(tool, message.args ?? {});
            } catch (error) {
              if (error instanceof UnknownToolError) return this.reply(res, id, { error: { code: -32602, message: `Unknown tool: ${tool}` } });
              throw error;
            }
          }
          return this.reply(res, id, { result: toMcpResult(output) });
        } finally {
          this.inFlight -= 1;
        }
      }
      default:
        return this.reply(res, id, { error: { code: -32601, message: `Method not found: ${body.method ?? ''}` } });
    }
  }
}
