import { BotdeskError } from '@botdesk/shared';
import type { DocStore } from '../store/doc-store';

/** Loads a user-owned document. Other users' documents look exactly like missing ones (404), never 403. */
export async function getOwned<T extends { userId: string }>(
  store: DocStore,
  collection: string,
  userId: string,
  id: string,
  what = 'Item',
): Promise<T> {
  const doc = await findOwned<T>(store, collection, userId, id);
  if (!doc) throw new BotdeskError('not_found', `${what} not found`, 404);
  return doc;
}

export async function findOwned<T extends { userId: string }>(
  store: DocStore,
  collection: string,
  userId: string,
  id: string,
): Promise<T | undefined> {
  if (!id) return undefined;
  const doc = await store.get<T>(collection, id);
  return doc && doc.userId === userId ? doc : undefined;
}

/** Parses a `limit` query value ("20") with a default and an upper bound. Garbage is a 400, not a silent default. */
export function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new BotdeskError('bad_request', '"limit" must be a positive whole number', 400);
  return Math.min(n, max);
}

/**
 * Strictly increasing ISO timestamps (millisecond resolution). Keyset pagination orders by `createdAt`, so two records
 * created in the same millisecond would otherwise be skipped or repeated across pages.
 */
export function createMonotonicClock(now: () => number = Date.now): () => string {
  let last = 0;
  return () => {
    last = Math.max(now(), last + 1);
    return new Date(last).toISOString();
  };
}

/** Collapses whitespace and trims; empty becomes undefined. */
export function cleanText(value: string | undefined | null, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}
