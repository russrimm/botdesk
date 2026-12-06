/**
 * `extract()`: a navigate-free read of the current page.
 *
 * HUB-SIDE ONLY. The page text and links come from the Hub-authored `extractFunction` (see `page-functions.ts`), evaluated
 * with `browser_evaluate`. Nothing here accepts code from a caller: `selector` is embedded as a JSON string literal.
 * When `browser_evaluate` is not available the accessibility snapshot is the fallback.
 */
import type { ExtractOptions, ExtractResult } from '@botdesk/shared';
import { McpCallError } from './errors';
import { extractFunction } from './page-functions';
import { parseSnapshotResult, redactRefs, valueRefs } from './snapshot';
import { ActionRejected } from './session';
import type { BrowserSession } from './session';
import { isRecord } from './util';

export const DEFAULT_EXTRACT_MAX_CHARS = 20_000;
const MAX_LINKS = 200;
const MAX_SELECTOR_CHARS = 500;

function collapse(text: string): string {
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cutAtBoundary(text: string, maxChars: number): string {
  const hard = text.slice(0, maxChars);
  const paragraph = hard.lastIndexOf('\n\n');
  return paragraph > maxChars * 0.8 ? hard.slice(0, paragraph).trimEnd() : hard.trimEnd();
}

function withTitle(title: string, text: string): string {
  if (!title) return text;
  const [first = '', ...rest] = text.split('\n');
  // innerText starts with the heading that repeats the title: make it the Markdown heading.
  if (first.replace(/^#+\s*/, '').trim().toLowerCase() === title.toLowerCase()) return [`# ${title}`, ...rest].join('\n');
  return `# ${title}\n\n${text}`;
}

function parseLinks(value: unknown): ExtractResult['links'] {
  if (!Array.isArray(value)) return [];
  const links: ExtractResult['links'] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item['href'] !== 'string') continue;
    links.push({ text: typeof item['text'] === 'string' ? item['text'] : item['href'], href: item['href'] });
    if (links.length >= MAX_LINKS) break;
  }
  return links;
}

/** Links from `- link "name"` / `- /url: ...` lines of a snapshot (the fallback when evaluate is unavailable). */
function linksFromSnapshot(text: string): ExtractResult['links'] {
  const links: ExtractResult['links'] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const link = /^\s*-\s+link\s+"(.*?)"/.exec(line);
    if (!link) return;
    const next = lines[index + 1] ?? '';
    const href = /^\s*-\s+\/url:\s*(\S+)/.exec(next)?.[1];
    if (href && /^(https?:|mailto:)/i.test(href) && links.length < MAX_LINKS) links.push({ text: link[1] ?? href, href });
  });
  return links;
}

export async function extractPage(session: BrowserSession, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? DEFAULT_EXTRACT_MAX_CHARS));
  const selector = opts.selector?.trim() || undefined;
  // eslint-disable-next-line no-control-regex
  if (selector !== undefined && (selector.length > MAX_SELECTOR_CHARS || /[\u0000-\u001f]/.test(selector))) {
    throw new ActionRejected('The selector is not valid.');
  }

  let value: unknown;
  try {
    const source = extractFunction({ ...(selector ? { selector } : {}), maxChars, maxLinks: MAX_LINKS });
    value = await session.evaluate(source);
  } catch (error) {
    if (error instanceof McpCallError && (error.kind === 'session_gone' || error.kind === 'unauthorized' || error.kind === 'forbidden')) throw error;
    value = undefined;
  }

  if (isRecord(value) && typeof value['url'] === 'string' && value['error'] !== true) {
    const url = value['url'];
    const title = typeof value['title'] === 'string' ? value['title'] : '';
    session.setLocation(url, title);
    if (value['missing'] === true) {
      return { url, title, markdown: `(no element matches selector "${selector ?? ''}")`, links: [], truncated: false };
    }
    const text = collapse(typeof value['text'] === 'string' ? value['text'] : '');
    const body = selector ? text : withTitle(title, text);
    const truncated = body.length > maxChars || value['truncated'] === true;
    return { url, title, markdown: body.length > maxChars ? cutAtBoundary(body, maxChars) : body, links: parseLinks(value['links']), truncated };
  }

  // Fallback: the accessibility snapshot as readable text. Evaluate is unavailable, so field values cannot be classified:
  // every value is redacted (fail closed).
  const snapshot = parseSnapshotResult(await session.call('browser_snapshot', {}, { idempotent: true }));
  const location = snapshot.url !== undefined ? { url: snapshot.url, title: snapshot.title ?? '' } : await session.readLocation();
  const safe = redactRefs(snapshot.text, new Set(valueRefs(snapshot.text)));
  const text = collapse(safe);
  const truncated = snapshot.truncated || text.length > maxChars;
  return {
    url: location.url,
    title: location.title,
    markdown: text.length > maxChars ? cutAtBoundary(text, maxChars) : text,
    links: linksFromSnapshot(safe),
    truncated,
  };
}
