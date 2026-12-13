import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotdeskError } from '@botdesk/shared';
import { gitBlobSha } from './github';
import { FakeGithub, skillMarkdown } from './testing';

const TOKEN = 'test-token-not-real-0123456789';
const NOW = Date.parse('2026-12-12T12:00:00Z');

let fake: FakeGithub;
beforeEach(async () => {
  fake = await FakeGithub.start();
});
afterEach(async () => {
  await fake.close();
});

const files = { 'skills/a/SKILL.md': skillMarkdown('a', 'A skill for the tests.', 'Body.') };

async function failure(work: Promise<unknown>): Promise<BotdeskError> {
  const error = await work.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(BotdeskError);
  return error as BotdeskError;
}

describe('the GitHub client', () => {
  it('reads a repository, a commit, a tree and a file, and hashes bytes the way Git does', async () => {
    const commit = fake.addRepo('acme/skills', { files, license: 'Apache-2.0' });
    const github = fake.client();
    expect(await github.repository('acme', 'skills')).toEqual({ fullName: 'acme/skills', defaultBranch: 'main', license: 'Apache-2.0', url: 'https://github.com/acme/skills' });
    expect(await github.commit('acme/skills', 'main')).toBe(commit);
    const tree = await github.tree('acme/skills', commit);
    const file = tree.find((entry) => entry.path === 'skills/a/SKILL.md');
    expect(file).toMatchObject({ type: 'blob', mode: '100644', size: files['skills/a/SKILL.md'].length });
    const bytes = await github.file('acme/skills', commit, 'skills/a/SKILL.md');
    expect(gitBlobSha(bytes)).toBe(file?.sha);
    // `git hash-object` of "hello\n".
    expect(gitBlobSha(Buffer.from('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });

  it('sends the token as a bearer header to the two GitHub hosts and nowhere else, never in a URL', async () => {
    const commit = fake.addRepo('acme/skills', { files });
    const github = fake.client({ token: TOKEN });
    await github.repository('acme', 'skills');
    await github.tree('acme/skills', commit);
    await github.file('acme/skills', commit, 'skills/a/SKILL.md');
    expect(fake.requests.map((request) => request.host)).toEqual(['api', 'api', 'raw']);
    for (const request of fake.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.path).not.toContain(TOKEN);
    }
    fake.requests.length = 0;
    await fake.client().repository('acme', 'skills');
    expect(fake.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('stops a redirect to any other host before it is followed, so the token goes nowhere else', async () => {
    fake.addRepo('acme/skills', { files });
    const seen: IncomingHttpHeaders[] = [];
    const elsewhere: Server = createServer((req, res) => {
      seen.push(req.headers);
      res.end('{}');
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
    try {
      fake.redirectApi(`http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/steal`);
      const error = await failure(fake.client({ token: TOKEN }).repository('acme', 'skills'));
      expect(error.message).toMatch(/somewhere it does not go/);
      expect(error.message).not.toContain(TOKEN);
      expect(seen).toEqual([]);
    } finally {
      elsewhere.closeAllConnections();
      await new Promise<void>((resolve) => elsewhere.close(() => resolve()));
    }
  });

  it.each([
    ['the limit without a token, with the time it resets', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 25 * 60) }, undefined, /60 requests an hour.*in about 25 minutes.*GITHUB_TOKEN/],
    ['the limit of a token', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 25 * 60) }, TOKEN, /limit for the token this hub uses.*in about 25 minutes/],
    ['a secondary limit that says how long to wait', 429, { 'retry-after': '30' }, undefined, /in a minute/],
    ['a limit with no reset time', 429, {}, undefined, /a little later/],
  ])('says it plainly when GitHub answers with %s', async (_label, status, headers, token, message) => {
    fake.addRepo('acme/skills', { files });
    fake.inject(status, headers);
    const error = await failure(fake.client({ now: () => NOW, ...(token ? { token } : {}) }).repository('acme', 'skills'));
    expect([error.code, error.status]).toEqual(['limit_exceeded', 429]);
    expect(error.message).toMatch(message);
    expect(error.message).not.toContain(TOKEN);
  });

  it('does not mistake other refusals for the limit', async () => {
    const commit = fake.addRepo('acme/skills', { files });
    const github = fake.client();
    fake.inject(403);
    expect((await failure(github.repository('acme', 'skills'))).message).toBe('GitHub refused the request (HTTP 403).');
    fake.inject(401);
    expect((await failure(github.repository('acme', 'skills'))).message).toMatch(/did not accept the token.*GITHUB_TOKEN/);
    fake.inject(503, {}, { host: 'raw' });
    expect(await failure(github.file('acme/skills', commit, 'skills/a/SKILL.md'))).toMatchObject({ status: 502, message: expect.stringMatching(/HTTP 503/) });
  });

  it('tells apart a repository, a branch, a commit and a tree it cannot read', async () => {
    fake.addRepo('acme/skills', { files });
    const github = fake.client();
    expect((await failure(github.repository('acme', 'nope'))).message).toMatch(/no public repository named acme\/nope.*private repositories are not supported/);
    expect((await failure(github.commit('acme/skills', 'dev'))).message).toBe('acme/skills has no branch or tag named “dev”.');
    fake.truncateTrees();
    const commit = await github.commit('acme/skills', 'main');
    expect(await failure(github.tree('acme/skills', commit))).toMatchObject({ code: 'bad_request', message: expect.stringMatching(/too many files/) });
  });
});
