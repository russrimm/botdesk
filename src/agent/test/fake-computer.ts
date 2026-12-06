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
import { createCanvas, drawText, encodePng, fillRect, strokeRect, textWidth } from './png';

export interface FakeElement {
  id: string;
  kind: 'input' | 'textarea' | 'button' | 'link' | 'text';
  inputType?: 'text' | 'password' | 'search' | 'file' | 'email';
  /** Accessible name / visible label. */
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  href?: string;
  isSubmit?: boolean;
  formAction?: string;
  formMethod?: 'get' | 'post';
  /** Runs when a button/link is activated. Default: follow `href` / submit target. */
  onActivate?: (fake: FakeComputer, element: FakeElement) => void;
}

export interface FakePage {
  url: string;
  title: string;
  elements: FakeElement[];
  /** Readable body text for `extract` and the snapshot. */
  body?: string;
}

export interface FakeComputerOptions {
  pages: FakePage[];
  startUrl: string;
  capabilities?: Partial<ComputerCapabilities>;
  /** Pixel-only backends cannot describe what is under a coordinate. Default true. */
  describeAt?: boolean;
  /** Simulate a leaky adapter that returns the real value of password inputs in snapshots/extracts. */
  leakPasswordsInText?: boolean;
  /** Test hook run at the start of every `act` call (advance a fake clock, abort a run, ...). */
  onAct?: (actions: ComputerAction[], callNumber: number) => void | Promise<void>;
  width?: number;
  height?: number;
  /** Bitmap font scale for screenshots (default 2; the live smoke script uses a larger one so a vision model can read it). */
  textScale?: number;
}

export interface FillRecord {
  kind: SecretFillRequest['kind'];
  origin?: string;
  ok: boolean;
  reason?: string;
  elementId?: string;
}

const DEFAULT_CAPS: ComputerCapabilities = {
  pixel: true,
  semantic: true,
  shell: true,
  files: true,
  desktopApps: false,
  multiScreen: true,
  frameStreaming: 'poll',
  takeover: 'forward-input',
  state: 'persistent',
  serverSideSecrets: false,
};

/** Registrable domain, the cheap way (last two labels): enough for the fixtures. */
export function registrable(host: string): string {
  return host.split('.').slice(-2).join('.');
}

/**
 * In-memory `Computer` used by the agent tests: a tiny web of fixed pages with clickable elements, a login form that
 * enforces domain binding in `fillSecret` the way the real adapters must, deterministic PNG screenshots (with the
 * visible text embedded so tests can scan request payloads), a semantic snapshot, and an in-memory file system.
 */
export class FakeComputer implements Computer {
  readonly id = 'fake-computer';
  readonly backend: BackendKind = 'mock';
  readonly capabilities: ComputerCapabilities;

  describeAt?: (screenId: string, x: number, y: number) => Promise<TargetDescription | null>;
  snapshot?: (
    screenId: string,
    opts?: { depth?: number; maxChars?: number },
  ) => Promise<SemanticSnapshot>;
  semantic?: (screenId: string, action: SemanticAction) => Promise<SemanticResult>;
  extract?: (screenId: string, opts?: ExtractOptions) => Promise<ExtractResult>;
  exec?: (command: string, opts?: ExecOptions) => Promise<ExecResult>;
  readFile?: (path: string) => Promise<Uint8Array>;
  writeFile?: (path: string, data: Uint8Array) => Promise<void>;
  listFiles?: (path: string) => Promise<FileEntry[]>;

  // observable state for assertions
  readonly screenId = 'screen_fake';
  readonly actCalls: ComputerAction[][] = [];
  readonly clicks: { x: number; y: number; elementId?: string; url: string }[] = [];
  readonly activated: string[] = [];
  readonly navigations: string[] = [];
  readonly fills: FillRecord[] = [];
  readonly execLog: string[] = [];
  readonly files = new Map<string, Uint8Array>();
  readonly controllerLog: ScreenController[] = [];
  readonly state: Record<string, boolean> = {};
  screenshotsTaken = 0;
  describeCalls = 0;
  strayTyping = 0;
  /** Make the n-th `act` call (1-based) fail at `index`. */
  failAct: { call: number; index: number; error: string } | undefined;
  execHandler: ((command: string) => ExecResult) | undefined;

  readonly #pages = new Map<string, FakePage>();
  readonly #values = new Map<string, string>();
  readonly #history: string[] = [];
  readonly #o: FakeComputerOptions;
  #url: string;
  #focused: string | undefined;
  #seq = 0;

  constructor(options: FakeComputerOptions) {
    this.#o = options;
    this.capabilities = { ...DEFAULT_CAPS, ...options.capabilities };
    for (const p of options.pages) this.#pages.set(p.url, p);
    this.#url = options.startUrl;
    if (options.describeAt !== false) this.describeAt = (_s, x, y) => this.#describeAt(x, y);
    if (this.capabilities.semantic) {
      this.snapshot = (_s, o) => Promise.resolve(this.#snapshot(o?.maxChars));
      this.semantic = (_s, a) => Promise.resolve(this.#semantic(a));
      this.extract = (_s, o) => Promise.resolve(this.#extract(o));
    }
    if (this.capabilities.shell) {
      this.exec = (command) => {
        this.execLog.push(command);
        return Promise.resolve(
          this.execHandler?.(command) ?? {
            stdout: `ran: ${command}\n`,
            stderr: '',
            exitCode: 0,
            timedOut: false,
          },
        );
      };
    }
    if (this.capabilities.files) {
      this.readFile = (path) => {
        const data = this.files.get(path);
        return data ? Promise.resolve(data) : Promise.reject(new Error(`ENOENT: ${path}`));
      };
      this.writeFile = (path, data) => {
        this.files.set(path, data);
        return Promise.resolve();
      };
      this.listFiles = (path) =>
        Promise.resolve(
          [...this.files.entries()]
            .filter(([p]) => p.startsWith(path.endsWith('/') ? path : `${path}/`) || path === '.')
            .map(([p, d]) => ({
              name: p.split('/').pop() ?? p,
              path: p,
              size: d.length,
              isDir: false,
              mtime: '2026-01-01T00:00:00Z',
            })),
        );
    }
  }

  // --- test helpers ----------------------------------------------------------
  get url(): string {
    return this.#url;
  }

  get page(): FakePage {
    return (
      this.#pages.get(this.#url) ?? {
        url: this.#url,
        title: 'Not found',
        elements: [],
        body: 'Nothing here.',
      }
    );
  }

  /** What the user would see typed into a field (including secrets: tests only, never forwarded to a model). */
  valueOf(elementId: string, url = this.#url): string {
    return this.#values.get(`${url}#${elementId}`) ?? '';
  }

  navigate(url: string): void {
    this.#history.push(this.#url);
    this.#url = url;
    this.#focused = undefined;
    this.navigations.push(url);
  }

  center(elementId: string, url = this.#url): { x: number; y: number } {
    const el = this.#pages.get(url)?.elements.find((e) => e.id === elementId);
    if (!el) throw new Error(`no element ${elementId} on ${url}`);
    return { x: Math.round(el.x + el.w / 2), y: Math.round(el.y + el.h / 2) };
  }

  // --- Computer: lifecycle ---------------------------------------------------
  start(): Promise<void> {
    return Promise.resolve();
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
  status(): Promise<ComputerStatus> {
    return Promise.resolve({ state: 'running', backend: this.backend, screens: 1 });
  }
  on(_listener: (event: ComputerEvent) => void): Unsubscribe {
    return () => undefined;
  }
  openScreen(_opts?: OpenScreenOptions): Promise<ScreenInfo> {
    return Promise.resolve(this.#screenInfo());
  }
  closeScreen(): Promise<void> {
    return Promise.resolve();
  }
  listScreens(): Promise<ScreenInfo[]> {
    return Promise.resolve([this.#screenInfo()]);
  }
  pageInfo(): Promise<{ url: string; title: string }> {
    return Promise.resolve({ url: this.#url, title: this.page.title });
  }

  // --- pixel mode --------------------------------------------------------------
  screenshot(_screenId: string, opts?: ScreenshotOptions): Promise<Frame> {
    this.screenshotsTaken += 1;
    this.#seq += 1;
    const width = this.#o.width ?? 640;
    const height = this.#o.height ?? 400;
    const canvas = createCanvas(width, height);
    const page = this.page;
    drawText(canvas, page.title, 20, 12, (this.#o.textScale ?? 2) + 1, [10, 10, 80]);
    for (const el of page.elements) this.#paint(canvas, el);
    const data = encodePng(canvas, { visible: this.#visibleText() });
    void opts;
    return Promise.resolve({
      screenId: this.screenId,
      mime: 'image/png',
      data,
      width,
      height,
      ts: this.#seq,
      seq: this.#seq,
    });
  }

  async act(_screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    this.actCalls.push(structuredClone(actions));
    const call = this.actCalls.length;
    await this.#o.onAct?.(actions, call);
    for (const [index, action] of actions.entries()) {
      if (this.failAct && this.failAct.call === call && this.failAct.index === index) {
        return {
          ok: false,
          failedIndex: index,
          error: this.failAct.error,
          url: this.#url,
          title: this.page.title,
        };
      }
      this.#perform(action);
    }
    return { ok: true, url: this.#url, title: this.page.title };
  }

  // --- secrets -----------------------------------------------------------------
  fillSecret(_screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    const host = new URL(this.#url).hostname;
    const origin = new URL(this.#url).origin;
    const record = (r: Omit<FillRecord, 'kind'>): void => {
      this.fills.push({ kind: req.kind, ...r });
    };
    if (!req.allowedDomains.some((d) => registrable(host) === d || host.endsWith(`.${d}`))) {
      record({ origin, ok: false, reason: 'domain_mismatch' });
      return Promise.resolve({ ok: false, reason: 'domain_mismatch', origin });
    }
    const element = req.ref
      ? this.#byRef(req.ref)
      : this.page.elements.find((e) => e.id === this.#focused);
    if (req.ref && !element) {
      record({ origin, ok: false, reason: 'target_not_found' });
      return Promise.resolve({ ok: false, reason: 'target_not_found', origin });
    }
    if (!element || (element.kind !== 'input' && element.kind !== 'textarea')) {
      record({ origin, ok: false, reason: 'no_focused_input' });
      return Promise.resolve({ ok: false, reason: 'no_focused_input', origin });
    }
    if (req.kind === 'password' && element.inputType !== 'password') {
      record({ origin, ok: false, reason: 'not_password_field' });
      return Promise.resolve({ ok: false, reason: 'not_password_field', origin });
    }
    this.#focused = element.id;
    this.#values.set(`${this.#url}#${element.id}`, req.value.reveal());
    record({ origin, ok: true, elementId: element.id });
    if (req.submit) this.#submitFocused();
    return Promise.resolve({ ok: true, origin });
  }

  // --- live view / take-over ---------------------------------------------------
  subscribeFrames(): Unsubscribe {
    return () => undefined;
  }
  handleInput(_screenId: string, _event: HumanInputEvent): Promise<void> {
    return Promise.resolve();
  }
  setController(_screenId: string, controller: ScreenController): void {
    this.controllerLog.push(controller);
  }

  // --- internals ---------------------------------------------------------------
  #screenInfo(): ScreenInfo {
    return {
      id: this.screenId,
      label: 'fake',
      width: this.#o.width ?? 640,
      height: this.#o.height ?? 400,
      url: this.#url,
      title: this.page.title,
      controller: 'agent',
    };
  }

  #elementAt(x: number, y: number): FakeElement | undefined {
    return [...this.page.elements]
      .reverse()
      .find((e) => x >= e.x && x < e.x + e.w && y >= e.y && y < e.y + e.h);
  }

  #byRef(ref: string): FakeElement | undefined {
    const index = Number.parseInt(ref.replace(/^e/, ''), 10) - 1;
    return this.#refElements()[index];
  }

  #refElements(): FakeElement[] {
    return this.page.elements.filter((e) => e.kind !== 'text');
  }

  #perform(action: ComputerAction): void {
    switch (action.type) {
      case 'click':
      case 'double_click': {
        const el = this.#elementAt(action.x, action.y);
        this.clicks.push({
          x: action.x,
          y: action.y,
          ...(el ? { elementId: el.id } : {}),
          url: this.#url,
        });
        this.#touch(el);
        break;
      }
      case 'type': {
        const el = this.page.elements.find((e) => e.id === this.#focused);
        if (!el) {
          this.strayTyping += 1;
          break;
        }
        const key = `${this.#url}#${el.id}`;
        this.#values.set(key, (this.#values.get(key) ?? '') + action.text.replace(/\n/g, ''));
        if (action.text.includes('\n')) this.#submitFocused();
        break;
      }
      case 'keypress':
        if (action.keys.some((k) => /^(?:enter|return)$/i.test(k))) this.#submitFocused();
        break;
      default:
        break;
    }
  }

  /** A click or semantic click on `el`: focus inputs, activate everything else. */
  #touch(el: FakeElement | undefined): void {
    if (!el) {
      this.#focused = undefined;
      return;
    }
    if (el.kind === 'input' || el.kind === 'textarea') {
      this.#focused = el.id;
      return;
    }
    this.#focused = undefined;
    this.#activate(el);
  }

  #activate(el: FakeElement): void {
    this.activated.push(`${el.id}@${this.#url}`);
    if (el.onActivate) return el.onActivate(this, el);
    if (el.href) return this.navigate(new URL(el.href, this.#url).href);
    if (el.isSubmit && el.formAction) return this.navigate(new URL(el.formAction, this.#url).href);
  }

  #submitFocused(): void {
    const el = this.page.elements.find((e) => e.id === this.#focused);
    if (!el?.formAction) return;
    const submit = this.page.elements.find((e) => e.isSubmit && e.formAction === el.formAction);
    if (submit) this.#activate(submit);
    else this.navigate(new URL(el.formAction, this.#url).href);
  }

  #describeAt(x: number, y: number): Promise<TargetDescription | null> {
    this.describeCalls += 1;
    const el = this.#elementAt(x, y);
    if (!el) return Promise.resolve(null);
    const url = this.#url;
    return Promise.resolve({
      origin: new URL(url).origin,
      url,
      tag:
        el.kind === 'link'
          ? 'a'
          : el.kind === 'button'
            ? 'button'
            : el.kind === 'text'
              ? 'span'
              : el.kind,
      role:
        el.kind === 'link'
          ? 'link'
          : el.kind === 'button'
            ? 'button'
            : el.kind === 'text'
              ? undefined
              : 'textbox',
      name: el.name,
      text: el.kind === 'button' || el.kind === 'link' ? el.name : undefined,
      type: el.inputType,
      ...(el.href ? { href: el.href } : {}),
      ...(el.formAction ? { formAction: el.formAction } : {}),
      ...(el.formMethod ? { formMethod: el.formMethod } : {}),
      isSubmit: el.isSubmit === true,
      isPassword: el.inputType === 'password',
      isFileInput: el.inputType === 'file',
    });
  }

  #shown(el: FakeElement): string {
    const value = this.valueOf(el.id);
    return el.inputType === 'password' ? '•'.repeat(value.length) : value;
  }

  #visibleText(): string {
    const page = this.page;
    const lines = [`title: ${page.title}`, `url: ${page.url}`];
    for (const el of page.elements) {
      lines.push(
        el.kind === 'input' || el.kind === 'textarea'
          ? `${el.name}: [${this.#shown(el).replace(/•/g, '*')}]`
          : `${el.kind}: ${el.name}`,
      );
    }
    if (page.body) lines.push(page.body);
    return lines.join(' | ').replace(/[^\x20-\x7e]/g, ' ');
  }

  #paint(canvas: ReturnType<typeof createCanvas>, el: FakeElement): void {
    const s = this.#o.textScale ?? 2;
    if (el.kind === 'button') {
      fillRect(canvas, el.x, el.y, el.w, el.h, [30, 90, 200]);
      drawText(
        canvas,
        el.name,
        el.x + Math.max(4, (el.w - textWidth(el.name, s)) / 2),
        el.y + (el.h - 7 * s) / 2,
        s,
        [255, 255, 255],
      );
    } else if (el.kind === 'input' || el.kind === 'textarea') {
      strokeRect(canvas, el.x, el.y, el.w, el.h, [120, 120, 120]);
      drawText(canvas, el.name, el.x, el.y - (7 * s + 6), s, [90, 90, 90]);
      drawText(canvas, this.#shown(el).replace(/•/g, '*'), el.x + 8, el.y + (el.h - 7 * s) / 2, s);
    } else if (el.kind === 'link') {
      drawText(canvas, el.name, el.x, el.y + 4, s, [20, 60, 200]);
    } else {
      drawText(canvas, el.name, el.x, el.y, s);
    }
  }

  #snapshot(maxChars = 8000): SemanticSnapshot {
    const page = this.page;
    const lines = [`- heading "${page.title}"`];
    if (page.body) lines.push(`- text: ${page.body}`);
    this.#refElements().forEach((el, i) => {
      const ref = `[ref=e${i + 1}]`;
      if (el.kind === 'input' || el.kind === 'textarea') {
        const raw = this.valueOf(el.id);
        const shown =
          el.inputType === 'password' && !this.#o.leakPasswordsInText
            ? '•'.repeat(raw.length)
            : raw;
        lines.push(`- textbox "${el.name}" ${ref}${shown ? `: ${shown}` : ''}`);
      } else {
        lines.push(`- ${el.kind} "${el.name}" ${ref}`);
      }
    });
    const text = lines.join('\n');
    return {
      url: this.#url,
      title: page.title,
      text: text.slice(0, maxChars),
      truncated: text.length > maxChars,
    };
  }

  #semantic(action: SemanticAction): SemanticResult {
    const done = (): SemanticResult => ({ ok: true, url: this.#url, title: this.page.title });
    switch (action.type) {
      case 'navigate':
        this.navigate(action.url);
        return done();
      case 'back': {
        const previous = this.#history.pop();
        if (previous) this.#url = previous;
        return done();
      }
      case 'click': {
        const el = this.#byRef(action.ref);
        if (!el) return { ok: false, error: `No element with ref ${action.ref}.` };
        this.#touch(el);
        return done();
      }
      case 'type': {
        const el = this.#byRef(action.ref);
        if (!el) return { ok: false, error: `No element with ref ${action.ref}.` };
        this.#focused = el.id;
        const key = `${this.#url}#${el.id}`;
        this.#values.set(key, (this.#values.get(key) ?? '') + action.text);
        if (action.submit) this.#submitFocused();
        return done();
      }
      case 'press_key':
        if (/^(?:enter|return)$/i.test(action.key)) this.#submitFocused();
        return done();
      case 'tabs':
        return action.action === 'list'
          ? { ok: true, tabs: [{ index: 0, url: this.#url, title: this.page.title, active: true }] }
          : done();
      default:
        return done();
    }
  }

  #extract(opts?: ExtractOptions): ExtractResult {
    const page = this.page;
    const inputs = page.elements
      .filter((e) => e.kind === 'input' || e.kind === 'textarea')
      .map((e) => {
        const raw = this.valueOf(e.id);
        const shown =
          e.inputType === 'password' && !this.#o.leakPasswordsInText ? '•'.repeat(raw.length) : raw;
        return `${e.name}: ${shown}`;
      });
    const markdown = [
      page.body ?? '',
      ...page.elements.filter((e) => e.kind === 'text').map((e) => e.name),
      ...inputs,
    ]
      .filter(Boolean)
      .join('\n\n');
    const maxChars = opts?.maxChars ?? 20_000;
    return {
      url: this.#url,
      title: page.title,
      markdown: markdown.slice(0, maxChars),
      links: page.elements
        .filter((e) => e.kind === 'link' && e.href)
        .map((e) => ({ text: e.name, href: new URL(e.href ?? '', this.#url).href })),
      truncated: markdown.length > maxChars,
    };
  }
}
