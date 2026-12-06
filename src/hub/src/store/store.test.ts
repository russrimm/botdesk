import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDocStore } from './sqlite-store';
import { buildCosmosQuery } from './cosmos-store';

interface Note {
  id: string;
  userId: string;
  createdAt: string;
  status: string;
  nested: { tag: string };
  done: boolean;
}

const note = (id: string, userId: string, createdAt: string, status = 'open', tag = 'a', done = false): Note => ({
  id,
  userId,
  createdAt,
  status,
  nested: { tag },
  done,
});

describe('SqliteDocStore', () => {
  let store: SqliteDocStore;
  beforeEach(() => {
    store = new SqliteDocStore(':memory:');
  });
  afterEach(async () => {
    await store.close();
  });

  it('puts, gets, upserts and deletes', async () => {
    await store.put('notes', note('n1', 'u1', '2026-01-01T00:00:00Z'));
    expect(await store.get<Note>('notes', 'n1')).toMatchObject({ id: 'n1', status: 'open' });
    await store.put('notes', { ...note('n1', 'u1', '2026-01-01T00:00:00Z'), status: 'closed' });
    expect((await store.get<Note>('notes', 'n1'))?.status).toBe('closed');
    expect(await store.delete('notes', 'n1')).toBe(true);
    expect(await store.delete('notes', 'n1')).toBe(false);
    expect(await store.get('notes', 'n1')).toBeUndefined();
  });

  it('isolates users, filters on dotted fields and booleans, and counts', async () => {
    await store.put('notes', note('a', 'u1', '2026-01-01', 'open', 'x', true));
    await store.put('notes', note('b', 'u1', '2026-01-02', 'open', 'y', false));
    await store.put('notes', note('c', 'u2', '2026-01-03', 'open', 'x', true));
    expect((await store.list<Note>('notes', { userId: 'u1' })).map((n) => n.id)).toEqual(['a', 'b']);
    expect((await store.list<Note>('notes', { where: { 'nested.tag': 'x' } })).map((n) => n.id)).toEqual(['a', 'c']);
    expect((await store.list<Note>('notes', { userId: 'u1', where: { done: true } })).map((n) => n.id)).toEqual(['a']);
    expect(await store.count('notes', { userId: 'u1' })).toBe(2);
  });

  it('orders and paginates with keyset cursors', async () => {
    for (let i = 1; i <= 5; i++) await store.put('notes', note(`n${i}`, 'u1', `2026-01-0${i}`));
    const newest = await store.list<Note>('notes', { orderBy: { field: 'createdAt', dir: 'desc' }, limit: 2 });
    expect(newest.map((n) => n.id)).toEqual(['n5', 'n4']);
    const older = await store.list<Note>('notes', {
      orderBy: { field: 'createdAt', dir: 'desc' },
      before: newest[1]?.createdAt ?? '',
      limit: 2,
    });
    expect(older.map((n) => n.id)).toEqual(['n3', 'n2']);
  });

  it('expires documents by ttl and supports deleteWhere', async () => {
    await store.put('notes', note('ttl', 'u1', '2026-01-01'), { ttlSeconds: -1 });
    await store.put('notes', note('keep', 'u1', '2026-01-02', 'closed'));
    expect(await store.get('notes', 'ttl')).toBeUndefined();
    expect(await store.deleteWhere('notes', { where: { status: 'closed' } })).toBe(1);
    expect(await store.count('notes')).toBe(0);
  });

  it('rejects unsafe collection and field names', async () => {
    await expect(store.get('notes; DROP TABLE docs', 'x')).rejects.toThrow(/Invalid collection/);
    await expect(store.list('notes', { where: { "a'); --": 1 } })).rejects.toThrow(/Invalid field/);
  });
});

describe('buildCosmosQuery', () => {
  it('parameterizes filters and ordering', () => {
    const q = buildCosmosQuery(
      'messages',
      { userId: 'u1', where: { status: 'open', gone: null }, orderBy: { field: 'createdAt', dir: 'desc' }, limit: 20, before: 'x' },
      'doc',
    );
    expect(q.query).toContain('c.collection = @collection');
    expect(q.query).toContain('c.userId = @userId');
    expect(q.query).toContain('c.doc.status = @w0');
    expect(q.query).toContain('IS_NULL(c.doc.gone)');
    expect(q.query).toContain('c.doc.createdAt < @before');
    expect(q.query).toContain('ORDER BY c.doc.createdAt DESC OFFSET 0 LIMIT 20');
    expect(q.parameters).toContainEqual({ name: '@w0', value: 'open' });
    expect(JSON.stringify(q)).not.toMatch(/DROP|;/);
  });

  it('rejects unsafe field names', () => {
    expect(() => buildCosmosQuery('messages', { where: { 'a b': 1 } }, 'count')).toThrow(/Invalid field/);
  });
});
