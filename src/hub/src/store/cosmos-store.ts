import { CosmosClient, type Container } from '@azure/cosmos';
import { DefaultAzureCredential } from '@azure/identity';
import {
  assertCollection,
  assertField,
  userIdOf,
  type DocStore,
  type PutOptions,
  type Query,
} from './doc-store';

interface Envelope<T> {
  /** `${collection}:${docId}` (Cosmos ids are unique per partition). */
  id: string;
  userId: string;
  collection: string;
  docId: string;
  doc: T;
  ttl?: number;
}

/** Documents without a user (global) live in this partition. */
const GLOBAL_PARTITION = '_global';

/** Build the parameterized Cosmos SQL for a `Query` (exported for tests). */
export function buildCosmosQuery(
  collection: string,
  query: Query,
  select: 'doc' | 'count',
): { query: string; parameters: { name: string; value: string | number | boolean | null }[] } {
  assertCollection(collection);
  const clauses = ['c.collection = @collection'];
  const parameters: { name: string; value: string | number | boolean | null }[] = [
    { name: '@collection', value: collection },
  ];
  if (query.userId) {
    clauses.push('c.userId = @userId');
    parameters.push({ name: '@userId', value: query.userId });
  }
  let i = 0;
  for (const [field, value] of Object.entries(query.where ?? {})) {
    assertField(field);
    const name = `@w${i++}`;
    clauses.push(value === null ? `IS_NULL(c.doc.${field})` : `c.doc.${field} = ${name}`);
    if (value !== null) parameters.push({ name, value });
  }
  const orderField = assertField(query.orderBy?.field ?? 'createdAt');
  if (query.before !== undefined) {
    clauses.push(`c.doc.${orderField} < @before`);
    parameters.push({ name: '@before', value: query.before });
  }
  if (query.after !== undefined) {
    clauses.push(`c.doc.${orderField} > @after`);
    parameters.push({ name: '@after', value: query.after });
  }
  const where = clauses.join(' AND ');
  if (select === 'count') return { query: `SELECT VALUE COUNT(1) FROM c WHERE ${where}`, parameters };
  const dir = query.orderBy?.dir === 'desc' ? 'DESC' : 'ASC';
  const limit = query.limit !== undefined ? ` OFFSET 0 LIMIT ${Math.max(0, Math.floor(query.limit))}` : '';
  return {
    query: `SELECT VALUE c.doc FROM c WHERE ${where} ORDER BY c.doc.${orderField} ${dir}${limit}`,
    parameters,
  };
}

/**
 * Azure Cosmos DB (NoSQL) document store using Entra ID (no keys). One container `docs`
 * partitioned by `/userId` with TTL enabled. (unvalidated against a live account in this repo's tests)
 */
export class CosmosDocStore implements DocStore {
  readonly #container: Container;

  constructor(container: Container) {
    this.#container = container;
  }

  static async connect(endpoint: string, database: string, containerName = 'docs'): Promise<CosmosDocStore> {
    const client = new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
    return new CosmosDocStore(client.database(database).container(containerName));
  }

  async get<T extends object>(collection: string, id: string): Promise<T | undefined> {
    assertCollection(collection);
    const { resources } = await this.#container.items
      .query<T>({
        query: 'SELECT VALUE c.doc FROM c WHERE c.id = @id',
        parameters: [{ name: '@id', value: `${collection}:${id}` }],
      })
      .fetchAll();
    return resources[0];
  }

  async put<T extends { id: string }>(collection: string, doc: T, opts?: PutOptions): Promise<T> {
    assertCollection(collection);
    const envelope: Envelope<T> = {
      id: `${collection}:${doc.id}`,
      userId: userIdOf(doc, opts) ?? GLOBAL_PARTITION,
      collection,
      docId: doc.id,
      doc,
      ...(opts?.ttlSeconds ? { ttl: opts.ttlSeconds } : {}),
    };
    await this.#container.items.upsert(envelope);
    return doc;
  }

  async delete(collection: string, id: string): Promise<boolean> {
    assertCollection(collection);
    const found = await this.#findEnvelope(collection, id);
    if (!found) return false;
    await this.#container.item(found.id, found.userId).delete();
    return true;
  }

  async list<T extends object>(collection: string, query: Query = {}): Promise<T[]> {
    const spec = buildCosmosQuery(collection, query, 'doc');
    const { resources } = await this.#container.items.query<T>(spec).fetchAll();
    return resources;
  }

  async count(collection: string, query: Query = {}): Promise<number> {
    const spec = buildCosmosQuery(collection, query, 'count');
    const { resources } = await this.#container.items.query<number>(spec).fetchAll();
    return resources[0] ?? 0;
  }

  async deleteWhere(collection: string, query: Query): Promise<number> {
    const spec = buildCosmosQuery(collection, query, 'doc');
    spec.query = spec.query.replace('SELECT VALUE c.doc', 'SELECT c.id, c.userId');
    const { resources } = await this.#container.items
      .query<{ id: string; userId: string }>(spec)
      .fetchAll();
    for (const r of resources) await this.#container.item(r.id, r.userId).delete();
    return resources.length;
  }

  async close(): Promise<void> {
    // The Cosmos client holds no resources that need explicit disposal.
  }

  async #findEnvelope(collection: string, id: string): Promise<{ id: string; userId: string } | undefined> {
    const { resources } = await this.#container.items
      .query<{ id: string; userId: string }>({
        query: 'SELECT c.id, c.userId FROM c WHERE c.id = @id',
        parameters: [{ name: '@id', value: `${collection}:${id}` }],
      })
      .fetchAll();
    return resources[0];
  }
}
