/**
 * Semantic mode on the Cloud PC: the Edge DOM tools (`browser_*`), reached through accessibility snapshots whose refs map to
 * the ref tools (`browser_click_ref`, `browser_type_ref`, ...). Tool names and parameters are the documented ones (see
 * `tool-catalog.ts`); parameters that differ between the documentation sources are resolved from `tools/list`.
 *
 * Edge launches automatically on the first browser tool call, and DOM tools work on the Edge instance only.
 */
import { randomUUID } from 'node:crypto';
import type { ExtractOptions, ExtractResult, MouseButton, SemanticAction, SemanticResult, SemanticSnapshot } from '@botdesk/shared';
import { normalizeKeys, parseKeyChord } from '../../keys';
import { ActionRejected, W365Error } from './errors';
import { WRITE_CHUNK_BYTES, assertFilePath, parseWriteChunk, writeChunkScript } from './files';
import { desktopKeys } from './input';
import { linksExpression, textPresentExpression } from './page-scripts';
import { assertNoScriptError, jsonOf, parseShellResult, parseTabs, recordOf, textOf } from './results';
import type { DesktopTab } from './results';
import { clampSnapshot, parseSnapshot, renderSnapshot } from './snapshot';
import type { ToolCatalog } from './tool-catalog';
import type { ToolResult } from './types';
import { clamp, clip, isRecord, sleep } from './util';

const MAX_TYPE_CHARS = 20_000;
const MAX_URL_CHARS = 16_384;
const MAX_WAIT_MS = 30_000;
const DEFAULT_WAIT_MS = 10_000;
const POLL_MS = 400;
const DEFAULT_SNAPSHOT_MAX_CHARS = 40_000;
export const DEFAULT_EXTRACT_MAX_CHARS = 20_000;
const MAX_LINKS = 200;
const MAX_SELECTOR_CHARS = 500;

/** Refs are the `[ref=...]` tokens of a snapshot (for example `e5`, `f1e3`). */
const REF_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const SNAPSHOT_REF = /^(?:[a-z]\d*)?e\d+$/i;

export function assertRef(ref: unknown): string {
  if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
    throw new ActionRejected(`"${String(ref).slice(0, 40)}" is not a valid element ref. Use a [ref=...] value from a snapshot.`);
  }
  return ref;
}

/** Accepts `example.com/path`, `localhost:3000` and http(s) URLs; refuses every other scheme. */
export function normalizeNavigationUrl(raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) throw new ActionRejected('The URL is empty.');
  if (input.length > MAX_URL_CHARS) throw new ActionRejected(`The URL is longer than ${MAX_URL_CHARS} characters.`);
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

/** What the Edge helpers may do with the Cloud PC. The owner serializes calls. */
export interface EdgeContext {
  call(tool: string, args?: Record<string, unknown>, options?: { idempotent?: boolean; timeoutMs?: number }): Promise<ToolResult>;
  catalog: ToolCatalog;
  /** The id of the latest snapshot of this screen: ref tools need it. */
  snapshotId(): string | undefined;
  setSnapshotId(id: string | undefined): void;
  /** Called after a successful Edge tool call (Edge is running now). */
  edgeUsed(): void;
  setLocation(url: string, title: string): void;
  /** Largest upload in bytes. */
  maxFileBytes: number;
}

// ---------------------------------------------------------------------------------------------------------------------
// location and scripts
// ---------------------------------------------------------------------------------------------------------------------

/** The address of the active tab: `browser_get_page_state`, or `browser_get_url` + `browser_get_title`. */
export async function readLocation(ctx: EdgeContext): Promise<{ url: string; title: string }> {
  if (ctx.catalog.has('browser_get_page_state')) {
    try {
      const record = recordOf(await ctx.call('browser_get_page_state', { fields: ['url', 'title'] }, { idempotent: true }));
      if (record && typeof record['url'] === 'string') {
        const location = { url: record['url'], title: typeof record['title'] === 'string' ? record['title'] : '' };
        ctx.setLocation(location.url, location.title);
        return location;
      }
    } catch (error) {
      // A tool that rejects the call falls back to the plain getters; anything else (a lost session) is the caller's.
      if (!(error instanceof W365Error) || error.kind !== 'rejected') throw error;
    }
  }
  const url = textOf(await ctx.call('browser_get_url', {}, { idempotent: true })).trim();
  const title = textOf(await ctx.call('browser_get_title', {}, { idempotent: true })).trim();
  ctx.setLocation(url, title);
  return { url, title };
}

/** Runs one Hub-authored expression (`page-scripts.ts`) with `browser_eval_js` and returns its parsed value. */
export async function evalScript(ctx: EdgeContext, source: string): Promise<unknown> {
  const result = await ctx.call('browser_eval_js', { expression: source }, { idempotent: true });
  assertNoScriptError('browser_eval_js', result);
  const value = jsonOf(result);
  return value !== undefined ? value : textOf(result).trim();
}

// ---------------------------------------------------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------------------------------------------------

export async function takeSnapshot(ctx: EdgeContext, opts: { depth?: number; maxChars?: number } = {}): Promise<SemanticSnapshot> {
  const args: Record<string, unknown> = { includeIframes: true };
  if (opts.depth !== undefined && Number.isFinite(opts.depth)) args['maxDepth'] = clamp(Math.round(opts.depth), 1, 10);
  // Ask the service to replace the values of editable controls; without that promise every value is redacted here.
  const serviceRedacts = ctx.catalog.supports('browser_snapshot', 'redactValues');
  if (serviceRedacts) args['redactValues'] = true;
  const result = await ctx.call('browser_snapshot', args, { idempotent: true });
  ctx.edgeUsed();
  const parsed = parseSnapshot(result);
  if (parsed.snapshotId === undefined && parsed.nodes.length === 0) {
    throw new W365Error('The browser returned no snapshot.', { kind: 'unavailable', tool: 'browser_snapshot', executed: 'maybe' });
  }
  ctx.setSnapshotId(parsed.snapshotId);
  const clamped = clampSnapshot(renderSnapshot(parsed.nodes, { redactAllValues: !serviceRedacts }), Math.max(200, opts.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS));
  const location = await readLocation(ctx);
  const cut = parsed.nodeCount !== undefined && parsed.nodeCount > parsed.nodes.length;
  return { url: location.url, title: location.title, text: clamped.text, truncated: cut || clamped.truncated };
}

function requireSnapshot(ctx: EdgeContext): string {
  const id = ctx.snapshotId();
  if (!id) throw new ActionRejected('Take a snapshot first and use a ref from it.');
  return id;
}

// ---------------------------------------------------------------------------------------------------------------------
// semantic actions
// ---------------------------------------------------------------------------------------------------------------------

function mapButton(button: MouseButton | undefined): 'Left' | 'Right' | 'Middle' | 'back' | 'forward' {
  switch (button) {
    case 'right':
      return 'Right';
    case 'middle':
      return 'Middle';
    case 'back':
    case 'forward':
      return button;
    default:
      return 'Left';
  }
}

async function listTabs(ctx: EdgeContext): Promise<DesktopTab[] | undefined> {
  return parseTabs(await ctx.call('browser_list_tabs', {}, { idempotent: true }));
}

/** The documented tab lists carry no active flag: the tab whose address equals the current one is marked active. */
async function tabsResult(ctx: EdgeContext): Promise<NonNullable<SemanticResult['tabs']>> {
  const tabs = await listTabs(ctx);
  if (!tabs) throw new ActionRejected('The list of tabs could not be read.');
  const current = textOf(await ctx.call('browser_get_url', {}, { idempotent: true })).trim();
  const activeIndex = tabs.findIndex((tab) => tab.url === current);
  return tabs.map((tab, position) => ({ index: tab.index, url: tab.url, title: tab.title, active: position === activeIndex }));
}

/** Tabs are addressed by `tabIndex` (Learn) or `tabId` (GitHub); the live schema decides. */
async function tabArguments(ctx: EdgeContext, tool: 'browser_switch_tab' | 'browser_close_tab', index: number): Promise<Record<string, unknown>> {
  if (ctx.catalog.param(tool, ['tabIndex', 'tabId']) === 'tabIndex') return { tabIndex: index };
  const tab = (await listTabs(ctx))?.find((candidate) => candidate.index === index);
  if (!tab?.id) throw new ActionRejected(`There is no tab with index ${index}. Tabs are numbered from 0.`);
  return { tabId: tab.id };
}

async function pressInBrowser(ctx: EdgeContext, key: string): Promise<void> {
  const chord = normalizeKeys(parseKeyChord(key));
  if (chord.length === 0) throw new ActionRejected('A key is required.');
  if (ctx.catalog.has('browser_press_keys')) {
    await ctx.call('browser_press_keys', { keys: chord.map((part) => (part === ' ' ? 'Space' : part)) });
    return;
  }
  // The Learn catalog has no in-page key tool: bring Edge to the front and press the keys on the desktop.
  await ctx.call('focus_browser', {}, { idempotent: true });
  await ctx.call('press_keys', { keys: desktopKeys(chord) });
}

/**
 * The file input tool reads files that already exist on the Cloud PC (Documents, Downloads, Desktop or %TEMP%), so the
 * payload is written to `%TEMP%` first with the Python tool.
 */
async function uploadFiles(ctx: EdgeContext, action: Extract<SemanticAction, { type: 'upload' }>): Promise<void> {
  if (action.ref === undefined) throw new ActionRejected('Pass the ref of a file input: pending file choosers are not supported on this backend.');
  const ref = assertRef(action.ref);
  const snapshotId = requireSnapshot(ctx);
  if (!Array.isArray(action.files) || action.files.length === 0) throw new ActionRejected('Provide at least one file to upload.');
  const folder = `%TEMP%/botdesk-upload/${randomUUID().replace(/-/g, '')}`;
  let total = 0;
  const written: string[] = [];
  for (const file of action.files) {
    const data = new Uint8Array(Buffer.from(typeof file.dataBase64 === 'string' ? file.dataBase64 : '', 'base64'));
    if (data.byteLength === 0) throw new ActionRejected('File data must be valid base64.');
    total += data.byteLength;
    if (total > ctx.maxFileBytes) throw new ActionRejected(`Uploads through this backend are limited to ${ctx.maxFileBytes} bytes in total.`);
    // eslint-disable-next-line no-control-regex
    const name = (file.name ?? '').split(/[\\/]/).pop()?.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim() || 'upload';
    const path = assertFilePath(`${folder}/${name}`);
    let resolved = path;
    for (let offset = 0; offset < data.byteLength; offset += WRITE_CHUNK_BYTES) {
      const shell = parseShellResult(await ctx.call('execute_python_code', { code: writeChunkScript(path, data.subarray(offset, offset + WRITE_CHUNK_BYTES), offset === 0) }));
      resolved = parseWriteChunk(path, shell.stdout);
    }
    written.push(resolved);
  }
  await ctx.call('browser_set_file_input_ref', { snapshotId, ref, filePaths: written });
}

export interface SemanticOutcome {
  tabs?: NonNullable<SemanticResult['tabs']>;
}

export async function runSemantic(ctx: EdgeContext, action: SemanticAction): Promise<SemanticOutcome> {
  switch (action.type) {
    case 'navigate': {
      await ctx.call('browser_navigate', { url: normalizeNavigationUrl(action.url) });
      ctx.edgeUsed();
      ctx.setSnapshotId(undefined);
      return {};
    }
    case 'back':
      await ctx.call('browser_back');
      ctx.edgeUsed();
      ctx.setSnapshotId(undefined);
      return {};
    case 'click': {
      const ref = assertRef(action.ref);
      const button = mapButton(action.button);
      if (button === 'back' || button === 'forward') {
        await ctx.call(button === 'back' ? 'browser_back' : 'browser_forward');
        ctx.setSnapshotId(undefined);
        return {};
      }
      await ctx.call('browser_click_ref', { snapshotId: requireSnapshot(ctx), ref, button, clickCount: action.doubleClick ? 2 : 1 });
      return {};
    }
    case 'type': {
      const ref = assertRef(action.ref);
      if (typeof action.text !== 'string') throw new ActionRejected('The text to type must be a string.');
      if (action.text.length > MAX_TYPE_CHARS) throw new ActionRejected(`Type at most ${MAX_TYPE_CHARS} characters per action.`);
      const snapshotId = requireSnapshot(ctx);
      await ctx.call('browser_type_ref', { snapshotId, ref, text: action.text, clear: true });
      if (action.submit) await ctx.call('browser_keypress_ref', { snapshotId, ref, key: 'Enter' });
      return {};
    }
    case 'press_key':
      await pressInBrowser(ctx, action.key);
      return {};
    case 'select': {
      if (!Array.isArray(action.values) || action.values.length === 0) throw new ActionRejected('Provide at least one value to select.');
      if (typeof action.ref !== 'string' || action.ref === '' || action.ref.length > MAX_SELECTOR_CHARS) throw new ActionRejected('A CSS selector for the <select> element is required.');
      // `browser_select_option` takes a CSS selector; a snapshot ref cannot be turned into one.
      if (SNAPSHOT_REF.test(action.ref)) {
        throw new ActionRejected('Selecting options by ref is not supported on this backend. Click the dropdown and choose the option instead.');
      }
      await ctx.call('browser_select_option', { selector: action.ref, values: action.values.map(String) });
      return {};
    }
    case 'hover': {
      const ref = assertRef(action.ref);
      await ctx.call('browser_hover_ref', { snapshotId: requireSnapshot(ctx), ref });
      return {};
    }
    case 'wait_for': {
      const hasText = typeof action.text === 'string' && action.text !== '';
      const hasGone = typeof action.textGone === 'string' && action.textGone !== '';
      if (!hasText && !hasGone) {
        await sleep(clamp(action.ms ?? 1000, 0, MAX_WAIT_MS));
        return {};
      }
      // The DOM wait tool waits for a selector, so text is polled with a Hub-authored expression.
      const deadline = Date.now() + clamp(action.ms ?? DEFAULT_WAIT_MS, 100, MAX_WAIT_MS);
      const waits: [boolean, string][] = [];
      if (hasText) waits.push([true, action.text as string]);
      if (hasGone) waits.push([false, action.textGone as string]);
      for (const [wantPresent, text] of waits) {
        for (;;) {
          if ((String(await evalScript(ctx, textPresentExpression(text))) === 'true') === wantPresent) break;
          if (Date.now() >= deadline) {
            throw new ActionRejected(`Timed out waiting for the text "${text.slice(0, 80)}" to ${wantPresent ? 'appear' : 'disappear'}.`);
          }
          await sleep(POLL_MS);
        }
      }
      return {};
    }
    case 'tabs':
      return runTabs(ctx, action);
    case 'upload':
      await uploadFiles(ctx, action);
      return {};
    default:
      throw new ActionRejected(`Unsupported semantic action "${String((action as { type?: unknown }).type)}".`);
  }
}

async function runTabs(ctx: EdgeContext, action: Extract<SemanticAction, { type: 'tabs' }>): Promise<SemanticOutcome> {
  switch (action.action) {
    case 'list':
      break;
    case 'new': {
      const url = action.url ? normalizeNavigationUrl(action.url) : undefined;
      await ctx.call('browser_new_tab', url ? { url } : {});
      ctx.edgeUsed();
      ctx.setSnapshotId(undefined);
      break;
    }
    case 'select': {
      const index = action.index;
      if (index === undefined || !Number.isInteger(index) || index < 0) throw new ActionRejected('Tabs are numbered from 0; pass the index of the tab to select.');
      await ctx.call('browser_switch_tab', await tabArguments(ctx, 'browser_switch_tab', index));
      ctx.setSnapshotId(undefined);
      break;
    }
    case 'close': {
      const index = action.index ?? (await tabsResult(ctx)).find((tab) => tab.active)?.index;
      if (index === undefined || !Number.isInteger(index) || index < 0) throw new ActionRejected('Pass the index of the tab to close. Tabs are numbered from 0.');
      await ctx.call('browser_close_tab', await tabArguments(ctx, 'browser_close_tab', index));
      ctx.setSnapshotId(undefined);
      break;
    }
    default:
      throw new ActionRejected(`Unsupported tabs action "${String((action as { action?: unknown }).action)}".`);
  }
  return { tabs: await tabsResult(ctx) };
}

// ---------------------------------------------------------------------------------------------------------------------
// extract
// ---------------------------------------------------------------------------------------------------------------------

function collapse(text: string): string {
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cutAtBoundary(text: string, maxChars: number): string {
  const hard = text.slice(0, maxChars);
  const paragraph = hard.lastIndexOf('\n\n');
  return paragraph > maxChars * 0.8 ? hard.slice(0, paragraph).trimEnd() : hard.trimEnd();
}

/** Visible text (`browser_get_text`, or `browser_query_text` for a selector) and links as Markdown. HUB-SIDE read. */
export async function extractPage(ctx: EdgeContext, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? DEFAULT_EXTRACT_MAX_CHARS));
  const selector = opts.selector?.trim() || undefined;
  // eslint-disable-next-line no-control-regex
  if (selector !== undefined && (selector.length > MAX_SELECTOR_CHARS || /[\u0000-\u001f]/.test(selector))) throw new ActionRejected('The selector is not valid.');
  const location = await readLocation(ctx);
  ctx.edgeUsed();
  let text: string;
  if (selector !== undefined) {
    const param = ctx.catalog.param('browser_query_text', ['selector', 'query']);
    text = textOf(await ctx.call('browser_query_text', { [param]: selector }, { idempotent: true }));
    if (text.trim() === '') return { url: location.url, title: location.title, markdown: `(no element matches selector "${selector}")`, links: [], truncated: false };
  } else {
    text = textOf(await ctx.call('browser_get_text', {}, { idempotent: true }));
  }
  let links: ExtractResult['links'] = [];
  if (selector === undefined) {
    try {
      const value = await evalScript(ctx, linksExpression(MAX_LINKS));
      if (Array.isArray(value)) {
        links = value.flatMap((item) => (isRecord(item) && typeof item['href'] === 'string' ? [{ text: typeof item['text'] === 'string' ? item['text'] : item['href'], href: item['href'] }] : []));
      }
    } catch (error) {
      // Links are a bonus; session-level failures still surface.
      if (!(error instanceof W365Error) || error.kind !== 'rejected') throw error;
    }
  }
  const cleaned = collapse(text);
  const body = selector !== undefined || cleaned === '' ? cleaned : `# ${clip(location.title || location.url, 200)}\n\n${cleaned}`;
  const truncated = body.length > maxChars;
  return { url: location.url, title: location.title, markdown: truncated ? cutAtBoundary(body, maxChars) : body, links, truncated };
}
