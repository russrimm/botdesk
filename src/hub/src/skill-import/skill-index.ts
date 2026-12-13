/**
 * What the importer keeps in memory about a repository: its skill folders at one commit (cut from the file tree, nothing
 * downloaded for this), and a small size-bounded cache.
 */
import type { TreeEntry } from './github';

/** Names of bundled files kept for the "refers to files that were not imported" check, per skill. */
const MAX_EXTRA_NAMES = 500;
/** More skill folders than this are listed only in part. */
export const MAX_LISTED = 1000;

export interface SkillFolder {
  /** Path of the folder; empty when SKILL.md sits at the root of the repository. */
  folder: string;
  /** Git's hash of SKILL.md: what the bytes read from GitHub must match. */
  blob: string;
  bytes: number;
  /** Files below the folder other than SKILL.md. */
  extraFiles: number;
  /** Their paths relative to the folder (the first `MAX_EXTRA_NAMES`). */
  extra: string[];
}

const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/**
 * Every folder with a SKILL.md that is not inside another skill's folder (a skill's sub-skills are part of it), in tree
 * order. A symbolic link named SKILL.md is not a skill. Vendored `node_modules` are skipped.
 */
export function buildSkillFolders(entries: readonly TreeEntry[]): Map<string, SkillFolder> {
  const blobs = entries.filter((entry) => entry.type === 'blob' && !entry.path.split('/').includes('node_modules'));
  const skillFiles = new Map<string, TreeEntry>();
  for (const entry of blobs) {
    if (entry.mode === '120000') continue;
    if (entry.path === 'SKILL.md') skillFiles.set('', entry);
    else if (entry.path.endsWith('/SKILL.md')) skillFiles.set(entry.path.slice(0, -'/SKILL.md'.length), entry);
  }
  const nested = (dir: string): boolean => {
    for (let parent = dir; parent !== ''; ) {
      parent = parentOf(parent);
      if (skillFiles.has(parent)) return true;
    }
    return false;
  };
  const folders = new Map<string, SkillFolder>();
  for (const [dir, entry] of skillFiles) {
    if (!nested(dir)) folders.set(dir, { folder: dir, blob: entry.sha, bytes: entry.size ?? 0, extraFiles: 0, extra: [] });
  }
  for (const entry of blobs) {
    for (let dir = parentOf(entry.path); ; dir = parentOf(dir)) {
      const folder = folders.get(dir);
      const relative = dir === '' ? entry.path : entry.path.slice(dir.length + 1);
      if (folder && relative !== 'SKILL.md') {
        folder.extraFiles += 1;
        if (folder.extra.length < MAX_EXTRA_NAMES) folder.extra.push(relative);
      }
      if (folder || dir === '') break;
    }
  }
  return folders;
}

/** Whether `folder` is `scope` or inside it. An empty scope is the whole repository. */
export const inFolder = (folder: string, scope: string): boolean => scope === '' || folder === scope || folder.startsWith(`${scope}/`);

/** Least recently used entries go first once the total weight is over the limit (a single entry is always kept). */
export class Lru<V> {
  readonly #entries = new Map<string, { value: V; weight: number }>();
  #total = 0;

  constructor(
    private readonly maxWeight: number,
    private readonly weigh: (value: V) => number = () => 1,
  ) {}

  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V): void {
    const old = this.#entries.get(key);
    if (old) this.#total -= old.weight;
    this.#entries.delete(key);
    const weight = this.weigh(value);
    this.#entries.set(key, { value, weight });
    this.#total += weight;
    for (const [oldest, entry] of this.#entries) {
      if (this.#total <= this.maxWeight || oldest === key) break;
      this.#entries.delete(oldest);
      this.#total -= entry.weight;
    }
  }

  delete(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#total -= entry.weight;
  }
}
