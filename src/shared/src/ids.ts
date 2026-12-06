/** Opaque string identifier, always prefixed with its entity kind (e.g. `bot_3f2a...`). */
export type Id = string;

/** ISO-8601 timestamp string. */
export type IsoTime = string;

/** Browser- and Node-safe id generator. */
export function newId(prefix: string): Id {
  const c = (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto;
  const raw = c.randomUUID().replace(/-/g, '');
  return `${prefix}_${raw.slice(0, 20)}`;
}

export const nowIso = (): string => new Date().toISOString();

/** ISO timestamp `ms` milliseconds from now. */
export const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
