/** Maps Playwright-style key names (what the agent and the browser UI use) to X11 keysym names for xdotool. */
import { normalizeKey, normalizeKeys, parseKeyChord } from '@botdesk/computer-core/local';

const KEYSYMS: Record<string, string> = {
  Control: 'ctrl',
  Shift: 'shift',
  Alt: 'alt',
  Meta: 'super',
  Enter: 'Return',
  Escape: 'Escape',
  Backspace: 'BackSpace',
  Delete: 'Delete',
  Tab: 'Tab',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'Prior',
  PageDown: 'Next',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  CapsLock: 'Caps_Lock',
  ContextMenu: 'Menu',
  ' ': 'space',
};

/** X11 keysym names of printable ASCII punctuation (xdotool does not accept the raw characters for all of them). */
const PUNCTUATION: Record<string, string> = {
  '!': 'exclam',
  '"': 'quotedbl',
  '#': 'numbersign',
  $: 'dollar',
  '%': 'percent',
  '&': 'ampersand',
  "'": 'apostrophe',
  '(': 'parenleft',
  ')': 'parenright',
  '*': 'asterisk',
  '+': 'plus',
  ',': 'comma',
  '-': 'minus',
  '.': 'period',
  '/': 'slash',
  ':': 'colon',
  ';': 'semicolon',
  '<': 'less',
  '=': 'equal',
  '>': 'greater',
  '?': 'question',
  '@': 'at',
  '[': 'bracketleft',
  '\\': 'backslash',
  ']': 'bracketright',
  '^': 'asciicircum',
  _: 'underscore',
  '`': 'grave',
  '{': 'braceleft',
  '|': 'bar',
  '}': 'braceright',
  '~': 'asciitilde',
};

/** One normalized key name (`normalizeKey` output) as an xdotool key argument. */
export function toXKey(name: string): string {
  const known = KEYSYMS[name];
  if (known) return known;
  if (name.length === 1) return PUNCTUATION[name] ?? name;
  return name; // F1..F24, keysym names such as XF86AudioPlay, anything else xdotool may know
}

/** A key chord such as `['CTRL', 'A']` (or `['Ctrl+A']`) as the xdotool argument `ctrl+a`: every key down in order, up in reverse. */
export function toXChord(keys: readonly string[]): string {
  const flat = keys.flatMap((key) => (key.length > 1 && key.includes('+') ? parseKeyChord(key) : [key]));
  return normalizeKeys(flat)
    .map((key) => toXKey(key))
    .join('+');
}

/** One raw key name (a DOM `KeyboardEvent.key`) as an xdotool key argument. */
export function domKeyToX(key: string): string {
  return toXKey(normalizeKey(key));
}
