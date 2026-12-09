/**
 * Types of the Windows 365 for Agents ("w365-agents") back-end.
 *
 * Network edges are two small interfaces so they can be faked: `W365SessionApi` (Checkout/Checkin) and `McpPostClient`
 * (MCP over plain HTTP POST, one JSON-RPC message per request). The defaults speak the documented HTTP APIs:
 *  - https://learn.microsoft.com/windows-365/agents/mcp-tool-overview
 *  - https://learn.microsoft.com/windows-365/agents/agent-session-lifecycle
 *  - https://github.com/microsoft/windows-365-for-agents (docs/screen-sharing.md, docs/mcp-tools.md)
 */

/** Session kinds are chosen at checkout through request headers. */
export type W365SessionKind =
  /** Interactive session bound to an Entra identity (`user-object-id`). The documented default kind. */
  | { kind: 'human'; userObjectId: string }
  /**
   * Agent-driven session: `x-ms-authorization-auxiliary` carries an agent identity token and `user-object-id` the agent
   * user id. `getAgentIdentityToken` returns the token (a `Bearer ` prefix is added when missing). (unvalidated: the exact
   * header value format)
   */
  | { kind: 'agentic'; agentUserId: string; getAgentIdentityToken: () => Promise<string> };

export type BackendLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Receives diagnostics. Messages and metadata never contain tokens, typed text or secret values. */
export type BackendLogger = (level: BackendLogLevel, message: string, meta?: Record<string, unknown>) => void;

export interface W365GatewayOptions {
  /**
   * URL of the Computer-Use MCP server on the Agent 365 Tooling Gateway:
   * `https://agent365.svc.cloud.microsoft/agents/tenants/{tenantId}/servers/mcp_W365ComputerUse` (see `gatewayUrlFor`).
   * Must be https unless it points at loopback, because bearer tokens are sent to it.
   */
  url: string;
  /** Client-side deadline for `StartSession` (the service may take about 30 s to assign a device). Default 45 s. */
  startTimeoutMs?: number;
  /**
   * How the Cloud PC drives Edge (`sessionProperties.browserMode` of `StartSession`). Default `chromium`: live (2026-12-08) the Edge
   * tools answered about 30 s after the session started, while a session started without the property failed its first Edge calls
   * for about three minutes. `default` sends no property and leaves the choice to the service; `legacy` asks for the other mode.
   */
  browserMode?: 'chromium' | 'legacy' | 'default';
  /**
   * Called with a token the gateway refused (HTTP 401 or 403) before the request is repeated once with a fresh token from `getToken`.
   * Wire it to the token provider's cache (`agentUserTokens(...).invalidate`), so a grant fixed after the token was issued takes
   * effect at once instead of when the token expires.
   */
  invalidateToken?: (rejected: string) => void;
}

export interface W365Options {
  /** Computer id (stable per user). */
  id: string;
  /**
   * Base URL of the Windows 365 for Agents session API (`W365_SESSION_API`), for example the regional host of the pool's
   * `poolUrl` (Microsoft Graph beta `cloudPcAgentPool.poolUrl`). Checkout is `POST {base}/api/pools/{poolId}/sessions`.
   * Must be https unless it points at loopback. Required unless `gateway` is set. (unvalidated: whether `poolUrl` is this
   * base or includes a path)
   */
  sessionApiBase?: string;
  /** The Cloud PC agent pool id (`W365_POOL_ID`). Required unless `gateway` is set (the gateway draws the Cloud PC from the pools the agent user may use). */
  poolId?: string;
  /**
   * The Agent 365 Tooling Gateway route: the Computer-Use MCP server `mcp_W365ComputerUse` is called through the gateway, and the
   * session is started and ended with its `StartSession` / `EndSession` tools instead of the partner session API. When set,
   * `sessionApiBase`, `poolId`, `sessionKind`, `headers` and `endpointOverrides` are not used, and `getToken` must return a token
   * for the gateway (see `agentUserTokens`). There is no screen-share URL on this route, so human take-over is not offered.
   * See `docs/BACKENDS-MICROSOFT.md`. (unvalidated)
   */
  gateway?: W365GatewayOptions;
  /**
   * Returns a bearer token for the session API and the per-session MCP endpoint (called before every request, so cache and
   * refresh inside it). Documented audiences: the agent-user token is issued for the Computer-Use MCP server
   * (`mcp_W365ComputerUse`), and the screen-share viewer needs `Computer.See`/`Computer.Control` on the Windows 365 Agents
   * resource `90ecec28-f5a6-42b3-9bde-dae1ca98f8b5`. The audience the partner session API itself expects is not published.
   * (unvalidated)
   */
  getToken: () => Promise<string>;
  sessionKind?: W365SessionKind;
  /** Extra static headers sent with Checkout and Checkin (for example partner identification). */
  headers?: Record<string, string>;
  /** Default `2.0`. */
  sessionApiVersion?: string;
  /** Default `1.0`. */
  mcpApiVersion?: string;
  /** Replaces what Checkout returned (tests, proxies). `computerId` defaults to the last path segment of `computerUrl`. */
  endpointOverrides?: { computerUrl?: string; computerId?: string; screenshareUrl?: string };
  /**
   * The `computerUrl` returned by Checkout receives bearer tokens, so its host must share the registrable domain of
   * `sessionApiBase` or match one of these patterns (`*.example.com`). Loopback hosts are always accepted for tests.
   */
  allowedComputerHosts?: string[];
  /** Advisory screen size until `get_screen_size` answers. Default 1280x800. */
  viewport?: { width: number; height: number };
  /** Mints a short-lived token for the screen-share viewer; when set, `status().embed.token` carries it. Never persist it. */
  getEmbedToken?: () => Promise<string>;
  /** Client-side deadline for Checkout (the service may take 30 s to assign a device). Default 45 s. */
  checkoutTimeoutMs?: number;
  /** Client-side deadline for one MCP request (the service allows about 30 s). Default 60 s. */
  requestTimeoutMs?: number;
  /** Idle sessions are evicted after 30 minutes; a `get_screen_size` heartbeat is sent after this much silence. Default 15 min, at most 20 min. */
  heartbeatMs?: number;
  /** Pause after mutating pixel actions so the UI can settle. Default 400 ms. */
  settleMs?: number;
  /** Pixels that one scroll notch moves (used to convert pixel scrolls). Default 100. */
  pixelsPerNotch?: number;
  /** `paste` (default, reliable over remote sessions) or `keys` (characters one by one, leaves the clipboard alone). */
  typeMode?: 'paste' | 'keys';
  /** Largest file read or written through the shell tools. Default 2 MiB. */
  maxFileBytes?: number;
  /** After checkout the device may not be ready (HTTP 503): keep retrying this long. Default 30 s. */
  deviceReadyTimeoutMs?: number;
  deviceReadyPollMs?: number;
  /**
   * Right after a session starts the Edge tools fail while the browser automation comes up (live: for about three minutes, as "Invalid
   * JSON response from remote MCP server", an empty answer after 30 s, or a 500): the first Edge call is retried for this long.
   * Default 4 minutes.
   */
  edgeWarmupMs?: number;
  /** Pause between those retries. Default 3 s. */
  edgeWarmupPollMs?: number;
  /** Backoff for transient errors. Defaults: 3 attempts, 500 ms base, 5 s cap. */
  retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  /** Live view polling: default 1 fps, capped at 2 fps. */
  frames?: { defaultFps?: number; maxFps?: number };
  /** Upper bound on open screens (all share one desktop). Default 10. */
  maxScreens?: number;
  /** How many times in a row a lost session is replaced without a successful call in between. Default 2. */
  maxReacquires?: number;
  logger?: BackendLogger;
  /** Replaces the session API client (tests). */
  sessionApiFactory?: (config: SessionApiConfig) => W365SessionApi;
  /** Replaces the MCP client (tests). */
  mcpClientFactory?: (config: McpPostConfig) => McpPostClient;
}

// ---------------------------------------------------------------------------------------------------------------------
// Session API
// ---------------------------------------------------------------------------------------------------------------------

export interface SessionApiConfig {
  base: string;
  poolId: string;
  apiVersion: string;
  getToken: () => Promise<string>;
  sessionKind: W365SessionKind | undefined;
  headers: Record<string, string>;
  timeoutMs: number;
  logger: BackendLogger;
}

export interface CheckoutResult {
  /** The session identifier (a UUID); the Checkin header must repeat it. */
  sessionId: string;
  /** Base URL for MCP calls (`{computerUrl}/mcp`); contains `/computers/{computerId}`. */
  computerUrl: string;
  /** Base URL for screen-share actions. */
  screenshareUrl: string | undefined;
  /** Provisioning result, for example `Succeeded`. */
  status: string | undefined;
}

export interface W365SessionApi {
  /** `POST /api/pools/{poolId}/sessions`. `idempotencyKey` (UUID v4) makes retries return the same session. */
  checkout(input: { idempotencyKey: string }): Promise<CheckoutResult>;
  /** `DELETE /api/sessions/{sessionId}`; fire-and-forget on the service side (204). */
  checkin(input: { sessionId: string }): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------
// MCP over POST
// ---------------------------------------------------------------------------------------------------------------------

export interface McpPostConfig {
  /** `{computerUrl}/mcp?api-version=...` */
  url: string;
  computerId: string;
  getToken: () => Promise<string>;
  timeoutMs: number;
  /** HTTP 503 means "device not ready": retried for this long. */
  deviceReadyTimeoutMs: number;
  deviceReadyPollMs: number;
  logger: BackendLogger;
}

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

export interface ToolResult {
  isError: boolean;
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
}

export interface McpToolInfo {
  name: string;
  /** Property names declared by the tool's input schema, when it has one. */
  properties?: string[];
  required?: string[];
}

export interface McpPostClient {
  /** `initialize`, then the `notifications/initialized` notification. Required once per session. */
  initialize(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<ToolResult>;
  /** Ends the MCP connection. Only clients that hold one (the gateway route) implement it; it never throws. */
  close?(): Promise<void>;
}
