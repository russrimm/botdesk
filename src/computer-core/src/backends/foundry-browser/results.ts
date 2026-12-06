/**
 * Readers for Playwright Workspaces tool results.
 *
 * The documentation does not define the layout of results (only parameters), so every reader accepts structured content,
 * JSON text and the Playwright MCP markdown style (`### Result`, `- Page URL:`, `### Open tabs`). (unvalidated)
 */
import type { ToolResult } from './types';
import { bytesFromBase64, isRecord, sniffImageMime } from './util';

export function textOf(result: ToolResult): string {
  return result.content
    .map((part) => (part.type === 'text' && typeof part['text'] === 'string' ? part['text'] : ''))
    .filter((text) => text !== '')
    .join('\n');
}

export function imageOf(result: ToolResult): { data: Uint8Array; mime: 'image/png' | 'image/jpeg' } | undefined {
  for (const part of result.content) {
    if (part.type !== 'image') continue;
    const encoded = part['data'];
    if (typeof encoded !== 'string' || encoded === '') continue;
    const data = bytesFromBase64(encoded);
    const declared = typeof part['mimeType'] === 'string' ? part['mimeType'] : undefined;
    return { data, mime: sniffImageMime(data, declared) };
  }
  return undefined;
}

function stripFence(text: string): string {
  const fenced = /^```[a-z]*\s*\n([\s\S]*?)\n?```\s*$/i.exec(text.trim());
  return (fenced?.[1] ?? text).trim();
}

function parseJsonLoose(text: string): { ok: true; value: unknown } | { ok: false } {
  const candidate = stripFence(text);
  if (candidate === '') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(candidate) as unknown };
  } catch {
    return { ok: false };
  }
}

/** A JSON string that itself holds JSON (a function that returned `JSON.stringify(...)`) is unwrapped once. */
function unwrapJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = parseJsonLoose(trimmed);
    if (parsed.ok) return parsed.value;
  }
  return value;
}

/** The section after a `### Result` heading (up to the next heading), or the whole text. */
function resultSection(text: string): string {
  const heading = /^#{2,4}\s*Result\s*$/im.exec(text);
  if (!heading) return text;
  const rest = text.slice(heading.index + heading[0].length);
  const next = /^#{2,4}\s+\S/m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

/** The value a Hub-side `browser_evaluate` function returned. */
export function parseEvaluateResult(result: ToolResult): unknown {
  const structured = result.structuredContent;
  if (structured) {
    for (const key of ['result', 'value', 'data', 'output']) {
      if (key in structured) return unwrapJsonString(structured[key]);
    }
    return structured;
  }
  const section = resultSection(textOf(result));
  const parsed = parseJsonLoose(section);
  return unwrapJsonString(parsed.ok ? parsed.value : section.trim());
}

export function parseEvaluateRecord(result: ToolResult): Record<string, unknown> | undefined {
  const value = parseEvaluateResult(result);
  return isRecord(value) ? value : undefined;
}

export interface CreatedSession {
  browserSessionId: string;
  liveViewUrl?: string;
}

const SESSION_ID = /^[\w.~:-]{1,256}$/;

function sessionFromRecord(record: Record<string, unknown>): CreatedSession | undefined {
  const id = record['browserSessionId'] ?? record['sessionId'];
  if (typeof id !== 'string' || !SESSION_ID.test(id)) return undefined;
  const live = record['liveViewUrl'] ?? record['liveViewURL'] ?? record['liveViewUri'];
  const created: CreatedSession = { browserSessionId: id };
  if (typeof live === 'string' && /^https?:\/\//i.test(live)) created.liveViewUrl = live;
  return created;
}

/** `create_browser_session` -> `browserSessionId` and an optional `liveViewUrl`. */
export function parseCreatedSession(result: ToolResult): CreatedSession | undefined {
  if (result.structuredContent) {
    const fromStructured = sessionFromRecord(result.structuredContent);
    if (fromStructured) return fromStructured;
  }
  const text = textOf(result);
  const parsed = parseJsonLoose(text);
  if (parsed.ok && isRecord(parsed.value)) {
    const fromJson = sessionFromRecord(parsed.value);
    if (fromJson) return fromJson;
  }
  const id = /browserSessionId["'`\s:=*]+([\w.~:-]{1,256})/i.exec(text)?.[1];
  if (!id) return undefined;
  const created: CreatedSession = { browserSessionId: id };
  const live = /liveView(?:Url|URL|Uri)["'`\s:=*]+(https?:\/\/[^\s"'`)\]]+)/i.exec(text)?.[1];
  if (live) created.liveViewUrl = live;
  return created;
}

export interface TabInfo {
  index: number;
  url: string;
  title: string;
  active: boolean;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function tabsFromList(list: unknown[]): TabInfo[] {
  const tabs: TabInfo[] = [];
  list.forEach((item, position) => {
    if (!isRecord(item)) return;
    const index = typeof item['index'] === 'number' ? item['index'] : position;
    const active = item['active'] === true || item['current'] === true || item['isActive'] === true || item['selected'] === true;
    tabs.push({ index, url: asText(item['url']), title: asText(item['title']), active });
  });
  return tabs;
}

function tabsFromValue(value: unknown): TabInfo[] | undefined {
  if (Array.isArray(value)) return tabsFromList(value);
  if (isRecord(value) && Array.isArray(value['tabs'])) return tabsFromList(value['tabs']);
  return undefined;
}

const TAB_LINE = /^\s*[-*]\s*(\d+):\s*(\(current\)\s*)?\[(.*)\]\s*\(([^)]*)\)\s*$/;
const TAB_LINE_CURRENT_AFTER = /^\s*[-*]\s*(\d+):\s*\[(.*)\]\s*\(([^)]*)\)\s*(\(current\))?\s*$/;

/** The tab list in a `browser_tabs` result, or undefined when the result has no recognizable list. */
export function parseTabs(result: ToolResult): TabInfo[] | undefined {
  if (result.structuredContent) {
    const fromStructured = tabsFromValue(result.structuredContent);
    if (fromStructured) return fromStructured;
  }
  const text = textOf(result);
  const parsed = parseJsonLoose(text);
  if (parsed.ok) {
    const fromJson = tabsFromValue(parsed.value);
    if (fromJson) return fromJson;
  }
  const tabs: TabInfo[] = [];
  for (const line of text.split('\n')) {
    const match = TAB_LINE.exec(line);
    if (match) {
      tabs.push({ index: Number(match[1]), active: Boolean(match[2]), title: match[3] ?? '', url: match[4] ?? '' });
      continue;
    }
    const after = TAB_LINE_CURRENT_AFTER.exec(line);
    if (after) tabs.push({ index: Number(after[1]), active: Boolean(after[4]), title: after[2] ?? '', url: after[3] ?? '' });
  }
  return tabs.length > 0 ? tabs : undefined;
}

/** `- Page URL:` / `- Page Title:` lines that Playwright-style results carry after actions. */
export function parsePageState(text: string): { url?: string; title?: string } {
  const state: { url?: string; title?: string } = {};
  const url = /^[-*\s]*Page URL:\s*(.+)$/im.exec(text)?.[1]?.trim();
  const title = /^[-*\s]*Page Title:\s*(.*)$/im.exec(text)?.[1]?.trim();
  if (url) state.url = url;
  if (title !== undefined) state.title = title;
  return state;
}

/** Whether an action result reports an open JavaScript dialog (`dialog-opened`). */
export function parseDialogOpened(result: ToolResult): { kind: string; message: string } | undefined {
  const structured = result.structuredContent;
  const text = textOf(result);
  const haystack = `${structured ? JSON.stringify(structured) : ''}\n${text}`;
  if (!/dialog[-_ ]?opened/i.test(haystack)) return undefined;
  const parsed = parseJsonLoose(text);
  const source: unknown = structured ?? (parsed.ok ? parsed.value : undefined);
  const record = isRecord(source) ? source : undefined;
  const dialog = record && isRecord(record['dialog']) ? record['dialog'] : record;
  const kind = (dialog && asText(dialog['type'] ?? dialog['kind'] ?? dialog['dialogType'])) || /\b(alert|confirm|prompt|beforeunload)\b/i.exec(text)?.[1]?.toLowerCase() || 'dialog';
  const message = (dialog && asText(dialog['message'])) || /message["'`:=\s]+(.+)$/im.exec(text)?.[1]?.trim() || '';
  return { kind, message: message.slice(0, 1000) };
}
