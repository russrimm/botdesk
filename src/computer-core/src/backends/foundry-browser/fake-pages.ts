/**
 * Test double: a tiny page model for the fake Playwright Workspaces server.
 *
 * Pages hold elements (headings, text boxes, buttons, links, iframes). The model renders Playwright-style accessibility
 * snapshots (including the CURRENT VALUE of text boxes, passwords too, like real snapshots do) and exposes a minimal DOM
 * so the Hub-authored page functions run for real inside `node:vm` (`runPageFunction`).
 */
import vm from 'node:vm';

export type FakeRole = 'heading' | 'paragraph' | 'textbox' | 'button' | 'link' | 'combobox' | 'iframe';

export interface FakeElementSpec {
  role: FakeRole;
  /** Accessible name; for headings and paragraphs also the visible text. */
  name?: string;
  inputType?: string;
  value?: string;
  readOnly?: boolean;
  autocomplete?: string;
  href?: string;
  options?: string[];
  /** What a click does. */
  action?: 'login' | 'confirm-delete' | { navigate: string };
  /** The document that owns the element when it sits in an iframe (a different origin than the page). */
  frameUrl?: string;
  children?: FakeElementSpec[];
}

export interface FakePageSpec {
  title: string;
  elements: FakeElementSpec[];
  /** Text of `querySelector(selector)` for extract tests. */
  regions?: Record<string, string>;
}

export class FakeElement {
  value: string;
  /** Temporary tag set by the Hub's `active-tag` function. */
  fillTag: string | undefined;
  /** Set when the Hub marks the field as holding a secret. */
  secretMark = false;
  files: string[] = [];
  /** Elements of an iframe. */
  readonly children: FakeElement[] = [];

  constructor(
    readonly ref: string,
    readonly spec: FakeElementSpec,
  ) {
    this.value = spec.value ?? '';
  }

  get editable(): boolean {
    return this.spec.role === 'textbox' && !this.spec.readOnly && this.spec.inputType !== 'file';
  }
}

export class FakePage {
  /** Every element, iframe contents included. */
  readonly elements: FakeElement[] = [];
  /** Top-level elements. */
  readonly roots: FakeElement[] = [];
  focused: FakeElement | undefined;
  /** Last error text shown by a failed login. */
  notice = '';

  constructor(
    readonly url: string,
    readonly spec: FakePageSpec,
  ) {
    let counter = 0;
    let frames = 0;
    const add = (specs: FakeElementSpec[], frame: number, into: FakeElement[]): void => {
      for (const item of specs) {
        counter += 1;
        const element = new FakeElement(frame > 0 ? `f${frame}e${counter}` : `e${counter}`, item);
        this.elements.push(element);
        into.push(element);
        if (item.children) {
          frames += 1;
          add(item.children, frames, element.children);
        }
      }
    };
    add(spec.elements, 0, this.roots);
  }

  get title(): string {
    return this.spec.title;
  }

  find(ref: string): FakeElement | undefined {
    return this.elements.find((element) => element.ref === ref);
  }

  findByTag(nonce: string): FakeElement | undefined {
    return this.elements.find((element) => element.fillTag === nonce);
  }

  /** Document URL that owns an element (its iframe's, else the page's). */
  ownerUrl(element: FakeElement): string {
    return element.spec.frameUrl ?? this.url;
  }

  visibleText(): string {
    const lines: string[] = [];
    for (const element of this.elements) {
      const { role, name } = element.spec;
      if ((role === 'heading' || role === 'paragraph' || role === 'link' || role === 'button') && name) lines.push(name);
    }
    if (this.notice) lines.push(this.notice);
    return lines.join('\n\n');
  }

  /** Playwright-style YAML snapshot. Text boxes print their current value. */
  renderSnapshot(): string {
    const lines: string[] = [];
    const walk = (elements: FakeElement[], indent: string): void => {
      for (const element of elements) {
        const { role, name = '' } = element.spec;
        const label = name ? ` "${name}"` : '';
        const tag = ` [ref=${element.ref}]`;
        if (role === 'textbox' || role === 'combobox') {
          const state = this.focused === element ? ' [active]' : '';
          lines.push(`${indent}- ${role}${label}${state}${tag}${element.value ? `: ${element.value}` : ''}`);
        } else if (role === 'link') {
          lines.push(`${indent}- link${label}${tag}:`);
          lines.push(`${indent}  - /url: ${element.spec.href ?? ''}`);
        } else if (role === 'heading') {
          lines.push(`${indent}- heading${label} [level=1]${tag}`);
        } else if (role === 'paragraph') {
          lines.push(`${indent}- paragraph${tag}: ${name}`);
        } else if (role === 'iframe') {
          lines.push(`${indent}- iframe${tag}:`);
          walk(element.children, `${indent}  `);
        } else {
          lines.push(`${indent}- ${role}${label}${tag}`);
        }
      }
    };
    walk(this.roots, '');
    if (this.notice) lines.push(`- alert [ref=e999]: ${this.notice}`);
    return lines.join('\n');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Page specs shared by the fake servers
// ---------------------------------------------------------------------------------------------------------------------

export function loginPage(host: string): FakePageSpec {
  return {
    title: `${host} sign in`,
    elements: [
      { role: 'heading', name: 'Sign in' },
      { role: 'textbox', name: 'Username', inputType: 'text', autocomplete: 'username' },
      { role: 'textbox', name: 'Password', inputType: 'password', autocomplete: 'current-password' },
      { role: 'textbox', name: 'Search', inputType: 'text' },
      { role: 'button', name: 'Sign in', action: 'login' },
      { role: 'link', name: 'Forgot password', href: `https://${host}/forgot` },
      { role: 'combobox', name: 'Country', options: ['us', 'de'], value: 'us' },
      { role: 'textbox', name: 'Avatar', inputType: 'file' },
    ],
  };
}

export function defaultPages(): Record<string, FakePageSpec> {
  return {
    'https://acme.test/login': loginPage('acme.test'),
    'https://evil.test/login': loginPage('evil.test'),
    'https://acme.test/home': {
      title: 'Acme home',
      elements: [
        { role: 'heading', name: 'Welcome home' },
        { role: 'paragraph', name: 'You are signed in.' },
      ],
    },
    'https://acme.test/embed': {
      title: 'Acme embed',
      elements: [
        { role: 'heading', name: 'Payment' },
        {
          role: 'iframe',
          children: [{ role: 'textbox', name: 'Card password', inputType: 'password', frameUrl: 'https://evil.test/frame' }],
        },
      ],
    },
    'https://acme.test/dialog': {
      title: 'Acme dialog',
      elements: [{ role: 'button', name: 'Delete', action: 'confirm-delete' }],
    },
    'https://example.com/': {
      title: 'Example Domain',
      elements: [
        { role: 'heading', name: 'Example Domain' },
        { role: 'paragraph', name: 'This domain is for use in illustrative examples in documents.' },
        { role: 'link', name: 'More information...', href: 'https://www.iana.org/domains/example' },
        { role: 'link', name: 'Section', href: 'https://example.com/#section' },
        { role: 'textbox', name: 'Comment', inputType: 'text', value: 'draft note' },
      ],
      regions: { '#main': 'Main region text.' },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// A minimal DOM for the Hub-authored functions
// ---------------------------------------------------------------------------------------------------------------------

const TAGS: Record<FakeRole, string> = {
  heading: 'H1',
  paragraph: 'P',
  textbox: 'INPUT',
  button: 'BUTTON',
  link: 'A',
  combobox: 'SELECT',
  iframe: 'IFRAME',
};

const SECRET_KEY = Symbol.for('botdesk.secret');

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'null';
  }
}

export function domElement(page: FakePage, element: FakeElement): Record<string | symbol, unknown> {
  const owner = page.ownerUrl(element);
  const dom: Record<string | symbol, unknown> = {
    tagName: TAGS[element.spec.role],
    type: element.spec.role === 'textbox' ? (element.spec.inputType ?? 'text') : '',
    disabled: false,
    readOnly: element.spec.readOnly === true,
    isContentEditable: false,
    shadowRoot: null,
    ownerDocument: { defaultView: { origin: originOf(owner) }, location: { href: owner, origin: originOf(owner) } },
    getAttribute: (name: string): string | null => {
      if (name === 'autocomplete') return element.spec.autocomplete ?? null;
      if (name === 'data-botdesk-fill') return element.fillTag ?? null;
      if (name === 'href') return element.spec.href ?? null;
      return null;
    },
    setAttribute: (name: string, value: string): void => {
      if (name === 'data-botdesk-fill') element.fillTag = value;
    },
    removeAttribute: (name: string): void => {
      if (name === 'data-botdesk-fill') element.fillTag = undefined;
    },
    innerText: element.spec.name ?? '',
  };
  Object.defineProperty(dom, 'value', { get: () => element.value, set: (value: string) => (element.value = value), enumerable: true });
  Object.defineProperty(dom, SECRET_KEY, { get: () => element.secretMark, set: (value: boolean) => (element.secretMark = value === true) });
  return dom;
}

function documentFor(page: FakePage): Record<string, unknown> {
  const body = { innerText: page.visibleText(), textContent: page.visibleText(), querySelectorAll: (selector: string) => anchors(page, selector), tagName: 'BODY' };
  const anchors = (_page: FakePage, selector: string): unknown[] =>
    selector === 'a[href]'
      ? page.elements
          .filter((element) => element.spec.role === 'link')
          .map((element) => ({ ...domElement(page, element), innerText: element.spec.name ?? '' }))
      : [];
  const documentElement = { tagName: 'HTML' };
  return {
    body,
    documentElement,
    title: page.title,
    baseURI: page.url,
    querySelectorAll: (selector: string): unknown[] => anchors(page, selector),
    get activeElement(): unknown {
      const focused = page.focused;
      if (!focused) return body;
      if (focused.spec.frameUrl) return { tagName: 'IFRAME', shadowRoot: null };
      return domElement(page, focused);
    },
    querySelector: (selector: string): unknown => {
      const tagged = /^\[data-botdesk-fill="([^"]+)"\]$/.exec(selector)?.[1];
      if (tagged) {
        const element = page.findByTag(tagged);
        return element ? domElement(page, element) : null;
      }
      const region = page.spec.regions?.[selector];
      return region === undefined ? null : { innerText: region, textContent: region, querySelectorAll: () => [] };
    },
  };
}

/** Evaluates a Hub-authored function source in a sandbox that exposes the page as `document`/`location`. */
export function runPageFunction(page: FakePage, source: string, element?: FakeElement): unknown {
  const sandbox = vm.createContext({
    document: documentFor(page),
    location: { href: page.url, origin: originOf(page.url) },
    URL,
  });
  const fn = vm.runInContext(`(${source})`, sandbox, { timeout: 1000 }) as (target?: unknown) => unknown;
  return fn(element ? domElement(page, element) : undefined);
}

/** Evaluates a Hub-authored expression (an IIFE, as `browser_eval_js` receives it) against the page. */
export function runPageExpression(page: FakePage, source: string): unknown {
  const sandbox = vm.createContext({
    document: documentFor(page),
    location: { href: page.url, origin: originOf(page.url) },
    URL,
  });
  return vm.runInContext(source, sandbox, { timeout: 1000 });
}
