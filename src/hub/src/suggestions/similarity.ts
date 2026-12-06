import { sha256Hex } from '../ports/features/util';

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'your',
  'you',
  'are',
  'each',
  'every',
  'when',
  'then',
  'into',
  'about',
  'have',
  'will',
  'can',
  'all',
  'any',
  'one',
  'out',
  'get',
  'set',
  'now',
  'has',
  'was',
  'not',
  'but',
  'its',
  'run',
  'runs',
  'bot',
  'tell',
  'let',
  'know',
]);

/** Lowercase words of three or more characters, without filler words. */
export function tokens(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return new Set(words.filter((word) => !STOP_WORDS.has(word)));
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Share of the smaller word set that the larger one contains: catches an idea that merely extends an existing one. */
function containment(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const smaller = a.size <= b.size ? a : b;
  const larger = smaller === a ? b : a;
  if (smaller.size < 3) return 0;
  let shared = 0;
  for (const word of smaller) if (larger.has(word)) shared += 1;
  return shared / smaller.size;
}

/** 0..1 word overlap between two texts. */
export const similarity = (a: string, b: string): number => jaccard(tokens(a), tokens(b));

/** True when `text` is close enough to any of `known` to count as the same idea. */
export function isNearDuplicate(text: string, known: readonly string[], threshold = 0.6): boolean {
  const mine = tokens(text);
  return known.some((other) => {
    const theirs = tokens(other);
    return jaccard(mine, theirs) >= threshold || containment(mine, theirs) >= 0.85;
  });
}

/** Stable identity of a suggestion: what it is, not how it was worded. */
export function fingerprintOf(kind: string, key: string): string {
  const normalized = [...tokens(key)].sort().join(' ') || key.toLowerCase().trim();
  return `${kind}:${sha256Hex(normalized).slice(0, 20)}`;
}
