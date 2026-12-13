/**
 * Reads the front matter of a SKILL.md: the `---` block at the top, which the Agent Skills specification defines as YAML
 * holding a `name` and a `description` (and optionally `license`, `compatibility`, `metadata`, `allowed-tools`).
 *
 * This is deliberately not a YAML parser. The text comes from strangers, and BotDesk needs three scalars out of it, so
 * only top-level `key: value` pairs are read: plain, single-quoted, double-quoted and block (`|`, `>`) scalars, including
 * values that continue on the following lines. Nested mappings and lists are skipped, and anchors, aliases, tags, merge
 * keys and flow collections are never evaluated, so nothing in the file can make the parser do work of its own.
 *
 * It is lenient where YAML is strict and the author's intent is clear (a plain value that contains `: `), and strict where
 * the text is broken (a quote that is never closed). Expects LF line breaks (see `normalizeUntrustedText`).
 */

export interface FrontMatter {
  /** Top-level keys that hold a scalar. The first occurrence of a repeated key wins. */
  fields: ReadonlyMap<string, string>;
  /** Every top-level key in order, whatever its value. */
  keys: readonly string[];
}

export type SkillFile = { ok: true; front: FrontMatter; body: string } | { ok: false; reason: string };

const MAX_FRONT_MATTER_CHARS = 64 * 1024;

const NO_FRONT_MATTER = 'SKILL.md does not start with a front matter block (--- ... ---) that holds a name and a description.';
const OPEN = /^---[ \t]*$/;
const CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const KEY = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]+(.*))?$/;
const NESTED = /^(?:-(?:\s|$)|[A-Za-z0-9_][A-Za-z0-9_.-]*\s*:(?:\s|$))/;
const BLOCK_HEADER = /^([|>])([+-]?)([1-9]?)([+-]?)[ \t]*(?:#.*)?$/;
const INDENTED = /^[ \t]/;

class FrontMatterError extends Error {}

export function parseSkillFile(text: string): SkillFile {
  const firstBreak = text.indexOf('\n');
  if (firstBreak < 0 || !OPEN.test(text.slice(0, firstBreak))) return { ok: false, reason: NO_FRONT_MATTER };
  const lines: string[] = [];
  let size = 0;
  let pos = firstBreak + 1;
  while (pos <= text.length) {
    const eol = text.indexOf('\n', pos);
    const end = eol < 0 ? text.length : eol;
    const line = text.slice(pos, end);
    if (CLOSE.test(line)) {
      try {
        return { ok: true, front: parseMapping(lines), body: text.slice(Math.min(text.length, end + 1)) };
      } catch (error) {
        if (error instanceof FrontMatterError) return { ok: false, reason: error.message };
        throw error;
      }
    }
    size += line.length + 1;
    if (size > MAX_FRONT_MATTER_CHARS) return { ok: false, reason: 'The front matter is longer than 64 KB.' };
    lines.push(line);
    if (eol < 0) break;
    pos = eol + 1;
  }
  return { ok: false, reason: 'The front matter is not closed with a --- line.' };
}

function parseMapping(lines: readonly string[]): FrontMatter {
  const fields = new Map<string, string>();
  const keys: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const match = KEY.exec(lines[i] as string);
    i += 1;
    if (!match) continue;
    const key = match[1] as string;
    const { value, next } = readValue((match[2] ?? '').trimEnd(), lines, i);
    i = next;
    keys.push(key);
    if (value !== undefined && !fields.has(key)) fields.set(key, value);
  }
  return { fields, keys };
}

interface Read {
  /** Undefined for a nested mapping or list. */
  value: string | undefined;
  /** Index of the first line after the value. */
  next: number;
}

function readValue(rest: string, lines: readonly string[], from: number): Read {
  const text = rest.trim();
  if (text === '' || text.startsWith('#')) return readIndented(lines, from);
  const first = text.charAt(0);
  if (first === '|' || first === '>') return readBlock(text, lines, from);
  if (first === '"' || first === "'") return readQuoted(text, first, lines, from);
  return readPlain(text, lines, from);
}

const stripComment = (text: string): string => text.replace(/(?:^|[ \t])#.*$/, '').trim();

/** The key has no value on its line: the lines under it are a nested structure, or a plain value that continues there. */
function readIndented(lines: readonly string[], from: number): Read {
  const parts: string[] = [];
  let nested = false;
  let i = from;
  for (; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim() === '') continue;
    if (!INDENTED.test(line)) break;
    const text = line.trim();
    if (text.startsWith('#')) continue;
    if (parts.length === 0 && NESTED.test(text)) nested = true;
    parts.push(stripComment(text));
  }
  return { value: nested ? undefined : parts.join(' ').trim(), next: i };
}

/** A plain value, which may continue on indented lines. */
function readPlain(text: string, lines: readonly string[], from: number): Read {
  const parts = [stripComment(text)];
  let i = from;
  while (i < lines.length) {
    let j = i;
    while (j < lines.length && (lines[j] as string).trim() === '') j += 1;
    if (j >= lines.length || !INDENTED.test(lines[j] as string)) break;
    const next = (lines[j] as string).trim();
    i = j + 1;
    if (!next.startsWith('#')) parts.push(stripComment(next));
  }
  return { value: parts.join(' ').trim(), next: i };
}

const ESCAPES: Record<string, string> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\u0085',
  _: '\u00a0',
  L: '\u2028',
  P: '\u2029',
};
const HEX_ESCAPE: Record<string, number> = { x: 2, u: 4, U: 8 };

/** The escape after a backslash: its text, and how many characters it took. An unknown escape stays as written. */
function unescape(line: string, at: number): { text: string; used: number } {
  const code = line.charAt(at);
  const simple = ESCAPES[code];
  if (simple !== undefined) return { text: simple, used: 1 };
  const digits = HEX_ESCAPE[code];
  if (digits !== undefined) {
    const hex = line.slice(at + 1, at + 1 + digits);
    const cp = /^[0-9A-Fa-f]+$/.test(hex) && hex.length === digits ? Number.parseInt(hex, 16) : Number.NaN;
    if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), used: 1 + digits };
  }
  return { text: `\\${code}`, used: 1 };
}

/** Scans one line of a quoted scalar. `closed` is false when the line ends inside the quotes; `joined` is a `\` at its end. */
function scanQuoted(line: string, quote: string): { text: string; closed: boolean; joined: boolean } {
  let text = '';
  for (let k = 0; k < line.length; k += 1) {
    const ch = line.charAt(k);
    if (quote === '"' && ch === '\\') {
      if (k + 1 >= line.length) return { text, closed: false, joined: true };
      const escape = unescape(line, k + 1);
      text += escape.text;
      k += escape.used;
    } else if (ch === quote) {
      if (quote === "'" && line.charAt(k + 1) === "'") {
        text += "'";
        k += 1;
      } else {
        return { text, closed: true, joined: false };
      }
    } else {
      text += ch;
    }
  }
  return { text, closed: false, joined: false };
}

function readQuoted(text: string, quote: string, lines: readonly string[], from: number): Read {
  let value = '';
  let line = text.slice(1);
  let i = from;
  for (;;) {
    const scanned = scanQuoted(line, quote);
    value += scanned.text;
    if (scanned.closed) return { value, next: i };
    if (i >= lines.length) throw new FrontMatterError('A quoted value in the front matter is never closed.');
    // A line break inside quotes folds to one space, unless a backslash ended the line.
    if (!scanned.joined) value = `${value.trimEnd()} `;
    line = (lines[i] as string).trimStart();
    i += 1;
  }
}

/** `|` keeps line breaks, `>` folds them into spaces. Chomping indicators are accepted; values are trimmed anyway. */
function readBlock(header: string, lines: readonly string[], from: number): Read {
  const match = BLOCK_HEADER.exec(header);
  if (!match) return readPlain(header, lines, from);
  const folded = match[1] === '>';
  let indent = Number(match[3] || 0);
  const content: string[] = [];
  let i = from;
  for (; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim() === '') {
      content.push('');
      continue;
    }
    const lead = line.length - line.trimStart().length;
    if (indent === 0) {
      if (lead === 0) break;
      indent = lead;
    }
    if (lead < indent) break;
    content.push(line.slice(indent));
  }
  return { value: (folded ? fold(content) : content.join('\n')).trim(), next: i };
}

function fold(lines: readonly string[]): string {
  let out = '';
  let breaks = 0;
  for (const line of lines) {
    if (line === '') {
      breaks += 1;
      continue;
    }
    out = out === '' ? line : `${out}${breaks > 0 ? '\n'.repeat(breaks) : ' '}${line}`;
    breaks = 0;
  }
  return out;
}
