/**
 * Importing skills from GitHub catalogs (awesome-copilot and any repository that follows the Agent Skills layout).
 *
 * The flow, and why it is shaped this way:
 *  1. `list`: resolves a branch to a commit once, reads the repository's whole file tree in one call, and lists the skill
 *     folders from it. Nothing else is downloaded. The commit is returned, and every later request is pinned to it: what is
 *     previewed is what is imported, even when the repository moves on in between.
 *  2. `describe`: reads SKILL.md files (from the raw host, which is not counted against GitHub's API limit) for names,
 *     descriptions and what blocks an import. The dialog asks for a few dozen at a time.
 *  3. `preview`: one skill's text as a Bot would read it, with what an import leaves out.
 *  4. `import`: saves the chosen skills. Each is checked again against the same rules as a skill typed by hand, arrives as a
 *     draft with `source: 'catalog'`, and keeps where it came from.
 *
 * The text is untrusted: it is cleaned of invisible characters, never executed, and nothing named inside it is fetched.
 * Every file's bytes are checked against the hash the tree lists, so a file that is not the one the commit contains is
 * refused. See docs/SECURITY.md.
 */
import {
  BotdeskError,
  LIMITS,
  nowIso,
  type Id,
  type SkillDetail,
  type SkillImportOutcome,
  type SkillImportRequest,
  type SkillImportResult,
  type SkillListing,
  type SkillListRequest,
  type SkillNote,
  type SkillPin,
  type SkillPreview,
  type SkillSource,
} from '@botdesk/shared';
import { SKILL_LIMITS } from '@botdesk/agent';
import type { HubContext } from '../context';
import { audit } from '../ports/features/core-services';
import { createSafeFetch } from '../ports/features/safe-http';
import { Mutex, errorMessage, systemNow, type Now } from '../ports/features/util';
import { core } from '../services/registry';
import { MAX_SKILLS_PER_USER } from '../services/skills';
import { assessSkill, type Assessment } from './assess';
import { GithubClient, MAX_FILE_BYTES, gitBlobSha, type RepoInfo } from './github';
import { Lru, MAX_LISTED, buildSkillFolders, inFolder, type SkillFolder } from './skill-index';
import { SKILL_SOURCES, parseRepository, resolveSelector } from './sources';

export const SKILL_IMPORT_SERVICE_KEY = 'skillImport';

const REF_TTL_MS = 10 * 60_000;
const REPO_TTL_MS = 60 * 60_000;
/** Decoded SKILL.md files kept, by the hash of their bytes: a changed file has a new hash, so entries never go stale. */
const TEXT_CACHE_CHARS = 8_000_000;
const INDEX_CACHE_ENTRIES = 8;
/** Repositories and branches remembered: bounded, because the names come from the user. */
const NAME_CACHE_ENTRIES = 200;
const PREVIEW_CHARS = SKILL_LIMITS.instructionsMax;
const SHA = /^[0-9a-f]{40}$/;

const invalid = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);

interface Index {
  repo: RepoInfo;
  commit: string;
  folders: Map<string, SkillFolder>;
}

interface Mine {
  count: number;
  /** Lowercase names the user already has. */
  names: Set<string>;
  /** Folders imported before: see `originKey`. */
  origins: Set<string>;
}

const originKey = (repository: string, folder: string): string => `${repository.toLowerCase()}\0${folder}`;

type Read = { folder: string; error: string } | { folder: string; assessment: Assessment };

/** `name-2`, `name-3`, ... the first one the user does not have yet. */
function withNumber(name: string, taken: ReadonlySet<string>): string | undefined {
  for (let n = 2; n < 100; n += 1) {
    if (!taken.has(`${name}-${n}`.toLowerCase())) return `${name}-${n}`;
  }
  return undefined;
}

export interface SkillImportOptions {
  github?: GithubClient;
  /** `GITHUB_TOKEN`: raises GitHub's limit. Sent to GitHub's two hosts only. */
  token?: string;
  now?: Now;
}

export class SkillImportServiceImpl {
  readonly #ctx: HubContext;
  readonly #github: GithubClient;
  readonly #now: Now;
  readonly #repos = new Lru<{ at: number; repo: RepoInfo }>(NAME_CACHE_ENTRIES);
  readonly #refs = new Lru<{ at: number; repo: RepoInfo; ref: string; commit: string }>(NAME_CACHE_ENTRIES);
  readonly #indexes = new Lru<Index>(INDEX_CACHE_ENTRIES);
  readonly #texts = new Lru<string>(TEXT_CACHE_CHARS, (text) => text.length);
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #imports = new Map<Id, Mutex>();

  constructor(ctx: HubContext, options: SkillImportOptions = {}) {
    this.#ctx = ctx;
    this.#now = options.now ?? systemNow;
    this.#github =
      options.github ?? new GithubClient({ fetch: createSafeFetch({ protocols: ['https:'] }), ...(options.token ? { token: options.token } : {}) });
  }

  sources(): SkillSource[] {
    return SKILL_SOURCES.map((source) => ({ ...source }));
  }

  async list(userId: Id, request: SkillListRequest): Promise<SkillListing> {
    const selector = resolveSelector(request);
    const resolved = await this.#resolve(selector.repository, selector.ref, request.refresh === true);
    const index = await this.#index(resolved.repo, resolved.commit);
    const mine = await this.#mine(userId);
    const inScope = [...index.folders.values()].filter((entry) => inFolder(entry.folder, selector.folder));
    return {
      repository: index.repo.fullName,
      url: index.repo.url,
      ref: resolved.ref,
      commit: index.commit,
      folder: selector.folder,
      ...(index.repo.license ? { license: index.repo.license } : {}),
      skills: inScope.slice(0, MAX_LISTED).map((entry) => ({
        folder: entry.folder,
        bytes: entry.bytes,
        extraFiles: entry.extraFiles,
        imported: mine.origins.has(originKey(index.repo.fullName, entry.folder)),
      })),
      truncated: inScope.length > MAX_LISTED,
      room: Math.max(0, MAX_SKILLS_PER_USER - mine.count),
      maxSelect: LIMITS.skillImport.maxPerImport,
    };
  }

  async describe(userId: Id, pin: SkillPin, folders: string[], signal?: AbortSignal): Promise<SkillDetail[]> {
    if (folders.length > LIMITS.skillImport.maxPerDescribe) {
      throw invalid(`Ask for at most ${LIMITS.skillImport.maxPerDescribe} skills at a time.`);
    }
    const index = await this.#pinned(pin);
    const mine = await this.#mine(userId);
    return Promise.all(
      folders.map(async (folder): Promise<SkillDetail> => {
        const entry = index.folders.get(folder);
        if (!entry) return { folder, state: 'error', reason: 'That folder is not in this list. Reload the list.' };
        try {
          const assessment = await this.#assess(index, entry, signal);
          return {
            folder,
            state: assessment.state,
            ...(assessment.reason ? { reason: assessment.reason } : {}),
            ...(assessment.name ? { name: assessment.name } : {}),
            ...(assessment.description ? { description: assessment.description } : {}),
            chars: assessment.chars,
            ...(assessment.name && mine.names.has(assessment.name.toLowerCase()) ? { nameTaken: true } : {}),
          };
        } catch (error) {
          if (signal?.aborted) throw error;
          return { folder, state: 'error', reason: this.#reasonOf(error) };
        }
      }),
    );
  }

  async preview(pin: SkillPin, folder: string, signal?: AbortSignal): Promise<SkillPreview> {
    const index = await this.#pinned(pin);
    const entry = index.folders.get(folder);
    if (!entry) throw invalid('That folder is not in this list. Reload the list.');
    const assessment = await this.#assess(index, entry, signal);
    const license = assessment.license ?? index.repo.license;
    return {
      folder,
      state: assessment.state,
      ...(assessment.reason ? { reason: assessment.reason } : {}),
      ...(assessment.name ? { name: assessment.name } : {}),
      ...(assessment.description ? { description: assessment.description } : {}),
      instructions: assessment.instructions.slice(0, PREVIEW_CHARS),
      cut: assessment.instructions.length > PREVIEW_CHARS,
      chars: assessment.chars,
      bytes: entry.bytes,
      removed: assessment.removed,
      htmlComments: assessment.htmlComments,
      ...(license ? { license } : {}),
      notes: assessment.notes,
    };
  }

  async import(userId: Id, request: SkillImportRequest, signal?: AbortSignal): Promise<SkillImportResult> {
    const folders = [...new Set(request.folders)];
    if (folders.length === 0) throw invalid('Choose at least one skill.');
    if (folders.length > LIMITS.skillImport.maxPerImport) throw invalid(`Import at most ${LIMITS.skillImport.maxPerImport} skills at a time.`);
    const index = await this.#pinned(request);
    let mutex = this.#imports.get(userId);
    if (!mutex) this.#imports.set(userId, (mutex = new Mutex()));
    // One import at a time per user, so the skill limit and the duplicate checks see each other's work.
    const results = await mutex.run(() => this.#importAll(userId, index, folders, request, signal));
    const count = (status: SkillImportOutcome['status']): number => results.filter((result) => result.status === status).length;
    const imported = count('imported');
    if (imported > 0) {
      await audit(this.#ctx, userId, 'skill.imported', {
        repository: index.repo.fullName,
        commit: index.commit,
        count: imported,
        skipped: count('skipped'),
        failed: count('failed'),
        published: request.publish === true,
      });
    }
    return { repository: index.repo.fullName, commit: index.commit, results, imported, skipped: count('skipped'), failed: count('failed') };
  }

  async #importAll(userId: Id, index: Index, folders: string[], request: SkillImportRequest, signal?: AbortSignal): Promise<SkillImportOutcome[]> {
    const skills = core(this.#ctx).skills;
    const mine = await this.#mine(userId);
    // Read every file first (in parallel, within the client's limit), then save one by one.
    const read = await Promise.all(
      folders.map(async (folder): Promise<Read> => {
        const entry = index.folders.get(folder);
        if (!entry) return { folder, error: 'That folder is not in this list. Reload the list.' };
        try {
          return { folder, assessment: await this.#assess(index, entry, signal) };
        } catch (error) {
          if (signal?.aborted) throw error;
          return { folder, error: this.#reasonOf(error) };
        }
      }),
    );
    const results: SkillImportOutcome[] = [];
    for (const item of read) {
      const { folder } = item;
      const fail = (reason: string, status: 'skipped' | 'failed' = 'failed'): void => {
        results.push({ folder, status, reason, notes: [] });
      };
      if ('error' in item) {
        fail(item.error);
        continue;
      }
      const { assessment } = item;
      if (!request.again && mine.origins.has(originKey(index.repo.fullName, folder))) {
        fail('Already imported from this repository.', 'skipped');
        continue;
      }
      if (assessment.state === 'blocked' || !assessment.saved) {
        fail(assessment.reason ?? 'It cannot be imported.');
        continue;
      }
      const wanted = assessment.saved.name;
      let name = wanted;
      if (mine.names.has(wanted.toLowerCase())) {
        if (request.onNameTaken === 'skip') {
          fail(`You already have a skill named “${wanted}”.`, 'skipped');
          continue;
        }
        const numbered = withNumber(wanted, mine.names);
        if (!numbered) {
          fail(`You already have many skills named “${wanted}”.`);
          continue;
        }
        name = numbered;
      }
      if (mine.count >= MAX_SKILLS_PER_USER) {
        fail(`You have ${MAX_SKILLS_PER_USER} skills, the most allowed. Delete some to make room.`);
        continue;
      }
      try {
        const license = assessment.license ?? index.repo.license;
        const skill = await skills.save(userId, {
          name,
          description: assessment.saved.description,
          instructions: assessment.saved.instructions,
          source: 'catalog',
          draft: request.publish !== true,
          origin: {
            repository: index.repo.fullName,
            folder,
            commit: index.commit,
            ...(license ? { license } : {}),
            importedAt: nowIso(),
          },
        });
        mine.count += 1;
        mine.names.add(skill.name.toLowerCase());
        mine.origins.add(originKey(index.repo.fullName, folder));
        const renamed: SkillNote[] = name === wanted ? [] : [{ tone: 'info', text: `Saved as “${name}” because you already have a skill named “${wanted}”.` }];
        results.push({ folder, status: 'imported', skillId: skill.id, name: skill.name, notes: [...renamed, ...assessment.notes] });
      } catch (error) {
        if (!(error instanceof BotdeskError)) throw error;
        fail(error.message);
      }
    }
    return results;
  }

  /** Reads one skill's SKILL.md and applies the import rules to it. Throws when GitHub cannot be read. */
  async #assess(index: Index, entry: SkillFolder, signal?: AbortSignal): Promise<Assessment> {
    const bundled = { count: entry.extraFiles, files: entry.extra };
    if (entry.bytes > MAX_FILE_BYTES) {
      const megabytes = (entry.bytes / (1024 * 1024)).toFixed(1);
      return {
        state: 'blocked',
        reason: `Too large: SKILL.md is ${megabytes} MB, far more than the ${SKILL_LIMITS.instructionsMax.toLocaleString('en-US')} characters a skill can hold.`,
        instructions: '',
        chars: 0,
        removed: 0,
        htmlComments: 0,
        notes: [],
      };
    }
    let text = this.#texts.get(entry.blob);
    if (text === undefined) {
      const path = entry.folder === '' ? 'SKILL.md' : `${entry.folder}/SKILL.md`;
      const bytes = await this.#github.file(index.repo.fullName, index.commit, path, signal);
      // The commit's tree lists the hash of this file. Different bytes are not the file the list showed.
      if (gitBlobSha(bytes) !== entry.blob) {
        throw new BotdeskError('internal', 'GitHub sent a file that is not the one in the list, so it was not used. Reload the list and try again.', 502);
      }
      text = new TextDecoder('utf-8').decode(bytes);
      this.#texts.set(entry.blob, text);
    }
    return assessSkill(text, bundled);
  }

  #reasonOf(error: unknown): string {
    if (error instanceof BotdeskError) return error.message;
    this.#ctx.log.warn({ err: errorMessage(error) }, 'skill import: a file could not be read');
    return 'SKILL.md could not be read just now. Try again.';
  }

  /** One request at a time per key: a second caller gets the first one's answer (React renders twice in development). */
  #once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const running = this.#pending.get(key);
    if (running) return running as Promise<T>;
    const promise = work().finally(() => this.#pending.delete(key));
    this.#pending.set(key, promise);
    return promise;
  }

  async #repo(owner: string, repo: string): Promise<RepoInfo> {
    const key = `${owner}/${repo}`.toLowerCase();
    const cached = this.#repos.get(key);
    if (cached && this.#now() - cached.at < REPO_TTL_MS) return cached.repo;
    return this.#once(`repo:${key}`, async () => {
      const found = await this.#github.repository(owner, repo);
      this.#repos.set(key, { at: this.#now(), repo: found });
      return found;
    });
  }

  /** A branch (or the default branch) to the commit it points to, remembered for a few minutes. */
  async #resolve(
    repository: { owner: string; repo: string; fullName: string },
    ref: string | undefined,
    refresh: boolean,
  ): Promise<{ repo: RepoInfo; ref: string; commit: string }> {
    const key = `${repository.fullName.toLowerCase()}|${ref ?? ''}`;
    const cached = this.#refs.get(key);
    if (cached && !refresh && this.#now() - cached.at < REF_TTL_MS) return cached;
    return this.#once(`ref:${key}`, async () => {
      if (refresh) this.#repos.delete(repository.fullName.toLowerCase());
      const repo = await this.#repo(repository.owner, repository.repo);
      const branch = ref ?? repo.defaultBranch;
      const commit = await this.#github.commit(repo.fullName, branch);
      const entry = { at: this.#now(), repo, ref: branch, commit };
      this.#refs.set(key, entry);
      return entry;
    });
  }

  /** The skill folders of a repository at a commit. A commit never changes, so this is kept until it is crowded out. */
  async #index(repo: RepoInfo, commit: string): Promise<Index> {
    const key = `${repo.fullName.toLowerCase()}@${commit}`;
    const cached = this.#indexes.get(key);
    if (cached) return cached;
    return this.#once(`index:${key}`, async () => {
      const index: Index = { repo, commit, folders: buildSkillFolders(await this.#github.tree(repo.fullName, commit)) };
      this.#indexes.set(key, index);
      return index;
    });
  }

  /** The index a listing pinned. After a restart it is read again at that same commit (one tree call). */
  async #pinned(pin: SkillPin): Promise<Index> {
    const repository = parseRepository(pin.repository);
    if (!SHA.test(pin.commit)) throw invalid('That commit is not valid. Reload the list.');
    const cached = this.#indexes.get(`${repository.fullName.toLowerCase()}@${pin.commit}`);
    if (cached) return cached;
    return this.#index(await this.#repo(repository.owner, repository.repo), pin.commit);
  }

  async #mine(userId: Id): Promise<Mine> {
    const skills = await core(this.#ctx).skills.list(userId);
    return {
      count: skills.length,
      names: new Set(skills.map((skill) => skill.name.toLowerCase())),
      origins: new Set(skills.flatMap((skill) => (skill.origin ? [originKey(skill.origin.repository, skill.origin.folder)] : []))),
    };
  }
}
