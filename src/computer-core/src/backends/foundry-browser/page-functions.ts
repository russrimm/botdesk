/**
 * Hub-authored JavaScript that runs inside the managed browser through `browser_evaluate`.
 *
 * SECURITY (read before editing):
 *  - These sources are the ONLY code ever sent to `browser_evaluate`. No public method of the back-end accepts code from
 *    a caller, and `browser_run_code` is never called.
 *  - Caller-controlled values (a CSS selector, a secret NAME) are embedded as JSON string literals: data, never code.
 *  - The functions never return field values. They return classifications (`sensitive`, `isPassword`, `literal`) and
 *    page metadata. The only function that returns page text is the extract function, which reads `innerText` (that does
 *    not include `<input>` values).
 *  - Each source starts with a block comment marker so test doubles can recognize it. Block comments only: the service
 *    may wrap the source in parentheses.
 */

export const PAGE_FUNCTION_MARKERS = {
  fieldProbe: 'botdesk:field-probe',
  activeTag: 'botdesk:active-tag',
  untag: 'botdesk:untag',
  markSecret: 'botdesk:mark-secret',
  literalEcho: 'botdesk:literal-echo',
  pageInfo: 'botdesk:page-info',
  extract: 'botdesk:extract',
} as const;

/** The attribute that temporarily tags the focused element so `browser_type` can address it. */
export const FILL_ATTRIBUTE = 'data-botdesk-fill';

const SECRET_SYMBOL = "Symbol.for('botdesk.secret')";

const FIELD_PROBE_BODY = `(el) => {
  try {
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const tag = el.tagName;
    const type = tag === 'INPUT' ? (el.type || 'text').toLowerCase() : '';
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
    let editable;
    if (tag === 'TEXTAREA') editable = !el.disabled && !el.readOnly;
    else if (tag === 'INPUT') editable = ['text', 'password', 'email', 'tel', 'url', 'search', 'number', ''].includes(type) && !el.disabled && !el.readOnly;
    else editable = el.isContentEditable === true;
    const sensitive = type === 'password' || el[${SECRET_SYMBOL}] === true || /(^|\\s)(one-time-code|current-password|new-password|cc-number|cc-csc|cc-exp)/.test(autocomplete);
    return JSON.stringify({ ok: true, url: doc.location.href, origin: (view && view.origin) || doc.location.origin, tag: tag, type: type, isPassword: type === 'password', sensitive: sensitive, editable: editable });
  } catch (error) {
    return JSON.stringify({ ok: false });
  }
}`;

/** Receives the target element. Describes the document that owns it and whether it is a password or sensitive field. */
export const FIELD_PROBE_FUNCTION = `/*${PAGE_FUNCTION_MARKERS.fieldProbe}*/ ${FIELD_PROBE_BODY}`;

/** Tags the focused element (open shadow roots included) and describes it. Main frame only: a focused iframe is refused. */
export function activeTagFunction(nonce: string): string {
  return `/*${PAGE_FUNCTION_MARKERS.activeTag}*/ () => {
  try {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!el || el === document.body || el === document.documentElement) return JSON.stringify({ ok: false, reason: 'none' });
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return JSON.stringify({ ok: false, reason: 'frame' });
    el.setAttribute(${JSON.stringify(FILL_ATTRIBUTE)}, ${JSON.stringify(nonce)});
    return (${FIELD_PROBE_BODY})(el);
  } catch (error) {
    return JSON.stringify({ ok: false, reason: 'error' });
  }
}`;
}

/** CSS selector for the element tagged by `activeTagFunction(nonce)`. */
export function tagSelector(nonce: string): string {
  return `[${FILL_ATTRIBUTE}="${nonce}"]`;
}

/** Removes the temporary tag and optionally marks the element as holding a secret (snapshots then redact its value). */
export function untagFunction(markSecret: boolean): string {
  return `/*${PAGE_FUNCTION_MARKERS.untag}*/ (el) => {
  try {
    el.removeAttribute(${JSON.stringify(FILL_ATTRIBUTE)});
    ${markSecret ? `el[${SECRET_SYMBOL}] = true;` : ''}
  } catch (error) { /* the element is gone */ }
  return 'ok';
}`;
}

export const MARK_SECRET_FUNCTION = `/*${PAGE_FUNCTION_MARKERS.markSecret}*/ (el) => {
  try { el[${SECRET_SYMBOL}] = true; } catch (error) { /* the element is gone */ }
  return 'ok';
}`;

/** Reports whether the field holds exactly this secret NAME, i.e. the secret store did not substitute it. */
export function literalEchoFunction(secretName: string): string {
  return `/*${PAGE_FUNCTION_MARKERS.literalEcho}*/ (el) => {
  try {
    return JSON.stringify({ literal: typeof el.value === 'string' && el.value === ${JSON.stringify(secretName)} });
  } catch (error) {
    return JSON.stringify({ literal: false, error: true });
  }
}`;
}

export const PAGE_INFO_FUNCTION = `/*${PAGE_FUNCTION_MARKERS.pageInfo}*/ () => JSON.stringify({ url: location.href, title: document.title })`;

export interface ExtractFunctionOptions {
  /** CSS selector scoping the read; the first match is used. */
  selector?: string;
  maxChars: number;
  maxLinks: number;
}

/** Reads `innerText` and the links of the page (or of one element). HUB-SIDE ONLY: its output goes to `extract()`. */
export function extractFunction(options: ExtractFunctionOptions): string {
  const selector = options.selector ? JSON.stringify(options.selector) : 'null';
  return `/*${PAGE_FUNCTION_MARKERS.extract}*/ () => {
  try {
    const selector = ${selector};
    const root = selector ? document.querySelector(selector) : document.body;
    if (!root) return JSON.stringify({ missing: true, url: location.href, title: document.title });
    const raw = root.innerText || root.textContent || '';
    const text = raw.length > ${options.maxChars * 2} ? raw.slice(0, ${options.maxChars * 2}) : raw;
    const seen = new Set();
    const links = [];
    for (const a of Array.from(root.querySelectorAll('a[href]'))) {
      let url;
      try { url = new URL(a.getAttribute('href'), document.baseURI); } catch (error) { continue; }
      if (!/^(https?:|mailto:)$/.test(url.protocol)) continue;
      const href = url.href;
      if (href.split('#')[0] === location.href.split('#')[0] && href.includes('#')) continue;
      const label = ((a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim() || href;
      const key = href + '\\n' + label;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ text: label, href: href });
      if (links.length >= ${options.maxLinks}) break;
    }
    return JSON.stringify({ url: location.href, title: document.title, text: text, links: links, truncated: raw.length > text.length });
  } catch (error) {
    return JSON.stringify({ error: true, url: location.href, title: document.title });
  }
}`;
}

/** Which Hub-side function a source is, from its leading marker (test doubles use this). */
export function pageFunctionMarker(source: string): string | undefined {
  const match = /^\s*\/\*(botdesk:[a-z-]+)\*\//.exec(source);
  return match?.[1];
}
