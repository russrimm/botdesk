import type { Bot, Group, Id } from '@botdesk/shared';

/** `Research Bot` -> `ResearchBot`. The hub matches `@handle` against bot names with spaces removed (case-insensitive). */
export function botHandle(name: string): string {
  return name.replace(/\s+/g, '');
}

export interface MentionOption {
  kind: 'bot' | 'group' | 'everyone';
  id: Id;
  label: string;
  handle: string;
  hint?: string;
}

export function mentionOptions(bots: Bot[], groups: Group[], inGroup: boolean): MentionOption[] {
  const options: MentionOption[] = [];
  if (inGroup) options.push({ kind: 'everyone', id: 'everyone', label: 'everyone', handle: 'everyone', hint: 'Every Bot in this group' });
  for (const bot of bots) {
    options.push({ kind: 'bot', id: bot.id, label: bot.name, handle: botHandle(bot.name), hint: bot.label });
  }
  for (const group of groups) {
    options.push({ kind: 'group', id: group.id, label: group.name, handle: botHandle(group.name), hint: 'Group' });
  }
  return options;
}

/** The `@query` being typed at `caret`, if any. */
export function activeMention(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/[\s(]/.test(before.charAt(at - 1))) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query)) return null;
  return { start: at, query };
}

export function filterMentions(options: MentionOption[], query: string, limit = 6): MentionOption[] {
  const q = query.toLowerCase();
  return options
    .filter((o) => o.handle.toLowerCase().startsWith(q) || o.label.toLowerCase().startsWith(q) || (q.length > 1 && o.handle.toLowerCase().includes(q)))
    .slice(0, limit);
}

export function applyMention(
  text: string,
  caret: number,
  start: number,
  handle: string,
): { text: string; caret: number } {
  const insert = `@${handle} `;
  const next = `${text.slice(0, start)}${insert}${text.slice(caret)}`;
  return { text: next, caret: start + insert.length };
}

/** Handles mentioned in `text`, in order. */
export function extractMentions(text: string): string[] {
  return Array.from(text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_.-]+)/g), (m) => m[1] ?? '').filter(Boolean);
}
