import type { DocStore } from '../store/doc-store';
import { isoAt, randomToken, type Now } from '../ports/features/util';

export const LEASE_COLLECTION = 'scheduler_leases';

interface LeaseDoc {
  id: string;
  owner: string;
  expiresAt: string;
  createdAt: string;
}

/**
 * Single-scheduler guarantee across hub replicas: one replica holds a lease document and renews it on every tick; the others
 * see a valid lease and stay idle. A crashed holder simply stops renewing and the lease expires after `ttlMs`.
 *
 * The DocStore has no compare-and-set, so acquisition is write-then-verify (the last writer wins and every contender
 * re-reads). That closes everything except a simultaneous write by two replicas inside the same few milliseconds; for
 * Cosmos DB an ETag-conditional replace would be the hardening step.
 */
export class SchedulerLease {
  readonly owner = randomToken(12);
  readonly #store: DocStore;
  readonly #now: Now;
  readonly #name: string;
  readonly #ttlMs: number;
  readonly #settleMs: number;

  constructor(
    store: DocStore,
    now: Now,
    options: { name?: string; ttlMs?: number; settleMs?: number } = {},
  ) {
    this.#store = store;
    this.#now = now;
    this.#name = options.name ?? 'routine-scheduler';
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#settleMs = options.settleMs ?? 50;
  }

  /** Acquire or renew the lease. True when this instance holds it afterwards. */
  async ensure(): Promise<boolean> {
    const now = this.#now();
    const current = await this.#store.get<LeaseDoc>(LEASE_COLLECTION, this.#name);
    if (current && current.owner !== this.owner && Date.parse(current.expiresAt) > now)
      return false;
    const renewing = current?.owner === this.owner && Date.parse(current.expiresAt) > now;
    await this.#store.put<LeaseDoc>(
      LEASE_COLLECTION,
      {
        id: this.#name,
        owner: this.owner,
        expiresAt: isoAt(now + this.#ttlMs),
        createdAt: isoAt(now),
      },
      // Storage-level expiry is a safety net; the `expiresAt` check above is what decides ownership.
      { ttlSeconds: Math.ceil(this.#ttlMs / 1000) + 30 },
    );
    if (!(await this.#holds())) return false;
    if (renewing || this.#settleMs <= 0) return true;
    // A contender that read the lease at the same moment may still be about to write: give it a moment, then look again.
    await new Promise<void>((resolve) => setTimeout(resolve, this.#settleMs));
    return this.#holds();
  }

  async #holds(): Promise<boolean> {
    return (await this.#store.get<LeaseDoc>(LEASE_COLLECTION, this.#name))?.owner === this.owner;
  }

  async release(): Promise<void> {
    const current = await this.#store.get<LeaseDoc>(LEASE_COLLECTION, this.#name);
    if (current?.owner === this.owner) await this.#store.delete(LEASE_COLLECTION, this.#name);
  }
}
