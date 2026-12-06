/**
 * HTML -> readable Markdown for the `extract` operation (also reusable by the hub's `web_fetch`).
 *
 * Pipeline: jsdom (no scripts, no subresource loading) -> strip non-content and hidden elements ->
 * @mozilla/readability (falls back to `<main>`/`<article>`/`<body>` text) -> turndown with a table rule.
 *
 * The heavy libraries (jsdom alone takes ~2 s to load) are loaded on first use so that importing the
 * package for its security helpers stays cheap.
 */
import { createRequire } from 'node:module';
import type * as JsdomModule from 'jsdom';
import type * as ReadabilityModule from '@mozilla/readability';
import type TurndownService from 'turndown';
import type { ExtractResult } from '@botdesk/shared';

interface Libs {
  JSDOM: typeof JsdomModule.JSDOM;
  VirtualConsole: typeof JsdomModule.VirtualConsole;
  Readability: typeof ReadabilityModule.Readability;
  TurndownService: typeof TurndownService;
}

const nodeRequire = createRequire(import.meta.url);
let libs: Libs | undefined;

function loadLibs(): Libs {
  if (!libs) {
    const jsdom = nodeRequire('jsdom') as typeof JsdomModule;
    libs = {
      JSDOM: jsdom.JSDOM,
      VirtualConsole: jsdom.VirtualConsole,
      Readability: (nodeRequire('@mozilla/readability') as typeof ReadabilityModule).Readability,
      TurndownService: nodeRequire('turndown') as typeof TurndownService,
    };
  }
  return libs;
}

export interface ExtractMarkdownInput {
  html: string;
  /** Absolute page URL; used to resolve relative links and image sources. */
  url: string;
  /** CSS selector to scope extraction to one element instead of the main readable content. */
  selector?: string;
  maxChars?: number;
}

export const DEFAULT_EXTRACT_MAX_CHARS = 20_000;
const MAX_HTML_CHARS = 4_000_000;
const MAX_LINKS = 200;
/** Readability results shorter than this are treated as a failed detection (index pages, forms, tables). */
const MIN_ARTICLE_CHARS = 200;

const REMOVE_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'canvas',
  'svg',
  'audio',
  'video',
  'source',
  'track',
  'input[type="hidden"]',
  '[hidden]',
].join(',');
const HIDDEN_STYLE = /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)\s*(;|$)/i;

let turndownInstance: TurndownService | undefined;

function collapse(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function isUnsafeHref(href: string | null): boolean {
  return !!href && /^\s*(javascript|data|vbscript):/i.test(href);
}

function tableToMarkdown(table: Element, td: TurndownService): string {
  const rows = Array.from(table.querySelectorAll('tr')).filter((tr) => tr.closest('table') === table);
  const cellText = (cell: Element): string =>
    td
      .turndown(cell.innerHTML)
      .replace(/^\s*[-*+]\s+/gm, '')
      .split(/\n+/)
      .map((part) => part.trim())
      .filter(Boolean)
      .join('; ')
      .replace(/\|/g, '\\|');
  const matrix = rows
    .map((tr) => Array.from(tr.children).filter((c) => /^(TD|TH)$/.test(c.tagName)).map(cellText))
    .filter((r) => r.length > 0);
  if (matrix.length === 0) return '';
  const width = Math.max(...matrix.map((r) => r.length));
  const pad = (r: string[]): string[] => [...r, ...Array<string>(width - r.length).fill('')];
  const [header = [], ...body] = matrix.map(pad);
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  return `\n\n${[line(header), line(Array<string>(width).fill('---')), ...body.map(line)].join('\n')}\n\n`;
}

function getTurndown(): TurndownService {
  if (turndownInstance) return turndownInstance;
  const td = new (loadLibs().TurndownService)({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '_',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  });
  td.remove(['script', 'style', 'noscript', 'template', 'iframe']);
  td.remove((node) => node.nodeName.toLowerCase() === 'svg');
  td.addRule('listItem', {
    filter: 'li',
    replacement: (content, node) => {
      const body = content.replace(/^\n+/, '').replace(/\n+$/, '\n');
      const parent = node.parentNode as Element | null;
      let prefix = '- ';
      if (parent?.nodeName === 'OL') {
        const start = Number(parent.getAttribute('start') ?? '1') || 1;
        prefix = `${start + Array.from(parent.children).indexOf(node as Element)}. `;
      }
      const indented = body.replace(/\n(?=.)/g, `\n${' '.repeat(prefix.length)}`);
      return prefix + indented + (node.nextSibling && !/\n$/.test(indented) ? '\n' : '');
    },
  });
  td.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => tableToMarkdown(node as Element, td),
  });
  td.addRule('unsafeLinks', {
    filter: (node) => node.nodeName === 'A' && isUnsafeHref(node.getAttribute('href')),
    replacement: (content) => content,
  });
  td.addRule('images', {
    filter: 'img',
    replacement: (_content, node) => {
      const el = node as Element;
      const alt = collapse(el.getAttribute('alt'));
      const src = el.getAttribute('src') ?? '';
      if (!alt) return '';
      return /^https?:\/\//i.test(src) ? `![${alt}](${src})` : `[image: ${alt}]`;
    },
  });
  turndownInstance = td;
  return td;
}

function stripNonContent(doc: Document): void {
  for (const el of Array.from(doc.querySelectorAll(REMOVE_SELECTOR))) el.remove();
  for (const el of Array.from(doc.querySelectorAll('[style]'))) {
    if (HIDDEN_STYLE.test(el.getAttribute('style') ?? '')) el.remove();
  }
  // Never carry a password field's value into extracted content.
  for (const el of Array.from(doc.querySelectorAll('input[type="password" i]'))) el.removeAttribute('value');
}

function pageTitle(doc: Document): string {
  const og = doc.querySelector('meta[property="og:title"]')?.getAttribute('content');
  return collapse(doc.title) || collapse(og) || collapse(doc.querySelector('h1')?.textContent);
}

function absolutize(container: Element): void {
  for (const a of Array.from(container.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? '';
    if (isUnsafeHref(href)) continue;
    try {
      a.setAttribute('href', new URL(href, container.ownerDocument.baseURI).href);
    } catch {
      /* keep the original value */
    }
  }
  for (const img of Array.from(container.querySelectorAll('img[src]'))) {
    try {
      img.setAttribute('src', new URL(img.getAttribute('src') ?? '', container.ownerDocument.baseURI).href);
    } catch {
      /* keep the original value */
    }
  }
}

function collectLinks(container: Element, pageUrl: string): { text: string; href: string }[] {
  const pageNoHash = pageUrl.split('#')[0];
  const seen = new Set<string>();
  const links: { text: string; href: string }[] = [];
  for (const a of Array.from(container.querySelectorAll('a[href]'))) {
    const raw = a.getAttribute('href') ?? '';
    let href: string;
    try {
      const u = new URL(raw, container.ownerDocument.baseURI);
      if (!/^(https?:|mailto:)$/.test(u.protocol)) continue;
      href = u.href;
    } catch {
      continue;
    }
    if (href.includes('#') && href.split('#')[0] === pageNoHash) continue;
    const text =
      collapse(a.textContent) ||
      collapse(a.getAttribute('aria-label')) ||
      collapse(a.getAttribute('title')) ||
      collapse(a.querySelector('img')?.getAttribute('alt')) ||
      href;
    const key = `${href}\n${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text, href });
    if (links.length >= MAX_LINKS) break;
  }
  return links;
}

function cutAtBoundary(text: string, maxChars: number): string {
  const hard = text.slice(0, maxChars);
  const paragraph = hard.lastIndexOf('\n\n');
  return paragraph > maxChars * 0.8 ? hard.slice(0, paragraph).trimEnd() : hard.trimEnd();
}

function tidy(markdown: string): string {
  return markdown
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function withTitle(title: string, markdown: string): string {
  if (!title) return markdown;
  const firstLine = markdown.split('\n', 1)[0]?.replace(/^#+\s*/, '').trim().toLowerCase();
  return firstLine === title.toLowerCase() ? markdown : `# ${title}\n\n${markdown}`;
}

export function extractMarkdown(input: ExtractMarkdownInput): ExtractResult {
  const maxChars = Math.max(1, Math.floor(input.maxChars ?? DEFAULT_EXTRACT_MAX_CHARS));
  const html = input.html.length > MAX_HTML_CHARS ? input.html.slice(0, MAX_HTML_CHARS) : input.html;
  let pageUrl: string;
  try {
    pageUrl = new URL(input.url).href;
  } catch {
    pageUrl = 'about:blank';
  }
  // A virtual console without listeners keeps jsdom's CSS/resource parse noise out of stdout and logs.
  const { JSDOM, VirtualConsole, Readability } = loadLibs();
  const dom = new JSDOM(html, { url: pageUrl, virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    stripNonContent(doc);
    const title = pageTitle(doc);
    const finish = (markdown: string, links: ExtractResult['links']): ExtractResult => {
      const text = tidy(markdown);
      const truncated = text.length > maxChars;
      return { url: input.url, title, markdown: truncated ? cutAtBoundary(text, maxChars) : text, links, truncated };
    };

    const container = doc.createElement('div');
    let heading = '';
    if (input.selector) {
      let el: Element | null = null;
      try {
        el = doc.querySelector(input.selector);
      } catch {
        el = null;
      }
      if (!el) return finish(`(no element matches selector "${input.selector}")`, []);
      container.innerHTML = el.outerHTML;
    } else {
      const article = new Readability(doc.cloneNode(true) as Document, { keepClasses: false }).parse();
      if (article?.content && collapse(article.textContent).length >= MIN_ARTICLE_CHARS) {
        container.innerHTML = article.content;
        heading = collapse(article.title) || title;
      } else {
        const region = doc.querySelector('main, article, [role="main"]');
        const useRegion = region && collapse(region.textContent).length >= MIN_ARTICLE_CHARS / 2;
        container.innerHTML = (useRegion ? region : doc.body)?.innerHTML ?? '';
        heading = title;
      }
    }
    absolutize(container);
    const links = collectLinks(container, pageUrl);
    const body = getTurndown().turndown(container.innerHTML);
    return finish(input.selector ? body : withTitle(heading, tidy(body)), links);
  } finally {
    dom.window.close();
  }
}
