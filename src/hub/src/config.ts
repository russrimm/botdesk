import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { LIMITS, PHONE_COUNTRIES, Secret, type BackendKind, type PhoneRates } from '@botdesk/shared';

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
  FAST_CHAT_ENABLED: z.string().optional(),
  FAST_CHAT_DEPLOYMENT: z.string().min(1).default('gpt-5.4-mini'),
  LIVE_CHAT_ENABLED: z.string().optional(),
  LIVE_CHAT_ENDPOINT: z.string().url().optional(),
  LIVE_CHAT_DEPLOYMENT: z.string().min(1).default('gpt-live-1.1'),
  LIVE_CHAT_VOICE: z.literal('marin').default('marin'),
  SPEECH_REGION: z.string().regex(/^[a-z0-9]+$/).optional(),
  SPEECH_RESOURCE_ID: z.string().regex(/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.CognitiveServices\/accounts\/[^/]+$/i).optional(),
  SPEECH_VOICE: z.string().regex(/^[a-zA-Z0-9:-]+$/).default('en-US-Tiana:DragonHDFlashLatestNeural'),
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
  /** Master switch for outbound phone calls. Off by default; also needs a carrier and a realtime voice model (docs/VOICE-CALLS.md). */
  VOICE_CALLS_ENABLED: z.string().optional(),
  VOICE_CARRIER: z.enum(['twilio']).default('twilio'),
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-fA-F]{32}$/, 'must be a Twilio account SID (AC followed by 32 hex digits)').optional(),
  /** Secret. In Azure it comes from a Key Vault secret reference; locally from `.env`. Never logged. */
  TWILIO_AUTH_TOKEN: z.string().min(8).optional(),
  /** The Twilio number calls are placed from (E.164). */
  TWILIO_FROM_NUMBER: z.string().regex(/^\+[1-9]\d{7,14}$/, 'must be E.164, for example +15555550100').optional(),
  /** Twilio REST base URL. Only tests and the dev demo change it, and only to a loopback address. */
  TWILIO_API_BASE: z.string().url().default('https://api.twilio.com'),
  /** Realtime voice model endpoint: a Foundry/Azure OpenAI resource. Defaults to `FOUNDRY_ENDPOINT`. */
  VOICE_REALTIME_ENDPOINT: z.string().url().optional(),
  /** The realtime deployment name (a GPT realtime model today, MAI Realtime 1 once the preview is registered). */
  VOICE_REALTIME_DEPLOYMENT: z.string().optional(),
  VOICE_REALTIME_TOKEN_SCOPE: z.string().default('https://cognitiveservices.azure.com/.default'),
  VOICE_REALTIME_VOICE: z.string().min(1).default('alloy'),
  /** `g711_ulaw` passes Twilio's audio straight through; `pcm16` is 24 kHz PCM, resampled in the hub. */
  VOICE_REALTIME_AUDIO: z.enum(['g711_ulaw', 'pcm16']).default('g711_ulaw'),
  /** Name of a transcription deployment (Azure needs one to transcribe the other party). Without it only the assistant's side is transcribed. */
  VOICE_TRANSCRIPTION_DEPLOYMENT: z.string().optional(),
  /** Calling codes the hub allows, comma-separated. Default `1` (United States and Canada). */
  VOICE_ALLOWED_COUNTRIES: z.string().default('1'),
  VOICE_MAX_CALL_MINUTES: z.coerce.number().int().min(1).max(LIMITS.phone.hardMaxMinutes).default(LIMITS.phone.hardMaxMinutes),
  VOICE_MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).max(10).default(LIMITS.phone.maxConcurrentPerHub),
  VOICE_MAX_CALLS_PER_DAY: z.coerce.number().int().min(1).max(100).default(LIMITS.phone.maxCallsPerDay),
  VOICE_DAILY_SPEND_CAP_USD: z.coerce.number().min(0.5).max(1000).default(LIMITS.phone.dailySpendCapUsd),
  VOICE_MAX_HOLD_SECONDS: z.coerce.number().int().min(30).max(1800).default(LIMITS.phone.maxHoldSeconds),
  VOICE_RATE_CARRIER_PER_MINUTE: z.coerce.number().min(0).max(10).default(LIMITS.phone.rates.carrierPerMinute),
  VOICE_RATE_MODEL_PER_MINUTE: z.coerce.number().min(0).max(10).default(LIMITS.phone.rates.modelPerMinute),
  VOICE_RATE_AMD_PER_CALL: z.coerce.number().min(0).max(10).default(LIMITS.phone.rates.answeringMachinePerCall),
});

/** Outbound phone calls (docs/VOICE-CALLS.md). */
export interface VoiceConfig {
  enabled: boolean;
  carrier: 'twilio';
  twilio: { accountSid?: string; authToken?: Secret; fromNumber?: string; apiBase: string };
  realtime: {
    endpoint?: string;
    deployment?: string;
    tokenScope: string;
    voice: string;
    audio: 'g711_ulaw' | 'pcm16';
    transcriptionDeployment?: string;
  };
  /** Calling codes without "+". A user's own list is a subset. */
  allowedCountries: string[];
  /** Hub ceilings: a user's settings can lower these, never raise them. */
  limits: {
    maxMinutesPerCall: number;
    maxConcurrentPerHub: number;
    maxCallsPerDay: number;
    dailySpendCapUsd: number;
    maxHoldSeconds: number;
  };
  rates: PhoneRates;
}

export interface HubConfig {
  home: string;
  authMode: 'dev' | 'entra';
  port: number;
  host: string;
  backend: BackendKind;
  modelMode: 'foundry' | 'scripted';
  foundryEndpoint?: string;
  foundryDeployment: string;
  liveChat: { enabled: boolean; endpoint?: string; deployment: string; voice: string };
  chat: {
    enabled: boolean;
    deployment: string;
    speech: { region?: string; resourceId?: string; voice: string };
  };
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
  /** Outbound phone calls: off unless `VOICE_CALLS_ENABLED` and a carrier and voice model are configured. */
  voice: VoiceConfig;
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

/** Calling codes from `VOICE_ALLOWED_COUNTRIES`; only codes the settings card knows are accepted. */
export function parseCountryCodes(value: string): string[] {
  const known = new Set(PHONE_COUNTRIES.map((c) => c.code));
  const codes = value
    .split(/[,\s]+/)
    .map((part) => part.trim().replace(/^\+/, ''))
    .filter(Boolean);
  const unknown = codes.filter((code) => !known.has(code));
  if (unknown.length > 0) {
    throw new Error(`VOICE_ALLOWED_COUNTRIES: unsupported calling code(s) ${unknown.join(', ')}; use ${[...known].join(', ')}`);
  }
  return [...new Set(codes)];
}

/** The carrier API carries the account's credentials: anything but HTTPS is allowed only to this machine (tests and the demo). */
function checkApiBase(base: string): string {
  const url = new URL(base);
  const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) throw new Error('TWILIO_API_BASE must use https (http is allowed for localhost only)');
  return base.replace(/\/+$/, '');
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
  if (isTrue(e.LIVE_CHAT_ENABLED) && (!e.LIVE_CHAT_ENDPOINT || !e.FOUNDRY_ENDPOINT || !isTrue(e.FAST_CHAT_ENABLED))) {
    throw new Error('LIVE_CHAT requires LIVE_CHAT_ENDPOINT, FOUNDRY_ENDPOINT, and FAST_CHAT_ENABLED.');
  }
  if (e.LIVE_CHAT_ENDPOINT) {
    const url = new URL(e.LIVE_CHAT_ENDPOINT);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.openai.azure.com') || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('LIVE_CHAT_ENDPOINT must be an HTTPS Azure OpenAI resource root.');
    }
  }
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
    liveChat: { enabled: isTrue(e.LIVE_CHAT_ENABLED), endpoint: e.LIVE_CHAT_ENDPOINT, deployment: e.LIVE_CHAT_DEPLOYMENT, voice: e.LIVE_CHAT_VOICE },
    chat: {
      enabled: isTrue(e.FAST_CHAT_ENABLED),
      deployment: e.FAST_CHAT_DEPLOYMENT,
      speech: {
        ...(e.SPEECH_REGION ? { region: e.SPEECH_REGION } : {}),
        ...(e.SPEECH_RESOURCE_ID ? { resourceId: e.SPEECH_RESOURCE_ID } : {}),
        voice: e.SPEECH_VOICE,
      },
    },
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
    voice: {
      enabled: isTrue(e.VOICE_CALLS_ENABLED),
      carrier: e.VOICE_CARRIER,
      twilio: {
        ...(e.TWILIO_ACCOUNT_SID ? { accountSid: e.TWILIO_ACCOUNT_SID } : {}),
        ...(e.TWILIO_AUTH_TOKEN ? { authToken: new Secret(e.TWILIO_AUTH_TOKEN) } : {}),
        ...(e.TWILIO_FROM_NUMBER ? { fromNumber: e.TWILIO_FROM_NUMBER } : {}),
        apiBase: checkApiBase(e.TWILIO_API_BASE),
      },
      realtime: {
        ...((e.VOICE_REALTIME_ENDPOINT ?? e.FOUNDRY_ENDPOINT) ? { endpoint: e.VOICE_REALTIME_ENDPOINT ?? e.FOUNDRY_ENDPOINT } : {}),
        ...(e.VOICE_REALTIME_DEPLOYMENT ? { deployment: e.VOICE_REALTIME_DEPLOYMENT } : {}),
        tokenScope: e.VOICE_REALTIME_TOKEN_SCOPE,
        voice: e.VOICE_REALTIME_VOICE,
        audio: e.VOICE_REALTIME_AUDIO,
        ...(e.VOICE_TRANSCRIPTION_DEPLOYMENT ? { transcriptionDeployment: e.VOICE_TRANSCRIPTION_DEPLOYMENT } : {}),
      },
      allowedCountries: parseCountryCodes(e.VOICE_ALLOWED_COUNTRIES),
      limits: {
        maxMinutesPerCall: e.VOICE_MAX_CALL_MINUTES,
        maxConcurrentPerHub: e.VOICE_MAX_CONCURRENT_CALLS,
        maxCallsPerDay: e.VOICE_MAX_CALLS_PER_DAY,
        dailySpendCapUsd: e.VOICE_DAILY_SPEND_CAP_USD,
        maxHoldSeconds: e.VOICE_MAX_HOLD_SECONDS,
      },
      rates: {
        carrierPerMinute: e.VOICE_RATE_CARRIER_PER_MINUTE,
        modelPerMinute: e.VOICE_RATE_MODEL_PER_MINUTE,
        answeringMachinePerCall: e.VOICE_RATE_AMD_PER_CALL,
      },
    },
    testMode: false,
  };
  return { ...config, ...overrides };
}
