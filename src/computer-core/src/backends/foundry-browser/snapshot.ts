/**
 * `browser_snapshot` post-processing.
 *
 * Playwright-style accessibility snapshots print the CURRENT VALUE of text boxes (`- textbox "Password" [ref=e2]: hunter2`),
 * including password fields and fields that the secret store filled server-side. Those values must never reach a model, so
 * every value line is checked against a Hub-side probe and redacted when the field is sensitive. The check fails closed.
 */
import { parsePageState, textOf } from './results';
import type { ToolResult } from './types';
import { isRecord } from './util';

export const REDACTED_VALUE = '[redacted]';
export const SNAPSHOT_TRUNCATED_MARKER = '# (snapshot truncated)';

export interface ParsedSnapshot {
  url?: string;
  title?: string;
  text: string;
  /** The service cut the snapshot at its 64 KiB limit. */
  truncated: boolean;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function firstBoolean(record: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/** A trailing line such as `[truncated]`, `(snapshot truncated)` or `# truncated at 64 KiB`, never a snapshot node. */
export function hasTruncationMarker(text: string): boolean {
  const tail = text
    .trimEnd()
    .split('\n')
    .slice(-3)
    .map((line) => line.trim())
    .filter(Boolean);
  return tail.some(
    (line) =>
      !line.startsWith('- ') &&
      (/^[[(#*>\s]*(?:the\s+)?(?:snapshot\s+|output\s+)?(?:was\s+)?truncated\b/i.test(line) || /\btruncated\s*[:=]\s*true\b/i.test(line)),
  );
}

function fencedBody(raw: string): string {
  const fenced = /```(?:ya?ml)?\s*\n([\s\S]*?)```/i.exec(raw);
  if (fenced?.[1] !== undefined) return fenced[1].replace(/\s+$/, '');
  // Without a fence the snapshot follows the `Page Snapshot:` line (or is the whole text).
  const marker = /^[-*\s]*Page Snapshot:\s*$/im.exec(raw);
  return (marker ? raw.slice(marker.index + marker[0].length) : raw).trim();
}

/** Reads a `browser_snapshot` result: structured fields, JSON text or Playwright-style markdown. */
export function parseSnapshotResult(result: ToolResult): ParsedSnapshot {
  const structured = result.structuredContent;
  if (structured) {
    const text = firstString(structured, ['snapshot', 'text', 'content', 'tree', 'yaml']);
    if (text !== undefined) {
      const parsed: ParsedSnapshot = {
        text: fencedBody(text),
        truncated: firstBoolean(structured, ['truncated', 'isTruncated']) ?? hasTruncationMarker(text),
      };
      const url = firstString(structured, ['url', 'pageUrl']);
      const title = firstString(structured, ['title', 'pageTitle']);
      if (url !== undefined) parsed.url = url;
      if (title !== undefined) parsed.title = title;
      return parsed;
    }
  }
  const raw = textOf(result);
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const json = JSON.parse(trimmed) as unknown;
      if (isRecord(json)) return parseSnapshotResult({ isError: false, content: [], structuredContent: json });
    } catch {
      /* plain text that happens to start with a brace */
    }
  }
  const state = parsePageState(raw);
  const parsed: ParsedSnapshot = { text: fencedBody(raw), truncated: hasTruncationMarker(raw) };
  if (state.url !== undefined) parsed.url = state.url;
  if (state.title !== undefined) parsed.title = state.title;
  return parsed;
}

/** Keeps lines up to `depth` levels below the root (two spaces per level). */
export function limitDepth(text: string, depth: number | undefined): { text: string; dropped: boolean } {
  if (depth === undefined || !Number.isFinite(depth) || depth < 0) return { text, dropped: false };
  const kept: string[] = [];
  let dropped = false;
  for (const line of text.split('\n')) {
    const indent = line.length - line.trimStart().length;
    if (Math.floor(indent / 2) <= depth) kept.push(line);
    else dropped = true;
  }
  return { text: kept.join('\n'), dropped };
}

/** Truncates at a line boundary so the result, including the marker, fits in `maxChars`. */
export function clampSnapshot(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const budget = Math.max(0, maxChars - SNAPSHOT_TRUNCATED_MARKER.length - 1);
  const cut = text.lastIndexOf('\n', budget);
  return { text: `${text.slice(0, cut > 0 ? cut : budget)}\n${SNAPSHOT_TRUNCATED_MARKER}`, truncated: true };
}

const VALUE_LINE = /^(\s*-\s+(?:textbox|searchbox|combobox|spinbutton|slider)\b[^\n]*?\[ref=([A-Za-z0-9]+)\][^\n]*?):\s(.*)$/;

/** Value-bearing control lines in a snapshot: `ref` of each, in order, without duplicates. */
export function valueRefs(text: string): string[] {
  const refs: string[] = [];
  for (const line of text.split('\n')) {
    const ref = VALUE_LINE.exec(line)?.[2];
    if (ref && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** Replaces the value of every line whose ref is in `sensitive`. */
export function redactRefs(text: string, sensitive: ReadonlySet<string>): string {
  if (sensitive.size === 0) return text;
  return text
    .split('\n')
    .map((line) => {
      const match = VALUE_LINE.exec(line);
      return match?.[2] && sensitive.has(match[2]) ? `${match[1]}: ${REDACTED_VALUE}` : line;
    })
    .join('\n');
}
