/**
 * Hygiene for text that comes from outside BotDesk (skills imported from GitHub).
 *
 * A skill is read by a Bot as instructions, so characters a person cannot see are a way to hide instructions from the
 * person who reviews it: tag characters (U+E0000 to U+E007F) spell ASCII text that renders as nothing, zero-width
 * characters carry bits, and bidirectional controls reorder what is shown. Every such character is removed, and what was
 * removed is counted so the owner is told.
 *
 * Kept on purpose: tab and line feed, the emoji presentation selectors U+FE0E and U+FE0F, and U+200D (zero-width joiner)
 * between two emoji, which is how one emoji is built from several (a technologist is a person, U+200D, a laptop).
 */

export type HiddenKind = 'control' | 'zeroWidth' | 'bidi' | 'tag' | 'other';

export interface RemovedReport {
  total: number;
  kinds: Partial<Record<HiddenKind, number>>;
}

const KIND_LABEL: Record<HiddenKind, [one: string, many: string]> = {
  control: ['control character', 'control characters'],
  zeroWidth: ['zero-width character', 'zero-width characters'],
  bidi: ['text-direction control', 'text-direction controls'],
  tag: ['tag character', 'tag characters'],
  other: ['other invisible character', 'other invisible characters'],
};

// Line breaks other than LF become LF first (U+0085 would otherwise count as a control character).
const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;
// C0 controls except tab and LF, DEL, C1 controls, the last two code points of the BMP, and every code point Unicode marks
// as default-ignorable (soft hyphen, zero-width, bidi, invisible operators, variation selectors, tag characters, fillers).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFE\uFFFF]|\p{Default_Ignorable_Code_Point}/gu;
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;

function kindOf(cp: number): HiddenKind {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 'control';
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 || cp === 0xfeff || cp === 0x180e) return 'zeroWidth';
  if (cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) return 'bidi';
  if (cp >= 0xe0000 && cp <= 0xe007f) return 'tag';
  return 'other';
}

const isPictographic = (cp: number): boolean => PICTOGRAPHIC.test(String.fromCodePoint(cp));
// Variation selectors 15 and 16, and the five skin tone modifiers: they sit between an emoji and the joiner.
const isEmojiAdjunct = (cp: number): boolean => cp === 0xfe0e || cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff);

function codePointBefore(text: string, index: number): { cp: number; start: number } | undefined {
  if (index <= 0) return undefined;
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return { cp: text.codePointAt(index - 2) as number, start: index - 2 };
  }
  return { cp: low, start: index - 1 };
}

/** A zero-width joiner that glues two emoji together. Anywhere else it is invisible text and goes. */
function joinsEmoji(text: string, index: number): boolean {
  let before = codePointBefore(text, index);
  while (before && isEmojiAdjunct(before.cp)) before = codePointBefore(text, before.start);
  const after = text.codePointAt(index + 1);
  return before !== undefined && after !== undefined && isPictographic(before.cp) && isPictographic(after);
}

/**
 * Line breaks become LF, a leading byte order mark is dropped, and every control or invisible character is removed.
 * (The byte order mark at the very start is a file marker, not text, and is not counted.)
 */
export function normalizeUntrustedText(input: string): { text: string; removed: RemovedReport } {
  const text = (input.charCodeAt(0) === 0xfeff ? input.slice(1) : input).replace(LINE_BREAKS, '\n');
  const kinds: RemovedReport['kinds'] = {};
  let total = 0;
  let out = '';
  let last = 0;
  for (const match of text.matchAll(HIDDEN)) {
    const cp = match[0].codePointAt(0) as number;
    const at = match.index;
    if (cp === 0xfe0e || cp === 0xfe0f || (cp === 0x200d && joinsEmoji(text, at))) continue;
    out += text.slice(last, at);
    last = at + match[0].length;
    const kind = kindOf(cp);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    total += 1;
  }
  return { text: total === 0 ? text : out + text.slice(last), removed: { total, kinds } };
}

/** "45 invisible characters (40 tag characters, 5 zero-width characters)". */
export function describeRemoved(report: RemovedReport): string {
  const parts = (Object.keys(KIND_LABEL) as HiddenKind[])
    .filter((kind) => (report.kinds[kind] ?? 0) > 0)
    .map((kind) => {
      const n = report.kinds[kind] as number;
      return `${n} ${KIND_LABEL[kind][n === 1 ? 0 : 1]}`;
    });
  const noun = report.total === 1 ? 'invisible character' : 'invisible characters';
  return `${report.total} ${noun} (${parts.join(', ')})`;
}
