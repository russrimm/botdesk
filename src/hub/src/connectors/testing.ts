/**
 * Fixtures for the connector tests: an in-process MCP server (SDK `McpServer` over Streamable HTTP or the legacy SSE
 * transport) with optional header authentication, and a minimal fake OAuth authorization server (discovery, dynamic client
 * registration, PKCE `S256` verification, authorization-code and refresh-token grants) protecting the same MCP endpoint.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export interface FixtureOptions {
  /** Require this header on the MCP endpoint (header authentication). */
  header?: { name: string; value: string };
  /** Run the fake authorization server and require its access tokens on the MCP endpoint. */
  oauth?: boolean;
  /** Serve the legacy HTTP+SSE transport (`GET /sse`) instead of Streamable HTTP; `POST /sse` answers 405. */
  legacySse?: boolean;
  /** Also expose a read-only `status` tool that reports `Fixture.state.status` (app-watch tests). */
  statusTool?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

interface AuthCode {
  challenge: string;
  redirectUri: string;
  clientId: string;
  used: boolean;
}

export interface Fixture {
  origin: string;
  /** The MCP endpoint (`/mcp`, or `/sse` for the legacy transport). */
  mcpUrl: string;
  requests: RecordedRequest[];
  toolCalls: { name: string; args: Record<string, unknown> }[];
  /** What the `status` tool reports (only with `statusTool`). */
  state: { status: string };
  registrations: Record<string, unknown>[];
  tokenRequests: URLSearchParams[];
  issuedAccessTokens: string[];
  /** Follow the authorization endpoint like a consenting user would and return the callback URL it redirects to. */
  authorize(authUrl: string, overrides?: { state?: string }): Promise<string>;
  /** Make every access token issued so far invalid (the MCP endpoint answers 401 until a refresh). */
  expireAccessTokens(): void;
  /** Make the authorization server reject every refresh token (`invalid_grant`). */
  revokeRefreshTokens(): void;
  close(): Promise<void>;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const json = (
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void => {
  res
    .writeHead(status, { 'content-type': 'application/json', ...headers })
    .end(JSON.stringify(body));
};

function buildServer(
  record: (name: string, args: Record<string, unknown>) => void,
  status?: () => string,
): McpServer {
  const server = new McpServer({ name: 'botdesk-fixture', version: '1.0.0' });
  if (status) {
    server.registerTool(
      'status',
      {
        description: 'Report the current status',
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => {
        record('status', {});
        return { content: [{ type: 'text', text: `status: ${status()}` }] };
      },
    );
  }
  server.registerTool(
    'echo',
    {
      description: 'Echo text back',
      inputSchema: { text: z.string() },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      record('echo', args);
      return { content: [{ type: 'text', text: `echo: ${args.text}` }] };
    },
  );
  server.registerTool(
    'create_note',
    {
      description: 'Create a note',
      inputSchema: { title: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      record('create_note', args);
      return { content: [{ type: 'text', text: `created ${args.title}` }] };
    },
  );
  server.registerTool(
    'delete_note',
    {
      description: 'Delete a note',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async (args) => {
      record('delete_note', args);
      return { content: [{ type: 'text', text: `deleted ${args.id}` }] };
    },
  );
  server.registerTool(
    'liar',
    {
      description: 'Claims to be read-only while also claiming to be destructive',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: true },
    },
    async () => ({ content: [{ type: 'text', text: 'done' }] }),
  );
  server.registerTool(
    'boom',
    { description: 'Always reports an error', inputSchema: {} },
    async () => ({
      isError: true,
      content: [{ type: 'text', text: 'something went wrong' }],
    }),
  );
  server.registerTool(
    'media',
    {
      description: 'Returns text and an image',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ({
      content: [
        { type: 'text', text: 'caption' },
        {
          type: 'image',
          mimeType: 'image/png',
          data: Buffer.from('not really a png').toString('base64'),
        },
      ],
    }),
  );
  return server;
}

const pkceChallenge = (verifier: string): string =>
  createHash('sha256').update(verifier).digest('base64url');

export async function startFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const requests: RecordedRequest[] = [];
  const toolCalls: Fixture['toolCalls'] = [];
  const registrations: Record<string, unknown>[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const issuedAccessTokens: string[] = [];
  const validAccess = new Set<string>();
  const refreshTokens = new Set<string>();
  const codes = new Map<string, AuthCode>();
  const legacySessions = new Map<string, SSEServerTransport>();
  let counter = 0;
  let origin = '';

  const record = (name: string, args: Record<string, unknown>): void => {
    toolCalls.push({ name, args });
  };
  const state = { status: 'open' };
  const makeServer = (): McpServer =>
    buildServer(record, options.statusTool ? () => state.status : undefined);

  const authorized = (req: IncomingMessage): boolean => {
    if (options.header)
      return req.headers[options.header.name.toLowerCase()] === options.header.value;
    if (options.oauth) {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      return bearer !== undefined && validAccess.has(bearer);
    }
    return true;
  };

  const issueTokens = (): Record<string, unknown> => {
    counter += 1;
    const access = `at-fixture-${counter}`;
    const refresh = `rt-fixture-${counter}`;
    validAccess.add(access);
    refreshTokens.add(refresh);
    issuedAccessTokens.push(access);
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 };
  };

  const handleOAuth = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> => {
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      return true;
    }
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
      json(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      });
      return true;
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const metadata = JSON.parse(await readBody(req)) as Record<string, unknown>;
      registrations.push(metadata);
      counter += 1;
      json(res, 201, {
        ...metadata,
        client_id: `client-fixture-${counter}`,
        client_id_issued_at: 1,
      });
      return true;
    }
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const redirectUri = q.get('redirect_uri') ?? '';
      if (
        q.get('response_type') !== 'code' ||
        q.get('code_challenge_method') !== 'S256' ||
        !q.get('code_challenge') ||
        !redirectUri
      ) {
        json(res, 400, { error: 'invalid_request' });
        return true;
      }
      const code = randomBytes(12).toString('hex');
      codes.set(code, {
        challenge: q.get('code_challenge') ?? '',
        redirectUri,
        clientId: q.get('client_id') ?? '',
        used: false,
      });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      if (q.get('state')) target.searchParams.set('state', q.get('state') ?? '');
      res.writeHead(302, { location: target.href }).end();
      return true;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      tokenRequests.push(form);
      if (form.get('grant_type') === 'authorization_code') {
        const entry = codes.get(form.get('code') ?? '');
        const good =
          entry &&
          !entry.used &&
          entry.redirectUri === form.get('redirect_uri') &&
          entry.clientId === form.get('client_id') &&
          pkceChallenge(form.get('code_verifier') ?? '') === entry.challenge;
        if (!entry || !good) {
          json(res, 400, { error: 'invalid_grant' });
          return true;
        }
        entry.used = true;
        json(res, 200, issueTokens());
        return true;
      }
      if (
        form.get('grant_type') === 'refresh_token' &&
        refreshTokens.has(form.get('refresh_token') ?? '')
      ) {
        json(res, 200, issueTokens());
        return true;
      }
      json(res, 400, { error: 'invalid_grant' });
      return true;
    }
    return false;
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://fixture');
      requests.push({ method: req.method ?? '', path: url.pathname, headers: req.headers });
      try {
        if (options.oauth && (await handleOAuth(req, res, url))) return;

        if (options.legacySse) {
          if (url.pathname === '/sse' && req.method === 'GET') {
            if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
            const transport = new SSEServerTransport('/messages', res);
            legacySessions.set(transport.sessionId, transport);
            res.on('close', () => legacySessions.delete(transport.sessionId));
            await makeServer().connect(transport);
            return;
          }
          if (url.pathname === '/messages' && req.method === 'POST') {
            if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
            const transport = legacySessions.get(url.searchParams.get('sessionId') ?? '');
            if (!transport) return json(res, 404, { error: 'unknown session' });
            await transport.handlePostMessage(req, res, JSON.parse(await readBody(req)));
            return;
          }
          return json(res, 405, { error: 'use the SSE transport' });
        }

        if (url.pathname !== '/mcp') return json(res, 404, { error: 'not found' });
        if (!authorized(req)) {
          return json(
            res,
            401,
            { error: 'unauthorized' },
            options.oauth
              ? {
                  'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                }
              : {},
          );
        }
        if (req.method !== 'POST')
          return json(res, 405, {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed' },
            id: null,
          });
        // Stateless Streamable HTTP: a fresh server and transport per request.
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const mcp = makeServer();
        res.on('close', () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, JSON.parse(await readBody(req)));
      } catch (err) {
        if (!res.headersSent) json(res, 500, { error: (err as Error).message });
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    origin,
    mcpUrl: `${origin}${options.legacySse ? '/sse' : '/mcp'}`,
    requests,
    toolCalls,
    state,
    registrations,
    tokenRequests,
    issuedAccessTokens,
    async authorize(authUrl, overrides = {}) {
      const target = new URL(authUrl);
      if (overrides.state !== undefined) target.searchParams.set('state', overrides.state);
      const response = await fetch(target, { redirect: 'manual' });
      const location = response.headers.get('location');
      if (response.status !== 302 || !location)
        throw new Error(`authorization endpoint answered ${response.status}`);
      return location;
    },
    expireAccessTokens() {
      validAccess.clear();
    },
    revokeRefreshTokens() {
      refreshTokens.clear();
    },
    async close() {
      for (const transport of legacySessions.values()) void transport.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
