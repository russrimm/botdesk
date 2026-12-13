/**
 * The menu of the "Import skills" dialog, and the strict validation of anything a user types instead of picking from it.
 *
 * Every entry was CHECKED on 2026-12-12 before it was listed: the repository is public and not archived, GitHub's tree API
 * returns its whole file list in one response, and each folder under the listed one holds a SKILL.md with a front matter
 * block the importer can read.
 *
 *  - github/awesome-copilot: default branch `main`, MIT license, 474 folders at `skills/<name>/SKILL.md`.
 *  - anthropics/skills: default branch `main`, 19 folders under `skills/`. GitHub detects no license for the repository;
 *    individual skills state their own (some say "Complete terms in LICENSE.txt").
 *  - openai/skills: default branch `main`. The curated set lives in `skills/.curated` (39 folders); `skills/.system` holds
 *    five skills that ship with Codex and are not listed. GitHub detects no license.
 *  - vercel-labs/agent-skills: default branch `main`, 9 folders under `skills/`. GitHub detects no license.
 *
 * The importer shows the license GitHub reports for the repository and the license a skill declares, and links to the
 * source; it never fills one in. microsoft/* repositories are left out on purpose.
 */
import { BotdeskError, type SkillListRequest, type SkillSource } from '@botdesk/shared';

export const SKILL_SOURCES: readonly SkillSource[] = [
  {
    id: 'awesome-copilot',
    name: 'Awesome Copilot',
    repository: 'github/awesome-copilot',
    folder: 'skills',
    description: 'Community skills collected by GitHub for Copilot and other agents.',
  },
  {
    id: 'anthropics-skills',
    name: 'Anthropic skills',
    repository: 'anthropics/skills',
    folder: 'skills',
    description: 'Skills published by Anthropic. Each one states its own license.',
  },
  {
    id: 'openai-skills',
    name: 'OpenAI curated skills',
    repository: 'openai/skills',
    folder: 'skills/.curated',
    description: 'The curated set from OpenAI’s skills repository.',
  },
  {
    id: 'vercel-agent-skills',
    name: 'Vercel agent skills',
    repository: 'vercel-labs/agent-skills',
    folder: 'skills',
    description: 'Skills for React, Next.js and deploying to Vercel.',
  },
];

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF_PART = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const FOLDER_PART = /^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/;

const invalid = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);

/** `owner/repo` and nothing else: no URL, no path, no `.git`. Returns it as typed. */
export function parseRepository(input: string): { owner: string; repo: string; fullName: string } {
  const text = input.trim();
  const [owner, repo, ...extra] = text.split('/');
  if (
    extra.length > 0 ||
    !owner ||
    !repo ||
    !OWNER.test(owner) ||
    !REPO.test(repo) ||
    repo === '.' ||
    repo === '..' ||
    repo.toLowerCase().endsWith('.git')
  ) {
    throw invalid('Enter a GitHub repository as owner/repo, for example github/awesome-copilot.');
  }
  return { owner, repo, fullName: `${owner}/${repo}` };
}

/** A branch or tag name: letters, digits, `.`, `_`, `-` and `/` between parts, none of which starts with a dot or a dash. */
export function parseRef(input: string | undefined): string | undefined {
  const text = (input ?? '').trim();
  if (text === '') return undefined;
  if (text.length > 100 || text.includes('..') || text.split('/').some((part) => !REF_PART.test(part))) {
    throw invalid('The branch or tag can use letters, numbers, dots, dashes, underscores and slashes only.');
  }
  return text;
}

/** A folder inside the repository, without leading or trailing slashes. Empty means the whole repository. */
export function parseFolder(input: string | undefined): string {
  const text = (input ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (text === '') return '';
  const parts = text.split('/');
  if (text.length > 200 || parts.length > 10 || parts.some((part) => !FOLDER_PART.test(part) || part === '.' || part === '..')) {
    throw invalid('The folder can use letters, numbers, spaces, dots, dashes and underscores, separated by slashes. “..” is not allowed.');
  }
  return text;
}

export interface Selector {
  repository: { owner: string; repo: string; fullName: string };
  ref?: string;
  folder: string;
}

/** A menu entry by id, or a repository typed by the user. */
export function resolveSelector(request: SkillListRequest): Selector {
  if (request.sourceId !== undefined) {
    const source = SKILL_SOURCES.find((entry) => entry.id === request.sourceId);
    if (!source) throw invalid('That source is not in the menu.');
    return { repository: parseRepository(source.repository), folder: source.folder ?? '' };
  }
  if (!request.repository) throw invalid('Choose a source, or enter a GitHub repository as owner/repo.');
  const ref = parseRef(request.ref);
  return { repository: parseRepository(request.repository), ...(ref ? { ref } : {}), folder: parseFolder(request.folder) };
}
