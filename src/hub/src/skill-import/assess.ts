/**
 * Turns the text of a SKILL.md into what BotDesk would save, or the reason it cannot be saved, plus the notes the owner
 * should read before publishing. Pure: nothing here touches the network or the store.
 *
 * The rules are BotDesk's own (`SKILL_LIMITS`, `validateSkillInput`, the same checks a skill written by hand passes) plus
 * the Agent Skills specification's rule for names. Only the instructions are imported: whatever sits next to SKILL.md
 * (scripts, references, assets) is left out and reported.
 */
import { SKILL_LIMITS, detectInjection, findCredentialPatterns, looksLikeCredential, validateSkillInput } from '@botdesk/agent';
import type { SkillInput, SkillNote } from '@botdesk/shared';
import { parseSkillFile } from './frontmatter';
import { describeRemoved, normalizeUntrustedText, type RemovedReport } from './text';

/** Lowercase letters, digits and single hyphens, at most 64 characters: the Agent Skills specification. */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 64;
const LICENSE_MAX = 200;
const NOTE_FILES = 6;
const KNOWN_FIELDS = new Set(['name', 'description', 'license']);

export interface BundledFiles {
  /** Files next to SKILL.md that an import leaves out. */
  count: number;
  /** Their paths relative to the skill's folder: all of them, or the first few hundred. */
  files: readonly string[];
}

export interface Assessment {
  state: 'ready' | 'blocked';
  reason?: string;
  name?: string;
  description?: string;
  /** The text of the instructions, normalized. */
  instructions: string;
  chars: number;
  license?: string;
  /** Invisible characters removed from the whole file. */
  removed: number;
  htmlComments: number;
  notes: SkillNote[];
  /** Exactly what would be saved. Present when `ready`. */
  saved?: SkillInput;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Cuts a description to `max` characters at a word boundary and ends it with an ellipsis. */
export function shortenDescription(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = text.slice(0, max - 1);
  const space = room.lastIndexOf(' ');
  return `${(space > max * 0.6 ? room.slice(0, space) : room).trimEnd()}…`;
}

/** Whether `text` names `path`: not as part of a longer word or path (`./path` counts, `other/path` does not). */
function mentions(text: string, path: string): boolean {
  for (let from = 0; ; ) {
    const at = text.indexOf(path, from);
    if (at < 0) return false;
    from = at + 1;
    const before = at === 0 ? '' : text.charAt(at - 1);
    const dotSlash = before === '/' && text.charAt(at - 2) === '.' && !/[\w./-]/.test(text.charAt(at - 3));
    if (/[\w./-]/.test(before) && !dotSlash) continue;
    if (/[\w-]/.test(text.charAt(at + path.length))) continue;
    return true;
  }
}

/** Bundled files (or, for a folder such as `references/`, bundled folders) that the instructions mention. */
function referencedFiles(text: string, files: readonly string[]): string[] {
  const hits = files.filter((file) => mentions(text, file));
  const folders = new Set(files.filter((file) => file.includes('/')).map((file) => file.slice(0, file.indexOf('/'))));
  for (const folder of folders) {
    if (hits.some((file) => file.startsWith(`${folder}/`))) continue;
    if (mentions(text, `${folder}/`)) hits.push(`${folder}/`);
  }
  return hits;
}

function listed(names: readonly string[], limit: number): string {
  const shown = names.slice(0, limit).map((name) => clip(normalizeUntrustedText(name).text, 80));
  return names.length > limit ? `${shown.join(', ')} and ${names.length - limit} more` : shown.join(', ');
}

/** What sits next to SKILL.md, by its top-level names: `references/, scripts/, LICENSE.txt`. */
function topLevel(files: readonly string[]): string[] {
  const names: string[] = [];
  for (const file of files) {
    const slash = file.indexOf('/');
    const top = slash < 0 ? file : `${file.slice(0, slash)}/`;
    if (!names.includes(top)) names.push(top);
  }
  return names;
}

function credentialReason(instructions: string, description: string): string {
  const kinds = [...new Set(findCredentialPatterns(`${description}\n${instructions}`).map((finding) => finding.kind))];
  return `It contains text that looks like a credential${kinds.length > 0 ? ` (${kinds.join(', ')})` : ''}, and BotDesk never keeps those in a skill.`;
}

export function assessSkill(source: string, bundled: BundledFiles): Assessment {
  const cleaned = normalizeUntrustedText(source);
  const removed: RemovedReport = { total: cleaned.removed.total, kinds: { ...cleaned.removed.kinds } };
  const notes: SkillNote[] = [];
  let reason: string | undefined;

  // Values read out of the front matter can hold characters that were only escapes in the text (`\u200b`): clean them too.
  const parsed = parseSkillFile(cleaned.text);
  const read = (key: string): string | undefined => {
    const value = parsed.ok ? parsed.front.fields.get(key) : undefined;
    if (value === undefined) return undefined;
    const again = normalizeUntrustedText(value);
    removed.total += again.removed.total;
    for (const [kind, n] of Object.entries(again.removed.kinds)) {
      removed.kinds[kind as keyof RemovedReport['kinds']] = (removed.kinds[kind as keyof RemovedReport['kinds']] ?? 0) + n;
    }
    return flat(again.text);
  };

  const name = read('name');
  let description = read('description');
  const licenseText = read('license');
  const license = licenseText ? clip(licenseText, LICENSE_MAX) : undefined;
  const instructions = parsed.ok ? parsed.body.trim() : '';
  const htmlComments = (instructions.match(/<!--/g) ?? []).length;

  if (!parsed.ok) reason = parsed.reason;
  else if (!name) reason = 'The front matter has no name.';
  else if (name.length > NAME_MAX || !NAME.test(name)) {
    reason = `The name “${clip(name, 60)}” is not valid: use lowercase letters, numbers and single hyphens, up to ${NAME_MAX} characters.`;
  } else if (!description) reason = 'The front matter has no description.';

  if (description && description.length > SKILL_LIMITS.descriptionMax) {
    const before = description.length;
    description = shortenDescription(description, SKILL_LIMITS.descriptionMax);
    notes.push({ tone: 'warn', text: `The description was shortened from ${before} to ${description.length} characters, the most a skill can hold.` });
  }

  if (!reason) {
    if (instructions === '') reason = 'It has no instructions after the front matter.';
    else if (instructions.length > SKILL_LIMITS.instructionsMax) {
      reason = `Too large: the instructions are ${plural(instructions.length, 'character')} and a skill can hold ${SKILL_LIMITS.instructionsMax.toLocaleString('en-US')}.`;
    }
  }

  let saved: SkillInput | undefined;
  if (!reason && name && description) {
    const check = validateSkillInput({ name, description, instructions });
    if (check.ok) saved = check.value;
    else reason = looksLikeCredential(instructions) || looksLikeCredential(description) ? credentialReason(instructions, description) : check.error;
  }

  if (removed.total > 0) notes.push({ tone: 'warn', text: `Removed ${describeRemoved(removed)}. Text a reader cannot see can still steer a Bot.` });
  if (htmlComments > 0) {
    notes.push({
      tone: 'warn',
      text: `Contains ${plural(htmlComments, 'HTML comment')}. A Markdown viewer hides them but a Bot reads them; they show in the text below.`,
    });
  }
  const injection = parsed.ok ? detectInjection(`${description ?? ''}\n${instructions}`) : [];
  if (injection.length > 0) {
    notes.push({ tone: 'warn', text: `Contains wording a Bot should not follow blindly: it ${injection.join('; it ')}. Read the text before you publish.` });
  }
  if (bundled.count > 0) {
    const names = topLevel(bundled.files);
    notes.push({
      tone: 'info',
      text: `Left out: ${plural(bundled.count, 'file')} next to SKILL.md${names.length > 0 ? ` (${listed(names, 4)})` : ''}. Only the instructions are imported, and a Bot cannot run bundled scripts.`,
    });
    const missing = referencedFiles(instructions, bundled.files);
    if (missing.length > 0) {
      notes.push({ tone: 'warn', text: `The instructions refer to files that were not imported: ${listed(missing, NOTE_FILES)}. The skill may not work without them.` });
    }
  }
  const ignored = parsed.ok ? parsed.front.keys.filter((key) => !KNOWN_FIELDS.has(key)) : [];
  if (ignored.length > 0) notes.push({ tone: 'info', text: `Front matter fields that are not imported: ${listed(ignored, 8)}.` });

  return {
    state: reason ? 'blocked' : 'ready',
    ...(reason ? { reason } : {}),
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    instructions,
    chars: instructions.length,
    ...(license ? { license } : {}),
    removed: removed.total,
    htmlComments,
    notes,
    ...(saved ? { saved } : {}),
  };
}
