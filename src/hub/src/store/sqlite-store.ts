import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertCollection,
  assertField,
  userIdOf,
  type DocStore,
  type PutOptions,
  type Query,
  type Scalar,
} from './doc-store';

type SqlParam = string | number | null;

const toParam = (value: Scalar): SqlParam =>
  typeof value === 'boolean' ? (value ? 1 : 0) : value;

/** Local document store on `node:sqlite` (WAL). Not for multi-instance use. */
export class SqliteDocStore implements DocStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS docs (
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        user_id TEXT,
        expires_at INTEGER,
        data TEXT NOT NULL,
        PRIMARY KEY (collection, id)
      );
      CREATE INDEX IF NOT EXISTS docs_user ON docs (collection, user_id);
      CREATE INDEX IF NOT EXISTS docs_expiry ON docs (expires_at) WHERE expires_at IS NOT NULL;
    `);
  }

  async get<T extends object>(collection: string, id: string): Promise<T | undefined> {
    assertCollection(collection);
    const row = this.#db
      .prepare(
        'SELECT data FROM docs WHERE collection = ? AND id = ? AND (expires_at IS NULL OR expires_at > ?)',
      )
      .get(collection, id, Date.now()) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as T) : undefined;
  }

  async put<T extends { id: string }>(collection: string, doc: T, opts?: PutOptions): Promise<T> {
    assertCollection(collection);
    const expiresAt = opts?.ttlSeconds ? Date.now() + opts.ttlSeconds * 1000 : null;
    this.#db
      .prepare(
        `INSERT INTO docs (collection, id, user_id, expires_at, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (collection, id) DO UPDATE SET user_id = excluded.user_id,
           expires_at = excluded.expires_at, data = excluded.data`,
      )
      .run(collection, doc.id, userIdOf(doc, opts), expiresAt, JSON.stringify(doc));
    return doc;
  }

  async delete(collection: string, id: string): Promise<boolean> {
    assertCollection(collection);
    const res = this.#db.prepare('DELETE FROM docs WHERE collection = ? AND id = ?').run(collection, id);
    return Number(res.changes) > 0;
  }

  async list<T extends object>(collection: string, query: Query = {}): Promise<T[]> {
    const { sql, params } = this.#select('data', collection, query, true);
    const rows = this.#db.prepare(sql).all(...params) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data) as T);
  }

  async count(collection: string, query: Query = {}): Promise<number> {
    const { sql, params } = this.#select('COUNT(*) AS n', collection, query, false);
    const row = this.#db.prepare(sql).get(...params) as { n: number };
    return Number(row.n);
  }

  async deleteWhere(collection: string, query: Query): Promise<number> {
    const { where, params } = this.#where(collection, query);
    const res = this.#db.prepare(`DELETE FROM docs WHERE ${where}`).run(...params);
    return Number(res.changes);
  }

  async close(): Promise<void> {
    this.#db.close();
  }

  #where(collection: string, query: Query): { where: string; params: SqlParam[] } {
    assertCollection(collection);
    const clauses = ['collection = ?', '(expires_at IS NULL OR expires_at > ?)'];
    const params: SqlParam[] = [collection, Date.now()];
    if (query.userId) {
      clauses.push('user_id = ?');
      params.push(query.userId);
    }
    for (const [field, value] of Object.entries(query.where ?? {})) {
      assertField(field);
      if (value === null) {
        clauses.push('json_extract(data, ?) IS NULL');
        params.push(`$.${field}`);
      } else {
        clauses.push('json_extract(data, ?) = ?');
        params.push(`$.${field}`, toParam(value));
      }
    }
    const orderField = assertField(query.orderBy?.field ?? 'createdAt');
    if (query.before !== undefined) {
      clauses.push('json_extract(data, ?) < ?');
      params.push(`$.${orderField}`, toParam(query.before));
    }
    if (query.after !== undefined) {
      clauses.push('json_extract(data, ?) > ?');
      params.push(`$.${orderField}`, toParam(query.after));
    }
    return { where: clauses.join(' AND '), params };
  }

  #select(
    columns: string,
    collection: string,
    query: Query,
    ordered: boolean,
  ): { sql: string; params: SqlParam[] } {
    const { where, params } = this.#where(collection, query);
    let sql = `SELECT ${columns} FROM docs WHERE ${where}`;
    if (ordered) {
      const orderField = assertField(query.orderBy?.field ?? 'createdAt');
      const dir = query.orderBy?.dir === 'desc' ? 'DESC' : 'ASC';
      sql += ` ORDER BY json_extract(data, ?) ${dir}, id ${dir}`;
      params.push(`$.${orderField}`);
      if (query.limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(Math.max(0, Math.floor(query.limit)));
      }
    }
    return { sql, params };
  }
}
