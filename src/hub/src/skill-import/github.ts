/**
 * Reads public GitHub data for the skill importer: a repository's details, a branch's commit, its file tree, and single
 * files. This is the only code that talks to GitHub.
 *
 *  - Two hosts only (`api.github.com` for details, commits and trees; `raw.githubusercontent.com` for file bytes). Every
 *    URL, and every redirect hop, is checked against that list before a byte is sent.
 *  - Outbound requests use the hub's SSRF-safe layer (`createSafeFetch`: no private addresses, DNS checked at connect time).
 *  - An optional token raises GitHub's limit from 60 requests an hour to 5,000. It is sent to those two hosts only, in the
 *    `Authorization` header of the request, and appears nowhere else: not in a URL, an error, a log line or an audit event.
 *  - Rate limits are told apart from other refusals and turned into a message that says when to try again.
 */
import { createHash } from 'node:crypto';
import { BotdeskError } from '@botdesk/shared';
import { readLimited, type SafeFetch } from '../ports/features/safe-http';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_RAW = 'https://raw.githubusercontent.com';

/** The biggest SKILL.md the importer reads. Anything larger cannot be a skill BotDesk can hold anyway. */
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_HOPS = 3;
const MAX_PARALLEL_FILES = 8;
const REDIRECTS = new Set([301, 302, 307, 308]);

export interface RepoInfo {
  /** `owner/repo` as GitHub spells it. */
  fullName: string;
  defaultBranch: string;
  /** The license GitHub detected (SPDX id, or its name when it has no id). Absent when GitHub found none. */
  license?: string;
  url: string;
}

export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

export interface GithubClientOptions {
  fetch: SafeFetch;
  /** Only tests change the two bases, to a fake on the loopback address. */
  apiBase?: string;
  rawBase?: string;
  /** Sent to the two GitHub hosts only. */
  token?: string;
  now?: () => number;
}

const enc = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** The hash Git gives a file's bytes: what a tree lists for it. Equal hashes mean equal bytes. */
export function gitBlobSha(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const upstream = (message: string): BotdeskError => new BotdeskError('internal', message, 502);
const invalid = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);
const unreadable = (): BotdeskError => upstream('GitHub sent an answer BotDesk could not read.');

export class GithubClient {
  readonly #fetch: SafeFetch;
  readonly #api: string;
  readonly #raw: string;
  readonly #hosts: ReadonlySet<string>;
  readonly #protocol: string;
  readonly #token: string | undefined;
  readonly #now: () => number;
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(options: GithubClientOptions) {
    this.#fetch = options.fetch;
    const api = new URL(options.apiBase ?? GITHUB_API);
    const raw = new URL(options.rawBase ?? GITHUB_RAW);
    this.#api = api.href.replace(/\/$/, '');
    this.#raw = raw.href.replace(/\/$/, '');
    this.#hosts = new Set([api.host, raw.host]);
    this.#protocol = api.protocol;
    this.#token = options.token || undefined;
    this.#now = options.now ?? Date.now;
  }

  async repository(owner: string, repo: string, signal?: AbortSignal): Promise<RepoInfo> {
    const name = `${owner}/${repo}`;
    const json = (await this.#json(`${this.#api}/repos/${enc(owner)}/${enc(repo)}`, signal, () =>
      invalid(`GitHub has no public repository named ${name}. Check the spelling; private repositories are not supported.`),
    )) as { full_name?: unknown; default_branch?: unknown; html_url?: unknown; license?: { spdx_id?: unknown; name?: unknown } | null };
    if (typeof json.full_name !== 'string' || typeof json.default_branch !== 'string') throw unreadable();
    const spdx = typeof json.license?.spdx_id === 'string' && json.license.spdx_id !== 'NOASSERTION' ? json.license.spdx_id : undefined;
    const license = spdx ?? (typeof json.license?.name === 'string' ? json.license.name : undefined);
    return {
      fullName: json.full_name,
      defaultBranch: json.default_branch,
      ...(license ? { license } : {}),
      url: typeof json.html_url === 'string' && json.html_url.startsWith('https://github.com/') ? json.html_url : `https://github.com/${json.full_name}`,
    };
  }

  /** The commit a branch or tag points to now: 40 hexadecimal characters. */
  async commit(repo: string, ref: string, signal?: AbortSignal): Promise<string> {
    const body = await this.#get(`${this.#api}/repos/${enc(repo)}/commits/${enc(ref)}`, 'application/vnd.github.sha', 4096, signal, (status) =>
      status === 404 || status === 422 ? invalid(`${repo} has no branch or tag named “${ref}”.`) : undefined,
    );
    const sha = new TextDecoder().decode(body).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw unreadable();
    return sha;
  }

  /** Every entry of the repository's tree at `commit`, in one call. */
  async tree(repo: string, commit: string, signal?: AbortSignal): Promise<TreeEntry[]> {
    const json = (await this.#json(`${this.#api}/repos/${enc(repo)}/git/trees/${commit}?recursive=1`, signal, () =>
      invalid(`${repo} has no commit ${commit.slice(0, 7)}.`),
    )) as { tree?: unknown; truncated?: unknown };
    if (json.truncated === true) throw invalid(`${repo} has too many files for GitHub to list at once. Pick a smaller repository.`);
    if (!Array.isArray(json.tree)) throw unreadable();
    const entries: TreeEntry[] = [];
    for (const item of json.tree as Record<string, unknown>[]) {
      if (typeof item['path'] !== 'string' || typeof item['type'] !== 'string' || typeof item['sha'] !== 'string') continue;
      entries.push({
        path: item['path'],
        type: item['type'],
        sha: item['sha'],
        mode: typeof item['mode'] === 'string' ? item['mode'] : '',
        ...(typeof item['size'] === 'number' ? { size: item['size'] } : {}),
      });
    }
    return entries;
  }

  /** A file's bytes at `commit`, from the raw host: at most `MAX_FILE_BYTES`. */
  async file(repo: string, commit: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    await this.#slot();
    try {
      return await this.#get(`${this.#raw}/${enc(repo)}/${commit}/${enc(path)}`, '*/*', MAX_FILE_BYTES, signal, (status) =>
        status === 404 ? invalid(`GitHub has no file “${path}” in ${repo} at that commit.`) : undefined,
      );
    } finally {
      this.#release();
    }
  }

  async #slot(): Promise<void> {
    if (this.#running < MAX_PARALLEL_FILES) {
      this.#running += 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#running -= 1;
  }

  async #json(url: string, signal: AbortSignal | undefined, notFound: () => BotdeskError): Promise<unknown> {
    const body = await this.#get(url, 'application/vnd.github+json', MAX_JSON_BYTES, signal, (status) => (status === 404 ? notFound() : undefined));
    try {
      return JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw unreadable();
    }
  }

  #assertAllowed(url: URL): void {
    if (!this.#hosts.has(url.host) || url.protocol !== this.#protocol) {
      throw upstream('GitHub sent BotDesk somewhere it does not go, so the request was stopped.');
    }
  }

  /** One GET with the host list, the token, a time limit and a size limit. `special` maps a status to its own error. */
  async #get(
    start: string,
    accept: string,
    maxBytes: number,
    signal: AbortSignal | undefined,
    special: (status: number) => BotdeskError | undefined,
  ): Promise<Uint8Array> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const guard = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let url = new URL(start);
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      this.#assertAllowed(url);
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal: guard,
          headers: {
            accept,
            'user-agent': 'BotDesk-SkillImport/0.1',
            'x-github-api-version': '2022-11-28',
            ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {}),
          },
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw upstream('GitHub could not be reached right now. Try again in a moment.');
      }
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) throw upstream('GitHub sent a redirect without a destination.');
        url = new URL(location, url);
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => undefined);
        throw this.#failure(response.status, response.headers, special(response.status));
      }
      let read: { bytes: Uint8Array; truncated: boolean };
      try {
        read = await readLimited(response, maxBytes);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw upstream('GitHub stopped answering before it finished. Try again in a moment.');
      }
      if (read.truncated) throw upstream('GitHub sent more data than BotDesk reads.');
      return read.bytes;
    }
    throw upstream('GitHub redirected the request too many times.');
  }

  #failure(status: number, headers: Headers, special: BotdeskError | undefined): BotdeskError {
    const limited = status === 429 || (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after')));
    if (limited) return this.#rateLimited(headers);
    if (special) return special;
    if (status === 401) return upstream('GitHub did not accept the token this hub uses (GITHUB_TOKEN). Ask whoever runs this hub to replace or remove it.');
    if (status === 403) return upstream('GitHub refused the request (HTTP 403).');
    return upstream(`GitHub had a problem (HTTP ${status}). Try again in a moment.`);
  }

  #rateLimited(headers: Headers): BotdeskError {
    const retry = Number(headers.get('retry-after'));
    const reset = Number(headers.get('x-ratelimit-reset')) * 1000;
    const waitMs = Number.isFinite(retry) && retry > 0 ? retry * 1000 : Number.isFinite(reset) && reset > this.#now() ? reset - this.#now() : undefined;
    const when = waitMs === undefined ? 'a little later' : waitMs <= 90_000 ? 'in a minute' : `in about ${Math.ceil(waitMs / 60_000)} minutes`;
    // `limit_exceeded`, not `rate_limited`: the app shows this message as written, and would replace the other with generic copy.
    return new BotdeskError(
      'limit_exceeded',
      this.#token
        ? `GitHub’s request limit for the token this hub uses was reached. Try again ${when}.`
        : `GitHub allows only 60 requests an hour without a token, and that limit was reached. Try again ${when}, or ask whoever runs this hub to set GITHUB_TOKEN (a token with no permissions is enough).`,
      429,
    );
  }
}
