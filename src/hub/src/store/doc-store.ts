/**
 * Minimal document-store abstraction. Collections hold JSON documents with a string `id`.
 * Implementations: `SqliteDocStore` (local, `node:sqlite`) and `CosmosDocStore` (Azure, Entra auth).
 */
export type Scalar = string | number | boolean | null;

export interface Query {
  /** Restrict to one user's documents (the partition key in Cosmos). */
  userId?: string;
  /** Equality filters on top-level or dotted JSON fields (e.g. `status`, `action.tool`). */
  where?: Record<string, Scalar>;
  /** Defaults to `createdAt` ascending. */
  orderBy?: { field: string; dir?: 'asc' | 'desc' };
  limit?: number;
  /** Strictly before / after this value of the `orderBy` field (keyset pagination). */
  before?: Scalar;
  after?: Scalar;
}

export interface PutOptions {
  /** Defaults to `doc.userId`. */
  userId?: string;
  /** Document expires after this many seconds. */
  ttlSeconds?: number;
}

export interface DocStore {
  get<T extends object>(collection: string, id: string): Promise<T | undefined>;
  put<T extends { id: string }>(collection: string, doc: T, opts?: PutOptions): Promise<T>;
  delete(collection: string, id: string): Promise<boolean>;
  list<T extends object>(collection: string, query?: Query): Promise<T[]>;
  count(collection: string, query?: Query): Promise<number>;
  deleteWhere(collection: string, query: Query): Promise<number>;
  close(): Promise<void>;
}

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const COLLECTION_RE = /^[a-z][a-z0-9_]*$/;

export function assertField(field: string): string {
  if (!FIELD_RE.test(field)) throw new Error(`Invalid field path: ${field}`);
  return field;
}

export function assertCollection(collection: string): string {
  if (!COLLECTION_RE.test(collection)) throw new Error(`Invalid collection name: ${collection}`);
  return collection;
}

export function userIdOf(doc: object, opts?: PutOptions): string | null {
  if (opts?.userId) return opts.userId;
  const candidate = (doc as { userId?: unknown }).userId;
  return typeof candidate === 'string' ? candidate : null;
}
