import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { LIMITS, type BackendKind } from '@botdesk/shared';

export const BACKENDS = [
  'local-chromium',
  'local-linux-desktop',
  'aca-sandbox',
  'aca-session',
  'foundry-browser',
  'w365-agents',
  'mock',
] as const satisfies readonly BackendKind[];

const EnvSchema = z.object({
  BOTDESK_HOME: z.string().optional(),
  AUTH_MODE: z.enum(['dev', 'entra']).default('dev'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  HOST: z.string().optional(),
  COMPUTER_BACKEND: z.enum(BACKENDS).default('local-chromium'),
  MODEL_MODE: z.enum(['foundry', 'scripted']).optional(),
  FOUNDRY_ENDPOINT: z.string().url().optional(),
  FOUNDRY_DEPLOYMENT: z.string().default('gpt-6-luna'),
  STORE: z.enum(['sqlite', 'cosmos']).default('sqlite'),
  COSMOS_ENDPOINT: z.string().url().optional(),
  COSMOS_DATABASE: z.string().default('botdesk'),
  KEYVAULT_URL: z.string().url().optional(),
  KEYVAULT_KEY_NAME: z.string().default('vault-kek'),
  STORAGE_ACCOUNT_URL: z.string().url().optional(),
  SANDBOX_GROUP: z.string().optional(),
  SANDBOX_REGION: z.string().optional(),
  SANDBOX_IMAGE: z.string().optional(),
  /** Resource id of the user-assigned managed identity the sandboxes run as. */
  SANDBOX_IDENTITY_ID: z.string().optional(),
  /**
   * Set by the Azure deployment. `DefaultAzureCredential` reads `AZURE_CLIENT_ID` (the user-assigned managed identity)
   * from the process environment by itself, so the hub never passes a credential or client id of its own.
   */
  AZURE_CLIENT_ID: z.string().optional(),
  AZURE_TENANT_ID: z.string().optional(),
  AZURE_SUBSCRIPTION_ID: z.string().optional(),
  AZURE_RESOURCE_GROUP: z.string().optional(),
  /**
   * Object (principal) id of the hub's own identity: the only caller the sandbox ingress admits. Set by the Azure
   * deployment; when absent it is read from the `oid` claim of the hub's own Azure token.
   */
  HUB_OBJECT_ID: z.string().optional(),
  SESSION_POOL_ENDPOINT: z.string().url().optional(),
  PLAYWRIGHT_WORKSPACE_ID: z.string().optional(),
  PLAYWRIGHT_REGION: z.string().optional(),
  PLAYWRIGHT_SECRET_STORE_ID: z.string().optional(),
  W365_POOL_ID: z.string().optional(),
  W365_SESSION_API: z.string().url().optional(),
  /**
   * Token scope for Windows 365 for Agents. Session API route: not published, so it has no default. `gateway` route: the audience and
   * scope of `mcp_W365ComputerUse` in `ToolingManifest.json`; when unset it is the Windows 365 for Agents MCP scope
   * (`GATEWAY_TOKEN_SCOPE` in computer-core).
   */
  W365_TOKEN_SCOPE: z.string().optional(),
  /**
   * `session-api` (default): the partner session API (`POST /api/pools/{poolId}/sessions`). `gateway`: the Computer-Use MCP server
   * on the Agent 365 Tooling Gateway, as an Entra agent user (needs `W365_BLUEPRINT_ID`, `W365_AGENT_IDENTITY_ID`, `W365_AGENT_USER`).
   */
  W365_ROUTE: z.enum(['session-api', 'gateway']).default('session-api'),
  /** Server URL on the gateway. Default: derived from `AZURE_TENANT_ID` (`https://agent365.svc.cloud.microsoft/agents/tenants/{tenant}/servers/mcp_W365ComputerUse`). */
  W365_GATEWAY_URL: z.string().url().optional(),
  /** Application (client) id of the agent identity blueprint. */
  W365_BLUEPRINT_ID: z.string().optional(),
  /** Application (client) id of the agent identity created from the blueprint. */
  W365_AGENT_IDENTITY_ID: z.string().optional(),
  /** The agent user the hub signs in as: its object id or user principal name. It must be allowed to use the Cloud PC agent pool. */
  W365_AGENT_USER: z.string().optional(),
  /**
   * Computers the hub runs at the same time on the gateway route. They all sign in as the one agent user, and it is unvalidated
   * whether two sessions of one agent user stay separate (which Cloud PC a session gets, and whether `EndSession` can reach another
   * user's), so the default is 1 and a second computer is refused. Raise it only after checking that on your tenant.
   */
  W365_GATEWAY_MAX_COMPUTERS: z.coerce.number().int().min(1).max(50).default(1),
  /**
   * How the Cloud PC drives Edge on the gateway route (`sessionProperties.browserMode` of `StartSession`). Unset: `chromium`, with
   * which the Edge tools answered about 30 s after the session started in a live test (without the property their first calls
   * failed for about three minutes). `legacy` asks for the other mode, `default` sends no property.
   */
  W365_BROWSER_MODE: z.enum(['chromium', 'legacy', 'default']).optional(),
  /** `local-linux-desktop` (WSL2): set up the distro on first start (slow), expose VNC/noVNC on loopback, run the browser headless, bridge port. */
  WSL_AUTO_SETUP: z.string().optional(),
  WSL_ENABLE_VNC: z.string().optional(),
  WSL_HEADLESS_BROWSER: z.string().optional(),
  WSL_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
  MAIL_PROVIDER: z.enum(['local', 'graph']).default('local'),
  MAIL_DOMAIN: z.string().default('mail.botdesk.local'),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:admin@botdesk.local'),
  PUBLIC_BASE_URL: z.string().url().optional(),
  WEB_DIST: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** `false`/`0` opens a visible browser window on the local-chromium backend. Default true. */
  COMPUTER_HEADLESS: z.string().optional(),
  /** Extra Chromium switches: a JSON array of strings, or `;`-separated (switches may contain spaces and commas). */
  COMPUTER_LAUNCH_ARGS: z.string().optional(),
  /** Comma-separated hosts exempt from the private-range block (`127.0.0.1,*.test,localhost`). Development and demos only. */
  COMPUTER_ALLOW_PRIVATE_HOSTS: z.string().optional(),
  /** Minutes without activity before the computer is suspended (0 disables). Default `LIMITS.computer.idleSuspendMinutes`. */
  COMPUTER_IDLE_SUSPEND_MINUTES: z.coerce.number().min(0).max(24 * 60).optional(),
  /** Keyless search provider behind `web_search`. `none` removes the tool. Always off in test mode. */
  WEB_SEARCH: z.enum(['duckduckgo', 'none']).default('duckduckgo'),
  /** `true` writes a dated work-log memory entry after each run that used tools (one extra cheap model call). */
  RUN_WORKLOG: z.string().optional(),
});

export interface HubConfig {
  home: string;
  authMode: 'dev' | 'entra';
  port: number;
  host: string;
  backend: BackendKind;
  modelMode: 'foundry' | 'scripted';
  foundryEndpoint?: string;
  foundryDeployment: string;
  store: 'sqlite' | 'cosmos';
  cosmosEndpoint?: string;
  cosmosDatabase: string;
  keyVaultUrl?: string;
  keyVaultKeyName: string;
  storageAccountUrl?: string;
  sandbox: { group?: string; region?: string; image?: string; identityId?: string };
  /** Deployment coordinates (informational; credentials always come from `DefaultAzureCredential`). */
  azure: { clientId?: string; tenantId?: string; subscriptionId?: string; resourceGroup?: string; hubObjectId?: string };
  sessionPoolEndpoint?: string;
  playwright: { workspaceId?: string; region?: string; secretStoreId?: string };
  w365: {
    route: 'session-api' | 'gateway';
    poolId?: string;
    sessionApi?: string;
    tokenScope?: string;
    gatewayUrl?: string;
    blueprintId?: string;
    agentIdentityId?: string;
    agentUser?: string;
    /** Computers the hub runs at once on the gateway route (they share one agent user). */
    gatewayMaxComputers: number;
    /** How the Cloud PC drives Edge on the gateway route; unset means the computer's default (`chromium`). */
    browserMode?: 'chromium' | 'legacy' | 'default';
  };
  /** The `local-linux-desktop` backend (a dedicated WSL2 distro). */
  wsl: { autoSetup: boolean; enableVnc: boolean; headlessBrowser: boolean; port?: number };
  mail: { provider: 'local' | 'graph'; domain: string };
  vapid: { publicKey?: string; privateKey?: string; subject: string };
  publicBaseUrl?: string;
  webDist?: string;
  logLevel: string;
  /** Settings of the in-process (`local-chromium`) computer and the idle policy shared by every backend. */
  computer: {
    headless: boolean;
    launchArgs: string[];
    /** Hosts exempt from the private-range check (also applied to the hub's own `web_fetch`). */
    allowPrivateHosts: string[];
    /** 0 disables idle suspension. */
    idleSuspendMinutes: number;
  };
  webSearch: 'duckduckgo' | 'none';
  /** Write a work-log memory entry after runs that used tools. */
  worklog: boolean;
  /** `npm test` and fixtures: skip background timers and external IO. */
  testMode: boolean;
}

const isFalse = (value: string | undefined): boolean =>
  value !== undefined && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase());
const isTrue = (value: string | undefined): boolean =>
  value !== undefined && ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());

/** `["--a=1","--b"]` (JSON) or `--a=1;--b`. */
export function parseLaunchArgs(value: string | undefined): string[] {
  const text = value?.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      throw new Error('COMPUTER_LAUNCH_ARGS must be a JSON array of strings or a ";"-separated list');
    }
    return parsed as string[];
  }
  return text
    .split(/[;\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function parseHostList(value: string | undefined): string[] {
  return (value ?? '')
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function defaultHome(): string {
  if (process.platform === 'win32') {
    return join(process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'botdesk');
  }
  return join(process.env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share'), 'botdesk');
}

/** Parse configuration from an environment-like object (defaults to `process.env`). Empty values count as unset. */
export function loadConfig(
  rawEnv: Record<string, string | undefined> = process.env,
  overrides: Partial<HubConfig> = {},
): HubConfig {
  // Deployments often pass empty strings for settings that do not apply; treat them as absent.
  const env = Object.fromEntries(Object.entries(rawEnv).filter(([, value]) => value !== undefined && value.trim() !== ''));
  const e = EnvSchema.parse(env);
  const modelMode = e.MODEL_MODE ?? (e.FOUNDRY_ENDPOINT ? 'foundry' : 'scripted');
  // Test mode without an explicit home gets a private temp directory (created lazily, removed on close).
  const home =
    overrides.home ?? e.BOTDESK_HOME ?? (overrides.testMode ? join(tmpdir(), `botdesk-test-${randomUUID()}`) : defaultHome());
  const config: HubConfig = {
    home,
    authMode: e.AUTH_MODE,
    port: e.PORT,
    // Dev auth signs everybody in as one user, so it listens on this machine only unless HOST says otherwise.
    host: e.HOST ?? (e.AUTH_MODE === 'dev' ? '127.0.0.1' : '0.0.0.0'),
    backend: e.COMPUTER_BACKEND,
    modelMode,
    foundryEndpoint: e.FOUNDRY_ENDPOINT,
    foundryDeployment: e.FOUNDRY_DEPLOYMENT,
    store: e.STORE,
    cosmosEndpoint: e.COSMOS_ENDPOINT,
    cosmosDatabase: e.COSMOS_DATABASE,
    keyVaultUrl: e.KEYVAULT_URL,
    keyVaultKeyName: e.KEYVAULT_KEY_NAME,
    storageAccountUrl: e.STORAGE_ACCOUNT_URL,
    sandbox: { group: e.SANDBOX_GROUP, region: e.SANDBOX_REGION, image: e.SANDBOX_IMAGE, identityId: e.SANDBOX_IDENTITY_ID },
    azure: {
      clientId: e.AZURE_CLIENT_ID,
      tenantId: e.AZURE_TENANT_ID,
      subscriptionId: e.AZURE_SUBSCRIPTION_ID,
      resourceGroup: e.AZURE_RESOURCE_GROUP,
      hubObjectId: e.HUB_OBJECT_ID,
    },
    sessionPoolEndpoint: e.SESSION_POOL_ENDPOINT,
    playwright: {
      workspaceId: e.PLAYWRIGHT_WORKSPACE_ID,
      region: e.PLAYWRIGHT_REGION,
      secretStoreId: e.PLAYWRIGHT_SECRET_STORE_ID,
    },
    w365: {
      route: e.W365_ROUTE,
      poolId: e.W365_POOL_ID,
      sessionApi: e.W365_SESSION_API,
      tokenScope: e.W365_TOKEN_SCOPE,
      gatewayUrl: e.W365_GATEWAY_URL,
      blueprintId: e.W365_BLUEPRINT_ID,
      agentIdentityId: e.W365_AGENT_IDENTITY_ID,
      agentUser: e.W365_AGENT_USER,
      gatewayMaxComputers: e.W365_GATEWAY_MAX_COMPUTERS,
      browserMode: e.W365_BROWSER_MODE,
    },
    wsl: {
      autoSetup: isTrue(e.WSL_AUTO_SETUP),
      enableVnc: isTrue(e.WSL_ENABLE_VNC),
      headlessBrowser: isTrue(e.WSL_HEADLESS_BROWSER),
      ...(e.WSL_PORT ? { port: e.WSL_PORT } : {}),
    },
    mail: { provider: e.MAIL_PROVIDER, domain: e.MAIL_DOMAIN },
    vapid: {
      publicKey: e.VAPID_PUBLIC_KEY,
      privateKey: e.VAPID_PRIVATE_KEY,
      subject: e.VAPID_SUBJECT,
    },
    publicBaseUrl: e.PUBLIC_BASE_URL,
    webDist: e.WEB_DIST,
    logLevel: e.LOG_LEVEL,
    computer: {
      headless: !isFalse(e.COMPUTER_HEADLESS),
      launchArgs: parseLaunchArgs(e.COMPUTER_LAUNCH_ARGS),
      allowPrivateHosts: parseHostList(e.COMPUTER_ALLOW_PRIVATE_HOSTS),
      idleSuspendMinutes: e.COMPUTER_IDLE_SUSPEND_MINUTES ?? LIMITS.computer.idleSuspendMinutes,
    },
    webSearch: e.WEB_SEARCH,
    worklog: isTrue(e.RUN_WORKLOG),
    testMode: false,
  };
  return { ...config, ...overrides };
}
