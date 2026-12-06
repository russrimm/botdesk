import {
  BotdeskError,
  LIMITS,
  Secret,
  newId,
  type ContactInfo,
  type CsvImportResult,
  type Id,
  type SecretFillResult,
  type SecretKind,
  type VaultItemInput,
  type VaultItemMeta,
  type VaultItemPatch,
  type VaultItemType,
} from '@botdesk/shared';
import type { RunContext, ScreenLease, VaultContactFillRequest, VaultLoginFillRequest, VaultPort } from '@botdesk/agent';
import { hostnameOf, registrableDomain } from '@botdesk/computer-core';
import type { HubContext } from '../../context';
import type { SealedBlob } from '../../security/crypto';
import { base32Decode, generateTotp, parseTotpSecret } from '../../security/totp';
import { createMonotonicClock, getOwned } from '../../util/docs';
import { safeAudit } from '../audit';
import { SERVICE_KEYS, type AuditService } from '../types';
import { CSV_SOURCES, detectSource, mapColumns, parseCsv, parseSourceName, readEntries, type CsvSource } from './csv';

export const VAULT_COLLECTION = 'vault_items';
export const MAX_VAULT_ITEMS = 2000;
export const MAX_IMPORT_ROWS = 5000;
const IMPORT_CONCURRENCY = 8;
const CONTACT_KEYS = ['fullName', 'email', 'phone', 'address1', 'address2', 'city', 'region', 'postalCode', 'country'] as const;

type SealedField = 'password' | 'totp' | 'secret';

interface StoredVaultItem {
  id: Id;
  userId: Id;
  type: VaultItemType;
  nickname?: string;
  hints?: string;
  login?: { site: string; username: string; allowedDomains: string[]; hasPassword: boolean; hasTotp: boolean };
  contact?: ContactInfo;
  secret?: { name: string; description?: string };
  /** Envelope-encrypted values. Never serialized to clients, events, logs or the audit trail. */
  sealed: Partial<Record<SealedField, SealedBlob>>;
  createdAt: string;
  updatedAt: string;
}

const bad = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);

/** Metadata only: the sealed values are dropped. */
function toMeta(doc: StoredVaultItem): VaultItemMeta {
  return {
    id: doc.id,
    userId: doc.userId,
    type: doc.type,
    ...(doc.nickname ? { nickname: doc.nickname } : {}),
    ...(doc.hints ? { hints: doc.hints } : {}),
    ...(doc.login
      ? {
          login: {
            site: doc.login.site,
            username: doc.login.username,
            hasPassword: doc.login.hasPassword,
            hasTotp: doc.login.hasTotp,
            allowedDomains: [...doc.login.allowedDomains],
          },
        }
      : {}),
    ...(doc.contact ? { contact: { ...doc.contact } } : {}),
    ...(doc.secret ? { secret: { ...doc.secret } } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export interface NormalizedSite {
  origin: string;
  domain: string;
}

/**
 * `example.com` or a URL -> its origin. Only http(s); credentials, paths and queries are dropped. With `httpsOnly`
 * (CSV import) anything but https is refused.
 */
export function normalizeSite(input: string, options: { httpsOnly?: boolean } = {}): NormalizedSite {
  const raw = input.trim();
  if (!raw) throw bad('A site is required');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw bad('That is not a valid web address');
  }
  if (options.httpsOnly && url.protocol !== 'https:') throw bad('Only https sites can be imported');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw bad('Only http and https sites are supported');
  const domain = registrableDomain(url.hostname);
  if (!domain) throw bad('That address has no registrable domain');
  return { origin: url.origin.toLowerCase(), domain };
}

function normalizeDomains(entries: string[] | undefined, fallback: string): string[] {
  if (entries === undefined) return [fallback];
  const domains = new Set<string>();
  for (const entry of entries) {
    const domain = registrableDomain(entry);
    if (!domain) throw bad(`"${entry}" is not a valid domain`);
    domains.add(domain);
  }
  if (domains.size === 0) throw bad('At least one allowed domain is required');
  if (domains.size > 20) throw bad('At most 20 allowed domains are supported');
  return [...domains];
}

function cleanContact(contact: ContactInfo, base: ContactInfo = {}): ContactInfo {
  const out: ContactInfo = { ...base };
  for (const key of CONTACT_KEYS) {
    const value = contact[key];
    if (value === undefined) continue;
    const text = value.trim().slice(0, 200);
    if (text) out[key] = text;
    else delete out[key];
  }
  return out;
}

function parseTotp(input: string): ReturnType<typeof parseTotpSecret> {
  try {
    const parsed = parseTotpSecret(input);
    if (base32Decode(parsed.secret).length === 0) throw new Error('empty');
    return parsed;
  } catch {
    throw bad('The one-time-code secret is not valid (expected a base32 secret or an otpauth:// link)');
  }
}

/**
 * The vault: write-only secret storage with envelope encryption (`ctx.crypto`, AAD `userId:itemId:field`).
 *
 * Passwords, TOTP seeds and secret values go in and are only ever opened inside `fillLogin`, wrapped in a `Secret`, and
 * handed to `Computer.fillSecret` bound to the item's allowed domains. No method of this class (and no route) returns
 * them, and nothing here logs or audits a value.
 */
export class VaultServiceImpl implements VaultPort {
  readonly #clock = createMonotonicClock();

  constructor(private readonly hub: HubContext) {}

  // -- REST-level operations (userId based) ----------------------------------------------------------------------

  /** Oldest first. */
  async items(userId: Id): Promise<VaultItemMeta[]> {
    return (await this.#docs(userId)).map(toMeta);
  }

  async get(userId: Id, itemId: Id): Promise<VaultItemMeta> {
    return toMeta(await getOwned<StoredVaultItem>(this.hub.store, VAULT_COLLECTION, userId, itemId, 'Vault item'));
  }

  async create(userId: Id, input: VaultItemInput): Promise<VaultItemMeta> {
    if ((await this.hub.store.count(VAULT_COLLECTION, { userId })) >= MAX_VAULT_ITEMS) {
      throw new BotdeskError('limit_exceeded', `The vault can hold at most ${MAX_VAULT_ITEMS} items`, 422);
    }
    const doc = await this.#build(userId, input);
    await this.hub.store.put(VAULT_COLLECTION, doc);
    this.#changed(userId, 'vault.create', { itemId: doc.id, type: doc.type, ...(doc.login ? { site: doc.login.site } : {}) });
    return toMeta(doc);
  }

  async update(userId: Id, itemId: Id, patch: VaultItemPatch): Promise<VaultItemMeta> {
    const doc = await getOwned<StoredVaultItem>(this.hub.store, VAULT_COLLECTION, userId, itemId, 'Vault item');
    const next: StoredVaultItem = { ...doc, sealed: { ...doc.sealed }, updatedAt: this.#clock() };
    const touched: string[] = [];
    if (patch.nickname !== undefined) {
      const nickname = patch.nickname.trim().slice(0, 80);
      if (nickname) next.nickname = nickname;
      else delete next.nickname;
      touched.push('nickname');
    }
    if (patch.hints !== undefined) {
      const hints = patch.hints.trim().slice(0, 300);
      if (hints) next.hints = hints;
      else delete next.hints;
      touched.push('hints');
    }
    if (doc.type === 'login' && doc.login) {
      const login = { ...doc.login, allowedDomains: [...doc.login.allowedDomains] };
      if (patch.username !== undefined) {
        login.username = patch.username.trim().slice(0, 320);
        touched.push('username');
      }
      if (patch.site !== undefined) {
        const previousDefault = registrableDomain(login.site);
        const site = normalizeSite(patch.site);
        login.site = site.origin;
        // A login that used the default domain keeps following its site; a customized list is left alone.
        if (patch.allowedDomains === undefined && login.allowedDomains.length === 1 && login.allowedDomains[0] === previousDefault) {
          login.allowedDomains = [site.domain];
        }
        touched.push('site');
      }
      if (patch.allowedDomains !== undefined) {
        login.allowedDomains = normalizeDomains(patch.allowedDomains, registrableDomain(login.site) ?? '');
        touched.push('allowedDomains');
      }
      if (patch.password !== undefined) {
        if (!patch.password) throw bad('The password cannot be empty');
        next.sealed.password = await this.hub.crypto.seal(patch.password, this.#aad(userId, itemId, 'password'));
        login.hasPassword = true;
        touched.push('password');
      }
      if (patch.totpSecret !== undefined) {
        if (patch.totpSecret.trim() === '') {
          delete next.sealed.totp;
          login.hasTotp = false;
        } else {
          parseTotp(patch.totpSecret);
          next.sealed.totp = await this.hub.crypto.seal(patch.totpSecret.trim(), this.#aad(userId, itemId, 'totp'));
          login.hasTotp = true;
        }
        touched.push('totpSecret');
      }
      next.login = login;
    } else if (patch.password !== undefined || patch.totpSecret !== undefined || patch.username !== undefined || patch.site !== undefined || patch.allowedDomains !== undefined) {
      throw bad('Those fields only apply to logins');
    }
    if (doc.type === 'contact') {
      if (patch.contact !== undefined) {
        next.contact = cleanContact(patch.contact, doc.contact);
        touched.push('contact');
      }
    } else if (patch.contact !== undefined) throw bad('Contact details only apply to contact items');
    if (doc.type === 'secret' && doc.secret) {
      const secret = { ...doc.secret };
      if (patch.description !== undefined) {
        const description = patch.description.trim().slice(0, 300);
        if (description) secret.description = description;
        else delete secret.description;
        touched.push('description');
      }
      if (patch.secretValue !== undefined) {
        if (!patch.secretValue) throw bad('The secret value cannot be empty');
        next.sealed.secret = await this.hub.crypto.seal(patch.secretValue, this.#aad(userId, itemId, 'secret'));
        touched.push('secretValue');
      }
      next.secret = secret;
    } else if (patch.secretValue !== undefined || patch.description !== undefined) {
      throw bad('Those fields only apply to secrets');
    }
    await this.hub.store.put(VAULT_COLLECTION, next);
    this.#changed(userId, 'vault.update', { itemId, fields: touched });
    return toMeta(next);
  }

  async remove(userId: Id, itemId: Id): Promise<void> {
    await getOwned<StoredVaultItem>(this.hub.store, VAULT_COLLECTION, userId, itemId, 'Vault item');
    await this.hub.store.delete(VAULT_COLLECTION, itemId);
    this.#changed(userId, 'vault.delete', { itemId });
  }

  /**
   * Imports logins from a password-manager CSV export. https sites only, duplicates (same site + username) are skipped, bad
   * rows are reported by number and never echoed. `row` counts the header as row 1.
   */
  async importCsv(userId: Id, csv: string, sourceName?: string): Promise<CsvImportResult> {
    if (Buffer.byteLength(csv, 'utf8') > LIMITS.vault.csvMaxBytes) {
      throw new BotdeskError('limit_exceeded', `The file is larger than ${LIMITS.vault.csvMaxBytes / (1024 * 1024)} MB`, 422);
    }
    const rows = parseCsv(csv);
    const header = rows[0];
    if (!header) throw bad('The file is empty');
    const columns = mapColumns(header);
    if (columns.site < 0 || columns.password < 0) {
      throw bad('This does not look like a password export: a site (url) column and a password column are required');
    }
    const requested = parseSourceName(sourceName);
    const source: CsvSource = requested && CSV_SOURCES.includes(requested) ? requested : detectSource(header);
    const entries = readEntries(rows, columns);
    if (entries.length > MAX_IMPORT_ROWS) {
      throw new BotdeskError('limit_exceeded', `A file can have at most ${MAX_IMPORT_ROWS} rows`, 422);
    }

    const existing = await this.#docs(userId);
    const seen = new Set(existing.filter((d) => d.login).map((d) => this.#dedupeKey(d.login?.site ?? '', d.login?.username ?? '')));
    let room = MAX_VAULT_ITEMS - existing.length;
    const result: CsvImportResult = { imported: 0, skipped: 0, errors: [] };
    const pending: { row: number; doc: StoredVaultItem; password: string; totp?: string }[] = [];

    for (const entry of entries) {
      try {
        if (!entry.password) throw bad('Missing password');
        const site = normalizeSite(entry.site, { httpsOnly: true });
        if (entry.totp) parseTotp(entry.totp);
        const key = this.#dedupeKey(site.origin, entry.username);
        if (seen.has(key)) {
          result.skipped += 1;
          continue;
        }
        if (room <= 0) throw new BotdeskError('limit_exceeded', 'The vault is full', 422);
        seen.add(key);
        room -= 1;
        const id = newId('vit');
        const now = this.#clock();
        pending.push({
          row: entry.row,
          password: entry.password,
          ...(entry.totp ? { totp: entry.totp } : {}),
          doc: {
            id,
            userId,
            type: 'login',
            ...(entry.name ? { nickname: entry.name.slice(0, 80) } : {}),
            login: {
              site: site.origin,
              username: entry.username.slice(0, 320),
              allowedDomains: [site.domain],
              hasPassword: true,
              hasTotp: Boolean(entry.totp),
            },
            sealed: {},
            createdAt: now,
            updatedAt: now,
          },
        });
      } catch (error) {
        result.errors.push({ row: entry.row, error: error instanceof BotdeskError ? error.message : 'The row could not be read' });
      }
    }

    for (let i = 0; i < pending.length; i += IMPORT_CONCURRENCY) {
      await Promise.all(
        pending.slice(i, i + IMPORT_CONCURRENCY).map(async (item) => {
          try {
            item.doc.sealed.password = await this.hub.crypto.seal(item.password, this.#aad(userId, item.doc.id, 'password'));
            if (item.totp) item.doc.sealed.totp = await this.hub.crypto.seal(item.totp, this.#aad(userId, item.doc.id, 'totp'));
            await this.hub.store.put(VAULT_COLLECTION, item.doc);
            result.imported += 1;
          } catch {
            result.errors.push({ row: item.row, error: 'The row could not be saved' });
          }
        }),
      );
    }
    result.errors.sort((a, b) => a.row - b.row);
    if (result.imported > 0) this.hub.bus.publish(userId, { type: 'vault.changed' });
    void this.#audit(userId, 'vault.import', { source, imported: result.imported, skipped: result.skipped, errors: result.errors.length });
    return result;
  }

  // -- VaultPort (what bots can do) --------------------------------------------------------------------------------

  /** Metadata only: never passwords, one-time-code seeds or secret values. */
  async list(ctx: RunContext): Promise<VaultItemMeta[]> {
    return this.items(ctx.userId);
  }

  /**
   * Resolves the login (explicit id, else by the page's registrable domain with the site hint and item hints breaking
   * ties), builds a `Secret`, and types it with `Computer.fillSecret` bound to the login's allowed domains. The adapter's
   * result is returned unchanged.
   */
  async fillLogin(ctx: RunContext, lease: ScreenLease, request: VaultLoginFillRequest): Promise<SecretFillResult> {
    const page = await lease.computer.pageInfo(lease.screenId);
    const item = await this.#resolveLogin(ctx.userId, page.url, request);
    const login = item.login;
    if (!login) throw new BotdeskError('not_found', 'No saved login matches this site.', 404);

    let value: Secret;
    let kind: SecretKind;
    if (request.field === 'username') {
      value = new Secret(login.username);
      kind = 'username';
    } else if (request.field === 'password') {
      const sealed = item.sealed.password;
      if (!sealed) throw new BotdeskError('not_found', 'This login has no saved password.', 404);
      value = await this.hub.crypto.open(sealed, this.#aad(ctx.userId, item.id, 'password'));
      kind = 'password';
    } else {
      const sealed = item.sealed.totp;
      if (!sealed) throw new BotdeskError('not_found', 'This login has no one-time-code secret.', 404);
      const seed = await this.hub.crypto.open(sealed, this.#aad(ctx.userId, item.id, 'totp'));
      const { secret, ...options } = parseTotpSecret(seed.reveal());
      value = new Secret(generateTotp(secret, options));
      kind = 'totp';
    }

    const result = await lease.computer.fillSecret(lease.screenId, {
      value,
      kind,
      allowedDomains: login.allowedDomains,
      clearFirst: true,
      ...(request.ref ? { ref: request.ref } : {}),
      ...(request.submit ? { submit: true } : {}),
    });
    void this.#audit(
      ctx.userId,
      'vault.fill',
      { itemId: item.id, field: request.field, ok: result.ok, ...(result.reason ? { reason: result.reason } : {}), ...(result.origin ? { origin: result.origin } : {}) },
      ctx.botId,
    );
    return result;
  }

  /** Contact details are visible to the bot anyway; typing them from here saves steps. Bound to the current page's domain. */
  async fillContact(ctx: RunContext, lease: ScreenLease, request: VaultContactFillRequest): Promise<SecretFillResult> {
    const contacts = (await this.#docs(ctx.userId)).filter((d) => d.type === 'contact' && d.contact);
    const item = request.itemId ? contacts.find((d) => d.id === request.itemId) : contacts[0];
    if (!item?.contact) throw new BotdeskError('not_found', 'No saved contact matches.', 404);
    const text = item.contact[request.field];
    if (!text) throw new BotdeskError('not_found', 'That contact detail is not saved.', 404);
    const page = await lease.computer.pageInfo(lease.screenId);
    const domain = registrableDomain(page.url);
    return lease.computer.fillSecret(lease.screenId, {
      value: new Secret(text),
      kind: 'text',
      allowedDomains: domain ? [domain] : [],
      clearFirst: true,
      ...(request.ref ? { ref: request.ref } : {}),
    });
  }

  /**
   * Used by secure forms ("Securely save to the Bot's vault"): stores a login, contact or secret built from submitted
   * values. The values arrive as `Secret`s and leave only as sealed blobs.
   */
  async saveFromForm(
    userId: Id,
    saved:
      | { type: 'login'; site: string; username: string; password: Secret; nickname?: string }
      | { type: 'contact'; contact: ContactInfo; nickname?: string }
      | { type: 'secret'; name: string; value: Secret; nickname?: string },
  ): Promise<VaultItemMeta> {
    if (saved.type === 'login') {
      return this.create(userId, {
        type: 'login',
        site: saved.site,
        username: saved.username,
        password: saved.password.reveal(),
        ...(saved.nickname ? { nickname: saved.nickname } : {}),
      });
    }
    if (saved.type === 'contact') {
      return this.create(userId, { type: 'contact', contact: saved.contact, ...(saved.nickname ? { nickname: saved.nickname } : {}) });
    }
    return this.create(userId, {
      type: 'secret',
      name: saved.name,
      value: saved.value.reveal(),
      ...(saved.nickname ? { nickname: saved.nickname } : {}),
    });
  }

  // -- internals ---------------------------------------------------------------------------------------------------

  #docs(userId: Id): Promise<StoredVaultItem[]> {
    return this.hub.store.list<StoredVaultItem>(VAULT_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
  }

  #aad(userId: Id, itemId: Id, field: SealedField): string {
    return `${userId}:${itemId}:${field}`;
  }

  #dedupeKey(site: string, username: string): string {
    return `${site.toLowerCase()}|${username.trim().toLowerCase()}`;
  }

  async #build(userId: Id, input: VaultItemInput): Promise<StoredVaultItem> {
    const id = newId('vit');
    const now = this.#clock();
    const base = {
      id,
      userId,
      ...(input.nickname?.trim() ? { nickname: input.nickname.trim().slice(0, 80) } : {}),
      ...('hints' in input && input.hints?.trim() ? { hints: input.hints.trim().slice(0, 300) } : {}),
      sealed: {} as StoredVaultItem['sealed'],
      createdAt: now,
      updatedAt: now,
    };
    if (input.type === 'login') {
      if (!input.password) throw bad('A password is required');
      const site = normalizeSite(input.site);
      if (input.totpSecret?.trim()) parseTotp(input.totpSecret);
      const doc: StoredVaultItem = {
        ...base,
        type: 'login',
        login: {
          site: site.origin,
          username: input.username.trim().slice(0, 320),
          allowedDomains: normalizeDomains(input.allowedDomains, site.domain),
          hasPassword: true,
          hasTotp: Boolean(input.totpSecret?.trim()),
        },
      };
      doc.sealed.password = await this.hub.crypto.seal(input.password, this.#aad(userId, id, 'password'));
      if (input.totpSecret?.trim()) doc.sealed.totp = await this.hub.crypto.seal(input.totpSecret.trim(), this.#aad(userId, id, 'totp'));
      return doc;
    }
    if (input.type === 'contact') {
      const contact = cleanContact(input.contact);
      if (Object.keys(contact).length === 0) throw bad('Add at least one contact detail');
      return { ...base, type: 'contact', contact };
    }
    const name = input.name.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) throw bad('A secret needs a name');
    if (!input.value) throw bad('A secret needs a value');
    const description = input.description?.trim().slice(0, 300);
    const doc: StoredVaultItem = { ...base, type: 'secret', secret: { name, ...(description ? { description } : {}) } };
    doc.sealed.secret = await this.hub.crypto.seal(input.value, this.#aad(userId, id, 'secret'));
    return doc;
  }

  async #resolveLogin(userId: Id, pageUrl: string, request: VaultLoginFillRequest): Promise<StoredVaultItem> {
    const logins = (await this.#docs(userId)).filter((d) => d.type === 'login' && d.login);
    if (request.itemId) {
      const explicit = logins.find((d) => d.id === request.itemId);
      if (!explicit) throw new BotdeskError('not_found', 'No saved login matches this site.', 404);
      return explicit;
    }
    const pageDomain = registrableDomain(pageUrl);
    const hintDomain = request.site ? registrableDomain(request.site) : null;
    const allows = (d: StoredVaultItem, domain: string | null): boolean =>
      domain !== null && (d.login?.allowedDomains ?? []).some((a) => registrableDomain(a) === domain);
    let candidates = logins.filter((d) => allows(d, pageDomain));
    // Not on the site yet (or the model named another one): still pick the hinted login so the domain check explains
    // the refusal instead of pretending nothing is saved.
    if (candidates.length === 0) candidates = logins.filter((d) => allows(d, hintDomain));
    if (candidates.length === 0) throw new BotdeskError('not_found', 'No saved login matches this site.', 404);
    if (candidates.length === 1) return candidates[0] as StoredVaultItem;

    const pageHost = hostnameOf(pageUrl);
    const hintHost = request.site ? hostnameOf(request.site) : null;
    const tokens = (request.site ?? '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 2);
    const score = (d: StoredVaultItem): number => {
      const host = hostnameOf(d.login?.site ?? '');
      const text = `${d.nickname ?? ''} ${d.hints ?? ''}`.toLowerCase();
      return (
        (hintHost !== null && host === hintHost ? 8 : 0) +
        (pageHost !== null && host === pageHost ? 4 : 0) +
        (hintDomain !== null && registrableDomain(d.login?.site ?? '') === hintDomain ? 2 : 0) +
        (tokens.some((t) => text.includes(t)) ? 1 : 0)
      );
    };
    return [...candidates].sort((a, b) => score(b) - score(a) || a.createdAt.localeCompare(b.createdAt))[0] as StoredVaultItem;
  }

  #changed(userId: Id, kind: string, detail: Record<string, unknown>): void {
    this.hub.bus.publish(userId, { type: 'vault.changed' });
    void this.#audit(userId, kind, detail);
  }

  #audit(userId: Id, kind: string, detail: Record<string, unknown>, botId?: Id): Promise<void> {
    return safeAudit(this.hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined, userId, kind, detail, botId);
  }
}
