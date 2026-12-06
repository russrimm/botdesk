/**
 * Test double: an in-process fake of the Azure Playwright Workspaces remote MCP server.
 *
 * It speaks Streamable HTTP with the MCP SDK (`McpServer` + `StreamableHTTPServerTransport`, stateless, JSON responses) on an
 * ephemeral loopback port and implements the documented tool set against a tiny page model (`fake-pages.ts`): refs,
 * navigation, tabs, a login form, an iframe with a foreign-origin password field, dialogs, and a secret store keyed by the
 * `x-ms-secret-store-id` header that injects values only on allowed domains. The Hub-authored `browser_evaluate` functions
 * run for real in `node:vm` against a minimal DOM.
 *
 * Everything is recorded (headers, JSON-RPC bodies, tool arguments) so tests can assert what was and was NOT sent.
 * Result layouts are guesses at the real service's (the docs do not define them); formats are switchable.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { hostnameOf, matchesHostPattern } from '../../domain-binding';
import { fakeJpeg, fakePng } from '../../testing/images';
import { FakePage, defaultPages, runPageFunction } from './fake-pages';
import type { FakeElement, FakePageSpec } from './fake-pages';
import { pageFunctionMarker } from './page-functions';

export interface FakeFailure {
  code: string;
  message?: string;
  retryable?: boolean;
  correlationId?: string;
}

export type FakeSecretStore = Record<string, Record<string, string>>;

export interface FakeWorkspaceOptions {
  workspaceId?: string;
  /** Accepted `x-api-key` value. */
  apiKey?: string;
  /** Accepted bearer token. */
  bearerToken?: string;
  /** Secret stores by id: `{ 'acme.test': { 'acme-password': 'value' } }`. */
  secretStores?: Record<string, FakeSecretStore>;
  /** Accounts of the fake login form: username -> password. */
  users?: Record<string, string>;
  snapshotFormat?: 'markdown' | 'structured';
  evaluateFormat?: 'markdown' | 'structured' | 'plain';
  tabsFormat?: 'markdown' | 'structured';
  errorFormat?: 'json' | 'text' | 'structured';
  /** Characters before a snapshot is cut and marked truncated. Default 64 KiB. */
  snapshotLimitChars?: number;
  /** PNG screenshots larger than this answer `OutputTooLarge`. */
  pngLimitBytes?: number;
  screenshotSize?: { width: number; height: number };
  liveView?: boolean;
  /** Tools the server does not offer (absent from `tools/list`, `UnsupportedOperation` when called). */
  disabledTools?: string[];
  maxSessions?: number;
}

interface FailureRule {
  tool: string;
  failure: FakeFailure;
  times: number;
  when?: (args: Record<string, unknown>) => boolean;
}

interface HttpFailureRule {
  status: number;
  times: number;
  when?: (body: unknown) => boolean;
}

interface FakeTab {
  page: FakePage;
  history: string[];
  index: number;
}

export interface FakeSession {
  id: string;
  tabs: FakeTab[];
  active: number;
  secretStore: FakeSecretStore | undefined;
  dialog: { kind: string; message: string } | undefined;
  expired: boolean;
  closed: boolean;
  owner: string;
}

export interface RecordedMessage {
  method: string;
  tool?: string;
  args?: Record<string, unknown>;
  headers: Record<string, string>;
}

interface ToolOutput {
  text?: string;
  structured?: Record<string, unknown>;
  image?: { data: Uint8Array; mimeType: string };
  isError?: boolean;
}

type FakeToolName =
  | 'create_browser_session'
  | 'close_browser_session'
  | 'browser_navigate'
  | 'browser_navigate_back'
  | 'browser_snapshot'
  | 'browser_find'
  | 'browser_wait_for'
  | 'browser_take_screenshot'
  | 'browser_click'
  | 'browser_type'
  | 'browser_fill_form'
  | 'browser_press_key'
  | 'browser_select_option'
  | 'browser_hover'
  | 'browser_handle_dialog'
  | 'browser_drag'
  | 'browser_tabs'
  | 'browser_file_upload'
  | 'browser_evaluate'
  | 'browser_run_code'
  | 'browser_console_messages'
  | 'browser_network_requests';

export class FakePlaywrightWorkspaces {
  readonly messages: RecordedMessage[] = [];
  readonly rawBodies: string[] = [];
  readonly sessions = new Map<string, FakeSession>();

  private readonly pages = new Map<string, FakePageSpec>();
  private readonly failures: FailureRule[] = [];
  private readonly httpFailures: HttpFailureRule[] = [];
  private readonly delays = new Map<string, number>();
  private sessionCounter = 0;
  private screenshotCounter = 0;

  private constructor(
    private readonly server: Server,
    private readonly options: Required<Pick<FakeWorkspaceOptions, 'workspaceId'>> & FakeWorkspaceOptions,
    readonly origin: string,
  ) {
    for (const [url, spec] of Object.entries(defaultPages())) this.pages.set(url, spec);
  }

  static async start(options: FakeWorkspaceOptions = {}): Promise<FakePlaywrightWorkspaces> {
    const workspaceId = options.workspaceId ?? 'ws-test-0001';
    const holder: { instance?: FakePlaywrightWorkspaces } = {};
    const server = createServer((req, res) => {
      void holder.instance?.handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const instance = new FakePlaywrightWorkspaces(server, { ...options, workspaceId }, `http://127.0.0.1:${port}`);
    holder.instance = instance;
    return instance;
  }

  get endpoint(): string {
    return `${this.origin}/playwrightworkspaces/${this.options.workspaceId}/mcp`;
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

  /** The next `times` calls to `tool` (matching `when`) fail with a tool error. */
  failNext(tool: string, failure: FakeFailure, options: { times?: number; when?: (args: Record<string, unknown>) => boolean } = {}): this {
    this.failures.push({ tool, failure, times: options.times ?? 1, ...(options.when ? { when: options.when } : {}) });
    return this;
  }

  /** The next `times` HTTP requests (matching `when`) answer this status before MCP sees them. */
  failHttp(status: number, options: { times?: number; when?: (body: unknown) => boolean } = {}): this {
    this.httpFailures.push({ status, times: options.times ?? 1, ...(options.when ? { when: options.when } : {}) });
    return this;
  }

  /** Every call to `tool` takes this long. */
  delay(tool: string, ms: number): this {
    this.delays.set(tool, ms);
    return this;
  }

  expireSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.expired = true;
  }

  calls(tool?: string): { tool: string; args: Record<string, unknown> }[] {
    return this.messages
      .filter((m) => m.method === 'tools/call' && m.tool !== undefined && (tool === undefined || m.tool === tool))
      .map((m) => ({ tool: m.tool as string, args: m.args ?? {} }));
  }

  /** The Hub-authored function markers that reached `browser_evaluate`, in order. */
  evaluatedMarkers(): (string | undefined)[] {
    return this.calls('browser_evaluate').map((call) => pageFunctionMarker(String(call.args['function'] ?? '')));
  }

  activePage(sessionId: string): FakePage {
    const session = this.sessions.get(sessionId);
    const tab = session?.tabs[session.active];
    if (!tab) throw new Error(`No fake session ${sessionId}`);
    return tab.page;
  }

  element(sessionId: string, ref: string): FakeElement | undefined {
    return this.activePage(sessionId).find(ref);
  }

  /** The id of the only open session. */
  onlySessionId(): string {
    const ids = [...this.sessions.keys()];
    if (ids.length !== 1 || !ids[0]) throw new Error(`Expected one fake session, found ${ids.length}`);
    return ids[0];
  }

  // -------------------------------------------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------------------------------------------

  private headersOf(req: IncomingMessage): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[name] = value;
      else if (Array.isArray(value)) headers[name] = value.join(', ');
    }
    return headers;
  }

  private authorize(headers: Record<string, string>): string | undefined {
    const { apiKey, bearerToken } = this.options;
    if (apiKey !== undefined && headers['x-api-key'] === apiKey) return `key:${apiKey}`;
    if (bearerToken !== undefined && headers['authorization'] === `Bearer ${bearerToken}`) return `bearer:${bearerToken}`;
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', this.origin);
      if (url.pathname !== `/playwrightworkspaces/${this.options.workspaceId}/mcp`) {
        res.writeHead(404).end();
        return;
      }
      const headers = this.headersOf(req);
      const owner = this.authorize(headers);
      if (owner === undefined) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const raw = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
      });
      this.rawBodies.push(raw);
      const body = JSON.parse(raw) as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      const message: RecordedMessage = { method: body.method ?? '', headers };
      if (body.method === 'tools/call') {
        message.tool = body.params?.name ?? '';
        message.args = body.params?.arguments ?? {};
      }
      this.messages.push(message);

      const httpFailure = this.httpFailures.find((rule) => rule.times > 0 && (!rule.when || rule.when(body)));
      if (httpFailure) {
        httpFailure.times -= 1;
        res.writeHead(httpFailure.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `fake ${httpFailure.status}` }));
        return;
      }

      const mcp = this.buildServer(headers, owner);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // MCP server
  // -------------------------------------------------------------------------------------------------------------

  private buildServer(headers: Record<string, string>, owner: string): McpServer {
    const mcp = new McpServer({ name: 'fake-playwright-workspaces', version: '0.0.0' });
    const disabled = new Set(this.options.disabledTools ?? []);
    const sid = { browserSessionId: z.string() };
    const target = z.string();

    // The SDK infers argument types from the schema; the fake validates nothing beyond the schema, so a loose signature
    // keeps the generic plumbing out of the way.
    const registerTool = mcp.registerTool.bind(mcp) as unknown as (
      name: string,
      config: { description: string; inputSchema: z.ZodRawShape },
      callback: (args: unknown) => Promise<unknown>,
    ) => unknown;

    const register = <Shape extends z.ZodRawShape>(
      name: FakeToolName,
      shape: Shape,
      handler: (args: z.infer<z.ZodObject<Shape>>, session: FakeSession | undefined) => Promise<ToolOutput> | ToolOutput,
      options: { needsSession?: boolean } = { needsSession: true },
    ): void => {
      if (disabled.has(name)) return;
      registerTool(name, { description: `Fake ${name}`, inputSchema: shape }, async (rawArgs: unknown) => {
        const args = rawArgs as Record<string, unknown>;
        const delay = this.delays.get(name);
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        const injected = this.failures.find((rule) => rule.tool === name && rule.times > 0 && (!rule.when || rule.when(args)));
        if (injected) {
          injected.times -= 1;
          return this.toResult(this.failure(injected.failure));
        }
        let session: FakeSession | undefined;
        if (options.needsSession) {
          const found = this.findSession(String(args['browserSessionId'] ?? ''), owner);
          if ('failure' in found) return this.toResult(this.failure(found.failure));
          session = found.session;
        }
        try {
          return this.toResult(await handler(args as z.infer<z.ZodObject<Shape>>, session));
        } catch (error) {
          return this.toResult(this.failure({ code: 'ActionFailed', message: error instanceof Error ? error.message : 'failed' }));
        }
      });
    };

    register('create_browser_session', {}, () => this.createSession(headers, owner), { needsSession: false });
    register('close_browser_session', sid, (args) => {
      const session = this.sessions.get(args.browserSessionId);
      if (session) session.closed = true;
      return { text: 'Session closed.' };
    });
    register('browser_navigate', { ...sid, url: z.string() }, (args, session) => {
      this.guardDialog(session);
      this.navigate(session as FakeSession, args.url);
      return { text: `Navigated to ${args.url}` };
    });
    register('browser_navigate_back', sid, (_args, session) => {
      const tab = this.tab(session as FakeSession);
      if (tab.index === 0) return this.failure({ code: 'ActionFailed', message: 'There is no page to go back to.' });
      tab.index -= 1;
      tab.page = this.instantiate(tab.history[tab.index] ?? 'about:blank');
      return { text: 'Navigated back.' };
    });
    register(
      'browser_snapshot',
      { ...sid, target: target.optional(), depth: z.number().int().min(1).max(100).optional(), boxes: z.boolean().optional() },
      (_args, session) => this.snapshot(session as FakeSession),
    );
    register('browser_find', { ...sid, text: z.string() }, (args, session) => {
      const needle = args.text.toLowerCase();
      const lines = this.tab(session as FakeSession).page.renderSnapshot().split('\n').filter((line) => line.toLowerCase().includes(needle));
      return { text: lines.join('\n') || 'No matches.' };
    });
    register(
      'browser_wait_for',
      { ...sid, text: z.string().optional(), textGone: z.string().optional(), time: z.number().min(0).max(180).optional() },
      (args, session) => {
        const text = this.tab(session as FakeSession).page.visibleText();
        if (args.text !== undefined && !text.includes(args.text)) return this.failure({ code: 'ToolTimeout', message: 'Timed out waiting for text.' });
        if (args.textGone !== undefined && text.includes(args.textGone)) return this.failure({ code: 'ToolTimeout', message: 'Timed out waiting for text to disappear.' });
        return { text: 'Wait finished.' };
      },
    );
    register(
      'browser_take_screenshot',
      { ...sid, target: target.optional(), type: z.enum(['png', 'jpeg']).optional(), fullPage: z.boolean().optional(), scale: z.enum(['css', 'device']).optional() },
      (args, session) => this.screenshot(session as FakeSession, args.type ?? 'png'),
    );
    register(
      'browser_click',
      {
        ...sid,
        target,
        button: z.enum(['left', 'right', 'middle']).optional(),
        doubleClick: z.boolean().optional(),
        modifiers: z.array(z.string()).max(5).optional(),
      },
      (args, session) => this.click(session as FakeSession, args.target),
    );
    register(
      'browser_type',
      { ...sid, target, text: z.string(), submit: z.boolean().optional(), slowly: z.boolean().optional() },
      (args, session) => this.type(session as FakeSession, args.target, args.text, args.submit === true),
    );
    register(
      'browser_fill_form',
      { ...sid, fields: z.array(z.object({ target: z.string(), value: z.union([z.string(), z.boolean()]), name: z.string().optional(), type: z.string().optional() })).min(1).max(50) },
      () => this.failure({ code: 'UnsupportedOperation', message: 'Not implemented by the fake.' }),
    );
    register('browser_press_key', { ...sid, key: z.string() }, (args, session) => {
      const page = this.tab(session as FakeSession).page;
      if (args.key === 'Enter' && page.focused?.spec.role === 'textbox') this.submitLogin(session as FakeSession);
      return { text: `Pressed ${args.key}` };
    });
    register('browser_select_option', { ...sid, target, values: z.array(z.string()).min(1).max(100) }, (args, session) => {
      const element = this.resolve(session as FakeSession, args.target);
      if (!element) return this.failure({ code: 'ElementNotFound', message: `No element matches ${args.target}` });
      element.value = args.values[0] ?? '';
      return { text: `Selected ${args.values.length} option(s).` };
    });
    register('browser_hover', { ...sid, target }, (args, session) =>
      this.resolve(session as FakeSession, args.target) ? { text: 'Hovered.' } : this.failure({ code: 'ElementNotFound', message: `No element matches ${args.target}` }),
    );
    register('browser_handle_dialog', { ...sid, accept: z.boolean(), promptText: z.string().optional() }, (_args, session) => {
      const current = session as FakeSession;
      if (!current.dialog) return { text: 'No dialog pending.' };
      current.dialog = undefined;
      return { text: 'Dialog handled.' };
    });
    register('browser_drag', { ...sid, startTarget: target, endTarget: target }, () => this.failure({ code: 'UnsupportedOperation', message: 'Not implemented by the fake.' }));
    register(
      'browser_tabs',
      { ...sid, action: z.enum(['list', 'new', 'select', 'close']), index: z.number().int().min(0).optional(), url: z.string().optional() },
      (args, session) => this.tabs(session as FakeSession, args.action, args.index, args.url),
    );
    register(
      'browser_file_upload',
      {
        ...sid,
        files: z.array(z.object({ name: z.string(), data: z.string(), mimeType: z.string().optional() })).min(1).max(20),
        target: target.optional(),
      },
      (args, session) => {
        const element = args.target ? this.resolve(session as FakeSession, args.target) : undefined;
        if (args.target && !element) return this.failure({ code: 'ElementNotFound', message: `No element matches ${args.target}` });
        if (element) element.files = args.files.map((file) => file.name);
        return { text: `Uploaded ${args.files.length} file(s).` };
      },
    );
    register('browser_evaluate', { ...sid, function: z.string(), target: target.optional() }, (args, session) => this.evaluate(session as FakeSession, args.function, args.target));
    register('browser_run_code', { ...sid, code: z.string() }, () => ({ text: '### Result\nnull' }));
    register('browser_console_messages', sid, () => ({ text: '(no console messages)' }));
    register('browser_network_requests', sid, () => ({ text: '(no requests)' }));
    return mcp;
  }

  private findSession(id: string, owner: string): { session: FakeSession } | { failure: FakeFailure } {
    const session = this.sessions.get(id);
    if (!session) return { failure: { code: 'SessionNotFound', message: 'The browser session does not exist.' } };
    if (session.closed) return { failure: { code: 'SessionClosed', message: 'The browser session was closed.' } };
    if (session.expired) return { failure: { code: 'SessionExpired', message: 'The browser session expired.' } };
    if (session.owner !== owner) return { failure: { code: 'Forbidden', message: 'The caller does not own the session.' } };
    return { session };
  }

  private failure(failure: FakeFailure): ToolOutput {
    const { code, message = code, retryable = false, correlationId = 'corr-fake-1' } = failure;
    const format = this.options.errorFormat ?? 'json';
    if (format === 'structured') return { isError: true, text: message, structured: { errorCode: code, message, retryable, correlationId } };
    if (format === 'text') return { isError: true, text: `${code}: ${message} (retryable=${String(retryable)}, correlationId=${correlationId})` };
    return { isError: true, text: JSON.stringify({ code, message, retryable, correlationId }) };
  }

  private toResult(output: ToolOutput): {
    content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  } {
    const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [];
    if (output.text !== undefined) content.push({ type: 'text', text: output.text });
    if (output.image) content.push({ type: 'image', data: Buffer.from(output.image.data).toString('base64'), mimeType: output.image.mimeType });
    return { content, ...(output.isError ? { isError: true } : {}), ...(output.structured ? { structuredContent: output.structured } : {}) };
  }

  // -------------------------------------------------------------------------------------------------------------
  // behavior
  // -------------------------------------------------------------------------------------------------------------

  private instantiate(url: string): FakePage {
    const normalized = url.replace(/#.*$/, '');
    const spec = this.pages.get(normalized) ?? this.pages.get(normalized.replace(/\/$/, '')) ?? {
      title: url === 'about:blank' ? '' : (hostnameOf(url) ?? 'Page'),
      elements: [{ role: 'heading', name: url }],
    };
    return new FakePage(url, spec);
  }

  private createSession(headers: Record<string, string>, owner: string): ToolOutput {
    if (this.options.maxSessions !== undefined && [...this.sessions.values()].filter((s) => !s.closed && !s.expired).length >= this.options.maxSessions) {
      return this.failure({ code: 'QuotaExceeded', message: 'Browser session quota reached.' });
    }
    const storeId = headers['x-ms-secret-store-id'];
    let secretStore: FakeSecretStore | undefined;
    if (storeId !== undefined) {
      secretStore = this.options.secretStores?.[storeId];
      if (!secretStore) return this.failure({ code: 'InvalidArgument', message: 'The secret store was not found.' });
    }
    this.sessionCounter += 1;
    const id = `bs-${this.sessionCounter}`;
    const page = this.instantiate('about:blank');
    this.sessions.set(id, {
      id,
      tabs: [{ page, history: ['about:blank'], index: 0 }],
      active: 0,
      secretStore,
      dialog: undefined,
      expired: false,
      closed: false,
      owner,
    });
    const structured: Record<string, unknown> = { browserSessionId: id };
    if (this.options.liveView !== false) structured['liveViewUrl'] = `https://live.fake.test/view/${id}`;
    return { text: JSON.stringify(structured), structured };
  }

  private tab(session: FakeSession): FakeTab {
    const tab = session.tabs[session.active];
    if (!tab) throw new Error('No active tab');
    return tab;
  }

  private guardDialog(session: FakeSession | undefined): void {
    if (session?.dialog) throw new Error('The page is blocked by a dialog.');
  }

  private navigate(session: FakeSession, url: string): void {
    const tab = this.tab(session);
    tab.history = [...tab.history.slice(0, tab.index + 1), url];
    tab.index = tab.history.length - 1;
    tab.page = this.instantiate(url);
  }

  private resolve(session: FakeSession, target: string): FakeElement | undefined {
    const page = this.tab(session).page;
    const tagged = /^\[data-botdesk-fill="([^"]+)"\]$/.exec(target)?.[1];
    return tagged ? page.findByTag(tagged) : page.find(target);
  }

  private submitLogin(session: FakeSession): void {
    const page = this.tab(session).page;
    const username = page.elements.find((e) => e.spec.name === 'Username')?.value ?? '';
    const password = page.elements.find((e) => e.spec.inputType === 'password' && !e.spec.frameUrl)?.value ?? '';
    const users = this.options.users ?? { alice: 'fake-pw-1' };
    const host = hostnameOf(page.url) ?? 'acme.test';
    if (users[username] !== undefined && users[username] === password) this.navigate(session, `https://${host}/home`);
    else page.notice = 'Invalid username or password';
  }

  private click(session: FakeSession, target: string): ToolOutput {
    this.guardDialog(session);
    const element = this.resolve(session, target);
    if (!element) return this.failure({ code: 'ElementNotFound', message: `No element matches ${target}` });
    const page = this.tab(session).page;
    page.focused = element;
    const { action, href, role } = element.spec;
    if (action === 'login') this.submitLogin(session);
    else if (action === 'confirm-delete') {
      session.dialog = { kind: 'confirm', message: 'Delete everything?' };
      return { text: JSON.stringify({ outcome: 'dialog-opened', dialog: { type: 'confirm', message: session.dialog.message } }) };
    } else if (typeof action === 'object') this.navigate(session, action.navigate);
    else if (role === 'link' && href) this.navigate(session, href);
    return { text: 'Clicked.' };
  }

  private type(session: FakeSession, target: string, text: string, submit: boolean): ToolOutput {
    this.guardDialog(session);
    const element = this.resolve(session, target);
    if (!element) return this.failure({ code: 'ElementNotFound', message: `No element matches ${target}` });
    if (!element.editable) return this.failure({ code: 'ActionFailed', message: 'The element is not editable.' });
    const page = this.tab(session).page;
    let value = text;
    if (session.secretStore) {
      const host = hostnameOf(page.ownerUrl(element)) ?? '';
      for (const [domain, secrets] of Object.entries(session.secretStore)) {
        const secret = secrets[text];
        if (secret !== undefined && matchesHostPattern(host, domain)) value = secret;
      }
    }
    element.value = value;
    page.focused = element;
    if (submit) this.submitLogin(session);
    return { text: `Typed ${text.length} character(s).` };
  }

  private snapshot(session: FakeSession): ToolOutput {
    const page = this.tab(session).page;
    const limit = this.options.snapshotLimitChars ?? 64 * 1024;
    let text = page.renderSnapshot();
    let truncated = false;
    if (text.length > limit) {
      text = text.slice(0, text.lastIndexOf('\n', limit));
      truncated = true;
    }
    if (this.options.snapshotFormat === 'structured') {
      return { text, structured: { url: page.url, title: page.title, snapshot: text, truncated } };
    }
    const body = [`### Page state`, `- Page URL: ${page.url}`, `- Page Title: ${page.title}`, `- Page Snapshot:`, '```yaml', text, '```'];
    if (truncated) body.push('(snapshot truncated at 64 KiB)');
    return { text: body.join('\n') };
  }

  private screenshot(session: FakeSession, type: 'png' | 'jpeg'): ToolOutput {
    this.screenshotCounter += 1;
    const label = `shot:${session.id}:${this.screenshotCounter}:${this.tab(session).page.url}`;
    if (type === 'jpeg') return { image: { data: fakeJpeg(label), mimeType: 'image/jpeg' } };
    const png = Buffer.from(fakePng(label));
    const size = this.options.screenshotSize ?? { width: 1280, height: 800 };
    png.writeUInt32BE(size.width, 16);
    png.writeUInt32BE(size.height, 20);
    if (this.options.pngLimitBytes !== undefined && png.length > this.options.pngLimitBytes) {
      return this.failure({ code: 'OutputTooLarge', message: 'The screenshot is too large.' });
    }
    return { image: { data: new Uint8Array(png), mimeType: 'image/png' } };
  }

  private tabs(session: FakeSession, action: 'list' | 'new' | 'select' | 'close', index: number | undefined, url: string | undefined): ToolOutput {
    switch (action) {
      case 'new': {
        const page = this.instantiate(url ?? 'about:blank');
        session.tabs.push({ page, history: [url ?? 'about:blank'], index: 0 });
        session.active = session.tabs.length - 1;
        break;
      }
      case 'select':
        if (index === undefined || !session.tabs[index]) return this.failure({ code: 'InvalidArgument', message: 'No tab with that index.' });
        session.active = index;
        break;
      case 'close': {
        const at = index ?? session.active;
        if (!session.tabs[at]) return this.failure({ code: 'InvalidArgument', message: 'No tab with that index.' });
        if (session.tabs.length === 1) return this.failure({ code: 'ActionFailed', message: 'The last tab cannot be closed.' });
        session.tabs.splice(at, 1);
        session.active = Math.min(session.active, session.tabs.length - 1);
        break;
      }
      default:
        break;
    }
    const entries = session.tabs.map((tab, i) => ({ index: i, title: tab.page.title, url: tab.page.url, current: i === session.active }));
    if (this.options.tabsFormat === 'structured') return { text: JSON.stringify(entries), structured: { tabs: entries } };
    const lines = entries.map((e) => `- ${e.index}:${e.current ? ' (current)' : ''} [${e.title}] (${e.url})`);
    return { text: ['### Open tabs', ...lines].join('\n') };
  }

  private evaluate(session: FakeSession, source: string, target: string | undefined): ToolOutput {
    const marker = pageFunctionMarker(source);
    if (!marker) return this.failure({ code: 'UnsupportedOperation', message: 'The fake only runs Hub-authored functions.' });
    const page = this.tab(session).page;
    let element: FakeElement | undefined;
    if (target !== undefined) {
      element = this.resolve(session, target);
      if (!element) return this.failure({ code: 'ElementNotFound', message: `No element matches ${target}` });
    }
    const value = runPageFunction(page, source, element);
    switch (this.options.evaluateFormat) {
      case 'structured':
        return { text: String(value), structured: { result: value } };
      case 'plain':
        return { text: String(value) };
      default:
        return { text: `### Result\n${JSON.stringify(value)}\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate(...)\n\`\`\`` };
    }
  }
}
