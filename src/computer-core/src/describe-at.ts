/**
 * `describeAt`: what is under a coordinate? Runs inside the page (as a plain string, so no transpiler helpers
 * leak into the page context) and uses `document.elementFromPoint`.
 *
 * Same-origin iframes are drilled into. For cross-origin iframes the iframe element itself is reported.
 * Values of form controls are never read; the only text taken from controls is the label of buttons.
 */
import type { Page } from 'playwright';
import type { TargetDescription } from '@botdesk/shared';

const DESCRIBE_AT_SCRIPT = String.raw`(point) => {
  const MAX = 200;
  const clip = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > MAX ? t.slice(0, MAX - 1) + '\u2026' : t;
  };
  let doc = document;
  let x = point.x;
  let y = point.y;
  const hitTest = (d, px, py) => {
    let found = d.elementFromPoint(px, py);
    for (let i = 0; i < 8 && found && found.shadowRoot; i++) {
      const inner = found.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === found) break;
      found = inner;
    }
    return found;
  };
  let el = hitTest(doc, x, y);
  for (let depth = 0; depth < 6 && el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME'); depth++) {
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) break; // cross-origin: report the iframe element only
    const rect = el.getBoundingClientRect();
    x = x - rect.left - el.clientLeft;
    y = y - rect.top - el.clientTop;
    const hit = hitTest(inner, x, y);
    if (!hit) break;
    doc = inner;
    el = hit;
  }
  if (!el) return null;

  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[role=tab],[role=switch],[role=option],[onclick]';
  let target = el.closest(INTERACTIVE) || el;
  if (target.tagName === 'LABEL' && target.control) target = target.control;

  const tag = target.tagName.toLowerCase();
  const typeAttr = target.getAttribute('type');
  const inputType = tag === 'input' ? (typeAttr || 'text').toLowerCase() : null;

  const implicitRole = () => {
    switch (tag) {
      case 'a': return target.hasAttribute('href') ? 'link' : undefined;
      case 'button': return 'button';
      case 'select': return (target.multiple || target.size > 1) ? 'listbox' : 'combobox';
      case 'textarea': return 'textbox';
      case 'img': return target.getAttribute('alt') === '' ? 'presentation' : 'img';
      case 'iframe': return undefined;
      case 'nav': return 'navigation';
      case 'main': return 'main';
      case 'form': return 'form';
      case 'ul': case 'ol': return 'list';
      case 'li': return 'listitem';
      case 'table': return 'table';
      case 'input': {
        if (inputType === 'checkbox' || inputType === 'radio') return inputType;
        if (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image' || inputType === 'file') return 'button';
        if (inputType === 'range') return 'slider';
        if (inputType === 'number') return 'spinbutton';
        if (inputType === 'search') return 'searchbox';
        if (inputType === 'hidden') return undefined;
        return 'textbox';
      }
      default:
        return /^h[1-6]$/.test(tag) ? 'heading' : undefined;
    }
  };
  const explicitRole = (target.getAttribute('role') || '').trim().split(/\s+/)[0];
  const role = explicitRole || implicitRole();

  const nameOf = () => {
    const aria = target.getAttribute('aria-label');
    if (aria && aria.trim()) return aria;
    const labelledBy = target.getAttribute('aria-labelledby');
    if (labelledBy) {
      const joined = labelledBy.split(/\s+/).map((id) => { const n = target.ownerDocument.getElementById(id); return n ? n.textContent : ''; }).join(' ').trim();
      if (joined) return joined;
    }
    if (target.labels && target.labels.length) {
      const joined = Array.from(target.labels).map((l) => l.textContent).join(' ').trim();
      if (joined) return joined;
    }
    if (tag === 'input') {
      if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') return target.value || inputType;
      if (inputType === 'image') return target.alt || target.title || 'image';
      return target.placeholder || target.title || target.name || '';
    }
    if (tag === 'textarea' || tag === 'select') return target.placeholder || target.title || target.name || '';
    if (tag === 'img') return target.alt || target.title || '';
    if (tag === 'iframe' || tag === 'frame') return target.title || target.name || '';
    return (target.innerText || target.textContent || '').trim() || target.title || '';
  };

  const isControl = tag === 'input' || tag === 'textarea' || tag === 'select';
  const text = isControl ? '' : clip(target.innerText || target.textContent);

  const form = target.form || target.closest('form');
  const isButton = tag === 'button';
  const buttonType = isButton ? (typeAttr || '').toLowerCase() : '';
  const isSubmit =
    (isButton && (buttonType === 'submit' || (typeAttr === null && !!form))) ||
    (tag === 'input' && (inputType === 'submit' || inputType === 'image'));

  const resolve = (value) => {
    try { return new URL(value, target.ownerDocument.baseURI).href; } catch (e) { return value; }
  };
  const anchor = target.closest('a[href]');
  let href;
  if (anchor) href = anchor.href;
  else if (tag === 'iframe' || tag === 'frame') href = target.src || undefined;

  let formAction;
  let formMethod;
  if (form) {
    const submitter = (isButton || tag === 'input') && isSubmit ? target : null;
    const action = (submitter && submitter.getAttribute('formaction')) || form.getAttribute('action');
    formAction = resolve(action === null || action === '' ? target.ownerDocument.location.href : action);
    formMethod = ((submitter && submitter.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toLowerCase();
  }

  return {
    origin: target.ownerDocument.location.origin,
    url: target.ownerDocument.location.href,
    tag,
    role: role || undefined,
    name: clip(nameOf()) || undefined,
    text: text || undefined,
    type: inputType || (isButton ? (buttonType || 'submit') : undefined),
    href,
    formAction,
    formMethod,
    isSubmit,
    isPassword: inputType === 'password',
    isFileInput: inputType === 'file',
  };
}`;

export async function describeAtPoint(page: Page, x: number, y: number): Promise<TargetDescription | null> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  // Called as an IIFE expression: x and y are finite numbers, so embedding them as JSON is safe.
  const result = (await page.evaluate(`(${DESCRIBE_AT_SCRIPT})(${JSON.stringify({ x, y })})`)) as TargetDescription | null;
  if (!result) return null;
  // Drop undefined keys so the object round-trips as JSON.
  return Object.fromEntries(Object.entries(result).filter(([, v]) => v !== undefined && v !== null)) as unknown as TargetDescription;
}
