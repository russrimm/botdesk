/**
 * `SemanticAction` -> Playwright Workspaces tools.
 *
 * Tool names and parameters are the documented ones (verified):
 * https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp#tool-reference
 * Never calls `browser_run_code`, and `browser_evaluate` is not reachable from here.
 */
import type { MouseButton, SemanticAction, SemanticResult } from '@botdesk/shared';
import { normalizeKeys, parseKeyChord } from '../../keys';
import { McpCallError } from './errors';
import { parseDialogOpened, parseTabs } from './results';
import type { TabInfo } from './results';
import { ActionRejected } from './session';
import type { BrowserSession } from './session';
import { clamp } from './util';

const MAX_TYPE_CHARS = 20_000;
const MAX_URL_CHARS = 16_384;
const MAX_SELECT_VALUES = 100;
const MAX_UPLOAD_FILES = 20;
const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_WAIT_SECONDS = 180;

/**
 * Refs are the `[ref=...]` tokens of a snapshot. The service also accepts a unique selector as a target, so the check only
 * keeps obviously malformed values out. (unvalidated: the exact ref format; Playwright-style refs look like `e12`/`f1e3`)
 */
const REF_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

export interface SemanticContext {
  session: BrowserSession;
  /** Rejects with `ActionRejected` when the URL is not allowed. */
  gate(url: string): Promise<void>;
  dialogPolicy: 'accept' | 'dismiss';
  /** True for text that names a secret in the secret store. */
  isSecretName(text: string): boolean;
  emitDialog(kind: string, message: string): void;
}

export interface SemanticOutcome {
  tabs?: NonNullable<SemanticResult['tabs']>;
  /** The action cannot have navigated (or already updated the address), so the caller skips the address refresh. */
  skipLocationRefresh?: boolean;
}

/** Accepts `example.com/path`, `localhost:3000`, `about:blank` and http(s) URLs; refuses every other scheme. */
export function normalizeNavigationUrl(raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) throw new ActionRejected('The URL is empty.');
  if (input.length > MAX_URL_CHARS) throw new ActionRejected(`The URL is longer than ${MAX_URL_CHARS} characters.`);
  if (input.toLowerCase() === 'about:blank') return 'about:blank';
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(input);
  const candidate = hasScheme ? input : `https://${input.replace(/^\/\//, '')}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new ActionRejected('The URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ActionRejected(`Only http and https pages can be opened (not ${url.protocol.replace(':', '')}:).`);
  }
  return url.href;
}

/** Builds a Playwright key descriptor (`Control+Shift+P`) from `CTRL+SHIFT+P`-style input. */
export function keyDescriptor(chord: string): string {
  const keys = normalizeKeys(parseKeyChord(chord));
  if (keys.length === 0) throw new ActionRejected('A key is required.');
  return keys.map((key) => (key === ' ' ? 'Space' : key)).join('+');
}

export function assertRef(ref: unknown): string {
  if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
    throw new ActionRejected(`"${String(ref).slice(0, 40)}" is not a valid element ref. Use a [ref=...] value from a snapshot.`);
  }
  return ref;
}

type PlaywrightButton = 'left' | 'right' | 'middle';

function mapButton(button: MouseButton | undefined): PlaywrightButton | 'back' | 'forward' {
  switch (button) {
    case 'right':
    case 'middle':
    case 'back':
    case 'forward':
      return button;
    default:
      return 'left';
  }
}

function toTabList(tabs: TabInfo[]): NonNullable<SemanticResult['tabs']> {
  return tabs.map((tab) => ({ index: tab.index, url: tab.url, title: tab.title, active: tab.active }));
}

/** Decoded size of a base64 string without decoding it. */
function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

function validateUpload(files: Extract<SemanticAction, { type: 'upload' }>['files']): { name: string; data: string; mimeType: string }[] {
  if (!Array.isArray(files) || files.length === 0) throw new ActionRejected('Provide at least one file to upload.');
  if (files.length > MAX_UPLOAD_FILES) throw new ActionRejected(`Upload at most ${MAX_UPLOAD_FILES} files at once.`);
  let total = 0;
  return files.map((file) => {
    const data = typeof file.dataBase64 === 'string' ? file.dataBase64.replace(/\s+/g, '') : '';
    if (data === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) {
      throw new ActionRejected('File data must be valid base64.');
    }
    const size = base64Bytes(data);
    total += size;
    if (size > MAX_UPLOAD_FILE_BYTES) throw new ActionRejected('Each uploaded file can be at most 10 MiB.');
    if (total > MAX_UPLOAD_TOTAL_BYTES) throw new ActionRejected('Uploads are limited to 50 MiB in total.');
    // eslint-disable-next-line no-control-regex
    const name = (file.name ?? '').split(/[\\/]/).pop()?.replace(/[\u0000-\u001f]/g, '_').trim() || 'upload';
    return { name: name.slice(0, 255), data, mimeType: file.mime || 'application/octet-stream' };
  });
}

async function afterAction(ctx: SemanticContext, result: Parameters<typeof parseDialogOpened>[0]): Promise<void> {
  const dialog = parseDialogOpened(result);
  if (!dialog) return;
  ctx.emitDialog(dialog.kind, dialog.message);
  const accept = ctx.dialogPolicy === 'accept' || dialog.kind === 'alert' || dialog.kind === 'beforeunload';
  try {
    await ctx.session.call('browser_handle_dialog', { accept });
  } catch (error) {
    // A dialog that already closed itself is fine; a gone session is reported by the next call.
    if (error instanceof McpCallError && error.kind === 'session_gone') throw error;
  }
}

export async function runSemantic(ctx: SemanticContext, action: SemanticAction): Promise<SemanticOutcome> {
  const { session } = ctx;
  switch (action.type) {
    case 'navigate': {
      const url = normalizeNavigationUrl(action.url);
      await ctx.gate(url);
      await afterAction(ctx, await session.call('browser_navigate', { url }));
      return {};
    }
    case 'back':
      await afterAction(ctx, await session.call('browser_navigate_back'));
      return {};
    case 'click': {
      const target = assertRef(action.ref);
      const button = mapButton(action.button);
      if (button === 'back') {
        await afterAction(ctx, await session.call('browser_navigate_back'));
        return {};
      }
      if (button === 'forward') throw new ActionRejected('The forward mouse button is not supported by this backend.');
      const args: Record<string, unknown> = { target };
      if (button !== 'left') args['button'] = button;
      if (action.doubleClick) args['doubleClick'] = true;
      await afterAction(ctx, await session.call('browser_click', args));
      return {};
    }
    case 'type': {
      const target = assertRef(action.ref);
      if (typeof action.text !== 'string') throw new ActionRejected('The text to type must be a string.');
      if (action.text.length > MAX_TYPE_CHARS) throw new ActionRejected(`Type at most ${MAX_TYPE_CHARS} characters per action.`);
      // The secret store substitutes text that names a secret; only `fillSecret` may use that path.
      if (ctx.isSecretName(action.text)) throw new ActionRejected('That text is reserved for secure sign-in. Use the secure fill tool instead.');
      const args: Record<string, unknown> = { target, text: action.text };
      if (action.submit) args['submit'] = true;
      await afterAction(ctx, await session.call('browser_type', args));
      return {};
    }
    case 'press_key': {
      const key = keyDescriptor(action.key);
      await afterAction(ctx, await session.call('browser_press_key', { key }));
      return {};
    }
    case 'select': {
      const target = assertRef(action.ref);
      if (!Array.isArray(action.values) || action.values.length === 0) throw new ActionRejected('Provide at least one value to select.');
      if (action.values.length > MAX_SELECT_VALUES) throw new ActionRejected(`Select at most ${MAX_SELECT_VALUES} values.`);
      await afterAction(ctx, await session.call('browser_select_option', { target, values: action.values.map(String) }));
      return {};
    }
    case 'hover': {
      const target = assertRef(action.ref);
      await session.call('browser_hover', { target });
      return { skipLocationRefresh: true };
    }
    case 'wait_for': {
      const hasText = typeof action.text === 'string' && action.text !== '';
      const hasGone = typeof action.textGone === 'string' && action.textGone !== '';
      if (!hasText && !hasGone) {
        const seconds = Math.ceil(clamp((action.ms ?? 1000) / 1000, 0, MAX_WAIT_SECONDS));
        await session.call('browser_wait_for', { time: seconds }, { idempotent: true });
        return { skipLocationRefresh: true };
      }
      if (hasText) await session.call('browser_wait_for', { text: action.text }, { idempotent: true });
      if (hasGone) await session.call('browser_wait_for', { textGone: action.textGone }, { idempotent: true });
      return {};
    }
    case 'tabs':
      return runTabs(ctx, action);
    case 'upload': {
      const files = validateUpload(action.files);
      const args: Record<string, unknown> = { files };
      if (action.ref !== undefined) args['target'] = assertRef(action.ref);
      await afterAction(ctx, await session.call('browser_file_upload', args));
      return {};
    }
    default:
      throw new ActionRejected(`Unsupported semantic action "${String((action as { type?: unknown }).type)}".`);
  }
}

async function runTabs(ctx: SemanticContext, action: Extract<SemanticAction, { type: 'tabs' }>): Promise<SemanticOutcome> {
  const { session } = ctx;
  const args: Record<string, unknown> = { action: action.action };
  switch (action.action) {
    case 'list':
      break;
    case 'new':
      if (action.url) {
        const url = normalizeNavigationUrl(action.url);
        await ctx.gate(url);
        args['url'] = url;
      }
      break;
    case 'select':
      if (!Number.isInteger(action.index) || (action.index ?? -1) < 0) throw new ActionRejected('Tabs are numbered from 0; pass the index of the tab to select.');
      args['index'] = action.index;
      break;
    case 'close':
      if (action.index !== undefined) {
        if (!Number.isInteger(action.index) || action.index < 0) throw new ActionRejected('Tabs are numbered from 0.');
        args['index'] = action.index;
      }
      break;
    default:
      throw new ActionRejected(`Unsupported tabs action "${String((action as { action?: unknown }).action)}".`);
  }
  const result = await session.call('browser_tabs', args, { idempotent: action.action === 'list' });
  await afterAction(ctx, result);
  let tabs = parseTabs(result);
  if (!tabs && action.action !== 'list') tabs = await session.listTabs();
  if (!tabs) throw new ActionRejected('The list of tabs could not be read.');
  const active = tabs.find((tab) => tab.active);
  if (active) session.setLocation(active.url, active.title);
  return { tabs: toTabList(tabs), skipLocationRefresh: active !== undefined };
}
