/**
 * Hub-authored JavaScript for `browser_eval_js` (an expression evaluated in the Edge page; the result comes back as a string).
 *
 * SECURITY: these are the ONLY expressions the back-end ever evaluates. No public method accepts code from a caller;
 * caller-controlled values (a selector, text to wait for) are embedded as JSON string literals (data, never code). The
 * expressions return classifications and page metadata, never field values. Each starts with a block comment marker so
 * test doubles can recognize it.
 */

export const SCRIPT_MARKERS = {
  activeTag: 'botdesk:w365-active-tag',
  untag: 'botdesk:w365-untag',
  clear: 'botdesk:w365-clear',
  textPresent: 'botdesk:w365-text-present',
  links: 'botdesk:w365-links',
} as const;

export const FILL_ATTRIBUTE = 'data-botdesk-fill';

/** Tags the focused element (open shadow roots included) and describes it. Main frame only: a focused iframe is refused. */
export function activeTagExpression(nonce: string): string {
  return `/*${SCRIPT_MARKERS.activeTag}*/ (() => {
  try {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!el || el === document.body || el === document.documentElement) return JSON.stringify({ ok: false, reason: 'none' });
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return JSON.stringify({ ok: false, reason: 'frame' });
    el.setAttribute(${JSON.stringify(FILL_ATTRIBUTE)}, ${JSON.stringify(nonce)});
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const tag = el.tagName;
    const type = tag === 'INPUT' ? (el.type || 'text').toLowerCase() : '';
    let editable;
    if (tag === 'TEXTAREA') editable = !el.disabled && !el.readOnly;
    else if (tag === 'INPUT') editable = ['text', 'password', 'email', 'tel', 'url', 'search', 'number', ''].includes(type) && !el.disabled && !el.readOnly;
    else editable = el.isContentEditable === true;
    return JSON.stringify({ ok: true, url: doc.location.href, origin: (view && view.origin) || doc.location.origin, tag: tag, type: type, isPassword: type === 'password', editable: editable });
  } catch (error) {
    return JSON.stringify({ ok: false, reason: 'error' });
  }
})()`;
}

/** CSS selector for the element tagged by `activeTagExpression(nonce)`. */
export function tagSelector(nonce: string): string {
  return `[${FILL_ATTRIBUTE}="${nonce}"]`;
}

/** Removes the temporary tag. */
export function untagExpression(nonce: string): string {
  return `/*${SCRIPT_MARKERS.untag}*/ (() => {
  try {
    const el = document.querySelector(${JSON.stringify(tagSelector(nonce))});
    if (el) el.removeAttribute(${JSON.stringify(FILL_ATTRIBUTE)});
  } catch (error) { /* the element is gone */ }
  return 'ok';
})()`;
}

/**
 * Empties the tagged field and tells the page's framework about it, so the typing tool (`browser_type`, whose documentation
 * does not say whether it replaces or appends) always starts from an empty field. Carries no secret. `'ok'` when cleared.
 */
export function clearTaggedExpression(nonce: string): string {
  return `/*${SCRIPT_MARKERS.clear}*/ (() => {
  try {
    const el = document.querySelector(${JSON.stringify(tagSelector(nonce))});
    if (!el) return 'missing';
    if (el.isContentEditable) {
      el.textContent = '';
    } else {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (descriptor && descriptor.set) descriptor.set.call(el, ''); else el.value = '';
    }
    if (typeof Event === 'function' && typeof el.dispatchEvent === 'function') el.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  } catch (error) {
    return 'error';
  }
})()`;
}

/** `'true'` / `'false'`: whether the page text contains `text`. */
export function textPresentExpression(text: string): string {
  return `/*${SCRIPT_MARKERS.textPresent}*/ (() => {
  try { return String(((document.body && document.body.innerText) || '').includes(${JSON.stringify(text)})); } catch (error) { return 'false'; }
})()`;
}

/** JSON array of `{text, href}` for the page's http(s)/mailto links (same-page anchors skipped). */
export function linksExpression(maxLinks: number): string {
  return `/*${SCRIPT_MARKERS.links}*/ (() => {
  try {
    const seen = new Set();
    const links = [];
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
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
      if (links.length >= ${maxLinks}) break;
    }
    return JSON.stringify(links);
  } catch (error) {
    return '[]';
  }
})()`;
}

/** Which Hub-side expression a source is, from its leading marker (test doubles use this). */
export function scriptMarker(source: string): string | undefined {
  return /^\s*\/\*(botdesk:[a-z0-9-]+)\*\//.exec(source)?.[1];
}
