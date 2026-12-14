import {
  DEFAULT_NETWORK_POLICY,
  defaultPhoneSettings,
  newId,
  nowIso,
  type User,
  type UserSettings,
} from '@botdesk/shared';
import type { Principal } from '../auth';
import type { HubConfig } from '../config';
import type { DocStore } from '../store/doc-store';

export const COLLECTIONS = {
  users: 'users',
  settings: 'settings',
} as const;

/** Users and per-user settings. Other repositories follow the same pattern over `DocStore`. */
export class UsersRepo {
  readonly #cache = new Map<string, User>();
  // One lookup-or-create at a time per external ID, so requests that arrive together (`/api/me` and the `/ws` upgrade)
  // share one user. This guards one process, which is enough while the hub runs one replica (docs/INFRA.md); across
  // replicas it would take a deterministic document ID or a unique constraint.
  readonly #inFlight = new Map<string, Promise<User>>();

  constructor(
    private readonly store: DocStore,
    private readonly config: HubConfig,
  ) {}

  async ensureUser(principal: Principal): Promise<User> {
    const { externalId } = principal;
    const cached = this.#cache.get(externalId);
    if (cached) return cached;
    const pending = this.#inFlight.get(externalId);
    if (pending) return pending;
    // Registered before any await and cleared when the attempt settles either way, so a failed attempt can be retried.
    const attempt = this.#findOrCreate(principal).finally(() => {
      this.#inFlight.delete(externalId);
    });
    this.#inFlight.set(externalId, attempt);
    return attempt;
  }

  async #findOrCreate(principal: Principal): Promise<User> {
    const [existing] = await this.store.list<User>(COLLECTIONS.users, {
      where: { externalId: principal.externalId },
      limit: 1,
    });
    const user =
      existing ??
      (await this.store.put<User>(COLLECTIONS.users, {
        id: newId('usr'),
        externalId: principal.externalId,
        name: principal.name,
        ...(principal.email ? { email: principal.email } : {}),
        createdAt: nowIso(),
      }));
    this.#cache.set(principal.externalId, user);
    return user;
  }

  async get(userId: string): Promise<User | undefined> {
    return this.store.get<User>(COLLECTIONS.users, userId);
  }

  defaults(): UserSettings {
    return {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      autoReview: true,
      localExecution: 'ask',
      notifications: true,
      defaultBackend: this.config.backend,
      networkPolicy: { ...DEFAULT_NETWORK_POLICY },
      facts: {},
      phone: defaultPhoneSettings(),
    };
  }

  async getSettings(userId: string): Promise<UserSettings> {
    const stored = await this.store.get<UserSettings & { id: string; userId?: string }>(
      COLLECTIONS.settings,
      userId,
    );
    if (!stored) return this.defaults();
    const { id: _id, userId: _userId, ...rest } = stored;
    const defaults = this.defaults();
    // A settings document saved before phone calls existed has no `phone` object.
    return { ...defaults, ...rest, phone: { ...defaults.phone, ...rest.phone } };
  }

  async updateSettings(userId: string, patch: Partial<UserSettings>): Promise<UserSettings> {
    const next = { ...(await this.getSettings(userId)), ...patch };
    await this.store.put(COLLECTIONS.settings, { id: userId, userId, ...next });
    return next;
  }
}
