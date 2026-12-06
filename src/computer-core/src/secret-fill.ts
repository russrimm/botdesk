/**
 * SECURITY CRITICAL: typing a secret into a page.
 *
 * Invariants (each has a test):
 *  - The value is `reveal()`ed only at the last moment, in this function, and never stored, logged, returned,
 *    put in an event, or embedded in an error. Playwright error text is never passed through.
 *  - The secret is typed only if the registrable domain of the document that OWNS the target element (the frame's
 *    own URL, not just the top page) is in `allowedDomains`.
 *  - `kind: 'password'` is typed only into `input[type=password]`.
 *  - Frames without a web URL (about:blank, srcdoc, data:, blob:) are judged by their inherited origin; opaque
 *    origins are refused.
 */
import type { ElementHandle, Frame, Page } from 'playwright';
import type { SecretFillRequest, SecretFillResult } from '@botdesk/shared';
import { isDomainAllowed, originOf } from './domain-binding';

/** Matches `^(f\d+)?e\d+$`, the shape of Playwright aria refs (frame prefix optional). */
const REF_PATTERN = /^(?:f\d+)?e\d+$/;

interface FieldInfo {
  url: string;
  origin: string;
  isPassword: boolean;
  editable: boolean;
}

interface Located {
  handle: ElementHandle<Element>;
  frame: Frame;
}

/**
 * Playwright prints every call's arguments, including `fill(value)`, when `DEBUG=pw:api` (or `pw:protocol`, or `*`)
 * is set, and `PWDEBUG` opens an inspector that shows them. Follows the `debug` package's pattern rules:
 * comma/space separated, `*` wildcards, `-` prefix to skip.
 */
export function isPlaywrightDebugLoggingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const pwdebug = (env.PWDEBUG ?? '').trim().toLowerCase();
  if (pwdebug !== '' && pwdebug !== '0' && pwdebug !== 'false') return true;
  const patterns = (env.DEBUG ?? '').split(/[\s,]+/).filter(Boolean);
  const toRegex = (pattern: string): RegExp =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  const enabled = patterns.filter((p) => !p.startsWith('-')).map(toRegex);
  const skipped = patterns.filter((p) => p.startsWith('-')).map((p) => toRegex(p.slice(1)));
  return ['pw:api', 'pw:protocol'].some((ns) => enabled.some((r) => r.test(ns)) && !skipped.some((r) => r.test(ns)));
}

export function isValidRef(ref: string): boolean {
  return REF_PATTERN.test(ref);
}

async function locateByRef(page: Page, ref: string): Promise<Located | SecretFillResult> {
  if (!isValidRef(ref)) return { ok: false, reason: 'target_not_found', message: 'The element reference is not valid.' };
  const locator = page.locator(`aria-ref=${ref}`);
  if ((await locator.count()) === 0) {
    return { ok: false, reason: 'target_not_found', message: 'The element reference was not found. Take a new snapshot.' };
  }
  const handle = await locator.elementHandle({ timeout: 2000 });
  if (!handle) return { ok: false, reason: 'target_not_found', message: 'The element is no longer available.' };
  const frame = await handle.ownerFrame();
  if (!frame) {
    await handle.dispose();
    return { ok: false, reason: 'target_not_found', message: 'The element is no longer attached to a frame.' };
  }
  return { handle, frame };
}

/** The focused element of the deepest focused frame (drills through iframes and open shadow roots). */
async function locateFocused(page: Page): Promise<Located | null> {
  let frame: Frame = page.mainFrame();
  for (let depth = 0; depth < 8; depth++) {
    const active = await frame.evaluateHandle(() => {
      let el: Element | null = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return el;
    });
    const handle = active.asElement();
    if (!handle) {
      await active.dispose();
      return null;
    }
    const tag = await handle.evaluate((el) => el.tagName);
    if (tag === 'IFRAME' || tag === 'FRAME') {
      const child = await handle.contentFrame();
      await handle.dispose();
      if (!child) return null;
      frame = child;
      continue;
    }
    if (tag === 'BODY' || tag === 'HTML') {
      await handle.dispose();
      return null;
    }
    return { handle, frame };
  }
  return null;
}

async function inspect(handle: ElementHandle<Element>, fallbackUrl: string): Promise<FieldInfo> {
  try {
    return await handle.evaluate((el) => {
      const tag = el.tagName;
      const type = tag === 'INPUT' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : '';
      let editable: boolean;
      if (tag === 'TEXTAREA') {
        editable = !(el as HTMLTextAreaElement).disabled && !(el as HTMLTextAreaElement).readOnly;
      } else if (tag === 'INPUT') {
        const textual = ['text', 'password', 'email', 'tel', 'url', 'search', 'number', ''];
        editable = textual.includes(type) && !(el as HTMLInputElement).disabled && !(el as HTMLInputElement).readOnly;
      } else {
        editable = (el as HTMLElement).isContentEditable === true;
      }
      const loc = el.ownerDocument.location;
      return { url: loc.href, origin: loc.origin, isPassword: type === 'password', editable };
    });
  } catch {
    return { url: fallbackUrl, origin: 'null', isPassword: false, editable: false };
  }
}

/** The URL whose registrable domain is judged: the document URL for web pages, else the inherited origin. */
function effectiveUrl(info: FieldInfo): string {
  return /^https?:/i.test(info.url) ? info.url : info.origin;
}

/**
 * Last check before typing: the element is still attached to the same document (and still focused when the text is
 * inserted blindly at the focus). Narrows the window in which a page could navigate between check and typing.
 */
async function stillSafeToType(handle: ElementHandle<Element>, expectedUrl: string, needsFocus: boolean): Promise<boolean> {
  try {
    const now = await handle.evaluate((el) => ({
      url: el.ownerDocument.location.href,
      connected: el.isConnected,
      focused: (el.getRootNode() as Document | ShadowRoot).activeElement === el,
    }));
    return now.connected && now.url === expectedUrl && (!needsFocus || now.focused);
  } catch {
    return false;
  }
}

export async function fillSecretIntoPage(page: Page, req: SecretFillRequest): Promise<SecretFillResult> {
  let located: Located | null;
  try {
    if (req.ref !== undefined) {
      const byRef = await locateByRef(page, req.ref);
      if ('ok' in byRef) return byRef;
      located = byRef;
    } else {
      located = await locateFocused(page);
      if (!located) return { ok: false, reason: 'no_focused_input', message: 'No input field is focused.' };
    }
  } catch {
    return { ok: false, reason: 'target_not_found', message: 'The target element could not be inspected.' };
  }

  const { handle, frame } = located;
  try {
    const info = await inspect(handle, frame.url());
    const judged = effectiveUrl(info);
    const origin = originOf(judged);

    // (a) Domain binding against the frame that owns the element.
    if (!isDomainAllowed(judged, req.allowedDomains)) {
      return { ok: false, reason: 'domain_mismatch', origin, message: 'The page is not on a domain this secret may be used on.' };
    }
    // (b) Passwords go only into password fields.
    if (req.kind === 'password' && !info.isPassword) {
      return { ok: false, reason: 'not_password_field', origin, message: 'The target is not a password field.' };
    }
    if (!info.editable) {
      return req.ref !== undefined
        ? { ok: false, reason: 'target_not_found', origin, message: 'The target element is not an editable field.' }
        : { ok: false, reason: 'no_focused_input', origin, message: 'The focused element is not an editable field.' };
    }

    // (d) Inject. The value is revealed inline, as the argument of the call that types it. Playwright errors are
    // swallowed on purpose: their text can echo call arguments.
    const changed: SecretFillResult = {
      ok: false,
      reason: 'target_not_found',
      origin,
      message: 'The page changed before the secret could be entered.',
    };
    try {
      if (req.ref !== undefined && req.clearFirst !== false) {
        if (!(await stillSafeToType(handle, info.url, false))) return changed;
        await handle.fill(req.value.reveal(), { timeout: 5000 });
      } else {
        if (req.ref !== undefined) await handle.focus();
        if (req.clearFirst) {
          await handle.evaluate((el) => {
            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
              el.select();
            } else {
              const range = document.createRange();
              range.selectNodeContents(el);
              const selection = window.getSelection();
              selection?.removeAllRanges();
              selection?.addRange(range);
            }
          });
        } else if (req.ref !== undefined) {
          await page.keyboard.press('End');
        }
        if (!(await stillSafeToType(handle, info.url, true))) return changed;
        await page.keyboard.insertText(req.value.reveal());
      }
      if (req.kind !== 'username') {
        await handle
          .evaluate((el) => {
            (el as unknown as Record<symbol, unknown>)[Symbol.for('botdesk.secret')] = true;
          })
          .catch(() => undefined);
      }
      if (req.submit) await page.keyboard.press('Enter');
    } catch {
      return { ok: false, reason: 'unsupported', origin, message: 'The value could not be entered into the field.' };
    }
    return { ok: true, origin };
  } catch {
    return { ok: false, reason: 'target_not_found', message: 'The target element could not be inspected.' };
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}
