/**
 * `LinuxDesktopComputer`: the `Computer` the computer-server exposes. It composes
 *   - `browser` screens: tabs of one headed Chromium on the X display, run by an embedded browser computer
 *     (`LocalChromiumComputer`: DOM-aware, semantic mode, describeAt, secure fill, push frames), in parallel, and
 *   - one `desktop` screen: the whole X display for non-browser apps (pixel mode only, exclusive) via a `DesktopDriver`,
 * plus the shell (`exec`), the workspace files and the state bundle.
 * The HTTP routes are thin adapters over this class, exactly like `RemoteComputer` is a thin client of the routes.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BotdeskError, DEFAULT_NETWORK_POLICY, newId } from '@botdesk/shared';
import type {
  ActResult,
  BackendKind,
  Computer,
  ComputerAction,
  ComputerCapabilities,
  ComputerEvent,
  ComputerStatus,
  ExecOptions,
  ExecResult,
  ExtractOptions,
  ExtractResult,
  FileEntry,
  Frame,
  HumanInputEvent,
  NetworkPolicy,
  OpenScreenOptions,
  ScreenController,
  ScreenInfo,
  ScreenshotOptions,
  SecretFillRequest,
  SecretFillResult,
  SemanticAction,
  SemanticResult,
  SemanticSnapshot,
  TargetDescription,
  Unsubscribe,
} from '@botdesk/shared';
import type { WorkspaceFs } from '@botdesk/computer-core/local';
import { PROTOCOL_VERSION } from '@botdesk/computer-core/remote';
import type { ImportStateBody, ServerStatus } from '@botdesk/computer-core/remote';
import { DesktopScreen } from './desktop/desktop-screen';
import type { DesktopDriver } from './desktop/driver';
import { EventHub } from './events';
import type { ExecRunner } from './exec';
import { applyStateBundle, createStateBundle } from './state/state-bundle';

export interface LinuxDesktopComputerOptions {
  id: string;
  /** Reported in status only; the Hub knows which hosting strategy it started. Default `local-linux-desktop`. */
  backend?: BackendKind;
  /** The browser engine behind `browser` screens. */
  browser: Computer;
  /** Whether the browser engine runs headless (reported in status). */
  browserHeadless: boolean;
  /** Enables the `desktop` screen. Omit on hosts without an X display. */
  desktop?: { driver: DesktopDriver; settleMs?: number };
  files: WorkspaceFs;
  exec: ExecRunner;
  /** Scratch folder for state bundles. */
  tmpDir: string;
  version: string;
  stateMode?: ComputerCapabilities['state'];
  /** Largest workspace (bytes) a state bundle may hold. Default 1 GiB. */
  maxStateBytes?: number;
}

const DEFAULT_MAX_STATE_BYTES = 1024 * 1024 * 1024;

export interface StateBundleFile {
  path: string;
  size: number;
  cleanup(): Promise<void>;
}

export class LinuxDesktopComputer implements Computer {
  readonly id: string;
  readonly backend: BackendKind;
  readonly capabilities: ComputerCapabilities;
  readonly events = new EventHub();

  /** Scratch folder for state bundles (exports and uploaded imports). */
  readonly tmpDir: string;
  private readonly browser: Computer;
  private readonly browserHeadless: boolean;
  private readonly driver: DesktopDriver | undefined;
  private readonly settleMs: number | undefined;
  private readonly files: WorkspaceFs;
  private readonly runner: ExecRunner;
  private readonly version: string;
  private readonly maxStateBytes: number;
  private readonly startedAtMs = Date.now();
  private desktop: DesktopScreen | undefined;
  private running = true;
  private networkPolicy: NetworkPolicy = DEFAULT_NETWORK_POLICY;
  private readonly offBrowser: Unsubscribe;

  constructor(options: LinuxDesktopComputerOptions) {
    this.id = options.id;
    this.backend = options.backend ?? 'local-linux-desktop';
    this.browser = options.browser;
    this.browserHeadless = options.browserHeadless;
    this.driver = options.desktop?.driver;
    this.settleMs = options.desktop?.settleMs;
    this.files = options.files;
    this.runner = options.exec;
    this.tmpDir = options.tmpDir;
    this.version = options.version;
    this.maxStateBytes = options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES;
    this.capabilities = {
      pixel: true,
      semantic: true,
      shell: true,
      files: true,
      desktopApps: this.driver !== undefined,
      multiScreen: true,
      frameStreaming: 'push',
      takeover: 'forward-input',
      state: options.stateMode ?? 'persistent',
      serverSideSecrets: false,
    };
    this.offBrowser = this.browser.on((event) => {
      this.events.publish(event);
    });
  }

  private emit(event: ComputerEvent): void {
    this.events.publish(event);
  }

  // -------------------------------------------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    this.running = true;
    await this.browser.start();
  }

  async stop(opts?: { suspend?: boolean }): Promise<void> {
    await this.closeDesktop();
    await this.browser.stop(opts);
    this.running = false;
    this.emit({ type: 'state', state: 'stopped' });
  }

  /** Releases the embedded browser and the event subscription (server shutdown). */
  async dispose(): Promise<void> {
    await this.closeDesktop();
    await this.browser.stop().catch(() => undefined);
    this.offBrowser();
  }

  async status(): Promise<ComputerStatus> {
    const browser = await this.browser.status();
    const screens = (await this.listScreens()).length;
    let state: ComputerStatus['state'] = this.running ? 'running' : 'stopped';
    if (browser.state === 'error') state = 'error';
    else if (browser.state === 'starting') state = 'starting';
    const result: ComputerStatus = { state, backend: this.backend, screens };
    if (browser.startedAt) result.startedAt = browser.startedAt;
    else if (this.running) result.startedAt = new Date(this.startedAtMs).toISOString();
    if (browser.detail) result.detail = browser.detail;
    if (browser.diskUsedPct !== undefined) result.diskUsedPct = browser.diskUsedPct;
    return result;
  }

  /** The wire form of `status()` for `GET /v1/status`. */
  async serverStatus(): Promise<ServerStatus> {
    const status = await this.status();
    const browserStatus = await this.browser.status();
    let desktop: ServerStatus['desktop'] = { available: false, driver: 'none', open: false };
    if (this.driver) {
      try {
        const size = await this.driver.displaySize();
        desktop = { available: true, driver: this.driver.name, width: size.width, height: size.height, open: this.desktop !== undefined && !this.desktop.isClosed };
      } catch {
        desktop = { available: false, driver: this.driver.name, open: false };
      }
    }
    return {
      protocol: PROTOCOL_VERSION,
      version: this.version,
      state: status.state,
      ...(status.startedAt ? { startedAt: status.startedAt } : {}),
      ...(status.detail ? { detail: status.detail } : {}),
      screens: status.screens,
      ...(status.diskUsedPct !== undefined ? { diskUsedPct: status.diskUsedPct } : {}),
      uptimeMs: Date.now() - this.startedAtMs,
      capabilities: { ...this.capabilities, desktopApps: desktop.available },
      browser: { running: browserStatus.state === 'running', headless: this.browserHeadless },
      desktop,
    };
  }

  on(listener: (event: ComputerEvent) => void): Unsubscribe {
    return this.events.subscribe((envelope) => listener(envelope.event));
  }

  // -------------------------------------------------------------------------------------------------------------
  // screens
  // -------------------------------------------------------------------------------------------------------------

  private isDesktop(screenId: string): boolean {
    return this.desktop !== undefined && !this.desktop.isClosed && this.desktop.id === screenId;
  }

  private requireDesktop(screenId: string): DesktopScreen {
    if (this.desktop && !this.desktop.isClosed && this.desktop.id === screenId) return this.desktop;
    throw new BotdeskError('not_found', `Screen ${screenId} was not found.`, 404);
  }

  async openScreen(opts: OpenScreenOptions = {}): Promise<ScreenInfo> {
    this.running = true;
    if (opts.kind !== 'desktop') {
      const info = await this.browser.openScreen(opts);
      return { ...info, kind: info.kind ?? 'browser' };
    }
    const driver = this.driver;
    if (!driver) throw new BotdeskError('bad_request', 'This computer has no desktop display. Open a browser screen instead.', 400);
    if (this.desktop && !this.desktop.isClosed) {
      const sameSeat = this.desktop.botId === opts.botId;
      if (!sameSeat) {
        throw new BotdeskError('conflict', 'The desktop screen is already in use by another bot. The desktop has a single seat; open a browser screen or wait.', 409);
      }
      return this.desktop.info();
    }
    try {
      await driver.ping();
    } catch (error) {
      throw new BotdeskError('computer_unavailable', `The desktop display is not available: ${error instanceof Error ? error.message : String(error)}`, 503);
    }
    const screen = new DesktopScreen({
      id: newId('scr'),
      driver,
      ...(opts.botId !== undefined ? { botId: opts.botId } : {}),
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      ...(this.settleMs !== undefined ? { settleMs: this.settleMs } : {}),
    });
    this.desktop = screen;
    const info = await screen.info();
    this.emit({ type: 'screen-opened', screen: info });
    return info;
  }

  private async closeDesktop(): Promise<void> {
    const screen = this.desktop;
    if (!screen) return;
    this.desktop = undefined;
    await screen.dispose();
    this.emit({ type: 'screen-closed', screenId: screen.id });
  }

  async closeScreen(screenId: string): Promise<void> {
    if (this.isDesktop(screenId)) {
      await this.closeDesktop();
      return;
    }
    await this.browser.closeScreen(screenId);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    const screens: ScreenInfo[] = [];
    if (this.desktop && !this.desktop.isClosed) {
      try {
        screens.push(await this.desktop.info());
      } catch {
        /* the display is gone; the desktop screen is reported again once it answers */
      }
    }
    for (const info of await this.browser.listScreens()) screens.push({ ...info, kind: info.kind ?? 'browser' });
    return screens;
  }

  async getScreen(screenId: string): Promise<ScreenInfo> {
    const found = (await this.listScreens()).find((s) => s.id === screenId);
    if (!found) throw new BotdeskError('not_found', `Screen ${screenId} was not found.`, 404);
    return found;
  }

  async pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    if (this.isDesktop(screenId)) return this.requireDesktop(screenId).pageInfo();
    return this.browser.pageInfo(screenId);
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixel mode
  // -------------------------------------------------------------------------------------------------------------

  async screenshot(screenId: string, opts?: ScreenshotOptions): Promise<Frame> {
    if (this.isDesktop(screenId)) return this.requireDesktop(screenId).screenshot(opts);
    return this.browser.screenshot(screenId, opts);
  }

  async act(screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    if (this.isDesktop(screenId)) return this.requireDesktop(screenId).act(actions);
    return this.browser.act(screenId, actions);
  }

  async describeAt(screenId: string, x: number, y: number): Promise<TargetDescription | null> {
    if (this.isDesktop(screenId)) return null;
    return this.browser.describeAt ? this.browser.describeAt(screenId, x, y) : null;
  }

  // -------------------------------------------------------------------------------------------------------------
  // semantic mode (browser screens only)
  // -------------------------------------------------------------------------------------------------------------

  async snapshot(screenId: string, opts?: { depth?: number; maxChars?: number }): Promise<SemanticSnapshot> {
    if (this.isDesktop(screenId)) {
      throw new BotdeskError('bad_request', 'The desktop screen has no accessibility snapshot. Use screenshots and pixel actions.', 400);
    }
    if (!this.browser.snapshot) throw new BotdeskError('bad_request', 'Snapshots are not supported by this browser.', 400);
    return this.browser.snapshot(screenId, opts);
  }

  async semantic(screenId: string, action: SemanticAction): Promise<SemanticResult> {
    if (this.isDesktop(screenId)) return { ok: false, error: 'semantic_not_supported_on_desktop_screen' };
    if (!this.browser.semantic) return { ok: false, error: 'semantic_not_supported' };
    return this.browser.semantic(screenId, action);
  }

  async extract(screenId: string, opts?: ExtractOptions): Promise<ExtractResult> {
    if (this.isDesktop(screenId)) {
      throw new BotdeskError('bad_request', 'The desktop screen has no page content to extract. Use a screenshot.', 400);
    }
    if (!this.browser.extract) throw new BotdeskError('bad_request', 'Extraction is not supported by this browser.', 400);
    return this.browser.extract(screenId, opts);
  }

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    if (this.isDesktop(screenId)) {
      return { ok: false, reason: 'unsupported', message: 'Secrets can only be filled into browser screens.' };
    }
    return this.browser.fillSecret(screenId, req);
  }

  // -------------------------------------------------------------------------------------------------------------
  // live view + take-over
  // -------------------------------------------------------------------------------------------------------------

  subscribeFrames(screenId: string, onFrame: (frame: Frame) => void, opts?: { fps?: number; quality?: number }): Unsubscribe {
    if (this.isDesktop(screenId)) return this.requireDesktop(screenId).subscribeFrames(onFrame, opts);
    return this.browser.subscribeFrames(screenId, onFrame, opts);
  }

  async handleInput(screenId: string, event: HumanInputEvent): Promise<void> {
    if (this.isDesktop(screenId)) return this.requireDesktop(screenId).handleInput(event);
    return this.browser.handleInput(screenId, event);
  }

  setController(screenId: string, controller: ScreenController): void {
    if (this.isDesktop(screenId)) {
      this.requireDesktop(screenId).setController(controller);
      return;
    }
    this.browser.setController(screenId, controller);
  }

  // -------------------------------------------------------------------------------------------------------------
  // shell + files
  // -------------------------------------------------------------------------------------------------------------

  exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    return this.runner.run(command, opts);
  }

  async readFile(filePath: string): Promise<Uint8Array> {
    await this.files.init();
    return this.files.read(filePath);
  }

  async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    await this.files.init();
    return this.files.write(filePath, data);
  }

  async listFiles(dir: string): Promise<FileEntry[]> {
    await this.files.init();
    return this.files.list(dir);
  }

  // -------------------------------------------------------------------------------------------------------------
  // state + policy
  // -------------------------------------------------------------------------------------------------------------

  /** Writes the state bundle to a temporary file; the caller streams it and then calls `cleanup()`. */
  async exportStateFile(): Promise<StateBundleFile> {
    await mkdir(this.tmpDir, { recursive: true });
    const file = path.join(this.tmpDir, `export-${randomBytes(8).toString('hex')}.tar.gz`);
    const browser = this.browser;
    try {
      await createStateBundle(
        {
          workspace: this.files,
          maxBytes: this.maxStateBytes,
          ...(browser.exportState ? { browserState: () => browser.exportState!() } : {}),
        },
        file,
      );
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
    const { size } = await stat(file);
    return { path: file, size, cleanup: () => rm(file, { force: true }) };
  }

  async exportState(): Promise<Uint8Array> {
    const bundle = await this.exportStateFile();
    try {
      return new Uint8Array(await readFile(bundle.path));
    } finally {
      await bundle.cleanup();
    }
  }

  /** Applies a bundle stored in `file` (the caller deletes it). */
  async importStateFile(file: string, mode: 'replace' | 'merge' = 'replace'): Promise<ImportStateBody> {
    const browser = this.browser;
    return applyStateBundle(file, {
      workspace: this.files,
      mode,
      maxExtractedBytes: this.maxStateBytes,
      ...(browser.importState ? { applyBrowserState: (state: Uint8Array) => browser.importState!(state) } : {}),
    });
  }

  async importState(data: Uint8Array): Promise<void> {
    await mkdir(this.tmpDir, { recursive: true });
    const file = path.join(this.tmpDir, `import-${randomBytes(8).toString('hex')}.tar.gz`);
    await writeFile(file, data, { mode: 0o600 });
    try {
      await this.importStateFile(file, 'replace');
    } finally {
      await rm(file, { force: true });
    }
  }

  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    if (!this.browser.setNetworkPolicy) throw new BotdeskError('bad_request', 'This browser does not support network policies.', 400);
    await this.browser.setNetworkPolicy(policy);
    this.networkPolicy = { mode: policy.mode, hosts: [...policy.hosts], blockPrivateRanges: policy.blockPrivateRanges };
  }

  getNetworkPolicy(): NetworkPolicy {
    return { ...this.networkPolicy, hosts: [...this.networkPolicy.hosts] };
  }
}
