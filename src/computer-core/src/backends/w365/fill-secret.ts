/**
 * SECURITY CRITICAL: entering a secret into an Edge page of the Cloud PC.
 *
 * Invariants (each has a test):
 *  - Domain binding first. Nothing is typed unless the registrable domain of the tab (`browser_get_url`) AND of the document
 *    that owns the focused element is in `allowedDomains`. Before that only Hub-side reads (and the click that focuses a
 *    `ref`) happen. A focused iframe is refused: its document cannot be inspected from the page.
 *  - `kind: 'password'` is typed only into `input[type=password]`, verified by a Hub-side `browser_eval_js` probe of the
 *    focused element.
 *  - The value is typed with the DOM tool `browser_type` (never with `type_text`, which pastes through the clipboard by
 *    default) and `Secret.reveal()` is called only in that call. Before it, a Hub-authored expression empties the field
 *    (the tool's documentation does not say whether it replaces or appends); that expression carries no secret. The value
 *    then transits to the Cloud PC (this back-end has no server-side secret store, so `secretName` is ignored).
 *  - The value never appears in a result, an error, an event or a log. Service errors are never passed through (their text
 *    can echo arguments); every failure maps to a fixed message.
 */
import { randomUUID } from 'node:crypto';
import type { SecretFillRequest, SecretFillResult } from '@botdesk/shared';
import { isDomainAllowed, originOf } from '../../domain-binding';
import { evalScript } from './edge';
import type { EdgeContext } from './edge';
import { W365Error } from './errors';
import { desktopKeys } from './input';
import { activeTagExpression, clearTaggedExpression, tagSelector, untagExpression } from './page-scripts';
import { textOf } from './results';
import type { BackendLogger } from './types';
import { isRecord } from './util';

const REF_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

const MESSAGES = {
  domain: 'The page is not on a domain this secret may be used on.',
  password: 'The target is not a password field.',
  notEditable: 'The target element is not an editable field.',
  focusNotEditable: 'The focused element is not an editable field.',
  noFocus: 'No input field is focused.',
  frameFocus: 'The focused element is inside a frame, which cannot be inspected.',
  missing: 'The element reference was not found. Take a new snapshot.',
  noSnapshot: 'Take a snapshot first and use a ref from it.',
  inspect: 'The page could not be inspected, so the secret was not entered.',
  address: 'The page address could not be read, so the secret was not entered.',
  typed: 'The value could not be entered into the field.',
  noValue: 'A secret value is required.',
  append: 'Appending to a field is not supported by this backend.',
  generic: 'The secret could not be entered.',
} as const;

function fail(reason: NonNullable<SecretFillResult['reason']>, message: string, origin?: string): SecretFillResult {
  return origin === undefined ? { ok: false, reason, message } : { ok: false, reason, origin, message };
}

interface FocusedField {
  url: string;
  origin: string;
  isPassword: boolean;
  editable: boolean;
}

type Probe = { kind: 'field'; field: FocusedField } | { kind: 'none' } | { kind: 'frame' } | { kind: 'unavailable' };

async function probeFocused(ctx: EdgeContext, nonce: string): Promise<Probe> {
  let value: unknown;
  try {
    value = await evalScript(ctx, activeTagExpression(nonce));
  } catch {
    return { kind: 'unavailable' };
  }
  if (!isRecord(value)) return { kind: 'unavailable' };
  if (value['ok'] === true && typeof value['url'] === 'string' && typeof value['origin'] === 'string') {
    return { kind: 'field', field: { url: value['url'], origin: value['origin'], isPassword: value['isPassword'] === true, editable: value['editable'] === true } };
  }
  return value['reason'] === 'frame' ? { kind: 'frame' } : { kind: 'none' };
}

export interface FillHooks {
  logger: BackendLogger;
  /** Presses Enter in the browser. */
  pressEnter(): Promise<void>;
}

export async function fillSecretIntoPage(ctx: EdgeContext, req: SecretFillRequest, hooks: FillHooks): Promise<SecretFillResult> {
  if (typeof (req.value as { reveal?: unknown } | undefined)?.reveal !== 'function') return fail('unsupported', MESSAGES.noValue);
  const ref = req.ref;
  if (ref !== undefined && (typeof ref !== 'string' || !REF_PATTERN.test(ref))) return fail('target_not_found', 'The element reference is not valid.');
  if (req.clearFirst === false && !ctx.catalog.supports('browser_type', 'clear')) return fail('unsupported', MESSAGES.append);

  // 1. The tab's address, before the page or the element is touched.
  let tabUrl: string;
  try {
    tabUrl = textOf(await ctx.call('browser_get_url', {}, { idempotent: true })).trim();
  } catch {
    return fail('unsupported', MESSAGES.address);
  }
  if (!isDomainAllowed(tabUrl, req.allowedDomains)) return fail('domain_mismatch', MESSAGES.domain, originOf(tabUrl));

  // 2. Focus the element behind the ref (a click), then inspect and tag the focused element.
  if (ref !== undefined) {
    const snapshotId = ctx.snapshotId();
    if (!snapshotId) return fail('target_not_found', MESSAGES.noSnapshot);
    try {
      await ctx.call('browser_click_ref', { snapshotId, ref, button: 'Left', clickCount: 1 });
    } catch {
      return fail('target_not_found', MESSAGES.missing);
    }
  }
  const nonce = randomUUID().replace(/-/g, '');
  const probe = await probeFocused(ctx, nonce);
  const tagged = probe.kind === 'field';
  try {
    switch (probe.kind) {
      case 'unavailable':
        return fail('unsupported', MESSAGES.inspect);
      case 'frame':
        return fail('no_focused_input', MESSAGES.frameFocus);
      case 'none':
        return ref !== undefined ? fail('target_not_found', MESSAGES.missing) : fail('no_focused_input', MESSAGES.noFocus);
      default:
        break;
    }
    const { field } = probe;
    const judged = /^https?:/i.test(field.url) ? field.url : field.origin;
    const origin = originOf(judged);
    // (a) Domain binding against the document that owns the element.
    if (judged === 'null' || !isDomainAllowed(judged, req.allowedDomains)) return fail('domain_mismatch', MESSAGES.domain, origin);
    // (b) Passwords go only into password fields.
    if (req.kind === 'password' && !field.isPassword) return fail('not_password_field', MESSAGES.password, origin);
    if (!field.editable) {
      return ref !== undefined ? fail('target_not_found', MESSAGES.notEditable, origin) : fail('no_focused_input', MESSAGES.focusNotEditable, origin);
    }
    // (c) Start from an empty field (the typing tool may append), then type with the DOM tool. Errors are swallowed on
    // purpose: their text can echo call arguments. Nothing secret has been sent before `reveal()` below.
    try {
      if (req.clearFirst !== false && (await evalScript(ctx, clearTaggedExpression(nonce))) !== 'ok') return fail('unsupported', MESSAGES.typed, origin);
      const args: Record<string, unknown> = { selector: tagSelector(nonce), text: req.value.reveal() };
      if (req.clearFirst === false) args['clear'] = false;
      await ctx.call('browser_type', args);
      if (req.submit) await hooks.pressEnter();
    } catch {
      return fail('unsupported', MESSAGES.typed, origin);
    }
    return { ok: true, origin };
  } catch {
    // Deliberately drops the error: its text could echo what was being typed.
    return fail('unsupported', MESSAGES.generic);
  } finally {
    if (tagged) {
      await evalScript(ctx, untagExpression(nonce)).catch((error: unknown) => {
        hooks.logger('debug', 'Could not remove the temporary fill tag', { reason: error instanceof W365Error ? error.kind : 'unknown' });
      });
    }
  }
}

/** Presses Enter: in-page when the catalog has the tool, else on the desktop with Edge in front. */
export async function pressEnter(ctx: EdgeContext): Promise<void> {
  if (ctx.catalog.has('browser_press_keys')) {
    await ctx.call('browser_press_keys', { keys: ['Enter'] });
    return;
  }
  await ctx.call('focus_browser', {}, { idempotent: true });
  await ctx.call('press_keys', { keys: desktopKeys(['Enter']) });
}
