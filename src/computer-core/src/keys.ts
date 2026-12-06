/** Key-name normalization for `keypress` actions, `press_key`, and human key events. */

const ALIASES: Record<string, string> = {
  CTRL: 'Control',
  CONTROL: 'Control',
  ALT: 'Alt',
  OPTION: 'Alt',
  SHIFT: 'Shift',
  CMD: 'Meta',
  COMMAND: 'Meta',
  META: 'Meta',
  WIN: 'Meta',
  WINDOWS: 'Meta',
  SUPER: 'Meta',
  ENTER: 'Enter',
  RETURN: 'Enter',
  ESC: 'Escape',
  ESCAPE: 'Escape',
  SPACE: ' ',
  SPACEBAR: ' ',
  BACKSPACE: 'Backspace',
  DELETE: 'Delete',
  DEL: 'Delete',
  TAB: 'Tab',
  INSERT: 'Insert',
  INS: 'Insert',
  HOME: 'Home',
  END: 'End',
  PAGEUP: 'PageUp',
  PGUP: 'PageUp',
  PAGEDOWN: 'PageDown',
  PGDN: 'PageDown',
  ARROWLEFT: 'ArrowLeft',
  LEFT: 'ArrowLeft',
  ARROWRIGHT: 'ArrowRight',
  RIGHT: 'ArrowRight',
  ARROWUP: 'ArrowUp',
  UP: 'ArrowUp',
  ARROWDOWN: 'ArrowDown',
  DOWN: 'ArrowDown',
  CAPSLOCK: 'CapsLock',
  CONTEXTMENU: 'ContextMenu',
  PLUS: '+',
  MINUS: '-',
  EQUALS: '=',
  COMMA: ',',
  PERIOD: '.',
  DOT: '.',
  SLASH: '/',
  BACKSLASH: '\\',
  SEMICOLON: ';',
  QUOTE: "'",
  BACKQUOTE: '`',
};

const MODIFIERS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

/** Normalizes one key name to the spelling Playwright's keyboard expects. Unknown names pass through unchanged. */
export function normalizeKey(raw: string): string {
  if (raw === ' ') return ' ';
  const trimmed = raw.trim();
  if (!trimmed) return ' ';
  const squashed = trimmed.toUpperCase().replace(/[\s_-]+/g, '');
  const alias = ALIASES[squashed];
  if (alias !== undefined) return alias;
  if (/^F([1-9]|1\d|2[0-4])$/.test(squashed)) return squashed;
  return trimmed;
}

export function isModifierKey(key: string): boolean {
  return MODIFIERS.has(key);
}

/**
 * Normalizes a key combination. Single uppercase letters become lowercase when a Control/Alt/Meta modifier is
 * held without Shift, so `['CTRL', 'A']` means Ctrl+A and not Ctrl+Shift+A.
 */
export function normalizeKeys(keys: readonly string[]): string[] {
  const normalized = keys.map(normalizeKey);
  const commandModifier = normalized.some((k) => k === 'Control' || k === 'Alt' || k === 'Meta');
  if (!commandModifier || normalized.includes('Shift')) return normalized;
  return normalized.map((k) => (/^[A-Z]$/.test(k) ? k.toLowerCase() : k));
}

/** Splits `Control+Shift+P` (or `Control++`) into key names. */
export function parseKeyChord(chord: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (const ch of chord.trim()) {
    if (ch === '+' && current !== '') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '') parts.push(current);
  return parts;
}
