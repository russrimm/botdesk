/**
 * `browser_snapshot` of the Edge DOM tools -> the YAML-like text of `SemanticSnapshot`.
 *
 * The documented result is JSON: `{snapshotId, nodeCount, nodes[{ref, role, name, value, focused, selected, checked}]}`
 * (a flat list, at most 500 nodes, refs like `e5`, valid only for the three most recent snapshots and until the tab
 * navigates). Validated live through the gateway (2026-12-08): that flat layout, in `chromium` browser mode. The Learn page only says
 * "a JSON object containing the accessibility snapshot and ref IDs", so a nested tree (`children`) is accepted as well.
 *
 * Values of editable controls are redacted: the service replaces them with length hints when asked (`redactValues`), and
 * without that guarantee every value is replaced here. Names that look sensitive are always redacted.
 */
import { clip, isRecord } from './util';
import type { ToolResult } from './types';
import { recordOf } from './results';

export const REDACTED_VALUE = '[redacted]';
export const SNAPSHOT_TRUNCATED_MARKER = '# (snapshot truncated)';

export interface SnapshotNode {
  ref: string;
  role: string;
  name: string;
  value: string | undefined;
  flags: string[];
  depth: number;
}

export interface ParsedSnapshot {
  snapshotId: string | undefined;
  nodes: SnapshotNode[];
  /** Total nodes the service counted (more than `nodes.length` when it cut the list). */
  nodeCount: number | undefined;
}

function flagsOf(node: Record<string, unknown>): string[] {
  const flags: string[] = [];
  if (node['focused'] === true) flags.push('focused');
  if (node['selected'] === true) flags.push('selected');
  const checked = node['checked'];
  if (checked === true) flags.push('checked');
  else if (typeof checked === 'string' && checked !== '' && checked !== 'false') flags.push(`checked=${checked}`);
  return flags;
}

function toNode(raw: Record<string, unknown>, depth: number): SnapshotNode | undefined {
  const ref = raw['ref'] ?? raw['id'];
  if (typeof ref !== 'string' && typeof ref !== 'number') return undefined;
  const value = raw['value'];
  return {
    ref: String(ref),
    role: typeof raw['role'] === 'string' && raw['role'] !== '' ? raw['role'] : 'generic',
    name: typeof raw['name'] === 'string' ? raw['name'] : '',
    value: typeof value === 'string' || typeof value === 'number' ? String(value) : undefined,
    flags: flagsOf(raw),
    depth,
  };
}

function walk(raw: unknown, depth: number, into: SnapshotNode[]): void {
  if (!isRecord(raw)) return;
  const node = toNode(raw, depth);
  if (node) into.push(node);
  const children = raw['children'];
  if (Array.isArray(children)) for (const child of children) walk(child, node ? depth + 1 : depth, into);
}

export function parseSnapshot(result: ToolResult): ParsedSnapshot {
  const record = recordOf(result);
  if (!record) return { snapshotId: undefined, nodes: [], nodeCount: undefined };
  const body = isRecord(record['snapshot']) ? record['snapshot'] : record;
  const idValue = record['snapshotId'] ?? record['snapshot_id'] ?? body['snapshotId'] ?? body['id'];
  const nodes: SnapshotNode[] = [];
  if (Array.isArray(body['nodes'])) {
    for (const raw of body['nodes']) if (isRecord(raw)) walk(raw, 0, nodes);
  } else {
    walk(body['tree'] ?? body['root'], 0, nodes);
  }
  const count = body['nodeCount'] ?? record['nodeCount'];
  return {
    snapshotId: typeof idValue === 'string' || typeof idValue === 'number' ? String(idValue) : undefined,
    nodes,
    nodeCount: typeof count === 'number' ? count : undefined,
  };
}

const EDITABLE_ROLES = /^(textbox|searchbox|combobox|spinbutton|slider|edit|input|textarea|text|password)$/i;
const SENSITIVE_NAME = /pass(word|code)?\b|pwd|secret|token|\botp\b|one[- ]?time|verification code|security code|cvv|cvc|card number|\bssn\b|\bpin\b/i;

export interface RenderOptions {
  /** The service does not guarantee redaction of values: replace every editable value. */
  redactAllValues: boolean;
  maxDepth?: number;
}

/** One line per node: `- role "name" [ref=e5] [focused]: value`, indented by depth. */
export function renderSnapshot(nodes: readonly SnapshotNode[], options: RenderOptions): string {
  const lines: string[] = [];
  for (const node of nodes) {
    if (options.maxDepth !== undefined && node.depth > options.maxDepth) continue;
    const editable = EDITABLE_ROLES.test(node.role);
    let value = node.value;
    if (value !== undefined && value !== '' && editable && (options.redactAllValues || SENSITIVE_NAME.test(node.name))) value = REDACTED_VALUE;
    const name = node.name ? ` "${clip(node.name, 200).replace(/"/g, "'")}"` : '';
    const flags = node.flags.map((flag) => ` [${flag}]`).join('');
    lines.push(`${'  '.repeat(node.depth)}- ${node.role}${name} [ref=${node.ref}]${flags}${value ? `: ${clip(value, 200)}` : ''}`);
  }
  return lines.join('\n');
}

/** Truncates at a line boundary so the result, including the marker, fits in `maxChars`. */
export function clampSnapshot(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const budget = Math.max(0, maxChars - SNAPSHOT_TRUNCATED_MARKER.length - 1);
  const cut = text.lastIndexOf('\n', budget);
  return { text: `${text.slice(0, cut > 0 ? cut : budget)}\n${SNAPSHOT_TRUNCATED_MARKER}`, truncated: true };
}
