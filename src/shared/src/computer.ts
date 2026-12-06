/**
 * The Computer contract: one interface that every back-end implements
 * (in-process Chromium, Linux desktop over HTTP, ACA Sandbox, ACA session,
 * Playwright Workspaces MCP, Windows 365 for Agents MCP, mock).
 *
 * Perception modes
 *  - pixel:    screenshot + coordinate actions (the CUA loop, Foundry `computer` tool)
 *  - semantic: accessibility snapshot + element refs (cheap, reliable; preferred for reading/research)
 * Backends advertise what they support via `capabilities`.
 *
 * Coordinates are always in the pixel space of the frame returned by `screenshot()` for that screen.
 */
import type { Secret } from './secret';

export type BackendKind =
  | 'local-chromium'
  | 'local-linux-desktop'
  | 'aca-sandbox'
  | 'aca-session'
  | 'foundry-browser'
  | 'w365-agents'
  | 'mock';

export interface ComputerCapabilities {
  pixel: boolean;
  semantic: boolean;
  shell: boolean;
  files: boolean;
  /** Can run non-browser desktop applications (Linux desktop, Windows Cloud PC). */
  desktopApps: boolean;
  /** Independent screens (one per bot) on the same computer. */
  multiScreen: boolean;
  /** How live frames reach the Hub: pushed (CDP screencast), polled, or embedded vendor viewer. */
  frameStreaming: 'push' | 'poll' | 'embed' | 'none';
  /** How a human takes over: Hub forwards input events, or an embedded vendor viewer does. */
  takeover: 'forward-input' | 'embed' | 'none';
  /** `persistent`: state survives restarts. `suspendable`: suspend/resume with state. `ephemeral`: reset on release. */
  state: 'persistent' | 'suspendable' | 'ephemeral';
  /** Server-side secret injection (the backend resolves named secrets itself; Hub never sees the value). */
  serverSideSecrets: boolean;
}

export type ComputerState = 'stopped' | 'starting' | 'running' | 'suspended' | 'error';

export interface ComputerStatus {
  state: ComputerState;
  backend: BackendKind;
  startedAt?: string;
  detail?: string;
  screens: number;
  /** Disk usage 0..100 when known. */
  diskUsedPct?: number;
  /** Embed info for backends whose viewer is vendor-provided. */
  embed?: {
    kind: 'iframe' | 'w365-screenshare';
    url: string;
    token?: string;
    /** W365 ScreenShare viewer inputs (the vendor viewer is built from these, not from `url`). */
    computerUrl?: string;
    computerId?: string;
  };
}

export type ScreenController = 'agent' | 'human' | 'idle';

/**
 * `browser`: a browser tab/window (parallel, DOM-aware: semantic mode, describeAt, secure fill).
 * `desktop`: the whole desktop of a Linux/Windows computer for non-browser apps (single seat: exclusive,
 * pixel mode only). Backends without a desktop only offer `browser`.
 */
export type ScreenKind = 'browser' | 'desktop';

export interface ScreenInfo {
  id: string;
  botId?: string;
  label: string;
  /** Defaults to `browser` when omitted. */
  kind?: ScreenKind;
  /** Per-screen vendor viewer (e.g. a Playwright Workspaces live view); overrides `ComputerStatus.embed` for this screen. */
  embedUrl?: string;
  width: number;
  height: number;
  url?: string;
  title?: string;
  controller: ScreenController;
}

export interface OpenScreenOptions {
  botId?: string;
  label?: string;
  kind?: ScreenKind;
  url?: string;
  width?: number;
  height?: number;
}

export interface Frame {
  screenId: string;
  mime: 'image/jpeg' | 'image/png';
  data: Uint8Array;
  width: number;
  height: number;
  /** Epoch milliseconds when captured. */
  ts: number;
  seq: number;
}

export interface ScreenshotOptions {
  format?: 'png' | 'jpeg';
  /** 1..100, jpeg only. */
  quality?: number;
}

// ---------------------------------------------------------------------------
// Pixel actions (superset of the Foundry GA `computer` tool actions)
// ---------------------------------------------------------------------------
export type MouseButton = 'left' | 'right' | 'middle' | 'back' | 'forward';

export type ComputerAction =
  | { type: 'screenshot' }
  | { type: 'click'; x: number; y: number; button?: MouseButton; keys?: string[] }
  | { type: 'double_click'; x: number; y: number; button?: MouseButton; keys?: string[] }
  | { type: 'move'; x: number; y: number }
  | { type: 'drag'; path: { x: number; y: number }[] }
  | { type: 'scroll'; x: number; y: number; scrollX: number; scrollY: number }
  | { type: 'type'; text: string }
  | { type: 'keypress'; keys: string[] }
  | { type: 'wait'; ms?: number };

export interface ActResult {
  ok: boolean;
  /** Index of the first failed action when `ok` is false. */
  failedIndex?: number;
  error?: string;
  url?: string;
  title?: string;
}

/** What is under a coordinate; feeds Auto Review ("is this click consequential?"). DOM-backed backends only. */
export interface TargetDescription {
  origin: string;
  url: string;
  tag?: string;
  role?: string;
  name?: string;
  text?: string;
  type?: string;
  href?: string;
  formAction?: string;
  formMethod?: string;
  isSubmit?: boolean;
  isPassword?: boolean;
  isFileInput?: boolean;
}

// ---------------------------------------------------------------------------
// Semantic mode (accessibility snapshot + refs)
// ---------------------------------------------------------------------------
export interface SemanticSnapshot {
  url: string;
  title: string;
  /** YAML-like accessibility tree; interactive nodes carry `[ref=eN]`. */
  text: string;
  truncated: boolean;
}

export type SemanticAction =
  | { type: 'navigate'; url: string }
  | { type: 'back' }
  | { type: 'click'; ref: string; doubleClick?: boolean; button?: MouseButton }
  | { type: 'type'; ref: string; text: string; submit?: boolean }
  | { type: 'press_key'; key: string }
  | { type: 'select'; ref: string; values: string[] }
  | { type: 'hover'; ref: string }
  | { type: 'wait_for'; text?: string; textGone?: string; ms?: number }
  | { type: 'tabs'; action: 'list' | 'new' | 'select' | 'close'; index?: number; url?: string }
  | { type: 'upload'; ref?: string; files: { name: string; mime: string; dataBase64: string }[] };

export interface SemanticResult {
  ok: boolean;
  error?: string;
  url?: string;
  title?: string;
  /** Present for `tabs list`. */
  tabs?: { index: number; url: string; title: string; active: boolean }[];
}

export interface ExtractOptions {
  /** CSS selector to scope extraction; defaults to the main readable content. */
  selector?: string;
  maxChars?: number;
}

export interface ExtractResult {
  url: string;
  title: string;
  /** Readable page content as Markdown. */
  markdown: string;
  links: { text: string; href: string }[];
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Secrets: injected by the adapter, never returned to the model
// ---------------------------------------------------------------------------
export type SecretKind = 'username' | 'password' | 'totp' | 'text';

export interface SecretFillRequest {
  /** The value to type. Resolved by the Hub from Vault / a Secure Form; `reveal()`ed only inside the adapter. */
  value: Secret;
  kind: SecretKind;
  /** Registrable domains (eTLD+1) the secret may be entered on, e.g. `example.com`. */
  allowedDomains: string[];
  /** Fill the element behind a semantic ref; omit to fill the currently focused element. */
  ref?: string;
  clearFirst?: boolean;
  /** Press Enter after typing. */
  submit?: boolean;
  /** For backends with server-side secret stores: the named secret to use instead of `value`. */
  secretName?: string;
}

export type SecretFillFailure =
  | 'domain_mismatch'
  | 'not_password_field'
  | 'no_focused_input'
  | 'target_not_found'
  | 'unsupported';

export interface SecretFillResult {
  ok: boolean;
  reason?: SecretFillFailure;
  /** Origin of the page the value was (or would have been) entered on. */
  origin?: string;
  message?: string;
}

// ---------------------------------------------------------------------------
// Human take-over input (forwarded from the browser UI)
// ---------------------------------------------------------------------------
export type HumanInputEvent =
  | {
      type: 'mouse';
      action: 'move' | 'down' | 'up' | 'click' | 'dblclick' | 'contextmenu' | 'wheel';
      x: number;
      y: number;
      button?: MouseButton;
      deltaX?: number;
      deltaY?: number;
    }
  | {
      type: 'key';
      action: 'down' | 'up' | 'press';
      key: string;
      code?: string;
      modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[];
    }
  /** Committed text (IME, paste, mobile keyboard). */
  | { type: 'text'; text: string };

// ---------------------------------------------------------------------------
// Shell, files, state, network policy
// ---------------------------------------------------------------------------
export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface FileEntry {
  name: string;
  path: string;
  size: number;
  isDir: boolean;
  mtime: string;
}

export type NetworkPolicyMode = 'allow-all' | 'allow-except' | 'allowlist-only';

export interface NetworkPolicy {
  mode: NetworkPolicyMode;
  /** Hostnames (subdomains included). Blocked list for `allow-except`, allowed list for `allowlist-only`. */
  hosts: string[];
  /** Always block RFC1918/loopback/link-local/IMDS targets (SSRF + lateral movement protection). */
  blockPrivateRanges: boolean;
}

export const DEFAULT_NETWORK_POLICY: NetworkPolicy = {
  mode: 'allow-all',
  hosts: [],
  blockPrivateRanges: true,
};

// ---------------------------------------------------------------------------
// Events & the Computer interface
// ---------------------------------------------------------------------------
export type ComputerEvent =
  | { type: 'screen-opened'; screen: ScreenInfo }
  | { type: 'screen-closed'; screenId: string }
  | { type: 'navigated'; screenId: string; url: string; title?: string }
  | { type: 'download'; screenId: string; name: string; path: string }
  | { type: 'dialog'; screenId: string; kind: string; message: string }
  | { type: 'state'; state: ComputerState; detail?: string };

export type Unsubscribe = () => void;

export interface Computer {
  readonly id: string;
  readonly backend: BackendKind;
  readonly capabilities: ComputerCapabilities;

  // lifecycle
  start(): Promise<void>;
  /** `suspend: true` keeps state where the backend supports it. */
  stop(opts?: { suspend?: boolean }): Promise<void>;
  status(): Promise<ComputerStatus>;
  on(listener: (event: ComputerEvent) => void): Unsubscribe;

  // screens
  openScreen(opts?: OpenScreenOptions): Promise<ScreenInfo>;
  closeScreen(screenId: string): Promise<void>;
  listScreens(): Promise<ScreenInfo[]>;
  pageInfo(screenId: string): Promise<{ url: string; title: string }>;

  // pixel mode
  screenshot(screenId: string, opts?: ScreenshotOptions): Promise<Frame>;
  /** Execute actions in order, wait for the page to settle, stop at the first failure. */
  act(screenId: string, actions: ComputerAction[]): Promise<ActResult>;
  describeAt?(screenId: string, x: number, y: number): Promise<TargetDescription | null>;

  // semantic mode
  snapshot?(screenId: string, opts?: { depth?: number; maxChars?: number }): Promise<SemanticSnapshot>;
  semantic?(screenId: string, action: SemanticAction): Promise<SemanticResult>;
  extract?(screenId: string, opts?: ExtractOptions): Promise<ExtractResult>;

  // secrets
  fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult>;

  // live view + take-over
  subscribeFrames(
    screenId: string,
    onFrame: (frame: Frame) => void,
    opts?: { fps?: number; quality?: number },
  ): Unsubscribe;
  handleInput(screenId: string, event: HumanInputEvent): Promise<void>;
  setController(screenId: string, controller: ScreenController): void;

  // shell + files (desktop-class backends)
  exec?(command: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile?(path: string): Promise<Uint8Array>;
  writeFile?(path: string, data: Uint8Array): Promise<void>;
  listFiles?(path: string): Promise<FileEntry[]>;

  // durability + policy
  exportState?(): Promise<Uint8Array>;
  importState?(data: Uint8Array): Promise<void>;
  setNetworkPolicy?(policy: NetworkPolicy): Promise<void>;
}

/** Reasonable defaults used when a backend or caller omits sizing. */
export const DEFAULT_SCREEN_SIZE = { width: 1280, height: 800 } as const;
