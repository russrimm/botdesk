import { BotdeskError } from '@botdesk/shared';
import type { SecretFillResult } from '@botdesk/shared';
import type { AcquireScreenOptions, ScreenLease } from '../ports';
import type { GateOutcome } from '../runtime/gate';
import { deniedMessage } from '../runtime/gate';
import { parseUrl } from '../util/urls';
import type { ToolResult, ToolRuntime } from './types';
import { failure } from './types';

/** Lease the run's screen, turning hub errors into messages the model can act on. */
export async function requireScreen(
  rt: ToolRuntime,
  options?: AcquireScreenOptions,
): Promise<ScreenLease> {
  if (!rt.descriptor) throw new Error('This bot has no computer available.');
  try {
    return await rt.screen.get(options);
  } catch (err) {
    if (err instanceof BotdeskError) {
      if (err.code === 'conflict')
        throw new Error("The bot's screen is busy with another task. Try again shortly.", {
          cause: err,
        });
      if (err.code === 'computer_unavailable')
        throw new Error(`The computer is not available right now (${err.message}).`, {
          cause: err,
        });
    }
    throw err;
  }
}

export function hostOf(url: string): string {
  return parseUrl(url)?.hostname ?? url;
}

/** Tool result for a denied action. The text never invites a retry. */
export function deniedResult(
  outcome: Extract<GateOutcome, { allowed: false }>,
  summary: string,
): ToolResult {
  return {
    text: deniedMessage(outcome, summary),
    ok: false,
    blocked: true,
    summary: `Not done: ${summary}`,
  };
}

/**
 * Model-visible result of a secure fill. The text is built here from the adapter's `reason`; the adapter's free-form
 * `message` is never forwarded, and no value ever appears.
 */
export function describeFill(result: SecretFillResult, what: string): ToolResult {
  if (result.ok) {
    return {
      text: `Filled ${what} into ${result.origin ?? 'the page'}. The value was typed securely and is not shown to you.`,
      summary: `Filled ${what}`,
    };
  }
  const where = result.origin ? ` (${result.origin})` : '';
  switch (result.reason) {
    case 'domain_mismatch':
      return {
        text: `Refused: this page${where} is not a site this saved item may be used on, so nothing was typed. Check the address bar: you may be on a look-alike or the wrong site. Do not type the value yourself. Navigate to the real site, or ask the user.`,
        ok: false,
        summary: `Refused to fill ${what} (wrong site)`,
      };
    case 'not_password_field':
      return {
        text: 'Refused: the focused element is not a password field, so no password was typed. Click the password field first.',
        ok: false,
        summary: `Refused to fill ${what} (not a password field)`,
      };
    case 'no_focused_input':
      return {
        text: 'Nothing was typed: no input field is focused. Click the field first (or pass its ref) and try again.',
        ok: false,
        summary: `Could not fill ${what} (no field focused)`,
      };
    case 'target_not_found':
      return {
        text: 'Nothing was typed: that element was not found on the page. Take a fresh look at the page and try again.',
        ok: false,
        summary: `Could not fill ${what} (element not found)`,
      };
    default:
      return {
        text: 'This computer cannot fill that kind of field securely. Call request_takeover so the user can enter it themselves.',
        ok: false,
        summary: `Could not fill ${what}`,
      };
  }
}

/** Map thrown hub errors from the vault / secure-form ports to guidance. Returns null for unrelated errors. */
export function describeFillError(err: unknown, noItem: string): ToolResult | null {
  if (!(err instanceof BotdeskError)) return null;
  if (err.code === 'not_found') return failure(noItem);
  if (err.code === 'forbidden' || err.code === 'policy_denied' || err.code === 'domain_mismatch') {
    return failure(
      'That fill was refused by the vault policy. Do not retry; ask the user or call request_takeover.',
    );
  }
  return null;
}

/** The accessible line for `ref` in a semantic snapshot, e.g. `button "Place order" [ref=e12]`. */
export function lineForRef(snapshot: string | undefined, ref: string): string | undefined {
  if (!snapshot) return undefined;
  const needle = `[ref=${ref}]`;
  return snapshot
    .split('\n')
    .find((l) => l.includes(needle))
    ?.trim();
}
