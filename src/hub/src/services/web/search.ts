import type { WebSearchResult } from '@botdesk/agent';

/** A keyless web search provider. Add one by implementing this and passing it to `WebServiceImpl`. */
export interface SearchProvider {
  readonly name: string;
  search(query: string, limit: number, signal?: AbortSignal): Promise<WebSearchResult[]>;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) return safeCodePoint(Number.parseInt(entity.slice(2), 16), match);
    if (entity.startsWith('#')) return safeCodePoint(Number.parseInt(entity.slice(1), 10), match);
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}

export function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** DuckDuckGo wraps result links as `//duckduckgo.com/l/?uddg=<encoded target>`. Returns null for ads and junk. */
export function unwrapDuckDuckGoLink(href: string): string | null {
  const raw = decodeEntities(href);
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw, 'https://duckduckgo.com');
    if (url.hostname.endsWith('duckduckgo.com')) {
      if (url.pathname.startsWith('/y.js') || url.searchParams.has('ad_domain')) return null;
      const target = url.searchParams.get('uddg');
      if (!target) return null;
      const decoded = new URL(target);
      return decoded.protocol === 'http:' || decoded.protocol === 'https:' ? decoded.href : null;
    }
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Parses the result list of `https://html.duckduckgo.com/html/`. (unvalidated against future markup changes: the page has
 * no API contract, so the parser is tolerant and a layout change yields fewer results rather than errors.)
 */
export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const anchors = [...html.matchAll(/<a\b[^>]*>/gi)].filter((m) => /class\s*=\s*["'][^"']*\bresult__a\b/i.test(m[0]));
  for (let i = 0; i < anchors.length && results.length < limit; i++) {
    const anchor = anchors[i] as RegExpMatchArray;
    const start = anchor.index ?? 0;
    const end = anchors[i + 1]?.index ?? html.length;
    const chunk = html.slice(start, end);
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(anchor[0])?.[1];
    const url = href ? unwrapDuckDuckGoLink(href) : null;
    if (!url) continue;
    const title = stripTags(/<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)?.[1] ?? '');
    const snippetHtml = /class\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|td|span)>/i.exec(chunk)?.[1] ?? '';
    if (!title) continue;
    results.push({ title, url, snippet: stripTags(snippetHtml) });
  }
  return results;
}

/** Fetches `html.duckduckgo.com/html/?q=` through an injected (SSRF-safe) page fetcher and parses the results. */
export class DuckDuckGoProvider implements SearchProvider {
  readonly name = 'duckduckgo';

  constructor(private readonly fetchHtml: (url: string, signal?: AbortSignal) => Promise<{ status: number; html: string }>) {}

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebSearchResult[]> {
    const { status, html } = await this.fetchHtml(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, signal);
    if (status >= 400) throw new Error(`The search provider answered ${status}`);
    return parseDuckDuckGoHtml(html, limit);
  }
}
