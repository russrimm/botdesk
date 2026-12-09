/**
 * Readers for Windows 365 for Agents tool results. Most tools return text; when that text holds JSON it is parsed. Image
 * tools (`take_screenshot`, `zoom_region`, `browser_screenshot`) return MCP image content blocks.
 */
import { W365Error } from './errors';
import type { ToolResult } from './types';
import { bytesFromBase64, clip, isRecord, sniffImageMime } from './util';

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
    return { data, mime: sniffImageMime(data, typeof part['mimeType'] === 'string' ? part['mimeType'] : undefined) };
  }
  return undefined;
}

function stripFence(text: string): string {
  const fenced = /^```[a-z]*\s*\n([\s\S]*?)\n?```\s*$/i.exec(text.trim());
  return (fenced?.[1] ?? text).trim();
}

/** The JSON value a tool returned (structured content or JSON text); a JSON string that holds JSON is unwrapped once. */
export function jsonOf(result: ToolResult): unknown {
  if (result.structuredContent) {
    const keys = Object.keys(result.structuredContent);
    const only = keys.length === 1 ? keys[0] : undefined;
    return only !== undefined && ['result', 'value', 'data'].includes(only) ? result.structuredContent[only] : result.structuredContent;
  }
  const text = stripFence(textOf(result));
  if (text === '') return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'string' && /^\s*[[{]/.test(parsed)) {
      try {
        return JSON.parse(parsed) as unknown;
      } catch {
        return parsed;
      }
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function recordOf(result: ToolResult): Record<string, unknown> | undefined {
  const value = jsonOf(result);
  return isRecord(value) ? value : undefined;
}

/** `get_screen_size` -> `{width, height}` (JSON, or text such as `1920x1080`). */
export function parseScreenSize(result: ToolResult): { width: number; height: number } | undefined {
  const value = jsonOf(result);
  if (isRecord(value)) {
    const { width, height } = value;
    if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) return { width, height };
  }
  const match = /(\d{3,5})\s*[x×,]\s*(\d{3,5})/.exec(textOf(result));
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined;
}

export interface DesktopTab {
  index: number;
  /** Present when the server addresses tabs by id (`tabId`). */
  id: string | undefined;
  url: string;
  title: string;
}

/** `browser_list_tabs` -> tabs. Entries carry `index` (Learn) or `tabId` (GitHub); neither source documents an active flag. */
export function parseTabs(result: ToolResult): DesktopTab[] | undefined {
  const value = jsonOf(result);
  const list = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value['tabs']) ? value['tabs'] : undefined;
  if (!list) return undefined;
  const tabs: DesktopTab[] = [];
  list.forEach((item, position) => {
    if (!isRecord(item)) return;
    const id = item['tabId'] ?? item['id'];
    tabs.push({
      index: typeof item['index'] === 'number' ? item['index'] : position,
      id: typeof id === 'string' || typeof id === 'number' ? String(id) : undefined,
      url: typeof item['url'] === 'string' ? item['url'] : '',
      title: typeof item['title'] === 'string' ? item['title'] : '',
    });
  });
  return tabs;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  success: boolean;
  timedOut: boolean;
}

/** `execute_shell_command` / `execute_python_code` -> `{stdout, stderr, exitCode, success, timedOut}`. */
export function parseShellResult(result: ToolResult): ShellResult {
  const record = recordOf(result);
  if (!record) {
    return { stdout: textOf(result), stderr: '', exitCode: result.isError ? 1 : 0, success: !result.isError, timedOut: false };
  }
  const exitCode = typeof record['exitCode'] === 'number' ? record['exitCode'] : record['success'] === false ? 1 : 0;
  return {
    stdout: typeof record['stdout'] === 'string' ? record['stdout'] : '',
    stderr: typeof record['stderr'] === 'string' ? record['stderr'] : '',
    exitCode,
    success: record['success'] === undefined ? exitCode === 0 : record['success'] === true,
    timedOut: record['timedOut'] === true,
  };
}

const STALE_SNAPSHOT = /(snapshot|ref)\b.*\b(expired|stale|unknown|not found|no longer)|\b(expired|stale)\b.*\b(snapshot|ref)\b/i;
/** The gateway reports a session it does not know (evicted, ended or never started) as a tool error, not as an HTTP status. */
const NO_SESSION = /No W365 session found/i;
const GATEWAY_ERROR_WRAPPER = /^Error: Error executing tool:/i;
/**
 * The Edge tools fail on the first calls of a session while the browser automation comes up. Observed live (2026-12-08): without a
 * browser mode, for about three minutes, the gateway's remote MCP server answered with no valid JSON (an empty body after 30 s, or an
 * `id` that is not an integer) or with a 500; in `chromium` mode the first navigation failed once ("Navigating frame was detached").
 */
const EDGE_STARTING =
  /Error calling remote tool 'browser_\w+': (?:Invalid JSON response from remote MCP server|Response status code does not indicate success: 5\d\d)|An error occurred invoking 'browser_\w+': Navigate: Navigating frame was detached/i;
/** What `execute_python_code` answers on an image without Python (observed live, exit code -1). */
const PYTHON_MISSING = /Python is not installed/i;

/** Whether tool error text says the Cloud PC session is gone. Observed on the live gateway (2026-12-06). */
export function isNoSession(text: string): boolean {
  return NO_SESSION.test(text);
}

/** Whether a tool error says that the Edge automation is still starting (see `EDGE_STARTING`). */
export function isEdgeStarting(text: string): boolean {
  return EDGE_STARTING.test(text);
}

/**
 * The stdout of an `execute_python_code` result. A Cloud PC image without Python answers `success: false` and an explanation in
 * stderr, which would otherwise surface as an unreadable chunk; this says what to do about it.
 */
export function pythonOutput(tool: string, result: ToolResult): string {
  const shell = parseShellResult(result);
  if (!shell.success && PYTHON_MISSING.test(shell.stderr)) {
    throw new W365Error('Python is not installed on the Cloud PC, and the file tools need it. Add it to the image or to a device preparation policy.', {
      kind: 'rejected',
      tool,
      executed: 'no',
    });
  }
  return shell.stdout;
}

/**
 * The gateway wraps tool errors as `Error: Error executing tool: Error (-32000): <reason>` and adds a `CorrelationId:` line. This keeps
 * the reason and the correlation id (the one support asks for) and drops the wrapper; other text is returned unchanged.
 */
export function summarizeToolError(text: string): string {
  const trimmed = text.trim();
  if (!GATEWAY_ERROR_WRAPPER.test(trimmed)) return text;
  const correlation = /CorrelationId:\s*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.exec(trimmed)?.[1];
  const reason = (trimmed.split(/\r?\n/)[0] ?? '').replace(/^Error:\s*Error executing tool:\s*(?:Error \(-?\d+\):\s*)?/i, '').trim();
  return `${clip(reason || 'no reason given', 160)}${correlation ? ` (correlation ID ${correlation})` : ''}`;
}

/** The error for a tool result with `isError: true`. Messages are clipped; they never include the call's arguments. */
export function toolFailure(tool: string, result: ToolResult): W365Error {
  const text = textOf(result).trim();
  if (isNoSession(text)) {
    return new W365Error('The Cloud PC session was not found: it was evicted or ended.', { kind: 'session_lost', tool, executed: 'no' });
  }
  const stale = STALE_SNAPSHOT.test(text);
  const message = stale ? 'The element ref expired. Take a new snapshot and use a ref from it.' : summarizeToolError(text) || `${tool} failed`;
  return new W365Error(message, { kind: 'rejected', tool, executed: 'maybe' });
}

/** `browser_eval_js` reports script failures as text starting with `JavaScript error:`. */
export function assertNoScriptError(tool: string, result: ToolResult): void {
  const text = textOf(result);
  if (/^\s*JavaScript error:/i.test(text)) throw new W365Error(clip(text, 160), { kind: 'rejected', tool, executed: 'maybe' });
}
