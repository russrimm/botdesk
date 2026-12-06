import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noopLogger, type RunContext, type ScreenLease } from '@botdesk/agent';
import type { CsvImportResult, ServerEvent, VaultItemMeta } from '@botdesk/shared';
import { generateTotp } from '../../security/totp';
import { createTestHub, type TestHub } from '../../test-harness';
import { VAULT_COLLECTION } from './service';
import { detectSource, parseCsv, parseSourceName } from './csv';

const PASSWORD = 'correct-horse-battery-FAKE-9f31';
const OTHER_PASSWORD = 'second-FAKE-password-77aa';
const SEED = 'JBSWY3DPEHPK3PXP';
const MAIL_PASSWORD = 'mail-FAKE-secret-12ab';

describe('vault', () => {
  let th: TestHub;
  let userId: string;
  let botId: string;

  const ctx = (over: Partial<RunContext> = {}): RunContext => ({
    runId: 'run_vault',
    userId,
    botId,
    conversationId: `conv_${botId}`,
    trigger: 'user',
    background: false,
    signal: new AbortController().signal,
    logger: noopLogger,
    ...over,
  });
  const openPage = async (url: string): Promise<ScreenLease> => {
    const lease = await th.s.computers.acquireScreen(ctx({ runId: `run_${Math.random()}` }));
    th.fake.navigate(lease.screenId, url, 'Page');
    return lease;
  };
  const createLogin = async (extra: Record<string, unknown> = {}): Promise<VaultItemMeta> =>
    (
      await th.api<{ item: VaultItemMeta }>('POST', '/api/vault', {
        type: 'login',
        site: 'https://acme.test/login',
        username: 'demo.user@example.com',
        password: PASSWORD,
        totpSecret: SEED,
        ...extra,
      })
    ).json.item;

  beforeEach(async () => {
    th = await createTestHub({ fake: { captureSecretValues: true } });
    userId = (await th.user()).id;
    botId = (await th.createBot('Ada')).id;
  });
  afterEach(async () => {
    await th.close();
  });

  describe('write-only storage', () => {
    it('never returns, stores or emits a password, one-time-code seed or secret value', async () => {
      const login = await th.api('POST', '/api/vault', { type: 'login', site: 'acme.test', username: 'u', password: PASSWORD, totpSecret: SEED });
      const secret = await th.api('POST', '/api/vault', { type: 'secret', name: 'API key', value: OTHER_PASSWORD, description: 'for the mailer' });
      const contact = await th.api('POST', '/api/vault', { type: 'contact', contact: { fullName: 'Alex Fake', email: 'alex@fake.test' } });
      expect(login.json.item).toMatchObject({
        type: 'login',
        login: { site: 'https://acme.test', username: 'u', hasPassword: true, hasTotp: true, allowedDomains: ['acme.test'] },
      });
      expect(secret.json.item).toMatchObject({ type: 'secret', secret: { name: 'API key', description: 'for the mailer' } });
      expect(contact.json.item).toMatchObject({ type: 'contact', contact: { fullName: 'Alex Fake', email: 'alex@fake.test' } });

      const everything = JSON.stringify([
        login.json,
        secret.json,
        contact.json,
        (await th.api('GET', '/api/vault')).json,
        (await th.api('GET', '/api/audit')).json,
        th.events,
      ]);
      for (const value of [PASSWORD, OTHER_PASSWORD, SEED]) expect(everything).not.toContain(value);

      // At rest the values are sealed blobs bound to their record.
      const raw = JSON.stringify(await th.hub.store.get(VAULT_COLLECTION, login.json.item.id));
      for (const value of [PASSWORD, SEED]) expect(raw).not.toContain(value);
      expect(raw).toContain('A256GCM');
      expect(th.events.filter((e: ServerEvent) => e.type === 'vault.changed')).toHaveLength(3);
    });

    it('binds each sealed value to its own item (a swapped blob cannot be opened)', async () => {
      const a = await createLogin({ username: 'a@example.com' });
      const b = await createLogin({ username: 'b@example.com', password: OTHER_PASSWORD });
      const docA = (await th.hub.store.get<{ sealed: Record<string, unknown> } & Record<string, unknown>>(VAULT_COLLECTION, a.id))!;
      const docB = (await th.hub.store.get<{ sealed: Record<string, unknown> } & Record<string, unknown>>(VAULT_COLLECTION, b.id))!;
      await th.hub.store.put(VAULT_COLLECTION, { ...docB, sealed: { ...docB.sealed, password: docA.sealed['password'] } } as never);
      const lease = await openPage('https://acme.test/login');
      await expect(th.s.vault.fillLogin(ctx(), lease, { itemId: b.id, field: 'password' })).rejects.toThrow();
      expect(th.fake.revealedSecrets()).toEqual([]);
    });

    it('defaults the allowed domains to the site\'s registrable domain and normalizes explicit ones', async () => {
      const sub = await createLogin({ site: 'https://login.acme.test/path?x=1#y' });
      expect(sub.login).toMatchObject({ site: 'https://login.acme.test', allowedDomains: ['acme.test'] });
      const explicit = await createLogin({ site: 'portal.example.co.uk', allowedDomains: ['https://sso.example.co.uk/a', 'EXAMPLE.co.uk', 'idp.test'] });
      expect(explicit.login?.allowedDomains).toEqual(['example.co.uk', 'idp.test']);
      expect((await th.api('POST', '/api/vault', { type: 'login', site: 'acme.test', username: 'u', password: 'p', allowedDomains: [] })).status).toBe(400);
      expect((await th.api('POST', '/api/vault', { type: 'login', site: 'acme.test', username: 'u', password: 'p', allowedDomains: ['not a domain'] })).status).toBe(400);
    });

    it('validates what goes in', async () => {
      const bad = async (body: unknown) => (await th.api('POST', '/api/vault', body)).status;
      expect(await bad({ type: 'login', site: 'ftp://acme.test', username: 'u', password: 'p' })).toBe(400);
      expect(await bad({ type: 'login', site: 'not a url at all', username: 'u', password: 'p' })).toBe(400);
      expect(await bad({ type: 'login', site: 'acme.test', username: 'u', password: '' })).toBe(400);
      expect(await bad({ type: 'login', site: 'acme.test', username: 'u', password: 'p', totpSecret: '!!not-base32!!' })).toBe(400);
      expect(await bad({ type: 'contact', contact: {} })).toBe(400);
      expect(await bad({ type: 'secret', name: '', value: 'x' })).toBe(400);
      expect(await bad({ type: 'banana' })).toBe(400);
      // http is allowed for a hand-made login (local demos); import is stricter.
      expect(await bad({ type: 'login', site: 'http://acme.test:4010', username: 'u', password: 'p' })).toBe(200);
      const otpauth = await th.api('POST', '/api/vault', { type: 'login', site: 'acme.test', username: 'u', password: 'p', totpSecret: `otpauth://totp/Acme:u?secret=${SEED}&digits=8` });
      expect(otpauth.json.item.login.hasTotp).toBe(true);
    });

    it('replaces values on update but can never read them back', async () => {
      const item = await createLogin();
      const patched = await th.api('PATCH', `/api/vault/${item.id}`, { password: OTHER_PASSWORD, nickname: 'Work', hints: 'Use for work purchases.', username: 'new@example.com' });
      expect(patched.json.item).toMatchObject({ nickname: 'Work', hints: 'Use for work purchases.', login: { username: 'new@example.com', hasPassword: true, hasTotp: true } });
      expect(JSON.stringify(patched.json)).not.toContain(OTHER_PASSWORD);

      const lease = await openPage('https://acme.test/login');
      th.fake.setFocusedField(lease.screenId, 'password');
      await th.s.vault.fillLogin(ctx(), lease, { itemId: item.id, field: 'password' });
      expect(th.fake.revealedSecrets()[0]?.value).toBe(OTHER_PASSWORD);

      expect((await th.api('PATCH', `/api/vault/${item.id}`, { totpSecret: '' })).json.item.login.hasTotp).toBe(false);
      expect((await th.api('PATCH', `/api/vault/${item.id}`, { nickname: '', hints: '' })).json.item).not.toHaveProperty('nickname');
      expect((await th.api('PATCH', `/api/vault/${item.id}`, { password: '' })).status).toBe(400);
      expect((await th.api('PATCH', `/api/vault/${item.id}`, { secretValue: 'x' })).status).toBe(400);
      expect((await th.api('PATCH', `/api/vault/${item.id}`, { contact: { city: 'X' } })).status).toBe(400);
    });

    it('moves the default domain with the site, but leaves a customized list alone', async () => {
      const follow = await createLogin({ site: 'one.test' });
      expect((await th.api('PATCH', `/api/vault/${follow.id}`, { site: 'two.test' })).json.item.login.allowedDomains).toEqual(['two.test']);
      const custom = await createLogin({ site: 'one.test', allowedDomains: ['one.test', 'sso.test'] });
      expect((await th.api('PATCH', `/api/vault/${custom.id}`, { site: 'three.test' })).json.item.login.allowedDomains).toEqual(['one.test', 'sso.test']);
    });

    it('merges contact edits and clears fields with empty strings', async () => {
      const contact = (await th.api('POST', '/api/vault', { type: 'contact', contact: { fullName: 'Alex Fake', city: 'Springfield' } })).json.item;
      const edited = await th.api('PATCH', `/api/vault/${contact.id}`, { contact: { phone: '555-0100', city: '' } });
      expect(edited.json.item.contact).toEqual({ fullName: 'Alex Fake', phone: '555-0100' });
    });

    it('deletes items and keeps other users out', async () => {
      const item = await createLogin();
      for (const [method, url, body] of [
        ['PATCH', `/api/vault/${item.id}`, { nickname: 'x' }],
        ['DELETE', `/api/vault/${item.id}`, undefined],
      ] as const) {
        expect((await th.api(method, url, body, 'mallory')).status).toBe(404);
      }
      expect((await th.api('GET', '/api/vault', undefined, 'mallory')).json.items).toEqual([]);
      expect((await th.api('DELETE', `/api/vault/${item.id}`)).json).toEqual({ ok: true });
      expect((await th.api('GET', '/api/vault')).json.items).toEqual([]);
      expect((await th.api('DELETE', `/api/vault/${item.id}`)).status).toBe(404);
    });
  });

  describe('filling', () => {
    it('types the username, password and a fresh one-time code on the bound domain, and returns the adapter result unchanged', async () => {
      const item = await createLogin();
      const lease = await openPage('https://login.acme.test/login');
      th.fake.setFocusedField(lease.screenId, 'auto');

      const user = await th.s.vault.fillLogin(ctx(), lease, { field: 'username' });
      th.fake.setFocusedField(lease.screenId, 'password');
      const pass = await th.s.vault.fillLogin(ctx(), lease, { field: 'password', submit: true, ref: 'e7' });
      th.fake.setFocusedField(lease.screenId, 'auto');
      const before = generateTotp(SEED);
      const code = await th.s.vault.fillLogin(ctx(), lease, { field: 'totp', itemId: item.id });
      const after = generateTotp(SEED);

      expect(user).toEqual({ ok: true, origin: 'https://login.acme.test' });
      expect(pass.ok && code.ok).toBe(true);
      const fills = th.fake.secretFills;
      expect(fills.map((f) => f.kind)).toEqual(['username', 'password', 'totp']);
      expect(fills.every((f) => f.valueIsSecret && JSON.stringify(f.allowedDomains) === '["acme.test"]')).toBe(true);
      expect(fills[1]).toMatchObject({ ref: 'e7', submit: true, clearFirst: true });
      const typed = th.fake.revealedSecrets().map((s) => s.value);
      expect(typed[0]).toBe('demo.user@example.com');
      expect(typed[1]).toBe(PASSWORD);
      expect([before, after]).toContain(typed[2]);
      expect(typed[2]).toMatch(/^\d{6}$/);
    });

    it('refuses on a look-alike domain and types nothing', async () => {
      const item = await createLogin();
      const lease = await openPage('https://evil.test/login');
      const byId = await th.s.vault.fillLogin(ctx(), lease, { itemId: item.id, field: 'password' });
      expect(byId).toMatchObject({ ok: false, reason: 'domain_mismatch' });
      // Naming the real site still cannot make the fill land on the wrong page.
      const byHint = await th.s.vault.fillLogin(ctx(), lease, { site: 'acme.test', field: 'password' });
      expect(byHint).toMatchObject({ ok: false, reason: 'domain_mismatch' });
      // Without an id or hint, nothing matches the page at all.
      await expect(th.s.vault.fillLogin(ctx(), lease, { field: 'password' })).rejects.toMatchObject({ code: 'not_found' });
      expect(th.fake.revealedSecrets()).toEqual([]);
    });

    it('does not type a password into a plain text field', async () => {
      await createLogin();
      const lease = await openPage('https://acme.test/login');
      th.fake.setFocusedField(lease.screenId, 'text');
      expect(await th.s.vault.fillLogin(ctx(), lease, { field: 'password' })).toMatchObject({ ok: false, reason: 'not_password_field' });
      expect(th.fake.revealedSecrets()).toEqual([]);
    });

    it('picks among several logins for a domain: site hint, then page host, then hints, then the oldest', async () => {
      const work = await createLogin({ site: 'https://app.acme.test', username: 'work@example.com', nickname: 'Work', hints: 'Use for work purchases.' });
      const home = await createLogin({ site: 'https://shop.acme.test', username: 'home@example.com', nickname: 'Home', hints: 'Personal orders.' });
      const typed = (): string | undefined => th.fake.revealedSecrets().at(-1)?.value;
      const lease = await openPage('https://acme.test/');

      await th.s.vault.fillLogin(ctx(), lease, { field: 'username' });
      expect(typed()).toBe('work@example.com'); // oldest
      await th.s.vault.fillLogin(ctx(), lease, { field: 'username', site: 'https://shop.acme.test' });
      expect(typed()).toBe('home@example.com'); // exact site hint
      await th.s.vault.fillLogin(ctx(), lease, { field: 'username', site: 'personal acme' });
      expect(typed()).toBe('home@example.com'); // hint words match the item's hints
      th.fake.navigate(lease.screenId, 'https://shop.acme.test/cart');
      await th.s.vault.fillLogin(ctx(), lease, { field: 'username' });
      expect(typed()).toBe('home@example.com'); // the page's own host
      await th.s.vault.fillLogin(ctx(), lease, { field: 'username', itemId: work.id });
      expect(typed()).toBe('work@example.com'); // an explicit id wins
      expect(home.id).not.toBe(work.id);
    });

    it('answers not_found for missing logins, passwords and seeds, and never reaches into another user\'s vault', async () => {
      const lease = await openPage('https://acme.test/login');
      await expect(th.s.vault.fillLogin(ctx(), lease, { field: 'username' })).rejects.toMatchObject({ code: 'not_found' });
      const noSeed = await createLogin({ totpSecret: undefined });
      await expect(th.s.vault.fillLogin(ctx(), lease, { field: 'totp', itemId: noSeed.id })).rejects.toMatchObject({ code: 'not_found' });

      const mallory = await th.user('mallory');
      await expect(
        th.s.vault.fillLogin(ctx({ userId: mallory.id }), lease, { field: 'password', itemId: noSeed.id }),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(th.fake.revealedSecrets()).toEqual([]);
    });

    it('types saved contact details bound to the current page, and says so when one is missing', async () => {
      await th.api('POST', '/api/vault', { type: 'contact', contact: { fullName: 'Alex Fake', city: 'Springfield' } });
      const lease = await openPage('https://shop.test/checkout');
      expect(await th.s.vault.fillContact(ctx(), lease, { field: 'city' })).toMatchObject({ ok: true });
      expect(th.fake.secretFills.at(-1)).toMatchObject({ kind: 'text', allowedDomains: ['shop.test'] });
      expect(th.fake.revealedSecrets().at(-1)?.value).toBe('Springfield');
      await expect(th.s.vault.fillContact(ctx(), lease, { field: 'phone' })).rejects.toMatchObject({ code: 'not_found' });
    });

    it('audits fills as metadata only', async () => {
      await createLogin();
      const lease = await openPage('https://acme.test/login');
      th.fake.setFocusedField(lease.screenId, 'password');
      await th.s.vault.fillLogin(ctx(), lease, { field: 'password' });
      await th.s.vault.fillLogin(ctx(), lease, { field: 'totp' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const events = (await th.api('GET', '/api/audit')).json.events as { kind: string; detail: Record<string, unknown> }[];
      const fills = events.filter((e) => e.kind === 'vault.fill');
      expect(fills).toHaveLength(2);
      expect(fills[0]?.detail).toMatchObject({ field: expect.any(String), ok: true, origin: 'https://acme.test' });
      const json = JSON.stringify(events);
      expect(json).not.toContain(PASSWORD);
      expect(json).not.toContain(SEED);
    });
  });

  describe('CSV import', () => {
    const importCsv = async (csv: string, source?: string): Promise<CsvImportResult> => {
      const res = await th.api<CsvImportResult>('POST', '/api/vault/import-csv', { csv, ...(source ? { source } : {}) });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      return res.json;
    };
    const items = async (): Promise<VaultItemMeta[]> => (await th.api<{ items: VaultItemMeta[] }>('GET', '/api/vault')).json.items;

    it('imports a Chrome / Edge export: quoted fields, CRLF, a BOM, duplicates and bad rows', async () => {
      const csv =
        '\uFEFFname,url,username,password,note\r\n' +
        `Acme,https://acme.test/login,demo@example.com,"${PASSWORD}",first\r\n` +
        `"Mail, Inc.",https://mail.test,me@mail.test,"${MAIL_PASSWORD}","line one\nline two"\r\n` +
        `Dup,https://ACME.test/other,DEMO@example.com,${OTHER_PASSWORD},\r\n` +
        'Plain http,http://insecure.test,u,pw,\r\n' +
        'Android,android://abc,u,pw,\r\n' +
        'No password,https://nopass.test,u,,\r\n' +
        'Garbage,%%%,u,pw,\r\n' +
        '\r\n';
      const result = await importCsv(csv);
      expect(result.imported).toBe(2);
      expect(result.skipped).toBe(1);
      expect(result.errors).toEqual([
        { row: 5, error: 'Only https sites can be imported' },
        { row: 6, error: 'Only https sites can be imported' },
        { row: 7, error: 'Missing password' },
        { row: 8, error: 'That is not a valid web address' },
      ]);
      const saved = await items();
      expect(saved.map((i) => [i.nickname, i.login?.site, i.login?.username])).toEqual([
        ['Acme', 'https://acme.test', 'demo@example.com'],
        ['Mail, Inc.', 'https://mail.test', 'me@mail.test'],
      ]);
      expect(saved[0]?.login).toMatchObject({ hasPassword: true, hasTotp: false, allowedDomains: ['acme.test'] });

      // Re-importing the same file skips everything.
      const again = await importCsv(csv);
      expect(again).toMatchObject({ imported: 0, skipped: 3 });

      // The imported password is usable, and appears nowhere else.
      const lease = await openPage('https://mail.test/');
      th.fake.setFocusedField(lease.screenId, 'password');
      await th.s.vault.fillLogin(ctx(), lease, { field: 'password' });
      expect(th.fake.revealedSecrets().at(-1)?.value).toBe(MAIL_PASSWORD);
      const audit = JSON.stringify((await th.api('GET', '/api/audit')).json);
      for (const value of [PASSWORD, MAIL_PASSWORD, OTHER_PASSWORD]) {
        expect(audit).not.toContain(value);
        expect(JSON.stringify([result, again, saved, th.events])).not.toContain(value);
      }
      expect(audit).toContain('vault.import');
    });

    it('imports 1Password, Safari / Apple Passwords, Firefox, Bitwarden and LastPass exports', async () => {
      const onePassword =
        'Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes\n' +
        `Shop,https://shop.test,a@x.test,pw-1-FAKE,otpauth://totp/Shop:a?secret=${SEED},0,0,,\n`;
      const safari = `Title,URL,Username,Password,Notes,OTPAuth\nNews,https://news.test,b@x.test,pw-2-FAKE,,${SEED}\n`;
      const firefox =
        'url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged\n' +
        'https://fox.test,c@x.test,pw-3-FAKE,,https://fox.test,{guid},1,2,3\n';
      const bitwarden =
        'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n' +
        `Work,1,login,Bank,,,0,https://bank.test,d@x.test,pw-4-FAKE,${SEED}\n`;
      const lastpass = 'url,username,password,totp,extra,name,grouping,fav\nhttps://lp.test,e@x.test,pw-5-FAKE,,notes,Vault,Personal,0\n';

      for (const csv of [onePassword, safari, firefox, bitwarden, lastpass]) {
        const result = await importCsv(csv);
        expect(result, csv.split('\n')[0]).toMatchObject({ imported: 1, skipped: 0, errors: [] });
      }
      const saved = await items();
      expect(saved.map((i) => i.login?.site)).toEqual(['https://shop.test', 'https://news.test', 'https://fox.test', 'https://bank.test', 'https://lp.test']);
      expect(saved.map((i) => i.login?.hasTotp)).toEqual([true, true, false, true, false]);
      expect(saved.map((i) => i.nickname)).toEqual(['Shop', 'News', undefined, 'Bank', 'Vault']);
    });

    it('detects the export format from its header, honoring an explicit source name', () => {
      expect(detectSource(['name', 'url', 'username', 'password', 'note'])).toBe('chrome');
      expect(detectSource(['Title', 'Url', 'Username', 'Password', 'OTPAuth', 'Favorite', 'Archived', 'Tags', 'Notes'])).toBe('1password');
      expect(detectSource(['Title', 'URL', 'Username', 'Password', 'Notes', 'OTPAuth'])).toBe('safari');
      expect(detectSource(['url', 'username', 'password', 'httpRealm', 'formActionOrigin', 'guid'])).toBe('firefox');
      expect(detectSource(['folder', 'favorite', 'type', 'name', 'notes', 'fields', 'reprompt', 'login_uri', 'login_username', 'login_password', 'login_totp'])).toBe('bitwarden');
      expect(detectSource(['url', 'username', 'password', 'totp', 'extra', 'name', 'grouping', 'fav'])).toBe('lastpass');
      expect(detectSource(['site', 'login', 'pass'])).toBe('generic');
      expect(parseSourceName('Apple Passwords')).toBe('safari');
      expect(parseSourceName('Microsoft Edge')).toBe('chrome');
      expect(parseSourceName('???')).toBeUndefined();
    });

    it('parses RFC 4180 CSV: quotes, doubled quotes, embedded newlines, semicolon and tab delimiters', () => {
      expect(parseCsv('a,"b ""q"" c","d\ne"\r\nx,,y')).toEqual([
        ['a', 'b "q" c', 'd\ne'],
        ['x', '', 'y'],
      ]);
      expect(parseCsv('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
      expect(parseCsv('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
      expect(parseCsv('')).toEqual([]);
    });

    it('rejects files that are not password exports, are too large, or are not valid JSON bodies', async () => {
      expect((await th.api('POST', '/api/vault/import-csv', { csv: 'foo,bar\n1,2' })).status).toBe(400);
      expect((await th.api('POST', '/api/vault/import-csv', { csv: '' })).status).toBe(400);
      const huge = `url,username,password\n${'https://a.test,u,p\n'.repeat(300_000)}`;
      const refused = await th.api('POST', '/api/vault/import-csv', { csv: huge });
      expect(refused.status).toBe(422);
      expect(refused.json.error.code).toBe('limit_exceeded');
      expect((await items())).toEqual([]);
    });

    it('does not import for another user\'s vault and keeps imports per user', async () => {
      await importCsv(`url,username,password\nhttps://a.test,u,${PASSWORD}\n`);
      expect((await th.api('GET', '/api/vault', undefined, 'mallory')).json.items).toEqual([]);
      const theirs = await th.api<CsvImportResult>('POST', '/api/vault/import-csv', { csv: `url,username,password\nhttps://a.test,u,${PASSWORD}\n` }, 'mallory');
      expect(theirs.json).toMatchObject({ imported: 1, skipped: 0 });
    });
  });
});
