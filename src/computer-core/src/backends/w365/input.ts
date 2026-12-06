/**
 * Input conversion for desktop tools: key names and scroll distances.
 */
import { clamp } from './util';

// ---------------------------------------------------------------------------------------------------------------------
// Keys. `press_keys` takes key names to press together, written like `["ctrl","c"]`, `["alt","tab"]`,
// `["ctrl","shift","s"]` (docs). Only those spellings are documented; the rest of the table follows the same lowercase
// convention. (unvalidated: names beyond the documented examples)
// ---------------------------------------------------------------------------------------------------------------------

const KEY_NAMES: Record<string, string> = {
  control: 'ctrl',
  ctrl: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  meta: 'win',
  cmd: 'win',
  command: 'win',
  win: 'win',
  windows: 'win',
  super: 'win',
  enter: 'enter',
  return: 'enter',
  esc: 'esc',
  escape: 'esc',
  space: 'space',
  spacebar: 'space',
  backspace: 'backspace',
  delete: 'delete',
  del: 'delete',
  tab: 'tab',
  insert: 'insert',
  ins: 'insert',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pgup: 'pageup',
  pagedown: 'pagedown',
  pgdn: 'pagedown',
  arrowleft: 'left',
  left: 'left',
  arrowright: 'right',
  right: 'right',
  arrowup: 'up',
  up: 'up',
  arrowdown: 'down',
  down: 'down',
  capslock: 'capslock',
  contextmenu: 'apps',
  plus: '+',
  minus: '-',
  equals: '=',
  comma: ',',
  period: '.',
  dot: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  backquote: '`',
};

/** Normalizes one key name (`CTRL`, `ArrowLeft`, `ESC`, `a`, `F5`) to the desktop tool's lowercase spelling. */
export function desktopKey(raw: string): string {
  if (raw === ' ') return 'space';
  const trimmed = raw.trim();
  if (!trimmed) return 'space';
  const squashed = trimmed.toLowerCase().replace(/[\s_-]+/g, '');
  const named = KEY_NAMES[squashed];
  if (named !== undefined) return named;
  if (/^f([1-9]|1\d|2[0-4])$/.test(squashed)) return squashed;
  return trimmed.toLowerCase();
}

export function desktopKeys(keys: readonly string[]): string[] {
  return keys.map(desktopKey);
}

// ---------------------------------------------------------------------------------------------------------------------
// Scrolling. The desktop `scroll` tool works in wheel notches (three notches are about one page), each delta clamped to
// [-20, 20]; the model works in pixels. Larger distances are split across calls.
// ---------------------------------------------------------------------------------------------------------------------

export const MAX_NOTCHES_PER_CALL = 20;
/** A single `act` scroll never issues more than this many tool calls per axis. */
export const MAX_SCROLL_CALLS = 10;

/** Pixels -> notches, rounded to the nearest notch; any non-zero distance is at least one notch. */
export function pixelsToNotches(pixels: number, pixelsPerNotch: number): number {
  if (!Number.isFinite(pixels) || pixels === 0) return 0;
  const notches = Math.round(Math.abs(pixels) / pixelsPerNotch);
  return Math.sign(pixels) * Math.max(1, notches);
}

/** Splits a notch count into per-call deltas within [-20, 20] (bounded by `MAX_SCROLL_CALLS`). */
export function notchSteps(notches: number): number[] {
  const steps: number[] = [];
  let remaining = Math.trunc(notches);
  while (remaining !== 0 && steps.length < MAX_SCROLL_CALLS) {
    const step = clamp(remaining, -MAX_NOTCHES_PER_CALL, MAX_NOTCHES_PER_CALL);
    steps.push(step);
    remaining -= step;
  }
  return steps;
}
