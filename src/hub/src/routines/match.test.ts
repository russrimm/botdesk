import { describe, expect, it } from 'vitest';
import {
  emailTriggerMatches,
  eventFilterMatches,
  globMatches,
  normalizeSenderPattern,
  senderMatches,
} from './match';
import { verifyGithubSignature, verifySlackSignature } from './signatures';
import { createHmac } from 'node:crypto';

const mail = (overrides: Partial<Parameters<typeof emailTriggerMatches>[1]> = {}) => ({
  from: 'Alice Example <alice@example.com>',
  subject: 'Invoice 4471 is ready',
  authenticated: true,
  ...overrides,
});

describe('email trigger matching', () => {
  it('matches any authenticated sender when no senders are listed', () => {
    expect(emailTriggerMatches({ type: 'email' }, mail())).toBe(true);
  });

  it('ignores unauthenticated mail unless the trigger opts in', () => {
    expect(emailTriggerMatches({ type: 'email' }, mail({ authenticated: false }))).toBe(false);
    expect(
      emailTriggerMatches(
        { type: 'email', includeUnauthenticated: false },
        mail({ authenticated: false }),
      ),
    ).toBe(false);
    expect(
      emailTriggerMatches(
        { type: 'email', includeUnauthenticated: true },
        mail({ authenticated: false }),
      ),
    ).toBe(true);
  });

  it.each([
    [['alice@example.com'], true],
    [['ALICE@EXAMPLE.COM'], true],
    [['bob@example.com'], false],
    [['*@example.com'], true],
    [['@example.com'], true],
    [['example.com'], true],
    [['*@sub.example.com'], false],
    [['*@notexample.com'], false],
    [['bob@example.com', 'alice@example.com'], true],
    [['example.com.evil.io'], false],
  ])('sender patterns %j -> %s', (senders, expected) => {
    expect(emailTriggerMatches({ type: 'email', senders }, mail())).toBe(expected);
  });

  it('matches the subject case-insensitively and the plus-alias exactly', () => {
    expect(emailTriggerMatches({ type: 'email', subjectContains: 'INVOICE' }, mail())).toBe(true);
    expect(emailTriggerMatches({ type: 'email', subjectContains: 'receipt' }, mail())).toBe(false);
    expect(
      emailTriggerMatches({ type: 'email', alias: 'receipts' }, mail({ alias: 'receipts' })),
    ).toBe(true);
    expect(
      emailTriggerMatches({ type: 'email', alias: 'Receipts' }, mail({ alias: 'receipts' })),
    ).toBe(true);
    expect(emailTriggerMatches({ type: 'email', alias: 'receipts' }, mail())).toBe(false);
    expect(
      emailTriggerMatches({ type: 'email', alias: 'receipts' }, mail({ alias: 'invoices' })),
    ).toBe(false);
  });

  it('requires every configured condition', () => {
    const trigger = {
      type: 'email' as const,
      senders: ['example.com'],
      subjectContains: 'invoice',
      alias: 'billing',
    };
    expect(emailTriggerMatches(trigger, mail({ alias: 'billing' }))).toBe(true);
    expect(emailTriggerMatches(trigger, mail({ alias: 'billing', subject: 'Hello' }))).toBe(false);
    expect(emailTriggerMatches(trigger, mail({ alias: 'billing', from: 'x@other.org' }))).toBe(
      false,
    );
  });

  it('normalizes and validates sender patterns', () => {
    expect(normalizeSenderPattern('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeSenderPattern('@Example.com')).toBe('*@example.com');
    expect(normalizeSenderPattern('example.com')).toBe('*@example.com');
    expect(normalizeSenderPattern('*@example.com')).toBe('*@example.com');
    for (const bad of [
      '',
      'nope',
      'a b@example.com',
      '*@',
      '<a@b.com>',
      'x@y',
      'https://example.com',
    ]) {
      expect(normalizeSenderPattern(bad)).toBeNull();
    }
    expect(senderMatches('*@example.com', 'no address here')).toBe(false);
  });
});

describe('event filters', () => {
  const payload = {
    action: 'opened',
    repository: { full_name: 'acme/widgets' },
    pull_request: { draft: false, labels: ['bug'] },
  };

  it('matches dotted paths, pseudo fields and wildcards', () => {
    expect(eventFilterMatches(undefined, payload, {})).toBe(true);
    expect(
      eventFilterMatches({ event: 'pull_request', action: 'opened' }, payload, {
        event: 'pull_request',
        action: 'opened',
      }),
    ).toBe(true);
    expect(eventFilterMatches({ 'repository.full_name': 'acme/*' }, payload, {})).toBe(true);
    expect(eventFilterMatches({ 'repository.full_name': 'other/*' }, payload, {})).toBe(false);
    expect(eventFilterMatches({ 'pull_request.draft': 'false' }, payload, {})).toBe(true);
    expect(eventFilterMatches({ action: 'closed' }, payload, { event: 'pull_request' })).toBe(
      false,
    );
    expect(eventFilterMatches({ 'missing.path': '*' }, payload, {})).toBe(false);
    expect(eventFilterMatches({ event: 'issues' }, payload, { event: 'pull_request' })).toBe(false);
    expect(eventFilterMatches({ event: 'pull_request' }, payload, {})).toBe(false);
  });

  it('globs treat everything but * literally', () => {
    expect(globMatches('a.b', 'a.b')).toBe(true);
    expect(globMatches('a.b', 'axb')).toBe(false);
    expect(globMatches('*.json', 'data.json')).toBe(true);
    expect(globMatches('a*c', 'abbbc')).toBe(true);
    expect(globMatches('(x)', '(x)')).toBe(true);
  });
});

describe('sender signatures', () => {
  const secret = 'test-signing-secret';
  const body = Buffer.from('{"hello":"world"}');

  it('verifies GitHub X-Hub-Signature-256 over the raw bytes', () => {
    const good = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(verifyGithubSignature(secret, body, good)).toBe(true);
    expect(verifyGithubSignature(secret, Buffer.from('{"hello":"w0rld"}'), good)).toBe(false);
    expect(verifyGithubSignature('another-secret', body, good)).toBe(false);
    expect(verifyGithubSignature(secret, body, undefined)).toBe(false);
    expect(verifyGithubSignature(secret, body, good.replace('sha256=', 'sha1='))).toBe(false);
    expect(verifyGithubSignature(secret, body, 'sha256=short')).toBe(false);
  });

  it('verifies Slack signatures and rejects stale timestamps (replay)', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    const ts = String(Math.floor(now / 1000));
    const sign = (timestamp: string, payload: Buffer = body): string =>
      `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(payload).digest('hex')}`;
    expect(verifySlackSignature(secret, body, ts, sign(ts), now)).toBe(true);
    expect(verifySlackSignature(secret, body, ts, sign(ts), now + 4 * 60_000)).toBe(true);
    expect(verifySlackSignature(secret, body, ts, sign(ts), now + 6 * 60_000)).toBe(false);
    expect(verifySlackSignature(secret, body, ts, sign(ts, Buffer.from('tampered')), now)).toBe(
      false,
    );
    expect(verifySlackSignature(secret, body, undefined, sign(ts), now)).toBe(false);
    expect(verifySlackSignature(secret, body, 'not-a-number', sign(ts), now)).toBe(false);
    expect(verifySlackSignature(secret, body, ts, undefined, now)).toBe(false);
  });
});
