/**
 * SECURITY CRITICAL: entering a secret into a page of the managed browser.
 *
 * Invariants (each has a test):
 *  - Domain binding comes first. Nothing is typed unless the registrable domain of the tab AND of the document that owns
 *    the target element (an iframe can differ from the tab) is in `allowedDomains`. Only Hub-side reads happen before.
 *  - `kind: 'password'` is typed only into `input[type=password]`.
 *  - Server-side path (`secretName`): the Hub types only the secret NAME; the workspace's secret store resolves it with its
 *    managed identity and enters the value, so the value never reaches the Hub and `Secret.reveal()` is never called.
 *    Mechanism (the docs say "the agent refers to a credential only by its secret name" and show prompts such as "use the
 *    secret contoso-password for the password field"; they do not document a placeholder syntax): the name is the `text`
 *    argument of `browser_type`. After typing, a Hub-side probe checks that the field does NOT literally hold the name, i.e.
 *    that the store really substituted it. (unvalidated against the live service)
 *  - Value path (no `secretName`): `req.value.reveal()` is the `text` of `browser_type`, over TLS to the managed browser.
 *    The value therefore transits to the vendor's browser; use the secret store to avoid that.
 *  - The value never appears in a result, an error, an event or a log. Service errors are never passed through (their text
 *    can echo arguments); every failure maps to a fixed message.
 */
import { randomUUID } from 'node:crypto';
import type { SecretFillRequest, SecretFillResult } from '@botdesk/shared';
import { isDomainAllowed, originOf } from '../../domain-binding';
import { McpCallError } from './errors';
import {
  FIELD_PROBE_FUNCTION,
  MARK_SECRET_FUNCTION,
  activeTagFunction,
  literalEchoFunction,
  tagSelector,
  untagFunction,
} from './page-functions';
import type { BrowserSession } from './session';
import type { BackendLogger } from './types';
import { isRecord } from './util';

export interface FillContext {
  session: BrowserSession;
  /** A secret store id is configured, so named secrets can be resolved server-side. */
  hasSecretStore: boolean;
  logger: BackendLogger;
}

interface FieldProbe {
  url: string;
  origin: string;
  isPassword: boolean;
  editable: boolean;
}

type ProbeOutcome =
  | { kind: 'field'; field: FieldProbe }
  | { kind: 'missing' }
  | { kind: 'no_focus'; frame: boolean }
  | { kind: 'unavailable' };

const REF_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

const MESSAGES = {
  domain: 'The page is not on a domain this secret may be used on.',
  password: 'The target is not a password field.',
  notEditable: 'The target element is not an editable field.',
  focusNotEditable: 'The focused element is not an editable field.',
  noFocus: 'No input field is focused.',
  frameFocus: 'The focused element is inside a frame; pass its ref instead.',
  missing: 'The element reference was not found. Take a new snapshot.',
  gone: 'The element is no longer available.',
  inspect: 'The page could not be inspected, so the secret was not entered.',
  address: 'The page address could not be read, so the secret was not entered.',
  typed: 'The value could not be entered into the field.',
  noStore: 'No secret store is configured for this browser workspace (set the secret store id).',
  noValue: 'A secret value is required.',
  append: 'Appending to a field is not supported by this backend.',
  notSubstituted: 'The secret store did not enter the named secret. Check that the name is registered for this domain.',
  generic: 'The secret could not be entered.',
} as const;

function fail(reason: NonNullable<SecretFillResult['reason']>, message: string, origin?: string): SecretFillResult {
  return origin === undefined ? { ok: false, reason, message } : { ok: false, reason, origin, message };
}

function parseField(value: unknown): FieldProbe | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined;
  const { url, origin, isPassword, editable } = value;
  if (typeof url !== 'string' || typeof origin !== 'string') return undefined;
  return { url, origin, isPassword: isPassword === true, editable: editable === true };
}

async function probeRef(session: BrowserSession, ref: string): Promise<ProbeOutcome> {
  try {
    const field = parseField(await session.evaluate(FIELD_PROBE_FUNCTION, ref));
    return field ? { kind: 'field', field } : { kind: 'missing' };
  } catch (error) {
    // A selector-like ref that matches nothing (or several elements) is a missing target; anything else is a failed probe.
    if (error instanceof McpCallError && error.kind === 'rejected' && error.code !== 'UnsupportedOperation') return { kind: 'missing' };
    return { kind: 'unavailable' };
  }
}

async function probeFocused(session: BrowserSession, nonce: string): Promise<ProbeOutcome> {
  try {
    const value = await session.evaluate(activeTagFunction(nonce));
    const field = parseField(value);
    if (field) return { kind: 'field', field };
    return { kind: 'no_focus', frame: isRecord(value) && value['reason'] === 'frame' };
  } catch {
    return { kind: 'unavailable' };
  }
}

/** The URL whose registrable domain is judged: the document URL for web pages, else the inherited origin. */
function judgedUrl(field: FieldProbe): string {
  return /^https?:/i.test(field.url) ? field.url : field.origin;
}

export async function fillSecretIntoPage(ctx: FillContext, req: SecretFillRequest): Promise<SecretFillResult> {
  const { session } = ctx;
  const secretName = typeof req.secretName === 'string' && req.secretName !== '' ? req.secretName : undefined;
  if (secretName !== undefined && !ctx.hasSecretStore) return fail('unsupported', MESSAGES.noStore);
  if (secretName === undefined && typeof (req.value as { reveal?: unknown } | undefined)?.reveal !== 'function') {
    return fail('unsupported', MESSAGES.noValue);
  }
  if (req.clearFirst === false) return fail('unsupported', MESSAGES.append);
  const ref = req.ref;
  if (ref !== undefined && (typeof ref !== 'string' || !REF_PATTERN.test(ref))) {
    return fail('target_not_found', 'The element reference is not valid.');
  }

  // 1. The tab's address, before the page or the element is touched.
  let tabUrl: string;
  try {
    tabUrl = (await session.readLocation()).url;
  } catch {
    return fail('unsupported', MESSAGES.address);
  }
  if (!isDomainAllowed(tabUrl, req.allowedDomains)) return fail('domain_mismatch', MESSAGES.domain, originOf(tabUrl));

  // 2. The element: by ref, or the focused element (tagged for the duration of the fill so it can be addressed).
  const nonce = ref === undefined ? randomUUID().replace(/-/g, '') : undefined;
  const probe = ref !== undefined ? await probeRef(session, ref) : await probeFocused(session, nonce ?? '');
  const tagged = probe.kind === 'field' && nonce !== undefined;
  let typed = false;
  const markSecret = req.kind !== 'username';
  try {
    switch (probe.kind) {
      case 'unavailable':
        return fail('unsupported', MESSAGES.inspect);
      case 'missing':
        return fail('target_not_found', MESSAGES.missing);
      case 'no_focus':
        return fail('no_focused_input', probe.frame ? MESSAGES.frameFocus : MESSAGES.noFocus);
      default:
        break;
    }
    const { field } = probe;
    const judged = judgedUrl(field);
    const origin = originOf(judged);
    // (a) Domain binding against the document that owns the element.
    if (judged === 'null' || !isDomainAllowed(judged, req.allowedDomains)) return fail('domain_mismatch', MESSAGES.domain, origin);
    // (b) Passwords go only into password fields.
    if (req.kind === 'password' && !field.isPassword) return fail('not_password_field', MESSAGES.password, origin);
    if (!field.editable) {
      return ref !== undefined ? fail('target_not_found', MESSAGES.notEditable, origin) : fail('no_focused_input', MESSAGES.focusNotEditable, origin);
    }

    const target = ref ?? tagSelector(nonce ?? '');
    // (c) Type. Errors are swallowed on purpose: their text can echo call arguments.
    try {
      if (secretName !== undefined) {
        await session.call('browser_type', { target, text: secretName });
      } else {
        const args: Record<string, unknown> = { target, text: req.value.reveal() };
        if (req.submit) args['submit'] = true;
        await session.call('browser_type', args);
      }
      typed = true;
    } catch (error) {
      const missing = error instanceof McpCallError && error.kind === 'rejected' && error.code === 'ElementNotFound';
      return missing ? fail('target_not_found', MESSAGES.gone, origin) : fail('unsupported', MESSAGES.typed, origin);
    }

    // (d) The store must have substituted the name. If the field holds the literal name, undo and report.
    if (secretName !== undefined) {
      const literal = await holdsLiteralName(session, target, secretName);
      if (literal) {
        await session.call('browser_type', { target, text: '' }).catch(() => undefined);
        return fail('unsupported', MESSAGES.notSubstituted, origin);
      }
      if (req.submit) {
        try {
          await session.call('browser_press_key', { key: 'Enter' });
        } catch {
          return fail('unsupported', MESSAGES.typed, origin);
        }
      }
    }

    // (e) Later snapshots must not print what was filled (except usernames).
    if (!tagged && markSecret) await session.evaluate(MARK_SECRET_FUNCTION, target).catch(() => undefined);
    return { ok: true, origin };
  } catch {
    // Deliberately drops the error: its text could echo what was being typed.
    return fail('unsupported', MESSAGES.generic);
  } finally {
    if (tagged) {
      await session.evaluate(untagFunction(typed && markSecret), tagSelector(nonce ?? '')).catch((error: unknown) => {
        ctx.logger('debug', 'Could not remove the temporary fill tag', { reason: error instanceof McpCallError ? error.kind : 'unknown' });
      });
    }
  }
}

async function holdsLiteralName(session: BrowserSession, target: string, secretName: string): Promise<boolean> {
  try {
    const echo = await session.evaluate(literalEchoFunction(secretName), target);
    return isRecord(echo) && echo['literal'] === true;
  } catch {
    // The probe is defense in depth; when it cannot run, the typed name is assumed to have been substituted.
    return false;
  }
}
