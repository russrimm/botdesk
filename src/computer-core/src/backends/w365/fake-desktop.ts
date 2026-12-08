/**
 * Test double: the Cloud PC behind the fake Windows 365 for Agents service.
 *
 * It implements the Computer-Use tools that `W365Computer` calls (desktop input, screenshots, shell, Python, and the Edge DOM
 * tools) against a tiny model: a desktop that records input events, an in-memory file system, and Edge tabs backed by the
 * page model of `../foundry-browser/fake-pages` (the Hub-authored `browser_eval_js` expressions run for real in `node:vm`).
 *
 * Parameter names follow one of the two documented catalogs (`style`): the Learn page (`deltaX`/`deltaY`, `tabIndex`,
 * `selector`) or the GitHub catalog (`scrollX`/`scrollY`, `tabId`, `query`, `redactValues`, `browser_press_keys`). Result layouts
 * are guesses at the real service's where the documentation does not define them. (unvalidated)
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { hostnameOf } from '../../domain-binding';
import { fakePng } from '../../testing/images';
import { FakePage, runPageExpression } from '../foundry-browser/fake-pages';
import type { FakeElement, FakePageSpec } from '../foundry-browser/fake-pages';
import { fileScriptMarker } from './files';
import { scriptMarker } from './page-scripts';

export type ToolStyle = 'learn' | 'github';

export type DesktopEvent =
  | { type: 'click'; x: number; y: number; button: string; clickCount: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'drag'; startX: number; startY: number; endX: number; endY: number }
  | { type: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { type: 'type'; text: string; usePaste: boolean | undefined }
  | { type: 'keys'; keys: string[] };

export interface ToolOutput {
  text?: string;
  json?: unknown;
  image?: { data: Uint8Array; mimeType: string };
  isError?: boolean;
}

export interface FakePythonOptions {
  /** Executable that runs the Hub-authored file scripts for real (stdin). */
  command: string;
  /** Environment overrides, for example `USERPROFILE` and `TEMP` pointing into a scratch folder. */
  env: Record<string, string>;
}

export interface CloudPcOptions {
  style: ToolStyle;
  screen: { width: number; height: number };
  users: Record<string, string>;
  pages: Map<string, FakePageSpec>;
  maxSnapshotNodes: number;
  shellRefusal: 'error' | 'result';
  python: FakePythonOptions | undefined;
  disabledTools: ReadonlySet<string>;
  /** The first Edge tool calls of this Cloud PC fail like the live gateway's do while the browser automation starts. */
  edgeStartupFailures: number;
  /** `execute_python_code` answers like the live Windows 11 image without Python. */
  pythonMissing: boolean;
}

export class UnknownToolError extends Error {}

export const FAKE_HOME = 'C:/Users/agent';
export const FAKE_TEMP = 'C:/Users/agent/AppData/Local/Temp';
const STDOUT_LIMIT = 32_768;
const CODE_LIMIT = 262_144;
const CORNER = 5;
const SHELL_ALLOW = new Set(['git', 'npm', 'dotnet', 'python', 'cargo', 'node', 'pip', 'dir', 'mkdir', 'del', 'copy', 'move', 'robocopy', 'findstr', 'where', 'type', 'notepad']);
const KEY_PATTERN = /^(?:[a-z0-9]|f(?:[1-9]|1\d|2[0-4])|ctrl|alt|shift|win|enter|esc|space|backspace|delete|tab|insert|home|end|pageup|pagedown|left|right|up|down|capslock|apps|[+\-=,.;'`/\\])$/;

interface Tab {
  id: string;
  page: FakePage;
  history: string[];
  index: number;
}

interface ToolSpec {
  params: string[];
  required: string[];
  run: (args: Record<string, unknown>) => ToolOutput | Promise<ToolOutput>;
}

const ROLE_NAMES: Record<string, string> = {
  heading: 'heading',
  paragraph: 'paragraph',
  textbox: 'textbox',
  button: 'button',
  link: 'link',
  combobox: 'combobox',
  iframe: 'iframe',
};

function num(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
}

type Failure = ToolOutput & { isError: true };

function error(text: string): Failure {
  return { isError: true, text };
}

/** `os.path.expandvars` + `~/botdesk` for relative paths + normalization, as the Hub's Python scripts do. */
export function resolveFakePath(raw: string): string {
  let value = raw.replace(/\\/g, '/').replace(/%TEMP%/gi, FAKE_TEMP);
  if (!/^([a-zA-Z]:)?\//.test(value)) value = `${FAKE_HOME}/botdesk/${value}`;
  return path.posix.normalize(value);
}

export class FakeCloudPc {
  readonly events: DesktopEvent[] = [];
  readonly files = new Map<string, Uint8Array>();
  readonly shellCommands: string[] = [];
  readonly uploads: { ref: string; paths: string[] }[] = [];
  /** Every expression that reached `browser_eval_js`. */
  readonly evaluated: string[] = [];
  edgeLaunches = 0;
  tabs: Tab[] = [];
  active = 0;

  private readonly registry = new Map<string, ToolSpec>();
  private snapshotCounter = 0;
  private tabCounter = 0;
  private readonly snapshots: { id: string; page: FakePage }[] = [];
  private edgeStartupFailures: number;
  private edgeStartupText: string | undefined;

  constructor(
    readonly id: string,
    private readonly options: CloudPcOptions,
  ) {
    this.edgeStartupFailures = options.edgeStartupFailures;
    this.register();
  }

  // -------------------------------------------------------------------------------------------------------------
  // inspection
  // -------------------------------------------------------------------------------------------------------------

  activePage(): FakePage {
    const tab = this.tabs[this.active];
    if (!tab) throw new Error('Edge has no tab');
    return tab.page;
  }

  element(ref: string): FakeElement | undefined {
    return this.activePage().find(ref);
  }

  get edgeRunning(): boolean {
    return this.tabs.length > 0;
  }

  /** The next `times` Edge tool calls fail as the live gateway's do while the browser automation starts (`text`: another wording). */
  failEdge(times: number, text?: string): void {
    this.edgeStartupFailures = times;
    this.edgeStartupText = text;
  }

  /** A text file stored on the fake Cloud PC. */
  fileText(filePath: string): string | undefined {
    const data = this.files.get(resolveFakePath(filePath));
    return data ? Buffer.from(data).toString('utf8') : undefined;
  }

  // -------------------------------------------------------------------------------------------------------------
  // MCP surface
  // -------------------------------------------------------------------------------------------------------------

  list(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return [...this.registry.entries()]
      .filter(([name]) => !this.options.disabledTools.has(name))
      .map(([name, spec]) => ({
        name,
        description: `Fake ${name}`,
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(spec.params.map((param) => [param, {}])),
          ...(spec.required.length > 0 ? { required: spec.required } : {}),
        },
      }));
  }

  has(name: string): boolean {
    return this.registry.has(name) && !this.options.disabledTools.has(name);
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolOutput> {
    const spec = this.registry.get(name);
    if (!spec || this.options.disabledTools.has(name)) throw new UnknownToolError(name);
    // The live gateway: until the browser automation is up, the Edge tools answer that the remote MCP server returned no valid JSON.
    if (name.startsWith('browser_') && this.edgeStartupFailures > 0) {
      this.edgeStartupFailures -= 1;
      return error(
        this.edgeStartupText ??
          `Error: Error executing tool: Error calling remote tool '${name}': Invalid JSON response from remote MCP server: The input does not contain any JSON tokens. Expected the input to start with a valid JSON token, when isFinalBlock is true. Path: $ | LineNumber: 0 | BytePositionInLine: 0.`,
      );
    }
    try {
      return await spec.run(args);
    } catch (thrown) {
      return error(thrown instanceof Error ? thrown.message : 'The tool failed.');
    }
  }

  private define(name: string, params: string[], run: ToolSpec['run'], required: string[] = []): void {
    this.registry.set(name, { params, required, run });
  }

  private get learn(): boolean {
    return this.options.style === 'learn';
  }

  private register(): void {
    const { width, height } = this.options.screen;
    // desktop
    this.define('get_screen_size', [], () => ({ json: { width, height } }));
    this.define('take_screenshot', ['x', 'y', 'width', 'height'], () => this.screenshot());
    this.define('move_mouse', ['x', 'y'], (args) => {
      const point = this.point(args);
      if ('isError' in point) return point;
      this.events.push({ type: 'move', ...point });
      return { text: 'Mouse moved.' };
    }, ['x', 'y']);
    this.define('click', ['x', 'y', 'button', 'clickCount'], (args) => {
      const point = this.point(args);
      if ('isError' in point) return point;
      const button = str(args, 'button') ?? 'Left';
      if (!['Left', 'Right', 'Middle', 'Forward', 'Backward'].includes(button)) return error(`Unknown mouse button ${button}.`);
      this.events.push({ type: 'click', ...point, button, clickCount: num(args, 'clickCount') ?? 1 });
      return { text: 'Clicked.' };
    }, ['x', 'y']);
    this.define('drag_mouse', ['startX', 'startY', 'endX', 'endY'], (args) => {
      const start = this.point({ x: args['startX'], y: args['startY'] });
      if ('isError' in start) return start;
      const end = this.point({ x: args['endX'], y: args['endY'] });
      if ('isError' in end) return end;
      this.events.push({ type: 'drag', startX: start.x, startY: start.y, endX: end.x, endY: end.y });
      return { text: 'Dragged.' };
    }, ['startX', 'startY', 'endX', 'endY']);
    const dx = this.learn ? 'deltaX' : 'scrollX';
    const dy = this.learn ? 'deltaY' : 'scrollY';
    this.define('scroll', ['x', 'y', dx, dy], (args) => {
      const point = this.point(args);
      if ('isError' in point) return point;
      const horizontal = num(args, dx) ?? 0;
      const vertical = num(args, dy) ?? 0;
      for (const delta of [horizontal, vertical]) {
        if (!Number.isInteger(delta) || delta < -20 || delta > 20) return error('Scroll amounts must be whole notches between -20 and 20.');
      }
      this.events.push({ type: 'scroll', ...point, dx: horizontal, dy: vertical });
      return { text: 'Scrolled.' };
    }, ['x', 'y']);
    this.define('type_text', this.learn ? ['text', 'usePaste'] : ['text', 'usePaste', 'delayMs'], (args) => {
      const text = str(args, 'text');
      if (text === undefined) return error('text is required.');
      const usePaste = args['usePaste'];
      this.events.push({ type: 'type', text, usePaste: typeof usePaste === 'boolean' ? usePaste : undefined });
      return { text: `Typed ${text.length} character(s).` };
    }, ['text']);
    this.define('press_keys', ['keys'], (args) => {
      const keys = args['keys'];
      if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== 'string')) return error('keys must be a non-empty array of key names.');
      const unknown = (keys as string[]).find((key) => !KEY_PATTERN.test(key));
      if (unknown !== undefined) return error(`Unknown key name "${unknown}". Key names are lowercase.`);
      this.events.push({ type: 'keys', keys: keys as string[] });
      if (keys.length === 1 && keys[0] === 'enter') this.submitFocused();
      return { text: 'Keys pressed.' };
    }, ['keys']);
    this.define('focus_browser', [], () => {
      this.ensureEdge();
      return { text: 'Edge focused.' };
    });
    this.define('execute_shell_command', ['command', 'timeoutMs', 'cwd'], (args) => this.shell(args), ['command']);
    this.define('execute_python_code', ['code'], (args) => this.python(args), ['code']);
    this.registerBrowser();
  }

  // -------------------------------------------------------------------------------------------------------------
  // desktop helpers
  // -------------------------------------------------------------------------------------------------------------

  private point(args: Record<string, unknown>): { x: number; y: number } | Failure {
    const x = num(args, 'x');
    const y = num(args, 'y');
    const { width, height } = this.options.screen;
    if (x === undefined || y === undefined || !Number.isInteger(x) || !Number.isInteger(y)) return error('x and y must be integers.');
    if (x < 0 || y < 0 || x >= width || y >= height) return error('Coordinates are outside the screen.');
    const nearX = x < CORNER || x >= width - CORNER;
    const nearY = y < CORNER || y >= height - CORNER;
    if (nearX && nearY) return error('Failsafe: mouse operations in a screen corner are cancelled.');
    return { x, y };
  }

  private screenshot(): ToolOutput {
    const png = Buffer.from(fakePng(`desktop:${this.id}:${this.events.length}`));
    png.writeUInt32BE(this.options.screen.width, 16);
    png.writeUInt32BE(this.options.screen.height, 20);
    return { image: { data: new Uint8Array(png), mimeType: 'image/png' } };
  }

  // -------------------------------------------------------------------------------------------------------------
  // shell and python
  // -------------------------------------------------------------------------------------------------------------

  /** `verbatim`: the live service's own wording (observed 2026-12-08), which has no "Command blocked:" prefix. */
  private refuse(message: string, verbatim = false): ToolOutput {
    const text = verbatim ? message : `Command blocked: ${message}`;
    return this.options.shellRefusal === 'error' ? error(text) : { json: { success: false, exitCode: -1, stdout: '', stderr: text, timedOut: false } };
  }

  /** The documented sandbox: an allow list plus blocked patterns (metacharacters, %VAR%, eval flags, path-prefixed executables). */
  private shell(args: Record<string, unknown>): ToolOutput {
    const command = str(args, 'command') ?? '';
    this.shellCommands.push(command);
    const timeout = num(args, 'timeoutMs') ?? 30_000;
    if (timeout > 30_000) return error('timeoutMs exceeds the 30 second limit.');
    if (/[|;&<>]/.test(command)) return this.refuse('shell metacharacters (| ; & < >) are not allowed.');
    if (/%[^%\s]+%/.test(command)) return this.refuse('Dangerous pattern: Windows %VARIABLE% expansion is not allowed.', true);
    if (/^\s*(python|node)\s+(-c|-e)\b/i.test(command)) return this.refuse('interpreter eval flags are blocked.');
    const [head = '', ...rest] = command.trim().split(/\s+/);
    if (/[\\/]/.test(head)) return this.refuse('path-prefixed executables are not allowed.');
    const name = head.toLowerCase();
    if (!SHELL_ALLOW.has(name)) return this.refuse(`Command '${head}' is not in the whitelist.`, true);
    const ok = (stdout: string): ToolOutput => ({ json: { success: true, exitCode: 0, stdout, stderr: '', timedOut: false, resourceLimitsApplied: false } });
    switch (name) {
      case 'git':
        return ok('git version 2.50.0.windows.1\r\n');
      case 'python':
        // A script that never finishes: the sandbox kills it at the timeout.
        return rest[0] === 'sleep.py'
          ? { json: { success: false, exitCode: -1, stdout: '', stderr: 'Timed out.', timedOut: true, resourceLimitsApplied: true } }
          : ok('Python 3.14.7\r\n');
      case 'type': {
        const data = this.files.get(resolveFakePath(rest.join(' ')));
        return data
          ? ok(Buffer.from(data).toString('utf8'))
          : { json: { success: false, exitCode: 1, stdout: '', stderr: 'The system cannot find the file specified.', timedOut: false } };
      }
      default:
        return ok('');
    }
  }

  private async python(args: Record<string, unknown>): Promise<ToolOutput> {
    const code = str(args, 'code') ?? '';
    if (this.options.pythonMissing) {
      return { json: { success: false, exitCode: -1, stdout: '', stderr: 'Python is not installed or could not be found on this system.', timedOut: false, resourceLimitsApplied: false } };
    }
    if (code.length > CODE_LIMIT) return error('The code is longer than 262,144 characters.');
    const result = this.options.python ? await this.runRealPython(code, this.options.python) : this.interpretFileScript(code);
    if (result.stdout.length > STDOUT_LIMIT) result.stdout = result.stdout.slice(0, STDOUT_LIMIT);
    return { json: { success: result.exitCode === 0, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: false } };
  }

  private runRealPython(code: string, python: FakePythonOptions): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve) => {
      const child = spawn(python.command, ['-'], { env: { ...process.env, ...python.env, PYTHONIOENCODING: 'utf-8' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill(), 20_000);
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      child.on('error', () => {
        clearTimeout(timer);
        resolve({ stdout, stderr: 'python could not be started', exitCode: 127 });
      });
      child.on('close', (exitCode) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: exitCode ?? 1 });
      });
      child.stdin.end(code);
    });
  }

  /** Runs the Hub's file scripts against the in-memory file system by reading their JSON arguments. */
  private interpretFileScript(code: string): { stdout: string; stderr: string; exitCode: number } {
    const marker = fileScriptMarker(code);
    const encoded = /base64\.b64decode\('([A-Za-z0-9+/=]*)'\)\.decode/.exec(code)?.[1];
    if (!marker || encoded === undefined) return { stdout: '', stderr: 'The fake only runs the Hub file scripts.', exitCode: 1 };
    const args = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, unknown>;
    const target = resolveFakePath(String(args['path'] ?? ''));
    const out = (value: unknown): { stdout: string; stderr: string; exitCode: number } => ({ stdout: `${JSON.stringify(value)}\n`, stderr: '', exitCode: 0 });
    switch (marker) {
      case 'botdesk:file-read': {
        const data = this.files.get(target);
        if (!data) return out({ error: 'not_found' });
        const offset = Number(args['offset'] ?? 0);
        const length = Number(args['length'] ?? 0);
        return out({ size: data.byteLength, data: Buffer.from(data.subarray(offset, offset + length)).toString('base64') });
      }
      case 'botdesk:file-write': {
        const literal = /DATA = '([A-Za-z0-9+/=]*)'/.exec(code)?.[1] ?? '';
        const chunk = new Uint8Array(Buffer.from(literal, 'base64'));
        const existing = args['first'] === true ? new Uint8Array(0) : (this.files.get(target) ?? new Uint8Array(0));
        const merged = new Uint8Array(existing.byteLength + chunk.byteLength);
        merged.set(existing, 0);
        merged.set(chunk, existing.byteLength);
        this.files.set(target, merged);
        return out({ ok: true, size: merged.byteLength, path: target });
      }
      case 'botdesk:file-list': {
        const prefix = target.endsWith('/') ? target : `${target}/`;
        const entries = new Map<string, { name: string; path: string; size: number; isDir: boolean; mtime: string }>();
        for (const [filePath, data] of this.files) {
          if (!filePath.startsWith(prefix)) continue;
          const rest = filePath.slice(prefix.length);
          const slash = rest.indexOf('/');
          const name = slash < 0 ? rest : rest.slice(0, slash);
          entries.set(name, { name, path: `${prefix}${name}`, size: slash < 0 ? data.byteLength : 0, isDir: slash >= 0, mtime: '2026-01-02T03:04:05+00:00' });
        }
        if (entries.size === 0 && !this.files.has(target)) return out({ error: 'not_found' });
        if (this.files.has(target)) return out({ error: 'not_a_directory' });
        const sorted = [...entries.values()].sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
        return out(sorted.slice(0, Number(args['max'] ?? 500)));
      }
      default:
        return { stdout: '', stderr: 'Unknown script.', exitCode: 1 };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Edge
  // -------------------------------------------------------------------------------------------------------------

  private ensureEdge(): void {
    if (this.tabs.length > 0) return;
    this.edgeLaunches += 1;
    this.tabs.push(this.newTab('about:blank'));
    this.active = 0;
  }

  private instantiate(url: string): FakePage {
    const normalized = url.replace(/#.*$/, '');
    const spec = this.options.pages.get(normalized) ??
      this.options.pages.get(normalized.replace(/\/$/, '')) ?? {
        title: url === 'about:blank' ? '' : (hostnameOf(url) ?? 'Page'),
        elements: [{ role: 'heading', name: url }],
      };
    return new FakePage(url, spec);
  }

  private newTab(url: string): Tab {
    this.tabCounter += 1;
    return { id: `t${this.tabCounter}`, page: this.instantiate(url), history: [url], index: 0 };
  }

  private tab(): Tab {
    this.ensureEdge();
    const tab = this.tabs[this.active];
    if (!tab) throw new Error('Edge has no tab.');
    return tab;
  }

  private navigate(url: string): void {
    const tab = this.tab();
    tab.history = [...tab.history.slice(0, tab.index + 1), url];
    tab.index = tab.history.length - 1;
    tab.page = this.instantiate(url);
  }

  private submitLogin(): void {
    const page = this.tab().page;
    const username = page.elements.find((e) => e.spec.name === 'Username')?.value ?? '';
    const password = page.elements.find((e) => e.spec.inputType === 'password' && !e.spec.frameUrl)?.value ?? '';
    const host = hostnameOf(page.url) ?? 'acme.test';
    if (this.options.users[username] !== undefined && this.options.users[username] === password) this.navigate(`https://${host}/home`);
    else page.notice = 'Invalid username or password';
  }

  private submitFocused(): void {
    if (this.tabs.length === 0) return;
    if (this.activePage().focused?.spec.role === 'textbox') this.submitLogin();
  }

  private clickElement(element: FakeElement): void {
    const page = this.tab().page;
    page.focused = element;
    const { action, href, role } = element.spec;
    if (action === 'login') this.submitLogin();
    else if (typeof action === 'object') this.navigate(action.navigate);
    else if (role === 'link' && href) this.navigate(href);
  }

  /** A snapshot id stays valid for the three most recent snapshots, until the tab navigates. */
  private resolveRef(args: Record<string, unknown>): FakeElement | Failure {
    const snapshotId = str(args, 'snapshotId');
    const ref = str(args, 'ref');
    if (!snapshotId || !ref) return error('snapshotId and ref are required.');
    const recent = this.snapshots.slice(-3).find((entry) => entry.id === snapshotId);
    if (!recent || recent.page !== this.tab().page) return error(`Snapshot ${snapshotId} has expired. Take a new snapshot.`);
    const element = recent.page.find(ref);
    return element ?? error(`Element ref ${ref} was not found in snapshot ${snapshotId}.`);
  }

  private tabEntries(): { index: number; tabId?: string; url: string; title: string }[] {
    return this.tabs.map((tab, index) => ({
      index,
      ...(this.learn ? {} : { tabId: tab.id }),
      url: tab.page.url,
      title: tab.page.title,
    }));
  }

  private tabIndexOf(args: Record<string, unknown>): number | undefined {
    if (this.learn) return num(args, 'tabIndex');
    const id = str(args, 'tabId');
    const found = this.tabs.findIndex((tab) => tab.id === id);
    return found < 0 ? undefined : found;
  }

  private registerBrowser(): void {
    const tabParam = this.learn ? 'tabIndex' : 'tabId';
    this.define('browser_navigate', ['url'], (args) => {
      this.navigate(str(args, 'url') ?? 'about:blank');
      return { text: `Navigated to ${this.tab().page.url}` };
    }, ['url']);
    this.define('browser_back', [], () => {
      const tab = this.tab();
      if (tab.index === 0) return error('There is no page to go back to.');
      tab.index -= 1;
      tab.page = this.instantiate(tab.history[tab.index] ?? 'about:blank');
      return { text: 'Navigated back.' };
    });
    this.define('browser_forward', [], () => {
      const tab = this.tab();
      if (tab.index >= tab.history.length - 1) return error('There is no page to go forward to.');
      tab.index += 1;
      tab.page = this.instantiate(tab.history[tab.index] ?? 'about:blank');
      return { text: 'Navigated forward.' };
    });
    this.define('browser_get_url', [], () => ({ text: this.tab().page.url }));
    this.define('browser_get_title', [], () => ({ text: this.tab().page.title }));
    this.define('browser_get_page_state', ['fields'], () => ({ json: { url: this.tab().page.url, title: this.tab().page.title, readyState: 'complete' } }));
    this.define('browser_get_text', [], () => ({ text: this.tab().page.visibleText() }));
    const queryParam = this.learn ? 'selector' : 'query';
    this.define('browser_query_text', [queryParam], (args) => ({ text: this.tab().page.spec.regions?.[str(args, queryParam) ?? ''] ?? '' }), [queryParam]);
    this.define('browser_snapshot', this.learn ? ['includeIframes', 'maxDepth'] : ['includeIframes', 'maxDepth', 'redactValues'], (args) => {
      const page = this.tab().page;
      const redact = !this.learn && args['redactValues'] === true;
      const nodes = page.elements.slice(0, this.options.maxSnapshotNodes).map((element) => {
        const { role, name = '' } = element.spec;
        const editable = role === 'textbox' || role === 'combobox';
        const value = editable ? (redact && element.value ? '•'.repeat(element.value.length) : element.value) : undefined;
        return {
          ref: element.ref,
          role: ROLE_NAMES[role] ?? 'generic',
          name,
          ...(value !== undefined ? { value } : {}),
          ...(page.focused === element ? { focused: true } : {}),
        };
      });
      this.snapshotCounter += 1;
      const snapshotId = `s${this.snapshotCounter}`;
      this.snapshots.push({ id: snapshotId, page });
      return { json: { snapshotId, nodeCount: page.elements.length, nodes } };
    });
    this.define('browser_click_ref', ['snapshotId', 'ref', 'button', 'clickCount'], (args) => {
      const element = this.resolveRef(args);
      if ('isError' in element) return element;
      this.clickElement(element);
      return { text: 'Clicked.' };
    }, ['snapshotId', 'ref']);
    this.define('browser_type_ref', ['snapshotId', 'ref', 'text', 'clear'], (args) => {
      const element = this.resolveRef(args);
      if ('isError' in element) return element;
      if (!element.editable) return error('The element is not editable.');
      const text = str(args, 'text') ?? '';
      element.value = args['clear'] === false ? element.value + text : text;
      this.activePage().focused = element;
      return { text: `Typed ${text.length} character(s).` };
    }, ['snapshotId', 'ref', 'text']);
    this.define('browser_hover_ref', ['snapshotId', 'ref'], (args) => {
      const element = this.resolveRef(args);
      return 'isError' in element ? element : { text: 'Hovered.' };
    }, ['snapshotId', 'ref']);
    this.define('browser_keypress_ref', ['snapshotId', 'ref', 'key'], (args) => {
      const element = this.resolveRef(args);
      if ('isError' in element) return element;
      this.activePage().focused = element;
      if (str(args, 'key') === 'Enter' && element.spec.role === 'textbox') this.submitLogin();
      return { text: 'Key pressed.' };
    }, ['snapshotId', 'ref', 'key']);
    this.define('browser_type', this.learn ? ['selector', 'text'] : ['selector', 'text', 'clear'], (args) => {
      const nonce = /^\[data-botdesk-fill="([^"]+)"\]$/.exec(str(args, 'selector') ?? '')?.[1];
      const element = nonce ? this.tab().page.findByTag(nonce) : undefined;
      if (!element) return error('No element matches the selector.');
      if (!element.editable) return error('The element is not editable.');
      const text = str(args, 'text') ?? '';
      // The documentation does not say whether this tool replaces or appends. The fake appends unless told to clear.
      element.value = args['clear'] === true ? text : element.value + text;
      this.activePage().focused = element;
      return { text: `Typed ${text.length} character(s).` };
    }, ['selector', 'text']);
    this.define('browser_select_option', ['selector', 'values'], (args) => {
      const selector = str(args, 'selector') ?? '';
      const label = /^select\[name="([^"]+)"\]$/.exec(selector)?.[1];
      const element = this.tab().page.elements.find((candidate) => candidate.spec.role === 'combobox' && candidate.spec.name === label);
      const values = args['values'];
      if (!element || !Array.isArray(values) || values.length === 0) return error('No <select> matches the selector.');
      element.value = String(values[0]);
      return { text: 'Selected.' };
    }, ['selector', 'values']);
    this.define('browser_eval_js', ['expression'], (args) => {
      const source = str(args, 'expression') ?? '';
      this.evaluated.push(source);
      if (scriptMarker(source) === undefined) return error('The fake only evaluates Hub-authored expressions.');
      try {
        return { text: String(runPageExpression(this.tab().page, source)) };
      } catch (thrown) {
        return { text: `JavaScript error: ${thrown instanceof Error ? thrown.message : 'failed'}` };
      }
    }, ['expression']);
    this.define('browser_list_tabs', [], () => ({ json: { tabs: this.tabEntries() } }));
    this.define('browser_new_tab', ['url'], (args) => {
      this.ensureEdge();
      this.tabs.push(this.newTab(str(args, 'url') ?? 'about:blank'));
      this.active = this.tabs.length - 1;
      return { text: 'Tab opened.' };
    });
    this.define('browser_switch_tab', [tabParam], (args) => {
      const index = this.tabIndexOf(args);
      if (index === undefined || !this.tabs[index]) return error('No tab matches.');
      this.active = index;
      return { text: 'Tab selected.' };
    }, [tabParam]);
    this.define('browser_close_tab', [tabParam], (args) => {
      const index = this.tabIndexOf(args);
      if (index === undefined || !this.tabs[index]) return error('No tab matches.');
      if (this.tabs.length === 1) return error('The last tab cannot be closed.');
      this.tabs.splice(index, 1);
      this.active = Math.min(this.active, this.tabs.length - 1);
      return { text: 'Tab closed.' };
    }, [tabParam]);
    this.define('browser_set_file_input_ref', ['snapshotId', 'ref', 'filePaths'], (args) => {
      const element = this.resolveRef(args);
      if ('isError' in element) return element;
      if (element.spec.inputType !== 'file') return error('The element is not a file input.');
      const paths = args['filePaths'];
      if (!Array.isArray(paths) || paths.length === 0) return error('filePaths is required.');
      for (const filePath of paths as string[]) if (!this.files.has(path.posix.normalize(filePath))) return error(`File not found: ${filePath}`);
      element.files = (paths as string[]).map((filePath) => path.posix.basename(filePath));
      this.uploads.push({ ref: element.ref, paths: paths as string[] });
      return { text: 'Files set.' };
    }, ['snapshotId', 'ref', 'filePaths']);
    if (!this.learn) {
      this.define('browser_press_keys', ['keys'], (args) => {
        const keys = args['keys'];
        if (!Array.isArray(keys) || keys.length === 0) return error('keys is required.');
        this.events.push({ type: 'keys', keys: keys as string[] });
        if (keys.length === 1 && keys[0] === 'Enter') this.submitFocused();
        return { text: 'Keys pressed.' };
      }, ['keys']);
    }
  }
}
