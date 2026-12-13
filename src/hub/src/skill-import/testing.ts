/**
 * A fake GitHub on the loopback address for the skill importer's tests: the REST API (repository, commit, tree) and the raw
 * file host, with real Git hashes, so the importer's checks run exactly as they do against GitHub. Not imported by production
 * code. Nothing here talks to the internet.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSafeFetch } from '../ports/features/safe-http';
import { GithubClient, gitBlobSha, type GithubClientOptions } from './github';

export interface FakeRepoOptions {
  defaultBranch?: string;
  /** SPDX id GitHub reports for the repository; `null` for none. */
  license?: string | null;
  /** Path to content. */
  files: Record<string, string | Buffer>;
}

interface Snapshot {
  files: Map<string, Buffer>;
}

interface FakeRepo {
  fullName: string;
  defaultBranch: string;
  license: string | null;
  branches: Map<string, string>;
  commits: Map<string, Snapshot>;
}

export interface RecordedRequest {
  host: 'api' | 'raw';
  path: string;
  headers: IncomingHttpHeaders;
}

interface Injected {
  host?: 'api' | 'raw';
  status: number;
  headers: Record<string, string>;
  times: number;
}

/** A request the fake keeps waiting, so a test can cancel it while it is in flight. */
export interface Hold {
  /** Settles when the request is waiting. */
  arrived: Promise<void>;
  /** Settles when the caller hangs up on it. */
  hungUp: Promise<void>;
  /** Answers it, unless the caller already hung up. */
  release(): void;
}

interface Held extends Hold {
  host: 'api' | 'raw';
  taken: boolean;
  arrive(): void;
  hangUp(): void;
  released: Promise<void>;
}

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');
const bytesOf = (content: string | Buffer): Buffer => (typeof content === 'string' ? Buffer.from(content, 'utf8') : content);

/** A SKILL.md with front matter, the way catalogs write them. */
export function skillMarkdown(name: string, description: string, body: string, extraFields = ''): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extraFields}---\n\n${body}\n`;
}

export class FakeGithub {
  /** `http://127.0.0.1:<port>/api` and `.../raw`: the importer is pointed here instead of GitHub. */
  readonly apiBase: string;
  readonly rawBase: string;
  readonly requests: RecordedRequest[] = [];
  readonly #server: Server;
  readonly #repos = new Map<string, FakeRepo>();
  readonly #tampered = new Map<string, Buffer>();
  readonly #injected: Injected[] = [];
  readonly #held: Held[] = [];
  #counter = 0;
  #redirectApiTo: string | undefined;
  #truncateTrees = false;

  private constructor(server: Server, port: number) {
    this.#server = server;
    this.apiBase = `http://127.0.0.1:${port}/api`;
    this.rawBase = `http://127.0.0.1:${port}/raw`;
    server.on('request', (req, res) => this.#handle(req.url ?? '/', req.headers, res));
  }

  static async start(): Promise<FakeGithub> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return new FakeGithub(server, (server.address() as AddressInfo).port);
  }

  /** A client that talks to this fake (plain http on the loopback address is allowed for it only). */
  client(options: Pick<GithubClientOptions, 'token' | 'now'> = {}): GithubClient {
    return new GithubClient({
      fetch: createSafeFetch({ allowPrivate: true, protocols: ['http:'] }),
      apiBase: this.apiBase,
      rawBase: this.rawBase,
      ...options,
    });
  }

  addRepo(fullName: string, options: FakeRepoOptions): string {
    const repo: FakeRepo = {
      fullName,
      defaultBranch: options.defaultBranch ?? 'main',
      license: options.license === undefined ? 'MIT' : options.license,
      branches: new Map(),
      commits: new Map(),
    };
    this.#repos.set(fullName.toLowerCase(), repo);
    return this.push(fullName, options.files);
  }

  /** A new commit on a branch holding exactly `files`. Returns the commit's hash. */
  push(fullName: string, files: Record<string, string | Buffer>, branch?: string): string {
    const repo = this.#repo(fullName);
    this.#counter += 1;
    const snapshot: Snapshot = { files: new Map(Object.entries(files).map(([path, content]) => [path, bytesOf(content)])) };
    const commit = sha1(`${repo.fullName}\0${this.#counter}\0${[...snapshot.files.keys()].join('\0')}`);
    repo.commits.set(commit, snapshot);
    repo.branches.set(branch ?? repo.defaultBranch, commit);
    return commit;
  }

  /** Serve other bytes than the commit contains for one file (a corrupted or substituted download). */
  tamper(fullName: string, path: string, bytes: string | Buffer): void {
    this.#tampered.set(`${fullName.toLowerCase()}\0${path}`, bytesOf(bytes));
  }

  /** The next `times` requests (to one host, or any) get this status, like GitHub's rate limit answers. */
  inject(status: number, headers: Record<string, string> = {}, options: { host?: 'api' | 'raw'; times?: number } = {}): void {
    this.#injected.push({ status, headers, times: options.times ?? 1, ...(options.host ? { host: options.host } : {}) });
  }

  /** Answer every API request with a redirect to `url`. */
  redirectApi(url: string | undefined): void {
    this.#redirectApiTo = url;
  }

  /** Answer tree requests the way GitHub does for a repository that is too big to list: `truncated: true`. */
  truncateTrees(on = true): void {
    this.#truncateTrees = on;
  }

  /** Keeps the next request to a host waiting until `release()` or until the caller hangs up. */
  hold(host: 'api' | 'raw' = 'raw'): Hold {
    let arrive!: () => void;
    let hangUp!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const hungUp = new Promise<void>((resolve) => (hangUp = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    this.#held.push({ host, taken: false, arrive, hangUp, release, released, arrived, hungUp });
    return { arrived, hungUp, release };
  }

  hits(host: 'api' | 'raw'): number {
    return this.requests.filter((request) => request.host === host).length;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #repo(fullName: string): FakeRepo {
    const repo = this.#repos.get(fullName.toLowerCase());
    if (!repo) throw new Error(`fake repository ${fullName} was not added`);
    return repo;
  }

  #handle(url: string, headers: IncomingHttpHeaders, res: ServerResponse): void {
    const [pathname = ''] = url.split('?');
    const segments = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const host = segments[0] === 'raw' ? 'raw' : 'api';
    this.requests.push({ host, path: url, headers });
    const held = this.#held.find((item) => !item.taken && item.host === host);
    if (held) {
      held.taken = true;
      let gone = false;
      res.once('close', () => {
        gone = true;
        held.hangUp();
      });
      held.arrive();
      void held.released.then(() => {
        if (!gone) this.#answer(host, segments, res);
      });
      return;
    }
    this.#answer(host, segments, res);
  }

  #answer(host: 'api' | 'raw', segments: string[], res: ServerResponse): void {
    const injected = this.#injected.find((item) => item.times > 0 && (!item.host || item.host === host));
    if (injected) {
      injected.times -= 1;
      res.writeHead(injected.status, { 'content-type': 'application/json', ...injected.headers }).end(JSON.stringify({ message: 'injected' }));
      return;
    }
    if (host === 'api' && this.#redirectApiTo) {
      res.writeHead(302, { location: this.#redirectApiTo }).end();
      return;
    }
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (host === 'raw') {
      const [, owner = '', name = '', commit = '', ...rest] = segments;
      const repo = this.#repos.get(`${owner}/${name}`.toLowerCase());
      const path = rest.join('/');
      const bytes = this.#tampered.get(`${owner}/${name}`.toLowerCase() + `\0${path}`) ?? repo?.commits.get(commit)?.files.get(path);
      if (!bytes) return json(404, { message: 'Not Found' });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(bytes);
      return;
    }
    // /api/repos/:owner/:repo[/commits/<ref>|/git/trees/<sha>]
    const [, , owner = '', name = '', kind, ...rest] = segments;
    const repo = this.#repos.get(`${owner}/${name}`.toLowerCase());
    if (!repo) return json(404, { message: 'Not Found' });
    if (kind === undefined) {
      return json(200, {
        full_name: repo.fullName,
        default_branch: repo.defaultBranch,
        html_url: `https://github.com/${repo.fullName}`,
        license: repo.license ? { spdx_id: repo.license, name: `${repo.license} License` } : null,
      });
    }
    if (kind === 'commits') {
      const ref = rest.join('/');
      const commit = repo.branches.get(ref) ?? (ref === 'HEAD' ? repo.branches.get(repo.defaultBranch) : undefined) ?? (repo.commits.has(ref) ? ref : undefined);
      if (!commit) return json(422, { message: `No commit found for SHA: ${ref}` });
      res.writeHead(200, { 'content-type': 'application/vnd.github.sha; charset=utf-8' }).end(commit);
      return;
    }
    if (kind === 'git' && rest[0] === 'trees') {
      const snapshot = repo.commits.get(rest[1] ?? '');
      if (!snapshot) return json(404, { message: 'Not Found' });
      const dirs = new Set<string>();
      for (const path of snapshot.files.keys()) {
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
      }
      const tree = [
        ...[...dirs].map((path) => ({ path, mode: '040000', type: 'tree', sha: sha1(`tree\0${path}`) })),
        ...[...snapshot.files].map(([path, bytes]) => ({ path, mode: '100644', type: 'blob', sha: gitBlobSha(bytes), size: bytes.length })),
      ].sort((a, b) => (a.path < b.path ? -1 : 1));
      return json(200, { sha: rest[1], tree, truncated: this.#truncateTrees });
    }
    return json(404, { message: 'Not Found' });
  }
}
