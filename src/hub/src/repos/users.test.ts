import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@botdesk/shared';
import type { Principal } from '../auth';
import { loadConfig } from '../config';
import type { DocStore, PutOptions, Query } from '../store/doc-store';
import { SqliteDocStore } from '../store/sqlite-store';
import { COLLECTIONS, UsersRepo } from './users';

const ada = (): Principal => ({
  externalId: 'oid-ada',
  name: 'Ada Lovelace',
  email: 'ada@example.test',
});
const grace = (): Principal => ({ externalId: 'oid-grace', name: 'Grace Hopper' });

/**
 * Answers every call after about 20 ms, like Cosmos DB over the network, so calls that start together overlap
 * (local SQLite is synchronous and never shows the race). Counts calls per method and can fail the next call to one.
 */
class DelayedStore implements DocStore {
  readonly calls: Record<string, number> = {};
  failNext: keyof DocStore | undefined;

  constructor(readonly inner: DocStore) {}

  async #through<R>(method: keyof DocStore, call: () => Promise<R>): Promise<R> {
    this.calls[method] = (this.calls[method] ?? 0) + 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (this.failNext === method) {
      this.failNext = undefined;
      throw new Error(`${method} failed`);
    }
    return call();
  }

  get<T extends object>(collection: string, id: string): Promise<T | undefined> {
    return this.#through('get', () => this.inner.get<T>(collection, id));
  }

  put<T extends { id: string }>(collection: string, doc: T, opts?: PutOptions): Promise<T> {
    return this.#through('put', () => this.inner.put(collection, doc, opts));
  }

  delete(collection: string, id: string): Promise<boolean> {
    return this.#through('delete', () => this.inner.delete(collection, id));
  }

  list<T extends object>(collection: string, query?: Query): Promise<T[]> {
    return this.#through('list', () => this.inner.list<T>(collection, query));
  }

  count(collection: string, query?: Query): Promise<number> {
    return this.#through('count', () => this.inner.count(collection, query));
  }

  deleteWhere(collection: string, query: Query): Promise<number> {
    return this.#through('deleteWhere', () => this.inner.deleteWhere(collection, query));
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

describe('UsersRepo.ensureUser', () => {
  const config = loadConfig({}, { testMode: true });
  let store: DelayedStore;
  let repo: UsersRepo;
  beforeEach(() => {
    store = new DelayedStore(new SqliteDocStore(':memory:'));
    repo = new UsersRepo(store, config);
  });
  afterEach(async () => {
    await store.close();
  });

  const storedUsers = () => store.inner.list<User>(COLLECTIONS.users);

  it('creates one user when the first requests of a sign-in arrive together', async () => {
    const users = await Promise.all(Array.from({ length: 5 }, () => repo.ensureUser(ada())));

    expect(new Set(users.map((user) => user.id)).size).toBe(1);
    expect(await storedUsers()).toEqual([users[0]]);
  });

  it('gives two people who sign in together their own users', async () => {
    const [a, g] = await Promise.all([repo.ensureUser(ada()), repo.ensureUser(grace())]);

    expect(a.externalId).toBe('oid-ada');
    expect(g.externalId).toBe('oid-grace');
    expect(a.id).not.toBe(g.id);
    expect(await storedUsers()).toHaveLength(2);
  });

  it('fails every caller that joined a failed attempt, then lets the next call retry', async () => {
    store.failNext = 'put';

    const attempts = await Promise.allSettled(
      Array.from({ length: 3 }, () => repo.ensureUser(ada())),
    );

    expect(
      attempts.map((a) => (a.status === 'rejected' ? (a.reason as Error).message : a.status)),
    ).toEqual(['put failed', 'put failed', 'put failed']);
    expect(await storedUsers()).toEqual([]);

    // A failed attempt must not stay in flight: this call has to try again and succeed.
    const user = await repo.ensureUser(ada());
    expect(await storedUsers()).toEqual([user]);
  });

  it('answers later calls from the cache without asking the store', async () => {
    const first = await repo.ensureUser(ada());
    expect(store.calls).toEqual({ list: 1, put: 1 });

    expect(await repo.ensureUser(ada())).toBe(first);
    expect(await repo.ensureUser(ada())).toBe(first);
    expect(store.calls).toEqual({ list: 1, put: 1 });
  });

  it('finds the stored user after a restart instead of creating another', async () => {
    const created = await repo.ensureUser(ada());

    const restarted = new UsersRepo(store, config); // a new process starts with an empty cache
    const found = await Promise.all([restarted.ensureUser(ada()), restarted.ensureUser(ada())]);

    expect(found.map((user) => user.id)).toEqual([created.id, created.id]);
    expect(await storedUsers()).toEqual([created]);
  });
});
