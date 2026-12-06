/**
 * The computer protocol: one HTTP/JSON protocol between the Hub (`RemoteComputer`) and the `computer-server` that
 * runs inside a Linux desktop (a dedicated WSL2 distro, an ACA Sandbox microVM, or an ACA dynamic session).
 * Hosting strategies differ only in how the server is started and reached; the protocol is identical.
 *
 * This module is shared by the server and the client and has no runtime dependency besides `zod`.
 *
 * Authentication
 *   `Authorization: Bearer <COMPUTER_TOKEN>` (or `X-Computer-Token: <COMPUTER_TOKEN>` when the platform consumes the
 *   Authorization header, as the Entra-protected sandbox ingress and the session pool do) when the server was started
 *   with `COMPUTER_TOKEN`; otherwise the server is open and the platform authenticates callers. `/health` is always
 *   open and reveals nothing but liveness. Tokens are compared in constant time and never logged.
 *
 * Errors
 *   Every non-2xx answer is `{ "error": { "code": ErrorCode, "message": string } }` with the HTTP status of the
 *   matching `BotdeskError`. Per-action failures (`act`, `semantic`, `fill-secret`) are NOT errors: they are 200
 *   answers carrying `{ ok: false, ... }`, exactly like the in-process computers.
 *
 * Secrets
 *   `POST /v1/screens/:id/fill-secret` carries the plaintext value from the Hub to the computer. The value has to
 *   reach the page, so it transits the transport (TLS for hosted computers, a loopback socket for WSL). The server
 *   wraps it in `Secret` the moment the body is parsed, never logs bodies, never returns, persists or exports it,
 *   and hands it to the browser engine, which `reveal()`s it only inside the call that types it. The client sends it
 *   only to the configured server and never follows redirects.
 */
import { z } from 'zod';
import type {
  ComputerAction,
  ComputerCapabilities,
  ComputerEvent,
  ComputerState,
  ExtractOptions,
  FileEntry,
  Frame,
  HumanInputEvent,
  NetworkPolicy,
  OpenScreenOptions,
  ScreenInfo,
  SecretKind,
  SemanticAction,
  TargetDescription,
} from '@botdesk/shared';

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------------------------------------------

export const ROUTES = {
  health: { method: 'GET', path: '/health' },
  status: { method: 'GET', path: '/v1/status' },
  start: { method: 'POST', path: '/v1/start' },
  stop: { method: 'POST', path: '/v1/stop' },
  openScreen: { method: 'POST', path: '/v1/screens' },
  listScreens: { method: 'GET', path: '/v1/screens' },
  getScreen: { method: 'GET', path: '/v1/screens/:id' },
  closeScreen: { method: 'DELETE', path: '/v1/screens/:id' },
  screenshot: { method: 'GET', path: '/v1/screens/:id/screenshot' },
  act: { method: 'POST', path: '/v1/screens/:id/act' },
  page: { method: 'GET', path: '/v1/screens/:id/page' },
  describe: { method: 'GET', path: '/v1/screens/:id/describe' },
  snapshot: { method: 'GET', path: '/v1/screens/:id/snapshot' },
  semantic: { method: 'POST', path: '/v1/screens/:id/semantic' },
  extract: { method: 'POST', path: '/v1/screens/:id/extract' },
  fillSecret: { method: 'POST', path: '/v1/screens/:id/fill-secret' },
  input: { method: 'POST', path: '/v1/screens/:id/input' },
  controller: { method: 'POST', path: '/v1/screens/:id/controller' },
  frames: { method: 'GET', path: '/v1/screens/:id/frames' },
  events: { method: 'GET', path: '/v1/events' },
  exec: { method: 'POST', path: '/v1/exec' },
  readFile: { method: 'GET', path: '/v1/files' },
  writeFile: { method: 'PUT', path: '/v1/files' },
  listFiles: { method: 'GET', path: '/v1/files/list' },
  exportState: { method: 'POST', path: '/v1/state/export' },
  importState: { method: 'POST', path: '/v1/state/import' },
  networkPolicy: { method: 'PUT', path: '/v1/network-policy' },
} as const;

export type RouteName = keyof typeof ROUTES;

/** `/v1/screens/<id>` plus an optional suffix such as `/act`. */
export function screenPath(screenId: string, suffix = ''): string {
  return `/v1/screens/${encodeURIComponent(screenId)}${suffix}`;
}

export const HEADERS = {
  authorization: 'authorization',
  computerToken: 'x-computer-token',
  /** Screenshot answers: pixel size of the returned image (= the coordinate space of the screen). */
  width: 'x-width',
  height: 'x-height',
  seq: 'x-seq',
  /** Epoch milliseconds when the frame was captured. */
  timestamp: 'x-timestamp',
} as const;

/** Largest accepted JSON request body (semantic uploads are base64 inside JSON). */
export const MAX_JSON_BODY_BYTES = 64 * 1024 * 1024;
/** Largest raw file body for `PUT /v1/files` (matches `WorkspaceFs`). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Largest state bundle accepted by `POST /v1/state/import`. */
export const MAX_STATE_BUNDLE_BYTES = 1024 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------------------------------------------

export interface ErrorBody {
  error: { code: string; message: string };
}

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

export function isErrorBody(value: unknown): value is ErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const error = (value as { error?: unknown }).error;
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------------------------------------------
// request schemas
// ---------------------------------------------------------------------------------------------------------------

const mouseButtonSchema = z.enum(['left', 'right', 'middle', 'back', 'forward']);

export const openScreenBodySchema = z.object({
  botId: z.string().min(1).max(200).optional(),
  label: z.string().max(200).optional(),
  kind: z.enum(['browser', 'desktop']).optional(),
  url: z.string().max(8192).optional(),
  width: z.number().int().min(200).max(7680).optional(),
  height: z.number().int().min(200).max(4320).optional(),
}) satisfies z.ZodType<OpenScreenOptions>;

/**
 * Actions are validated structurally only. Their fields are checked by the engine, which answers a bad action
 * with `{ ok: false, failedIndex, error }` so the model gets feedback, exactly like the in-process computers.
 */
export const MAX_ACTIONS_PER_BATCH = 200;
export const actBodySchema = z.object({
  actions: z.array(z.looseObject({ type: z.string() })).max(MAX_ACTIONS_PER_BATCH),
});
export interface ActBody {
  actions: ComputerAction[];
}

export const semanticBodySchema = z.object({
  action: z.looseObject({ type: z.string() }),
});
export interface SemanticBody {
  action: SemanticAction;
}

export const extractBodySchema = z.object({
  selector: z.string().max(2000).optional(),
  maxChars: z.number().int().min(100).max(2_000_000).optional(),
}) satisfies z.ZodType<ExtractOptions>;

/** Wire form of `SecretFillRequest`: the client reveals the `Secret` into `value`; the server wraps it again. */
export const MAX_SECRET_CHARS = 8192;
export const fillSecretBodySchema = z.object({
  value: z.string().min(1).max(MAX_SECRET_CHARS),
  kind: z.enum(['username', 'password', 'totp', 'text']),
  allowedDomains: z.array(z.string().min(1).max(255)).max(50),
  ref: z.string().max(100).optional(),
  clearFirst: z.boolean().optional(),
  submit: z.boolean().optional(),
  secretName: z.string().max(200).optional(),
});
export interface FillSecretBody {
  value: string;
  kind: SecretKind;
  allowedDomains: string[];
  ref?: string;
  clearFirst?: boolean;
  submit?: boolean;
  secretName?: string;
}

export const humanInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mouse'),
    action: z.enum(['move', 'down', 'up', 'click', 'dblclick', 'contextmenu', 'wheel']),
    x: z.number(),
    y: z.number(),
    button: mouseButtonSchema.optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
  }),
  z.object({
    type: z.literal('key'),
    action: z.enum(['down', 'up', 'press']),
    key: z.string().min(1).max(40),
    code: z.string().max(40).optional(),
    modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional(),
  }),
  z.object({ type: z.literal('text'), text: z.string().max(10_000) }),
]) satisfies z.ZodType<HumanInputEvent>;

export const controllerBodySchema = z.object({ controller: z.enum(['agent', 'human', 'idle']) });

export const MAX_EXEC_COMMAND_CHARS = 100_000;
export const execBodySchema = z.object({
  command: z.string().min(1).max(MAX_EXEC_COMMAND_CHARS),
  cwd: z.string().max(4096).optional(),
  timeoutMs: z.number().int().min(1).max(60 * 60 * 1000).optional(),
  env: z.record(z.string().min(1).max(128), z.string().max(32_768)).optional(),
});
export type ExecBody = z.infer<typeof execBodySchema>;

export const networkPolicySchema = z.object({
  mode: z.enum(['allow-all', 'allow-except', 'allowlist-only']),
  hosts: z.array(z.string().min(1).max(255)).max(2000),
  blockPrivateRanges: z.boolean(),
}) satisfies z.ZodType<NetworkPolicy>;

// -- query strings (always strings on the wire) --
export const screenshotQuerySchema = z.object({
  format: z.enum(['png', 'jpeg']).optional(),
  quality: z.coerce.number().int().min(1).max(100).optional(),
});
export const snapshotQuerySchema = z.object({
  depth: z.coerce.number().int().min(1).max(100).optional(),
  maxChars: z.coerce.number().int().min(100).max(2_000_000).optional(),
});
export const describeQuerySchema = z.object({ x: z.coerce.number(), y: z.coerce.number() });
export const framesQuerySchema = z.object({
  fps: z.coerce.number().int().min(1).max(30).optional(),
  quality: z.coerce.number().int().min(1).max(100).optional(),
});
export const pathQuerySchema = z.object({ path: z.string().max(4096).default('.') });
export const requiredPathQuerySchema = z.object({ path: z.string().min(1).max(4096) });
export const importStateQuerySchema = z.object({ mode: z.enum(['replace', 'merge']).default('replace') });
export const eventsQuerySchema = z.object({
  since: z.coerce.number().int().min(0).optional(),
  waitMs: z.coerce.number().int().min(0).max(25_000).optional(),
});

// ---------------------------------------------------------------------------------------------------------------
// responses
// ---------------------------------------------------------------------------------------------------------------

/** `GET /health`: liveness only. Open (no token). */
export interface HealthBody {
  status: 'ok';
  protocol: number;
}

export interface DesktopStatus {
  /** The X display can be driven (a driver is configured and answers). */
  available: boolean;
  driver: string;
  display?: string;
  width?: number;
  height?: number;
  /** The single `desktop` screen is currently open. */
  open: boolean;
}

/** `GET /v1/status` */
export interface ServerStatus {
  protocol: number;
  /** Server package version. */
  version: string;
  state: ComputerState;
  startedAt?: string;
  detail?: string;
  screens: number;
  diskUsedPct?: number;
  uptimeMs: number;
  capabilities: ComputerCapabilities;
  browser: { running: boolean; headless: boolean };
  desktop: DesktopStatus;
}

export const serverStatusSchema = z.looseObject({
  protocol: z.number(),
  version: z.string(),
  state: z.enum(['stopped', 'starting', 'running', 'suspended', 'error']),
  startedAt: z.string().optional(),
  detail: z.string().optional(),
  screens: z.number(),
  diskUsedPct: z.number().optional(),
  uptimeMs: z.number(),
  capabilities: z.looseObject({
    pixel: z.boolean(),
    semantic: z.boolean(),
    shell: z.boolean(),
    files: z.boolean(),
    desktopApps: z.boolean(),
    multiScreen: z.boolean(),
    frameStreaming: z.enum(['push', 'poll', 'embed', 'none']),
    takeover: z.enum(['forward-input', 'embed', 'none']),
    state: z.enum(['persistent', 'suspendable', 'ephemeral']),
    serverSideSecrets: z.boolean(),
  }),
});

export interface ScreensBody {
  screens: ScreenInfo[];
}
export interface PageBody {
  url: string;
  title: string;
}
export interface DescribeBody {
  target: TargetDescription | null;
}
export interface FilesBody {
  entries: FileEntry[];
}
export interface WriteFileBody {
  ok: true;
  size: number;
}
export interface OkBody {
  ok: true;
}
export interface NetworkPolicyBody {
  networkPolicy: NetworkPolicy;
}
export interface ImportStateBody {
  ok: true;
  files: number;
  bytes: number;
  browserState: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// events (GET /v1/events)
// ---------------------------------------------------------------------------------------------------------------

/**
 * `GET /v1/events` with `Accept: text/event-stream` streams `hello` then one `computer` event per `ComputerEvent`
 * (SSE `id` = the event sequence number; send `Last-Event-ID` to resume). Without that header it is a long-poll:
 * `?since=<seq>&waitMs=<ms>` answers `{ events, next }`. The server keeps the most recent events in a ring buffer.
 */
export interface EventEnvelope {
  seq: number;
  event: ComputerEvent;
}
export interface EventsPollBody {
  events: EventEnvelope[];
  /** Pass as `since` on the next poll. */
  next: number;
}

// ---------------------------------------------------------------------------------------------------------------
// frames (GET /v1/screens/:id/frames, Server-Sent Events)
// ---------------------------------------------------------------------------------------------------------------

/**
 * SSE events: `meta` (once, `FrameMetaEvent`), `frame` (`FrameEventData`, JPEG as base64), `ended` (the screen closed),
 * `error` (`ErrorBody`). Comment lines (`: keep-alive`) keep proxies from closing idle streams. When a stream cannot
 * be used (a proxy buffers it, or the connection keeps dropping) clients poll `GET .../screenshot?format=jpeg`.
 */
export interface FrameMetaEvent {
  screenId: string;
  width: number;
  height: number;
  fps: number;
}

export interface FrameEventData {
  seq: number;
  ts: number;
  width: number;
  height: number;
  mime: Frame['mime'];
  /** Image bytes, base64. */
  data: string;
}

export function encodeFrameEvent(frame: Frame): FrameEventData {
  return {
    seq: frame.seq,
    ts: frame.ts,
    width: frame.width,
    height: frame.height,
    mime: frame.mime,
    data: Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString('base64'),
  };
}

export function decodeFrameEvent(screenId: string, data: FrameEventData): Frame {
  return {
    screenId,
    mime: data.mime,
    data: new Uint8Array(Buffer.from(data.data, 'base64')),
    width: data.width,
    height: data.height,
    ts: data.ts,
    seq: data.seq,
  };
}

/** One SSE message (`event`, optional `id`, JSON `data`), terminated by a blank line. */
export function formatSse(event: string, data: unknown, id?: number | string): string {
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  // JSON never contains a raw newline, so one `data:` line is enough.
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// state bundle (POST /v1/state/export, POST /v1/state/import)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Format `botdesk-computer-state` version 1: a gzip-compressed POSIX tar archive with
 *   manifest.json                  StateManifest (first entry)
 *   browser/storage-state.json     Playwright `storageState` (cookies + localStorage), when a browser is available
 *   workspace/<relative path>      every regular file of the workspace (directories are implied)
 * Symbolic links, devices and sockets are never exported, and import refuses any entry whose path escapes
 * `workspace/`. Secrets the Hub injected are typed into pages and never stored, so they are not in the bundle.
 * A reader must reject a `format` it does not know or a `version` newer than it understands.
 */
export const STATE_BUNDLE_FORMAT = 'botdesk-computer-state';
export const STATE_BUNDLE_VERSION = 1;
export const STATE_BUNDLE_ENTRIES = {
  manifest: 'manifest.json',
  browserState: 'browser/storage-state.json',
  workspacePrefix: 'workspace/',
} as const;

export interface StateManifest {
  format: typeof STATE_BUNDLE_FORMAT;
  version: number;
  createdAt: string;
  protocol: number;
  workspace: { files: number; bytes: number };
  browser: { storageState: boolean };
}

export const stateManifestSchema = z.object({
  format: z.literal(STATE_BUNDLE_FORMAT),
  version: z.number().int().min(1),
  createdAt: z.string(),
  protocol: z.number().int(),
  workspace: z.object({ files: z.number().int().min(0), bytes: z.number().int().min(0) }),
  browser: z.object({ storageState: z.boolean() }),
});
