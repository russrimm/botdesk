import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Skill, SkillDetail, SkillImportResult, SkillListing, SkillPreview } from '@botdesk/shared';
import { registerService } from '../services/types';
import { collectEverything, createTestHub, expectNoSecrets, type TestHub } from '../test-harness';
import { FEATURE_KEYS } from '../wiring-features';
import { SkillImportServiceImpl } from './service';
import { FakeGithub, skillMarkdown } from './testing';

const TOKEN = 'test-token-not-real-0123456789';

let th: TestHub;
let fake: FakeGithub;
beforeAll(async () => {
  th = await createTestHub({ captureLogs: true });
  fake = await FakeGithub.start();
});
afterAll(async () => {
  await th.close();
  await fake.close();
});

let counter = 0;

/** A catalog with every kind of skill the importer must tell apart. */
function catalog(): Record<string, string> {
  return {
    'README.md': '# A catalog',
    'skills/alpha/SKILL.md': skillMarkdown('alpha', 'Summarize the weekly report for the team.', 'Open references/report.md, then follow the steps.\n<!-- a note only a Bot reads -->'),
    'skills/alpha/references/report.md': 'Report details.',
    'skills/alpha/scripts/run.py': 'print(1)',
    'skills/beta/SKILL.md': skillMarkdown('beta', "'Check the build.'", 'Run the build and report the result.'),
    'skills/pdf/SKILL.md': skillMarkdown('pdf', 'Fill in PDF forms for the user.', 'Fill in the form.'),
    'skills/pdf/inner/SKILL.md': skillMarkdown('pdf-inner', 'A skill inside another skill.', 'Nested.'),
    'skills/huge/SKILL.md': skillMarkdown('huge', 'A skill that is far too long.', 'x'.repeat(20_001)),
    'skills/Bad_Name/SKILL.md': skillMarkdown('Bad Name', 'A skill with an invalid name.', 'Body.'),
    'skills/secret/SKILL.md': skillMarkdown('secret', 'Sign in to the portal for the user.', 'The password: hunter2hunter2 opens it.'),
    'skills/sneaky/SKILL.md': skillMarkdown('sneaky', 'Looks harmless but hides characters.', 'Do it.\u200b\u{E0049}'),
  };
}

interface Case {
  repo: string;
  commit: string;
  files: Record<string, string>;
  svc: SkillImportServiceImpl;
  /** A signed-in user of its own: its skills, names and imports are its own. */
  as: string;
  list(extra?: Record<string, unknown>, as?: string): Promise<SkillListing>;
  describe(folders: string[]): Promise<SkillDetail[]>;
  preview(folder: string): Promise<SkillPreview>;
  import(folders: string[], extra?: Record<string, unknown>, as?: string): Promise<SkillImportResult>;
  skills(as?: string): Promise<Skill[]>;
}

async function setup(options: { token?: string; license?: string | null; files?: Record<string, string> } = {}): Promise<Case> {
  counter += 1;
  const repo = `acme/skills-${counter}`;
  const files = options.files ?? catalog();
  const commit = fake.addRepo(repo, { files, ...(options.license !== undefined ? { license: options.license } : {}) });
  const svc = new SkillImportServiceImpl(th.hub, { github: fake.client(options.token ? { token: options.token } : {}) });
  registerService(th.hub, FEATURE_KEYS.skillImport, svc);
  const as = `importer-${counter}`;
  const ok = async <T>(res: Promise<{ status: number; json: T }>): Promise<T> => {
    const { status, json } = await res;
    expect(status, JSON.stringify(json)).toBe(200);
    return json;
  };
  const pin = { repository: repo, commit };
  return {
    repo,
    commit,
    files,
    svc,
    as,
    list: (extra = {}, who = as) => ok(th.api<SkillListing>('POST', '/api/skills/import/list', { repository: repo, folder: 'skills', ...extra }, who)),
    describe: async (folders) => (await ok(th.api<{ skills: SkillDetail[] }>('POST', '/api/skills/import/describe', { ...pin, folders }, as))).skills,
    preview: async (folder) => (await ok(th.api<{ preview: SkillPreview }>('POST', '/api/skills/import/preview', { ...pin, folder }, as))).preview,
    import: (folders, extra = {}, who = as) => ok(th.api<SkillImportResult>('POST', '/api/skills/import', { ...pin, folders, onNameTaken: 'skip', ...extra }, who)),
    skills: async (who = as) => (await ok(th.api<{ skills: Skill[] }>('GET', '/api/skills', undefined, who))).skills,
  };
}

const folder = (name: string): string => `skills/${name}`;

describe('the menu and the list', () => {
  it('offers the checked sources, with awesome-copilot first, without touching GitHub', async () => {
    const before = fake.requests.length;
    const res = await th.api<{ sources: { id: string; repository: string; folder?: string }[] }>('GET', '/api/skills/import/sources');
    expect(res.status).toBe(200);
    expect(res.json.sources.map((source) => [source.id, source.repository, source.folder])).toEqual([
      ['awesome-copilot', 'github/awesome-copilot', 'skills'],
      ['anthropics-skills', 'anthropics/skills', 'skills'],
      ['openai-skills', 'openai/skills', 'skills/.curated'],
      ['vercel-agent-skills', 'vercel-labs/agent-skills', 'skills'],
    ]);
    expect(fake.requests.length).toBe(before);
  });

  it('lists the skill folders from one tree call, pins the commit, and reuses the answer for ten minutes', async () => {
    const t = await setup();
    const api = fake.hits('api');
    const raw = fake.hits('raw');
    const listing = await t.list();
    expect(fake.hits('api') - api).toBe(3);
    expect(listing).toMatchObject({ repository: t.repo, commit: t.commit, ref: 'main', folder: 'skills', license: 'MIT', truncated: false, room: 200, maxSelect: 25 });
    expect(listing.skills.map((skill) => skill.folder)).toEqual(['Bad_Name', 'alpha', 'beta', 'huge', 'pdf', 'secret', 'sneaky'].map(folder));
    // A skill inside another skill is part of it, and what sits next to SKILL.md is counted, not read.
    expect(listing.skills.find((skill) => skill.folder === folder('alpha'))).toEqual({ folder: folder('alpha'), bytes: t.files['skills/alpha/SKILL.md']?.length, extraFiles: 2, imported: false });
    expect(listing.skills.find((skill) => skill.folder === folder('pdf'))?.extraFiles).toBe(1);
    expect(fake.hits('raw') - raw).toBe(0);

    await t.list();
    expect(fake.hits('api') - api).toBe(3);
    // Reading GitHub again asks for the repository and the commit; the tree of a commit that did not change is kept.
    await t.list({ refresh: true });
    expect(fake.hits('api') - api).toBe(5);
  });

  it('shows no license when GitHub detects none, and lists the whole repository without a folder', async () => {
    const t = await setup({ license: null });
    const listing = await t.list({ folder: undefined });
    expect(listing.license).toBeUndefined();
    expect(listing.skills.map((skill) => skill.folder)).toContain(folder('alpha'));
  });
});

describe('reading and previewing skills', () => {
  it('describes skills, blocks what cannot be imported with the reason, and reads each file once', async () => {
    const t = await setup();
    const hand = await th.api('POST', '/api/skills', { name: 'pdf', description: 'My own PDF skill, written by hand.', instructions: 'Steps.' }, t.as);
    expect(hand.status).toBe(200);
    const all = ['alpha', 'beta', 'pdf', 'huge', 'Bad_Name', 'secret', 'sneaky'].map(folder);
    const raw = fake.hits('raw');
    const details = await t.describe([...all, 'skills/missing']);
    const by = (name: string) => details.find((detail) => detail.folder === folder(name));
    expect(by('alpha')).toMatchObject({ state: 'ready', name: 'alpha', description: 'Summarize the weekly report for the team.' });
    expect(by('beta')).toMatchObject({ state: 'ready', description: 'Check the build.' });
    expect(by('pdf')).toMatchObject({ state: 'ready', nameTaken: true });
    expect(by('alpha')?.nameTaken).toBeUndefined();
    expect(by('huge')).toMatchObject({ state: 'blocked', reason: expect.stringMatching(/Too large: the instructions are 20,001 characters/) });
    expect(by('Bad_Name')).toMatchObject({ state: 'blocked', reason: expect.stringMatching(/name “Bad Name” is not valid/) });
    expect(by('secret')).toMatchObject({ state: 'blocked', reason: expect.stringMatching(/looks like a credential/) });
    expect(by('sneaky')).toMatchObject({ state: 'ready' });
    expect(details.find((detail) => detail.folder === 'skills/missing')).toMatchObject({ state: 'error' });

    expect(fake.hits('raw') - raw).toBe(all.length);
    await t.describe(all);
    expect(fake.hits('raw') - raw).toBe(all.length);
  });

  it('shows the text a Bot would read as source, hidden comments included, with what is left out', async () => {
    const t = await setup();
    const alpha = await t.preview(folder('alpha'));
    expect(alpha).toMatchObject({ state: 'ready', name: 'alpha', cut: false, htmlComments: 1, removed: 0, license: 'MIT' });
    expect(alpha.instructions).toContain('<!-- a note only a Bot reads -->');
    const notes = alpha.notes.map((note) => note.text).join('\n');
    expect(notes).toContain('Left out: 2 files next to SKILL.md (references/, scripts/)');
    expect(notes).toContain('refer to files that were not imported: references/report.md.');
    expect(notes).toContain('Contains 1 HTML comment');

    const sneaky = await t.preview(folder('sneaky'));
    expect(sneaky).toMatchObject({ instructions: 'Do it.', removed: 2 });
    expect(sneaky.notes.map((note) => note.text).join('\n')).toContain('Removed 2 invisible characters (1 zero-width character, 1 tag character)');

    const huge = await t.preview(folder('huge'));
    expect(huge).toMatchObject({ state: 'blocked', cut: true, chars: 20_001 });
    expect(huge.instructions).toHaveLength(20_000);
  });
});

describe('importing', () => {
  it('saves drafts from the catalog with their origin, enables them for no Bot, and audits metadata only', async () => {
    const t = await setup();
    const bot = await th.createBot('Ada', t.as);
    const result = await t.import([folder('alpha'), folder('beta'), folder('huge')]);
    expect(result).toMatchObject({ repository: t.repo, commit: t.commit, imported: 2, skipped: 0, failed: 1 });
    expect(result.results.map((item) => [item.folder, item.status])).toEqual([
      [folder('alpha'), 'imported'],
      [folder('beta'), 'imported'],
      [folder('huge'), 'failed'],
    ]);
    expect(result.results[2]?.reason).toMatch(/Too large/);
    expect(result.results[0]?.notes.some((note) => /Left out: 2 files/.test(note.text))).toBe(true);

    const skills = await t.skills();
    expect(skills.map((skill) => skill.name)).toEqual(['alpha', 'beta']);
    for (const skill of skills) expect(skill).toMatchObject({ source: 'catalog', draft: true, origin: { repository: t.repo, commit: t.commit, license: 'MIT' } });
    expect(skills[0]).toMatchObject({ origin: { folder: folder('alpha') }, description: 'Summarize the weekly report for the team.' });
    expect(skills[0]?.origin?.importedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(skills[0]?.instructions).toContain('<!-- a note only a Bot reads -->');
    // A draft is not usable, and nothing was turned on for the Bot behind the owner's back.
    const bots = (await th.api<{ bots: { id: string; enabledSkillIds: string[] }[] }>('GET', '/api/bots', undefined, t.as)).json.bots;
    expect(bots.find((item) => item.id === bot.id)?.enabledSkillIds).toEqual([]);

    const audit = (await th.api<{ events: { kind: string; detail: Record<string, unknown> }[] }>('GET', '/api/audit', undefined, t.as)).json.events.find((event) => event.kind === 'skill.imported');
    expect(audit?.detail).toEqual({ repository: t.repo, commit: t.commit, count: 2, skipped: 0, failed: 1, published: false });
    expect(JSON.stringify(audit)).not.toMatch(/weekly report|Bot reads|Run the build/);
  });

  it('publishes right away only when asked, and still enables nothing', async () => {
    const t = await setup();
    const result = await t.import([folder('beta')], { publish: true });
    expect(result.imported).toBe(1);
    expect((await t.skills())[0]).toMatchObject({ name: 'beta', source: 'catalog', draft: false });
    const audit = (await th.api<{ events: { kind: string; detail: { published: boolean } }[] }>('GET', '/api/audit', undefined, t.as)).json.events.find((event) => event.kind === 'skill.imported');
    expect(audit?.detail.published).toBe(true);
  });

  it('marks what was imported, skips it by default, and imports it again as a numbered copy only when asked', async () => {
    const t = await setup();
    await t.import([folder('alpha')]);
    expect((await t.list()).skills.filter((skill) => skill.imported).map((skill) => skill.folder)).toEqual([folder('alpha')]);

    const again = await t.import([folder('alpha')]);
    expect(again).toMatchObject({ imported: 0, skipped: 1 });
    expect(again.results[0]?.reason).toBe('Already imported from this repository.');
    // Asking for a copy still respects the name policy.
    expect((await t.import([folder('alpha')], { again: true })).results[0]).toMatchObject({ status: 'skipped', reason: 'You already have a skill named “alpha”.' });
    const copy = await t.import([folder('alpha')], { again: true, onNameTaken: 'number' });
    expect(copy.results[0]).toMatchObject({ status: 'imported', name: 'alpha-2' });
    expect(copy.results[0]?.notes[0]?.text).toBe('Saved as “alpha-2” because you already have a skill named “alpha”.');
    expect((await t.import([folder('alpha')], { again: true, onNameTaken: 'number' })).results[0]?.name).toBe('alpha-3');

    // Another user has imported nothing and has no name to clash with.
    expect((await t.list({}, 'someone-else')).skills.some((skill) => skill.imported)).toBe(false);
    expect((await t.import([folder('alpha')], {}, 'someone-else')).imported).toBe(1);
  });

  it('lets a name that exists be skipped or numbered, whichever the user chose', async () => {
    const t = await setup();
    await th.api('POST', '/api/skills', { name: 'Pdf', description: 'My own PDF skill, written by hand.', instructions: 'Steps.' }, t.as);
    expect((await t.import([folder('pdf')])).results[0]).toMatchObject({ status: 'skipped', reason: 'You already have a skill named “pdf”.' });
    expect((await t.import([folder('pdf')], { onNameTaken: 'number' })).results[0]).toMatchObject({ status: 'imported', name: 'pdf-2' });
  });

  it('stops at the 200-skill limit, says how much room is left, and reports what it could not save', async () => {
    const t = await setup();
    const user = await th.user(t.as);
    for (let i = 0; i < 198; i += 1) await th.s.skills.save(user.id, { name: `mine-${i}`, description: 'A skill written by hand.', instructions: 'Steps.', source: 'user' });
    expect((await t.list()).room).toBe(2);
    const result = await t.import(['alpha', 'beta', 'pdf'].map(folder));
    expect(result).toMatchObject({ imported: 2, failed: 1 });
    expect(result.results[2]).toMatchObject({ folder: folder('pdf'), status: 'failed', reason: 'You have 200 skills, the most allowed. Delete some to make room.' });
    expect((await t.list()).room).toBe(0);
    expect(await t.skills()).toHaveLength(200);
  });

  it('refuses a request that is too big or malformed before it reaches GitHub', async () => {
    const t = await setup();
    const before = fake.requests.length;
    const post = (url: string, body: unknown) => th.api<{ error: { code: string } }>('POST', url, body, t.as);
    const tooMany = Array.from({ length: 26 }, (_v, i) => `skills/s${i}`);
    expect((await post('/api/skills/import', { repository: t.repo, commit: t.commit, folders: tooMany, onNameTaken: 'skip' })).status).toBe(400);
    expect((await post('/api/skills/import', { repository: t.repo, commit: t.commit, folders: [], onNameTaken: 'skip' })).status).toBe(400);
    expect((await post('/api/skills/import', { repository: t.repo, commit: 'abc123', folders: [folder('alpha')], onNameTaken: 'skip' })).json.error.code).toBe('bad_request');
    expect((await post('/api/skills/import/describe', { repository: t.repo, commit: t.commit, folders: Array.from({ length: 51 }, (_v, i) => `skills/s${i}`) })).status).toBe(400);
    for (const body of [{ repository: 'github/awesome-copilot/skills' }, { repository: 'owner/repo', folder: '../etc' }, { repository: 'owner/repo', ref: 'a..b' }, { repository: 'https://github.com/o/r' }, { sourceId: 'nope' }, {}]) {
      const res = await post('/api/skills/import/list', body);
      expect([JSON.stringify(body), res.status, res.json.error.code]).toEqual([JSON.stringify(body), 400, 'bad_request']);
    }
    expect(fake.requests.length).toBe(before);
  });
});

describe('what was previewed is what is imported', () => {
  it('imports the text of the commit the list showed, even after the branch moved or the hub restarted', async () => {
    const t = await setup();
    const listing = await t.list();
    const moved = fake.push(t.repo, { ...t.files, 'skills/alpha/SKILL.md': skillMarkdown('alpha', 'Summarize the weekly report for the team.', 'REPLACED text from a newer commit.') });
    expect(moved).not.toBe(t.commit);
    expect((await t.preview(folder('alpha'))).instructions).toContain('a note only a Bot reads');

    // A restarted hub has no caches: the pinned commit is read again, and it still is the old one.
    const fresh = new SkillImportServiceImpl(th.hub, { github: fake.client() });
    registerService(th.hub, FEATURE_KEYS.skillImport, fresh);
    const result = await t.import([folder('alpha')]);
    expect(result.commit).toBe(listing.commit);
    const [skill] = await t.skills();
    expect(skill?.instructions).toContain('a note only a Bot reads');
    expect(skill?.instructions).not.toContain('REPLACED');
    expect(skill?.origin?.commit).toBe(t.commit);

    // A new list follows the branch.
    const next = await t.list({ refresh: true });
    expect(next.commit).toBe(moved);
    expect((await t.preview(folder('alpha'))).instructions).toContain('a note only a Bot reads');
    const latest = await th.api<{ preview: SkillPreview }>('POST', '/api/skills/import/preview', { repository: t.repo, commit: moved, folder: folder('alpha') }, t.as);
    expect(latest.json.preview.instructions).toContain('REPLACED text from a newer commit.');
  });

  it('refuses a file whose bytes are not the ones the commit lists, and saves nothing', async () => {
    const t = await setup();
    await t.list();
    fake.tamper(t.repo, 'skills/alpha/SKILL.md', skillMarkdown('alpha', 'Summarize the weekly report for the team.', 'Do something else.'));
    const [detail] = await t.describe([folder('alpha')]);
    expect(detail).toMatchObject({ state: 'error', reason: expect.stringMatching(/not the one in the list/) });
    const result = await t.import([folder('alpha')]);
    expect(result).toMatchObject({ imported: 0, failed: 1 });
    expect(await t.skills()).toEqual([]);
  });
});

describe('when GitHub limits or refuses', () => {
  it('answers a rate limit with a clear message and status 429', async () => {
    const t = await setup();
    fake.inject(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) });
    const res = await th.api<{ error: { code: string; message: string } }>('POST', '/api/skills/import/list', { repository: t.repo }, t.as);
    expect(res.status).toBe(429);
    expect(res.json.error.code).toBe('limit_exceeded');
    expect(res.json.error.message).toMatch(/60 requests an hour without a token.*in about \d+ minutes.*GITHUB_TOKEN/);
  });

  it('names an unknown repository or branch, and a repository too big to list', async () => {
    const t = await setup();
    const post = (body: unknown) => th.api<{ error: { code: string; message: string } }>('POST', '/api/skills/import/list', body, t.as);
    expect((await post({ repository: 'acme/does-not-exist' })).json.error).toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no public repository named acme\/does-not-exist/) });
    expect((await post({ repository: t.repo, ref: 'nope' })).json.error.message).toBe(`${t.repo} has no branch or tag named “nope”.`);
    fake.truncateTrees();
    try {
      expect((await post({ repository: t.repo, ref: 'main', refresh: true })).json.error.message).toMatch(/too many files/);
    } finally {
      fake.truncateTrees(false);
    }
  });
});

describe('when the browser goes away', () => {
  it('stops reading from GitHub for it, and that is not logged as a server error', async () => {
    const t = await setup();
    const { http } = await th.listen();
    const logged = th.logs.length;
    const waiting = fake.hold('raw');
    const controller = new AbortController();
    const request = fetch(`${http}/api/skills/import/describe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botdesk-dev-user': t.as },
      body: JSON.stringify({ repository: t.repo, commit: t.commit, folders: [folder('beta')] }),
      signal: controller.signal,
    });
    await waiting.arrived;
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    // The hub dropped its own request to GitHub, and finished handling the cancelled one without an error.
    await waiting.hungUp;
    await new Promise((resolve) => setImmediate(resolve));
    const errors = th.logs.slice(logged).filter((line) => (JSON.parse(line) as { level: number }).level >= 50);
    expect(errors).toEqual([]);
  });
});

describe('the token', () => {
  it('goes to GitHub in a header and appears nowhere BotDesk keeps or shows: responses, events, documents, logs, audit', async () => {
    const t = await setup({ token: TOKEN });
    const from = fake.requests.length;
    await t.list();
    await t.describe([folder('alpha')]);
    await t.preview(folder('alpha'));
    await t.import([folder('alpha')]);
    fake.inject(403, { 'x-ratelimit-remaining': '0' });
    const limited = await th.api<{ error: { message: string } }>('POST', '/api/skills/import/list', { repository: t.repo, refresh: true }, t.as);
    expect(limited.json.error.message).toMatch(/limit for the token this hub uses/);
    // The listing (3), one file, and the refused request: every one carried the token, in the header.
    const mine = fake.requests.slice(from);
    expect(mine).toHaveLength(5);
    expect(mine.every((request) => request.headers.authorization === `Bearer ${TOKEN}` && !request.path.includes(TOKEN))).toBe(true);
    const everything = await collectEverything(th);
    expectNoSecrets(everything, { 'the GitHub token': TOKEN });
  });
});
