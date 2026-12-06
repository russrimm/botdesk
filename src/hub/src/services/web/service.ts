import { BotdeskError, DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import type { RunContext, WebPage, WebPort, WebSearchResult } from '@botdesk/agent';
import { NetworkPolicyEnforcer, extractMarkdown } from '@botdesk/computer-core';
import type { HubContext } from '../../context';
import { SlidingWindowLimiter, errorText } from '../../util/async';
import { decodeBody, safeFetch } from './fetch';
import { DuckDuckGoProvider, decodeEntities, stripTags, type SearchProvider } from './search';

const DEFAULT_MAX_CHARS = 12_000;
const HARD_MAX_CHARS = 30_000;
const SEARCH_LIMIT_PER_MINUTE = 20;

/** Minimal HTML -> text used only when the readability pipeline (jsdom) cannot be loaded in this deployment. */
export function fallbackExtract(html: string, url: string, maxChars: number): Pick<WebPage, 'title' | 'markdown' | 'links' | 'truncated'> {
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
  const body = html
    .replace(/<(script|style|noscript|template|svg|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n');
  const text = decodeEntities(body.replace(/<[^>]*>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  const links: { text: string; href: string }[] = [];
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      links.push({ text: stripTags(match[2] ?? ''), href: new URL(decodeEntities(match[1] ?? ''), url).href });
    } catch {
      // not a usable link
    }
    if (links.length >= 50) break;
  }
  return {
    title,
    markdown: text.slice(0, maxChars),
    links,
    truncated: text.length > maxChars,
  };
}

export interface WebServiceOptions {
  /** Defaults to DuckDuckGo unless `config.webSearch === 'none'` or test mode. `null` disables search. */
  searchProvider?: SearchProvider | null;
}

/**
 * The agent's `WebPort`. `fetchReadable` is SSRF-safe (see `safeFetch`) and honors the user's network policy; `search` is
 * offered only when a provider is configured (off in test mode and with `WEB_SEARCH=none`).
 */
export class WebServiceImpl implements WebPort {
  search?: (ctx: RunContext, query: string, options?: { limit?: number }) => Promise<WebSearchResult[]>;
  readonly #limiter = new SlidingWindowLimiter(SEARCH_LIMIT_PER_MINUTE, 60_000);

  constructor(
    private readonly hub: HubContext,
    options: WebServiceOptions = {},
  ) {
    const provider =
      options.searchProvider !== undefined
        ? options.searchProvider
        : hub.config.testMode || hub.config.webSearch === 'none'
          ? null
          : new DuckDuckGoProvider((url, signal) => this.#fetchPublicHtml(url, signal));
    if (provider) {
      this.search = async (ctx, query, opts) => {
        if (!this.#limiter.take(ctx.userId)) {
          throw new BotdeskError('rate_limited', 'Too many searches in a short time. Wait a moment and try again.', 429);
        }
        try {
          return await provider.search(query, Math.min(Math.max(opts?.limit ?? 6, 1), 10), ctx.signal);
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          if (error instanceof BotdeskError) throw error;
          throw new BotdeskError('internal', `Web search failed: ${errorText(error, 120)}`, 502);
        }
      };
    }
  }

  async fetchReadable(ctx: RunContext, url: string, options: { maxChars?: number } = {}): Promise<WebPage> {
    const maxChars = Math.min(Math.max(options.maxChars ?? DEFAULT_MAX_CHARS, 500), HARD_MAX_CHARS);
    const settings = await this.hub.users.getSettings(ctx.userId);
    const enforcer = new NetworkPolicyEnforcer(settings.networkPolicy, { allowPrivateHosts: this.hub.config.computer.allowPrivateHosts });
    const page = await safeFetch(url, { enforcer, signal: ctx.signal });
    const contentType = page.contentType.toLowerCase();
    const text = decodeBody(page.body, page.contentType);

    if (/html/.test(contentType) || (!contentType && /^\s*</.test(text))) {
      try {
        const extracted = extractMarkdown({ html: text, url: page.finalUrl, maxChars });
        return {
          url,
          finalUrl: page.finalUrl,
          title: extracted.title,
          markdown: extracted.markdown,
          links: extracted.links,
          truncated: extracted.truncated || page.truncated,
          status: page.status,
        };
      } catch (error) {
        this.hub.log.warn({ err: errorText(error) }, 'readable extraction failed; using the plain-text fallback');
        const fallback = fallbackExtract(text, page.finalUrl, maxChars);
        return { url, finalUrl: page.finalUrl, ...fallback, truncated: fallback.truncated || page.truncated, status: page.status };
      }
    }
    if (/^text\//.test(contentType) || /json|xml/.test(contentType)) {
      return {
        url,
        finalUrl: page.finalUrl,
        title: '',
        markdown: text.slice(0, maxChars),
        links: [],
        truncated: text.length > maxChars || page.truncated,
        status: page.status,
      };
    }
    throw new BotdeskError('bad_request', `That address returned ${contentType || 'an unknown type'}, which cannot be read as text.`, 415);
  }

  /** The search provider talks to a fixed public host, whatever the user's policy says about their computer. */
  async #fetchPublicHtml(url: string, signal?: AbortSignal): Promise<{ status: number; html: string }> {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY);
    const page = await safeFetch(url, { enforcer, ...(signal ? { signal } : {}), maxBytes: 1024 * 1024 });
    return { status: page.status, html: decodeBody(page.body, page.contentType) };
  }
}
