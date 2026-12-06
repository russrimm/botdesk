/** Text helpers for model-visible output. */

export function truncate(text: string, max: number, note = '…[truncated]'): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - note.length))}${note}`;
}

/** Collapse whitespace and cut to `max` characters; used for one-line summaries and logs. */
export function oneLine(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** JSON.stringify that never throws and never returns `undefined`. */
export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return '[unserializable]';
  }
}

export function uniq<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}
