/**
 * Types shared by the Playwright Workspaces ("foundry-browser") back-end.
 *
 * The network edge is the small `PlaywrightMcpClient` interface: the production implementation speaks MCP over
 * Streamable HTTP with the MCP SDK (`mcp-client.ts`), tests plug in a fake Playwright Workspaces server or a stub.
 */
import type { TokenCredential } from '@azure/identity';
import type { NetworkPolicy, Secret } from '@botdesk/shared';
import type { NetworkPolicyEnforcerOptions } from '../../network-policy';

/**
 * How the Hub authenticates to the remote MCP server.
 *  - `entra`: Microsoft Entra ID. The credential must hold an RBAC role that can create browser sessions in the workspace.
 *  - `token`: a workspace access token, sent RAW in the `x-api-key` header (no `Bearer` prefix). Disabled by default
 *    on workspaces; prefer Entra.
 */
export type FoundryBrowserAuth =
  | {
      kind: 'entra';
      /** Default: `DefaultAzureCredential`. */
      credential?: TokenCredential;
      /**
       * Token scope. Default `https://mcp.playwright.microsoft.com/.default` (resource `https://mcp.playwright.microsoft.com`),
       * which works with managed identities, service principals and the Azure CLI. Interactive (delegated) credentials can
       * request the documented delegated scope `https://mcp.playwright.microsoft.com/Playwright.Mcp.Tools`. (unvalidated:
       * which of the two the service accepts for non-interactive callers)
       */
      scope?: string;
    }
  | { kind: 'token'; token: Secret };

export type BackendLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Receives diagnostics. Messages and metadata never contain tokens, typed text or secret values. */
export type BackendLogger = (level: BackendLogLevel, message: string, meta?: Record<string, unknown>) => void;

export interface FoundryBrowserOptions {
  /** Computer id (stable per user). */
  id: string;
  /** The Playwright workspace id shown in the Azure portal. */
  workspaceId: string;
  /** Azure region of the WORKSPACE (not the nearest region), e.g. `eastus`, `westeurope`. */
  region: string;
  auth: FoundryBrowserAuth;
  /**
   * Playwright Workspaces secret store id (preview), sent as the `x-ms-secret-store-id` header. Secrets are applied when a
   * browser session is created, so it must be set before `openScreen`.
   */
  secretStoreId?: string;
  /** Full MCP endpoint override (tests). Must be https unless it points at loopback. */
  endpoint?: string;
  /**
   * Advisory size reported for new screens. The service has no viewport override (it is not a session-creation
   * parameter), so the real size is read from the first screenshot. Default 1280x800.
   */
  viewport?: { width: number; height: number };
  /**
   * Hub-side navigation gate. Only URLs passed to `navigate`/`tabs new` are checked: the remote browser's redirects and
   * sub-requests are NOT inspected, so use the workspace's private networking or proxy features for real egress control.
   * Default `DEFAULT_NETWORK_POLICY`.
   */
  networkPolicy?: NetworkPolicy;
  /** Extra options for the navigation gate (for example a DNS resolver override in tests). */
  networkPolicyOptions?: NetworkPolicyEnforcerOptions;
  /** What to do with JavaScript `confirm()`/`prompt()` dialogs. Default `accept` (alerts and beforeunload are always accepted). */
  dialogPolicy?: 'accept' | 'dismiss';
  /** Upper bound on open screens (browser sessions). Default 8. */
  maxScreens?: number;
  /** Client-side deadline for one tool call. Default 225 s (the service deadline is 3 min 30 s). */
  requestTimeoutMs?: number;
  /** Backoff for transient errors. Defaults: 3 attempts, 250 ms base, 4 s cap. */
  retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  /** Live view polling: default 1 fps, capped at 2 fps. */
  frames?: { defaultFps?: number; maxFps?: number };
  /**
   * Names of secrets in the secret store. Text equal to one of these is refused by `semantic({type:'type'})` so a model can
   * never trigger server-side injection itself. Names passed to `fillSecret` are added automatically.
   */
  secretNames?: string[];
  logger?: BackendLogger;
  /** Replaces the MCP client (stubs, tests). */
  clientFactory?: PlaywrightMcpClientFactory;
}

// ---------------------------------------------------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------------------------------------------------

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

/** A tool result with the SDK types stripped away. */
export interface ToolResult {
  isError: boolean;
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
}

export interface ToolCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The network edge. One instance talks to one workspace endpoint. */
export interface PlaywrightMcpClient {
  /** Opens the MCP connection (initialize handshake). Idempotent. */
  connect(): Promise<void>;
  /** Names of the tools the server offers. */
  listTools(): Promise<string[]>;
  /** Calls a tool. Resolves with the tool's own error results (`isError: true`); transport failures reject. */
  callTool(name: string, args: Record<string, unknown>, options?: ToolCallOptions): Promise<ToolResult>;
  close(): Promise<void>;
}

export interface PlaywrightMcpClientConfig {
  endpoint: URL;
  /** Static headers (for example `x-api-key`, `x-ms-secret-store-id`). */
  headers: Record<string, string>;
  /** Called for every HTTP request; returns a full `Authorization` header value or undefined. */
  authorization?: () => Promise<string | undefined>;
  requestTimeoutMs: number;
  logger: BackendLogger;
}

export type PlaywrightMcpClientFactory = (config: PlaywrightMcpClientConfig) => PlaywrightMcpClient;
