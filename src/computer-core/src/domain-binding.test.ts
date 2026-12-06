import { describe, expect, it } from 'vitest';
import {
  hostnameOf,
  isDomainAllowed,
  isPrivateHost,
  matchesHostPattern,
  originOf,
  registrableDomain,
} from './domain-binding';
import { isPrivateAddress } from './ip-ranges';

describe('registrableDomain', () => {
  it.each([
    ['https://www.example.com/path?q=1', 'example.com'],
    ['login.acme.test', 'acme.test'],
    ['https://login.acme.test:8080/x', 'acme.test'],
    ['acme.test', 'acme.test'],
    ['a.b.c.example.co.uk', 'example.co.uk'],
    ['EXAMPLE.COM.', 'example.com'],
    ['localhost', 'localhost'],
    ['http://localhost:3000/', 'localhost'],
    ['127.0.0.1', '127.0.0.1'],
    ['http://127.0.0.1:8080', '127.0.0.1'],
    ['http://[::1]:8080/', '::1'],
    ['intranet', 'intranet'],
    // Shared hosting suffixes are public suffixes: tenants do not share a registrable domain.
    ['alice.github.io', 'alice.github.io'],
  ])('%s -> %s', (input, expected) => {
    expect(registrableDomain(input)).toBe(expected);
  });

  it.each(['', '   ', 'co.uk', 'github.io', 'file:///C:/x.txt', 'about:blank', 'data:text/html,hi'])(
    'returns null for %j',
    (input) => {
      expect(registrableDomain(input)).toBeNull();
    },
  );

  it('normalizes numeric IPv4 shorthands the way browsers do', () => {
    expect(registrableDomain('http://2130706433/')).toBe('127.0.0.1');
    expect(registrableDomain('http://0x7f.1/')).toBe('127.0.0.1');
  });

  it('does not confuse userinfo or lookalike hosts with the real host', () => {
    expect(registrableDomain('https://acme.test@evil.test/')).toBe('evil.test');
    expect(registrableDomain('https://acme.test.evil.test/')).toBe('evil.test');
    expect(registrableDomain('https://evil.test\\@acme.test/')).toBe('evil.test');
  });
});

describe('hostnameOf', () => {
  it('extracts a canonical host', () => {
    expect(hostnameOf('HTTPS://Login.Acme.TEST:8443/a')).toBe('login.acme.test');
    expect(hostnameOf('[::1]')).toBe('::1');
    expect(hostnameOf('::1')).toBe('::1');
    expect(hostnameOf('xn--bcher-kva.example')).toBe('xn--bcher-kva.example');
    expect(hostnameOf('')).toBeNull();
  });
});

describe('originOf', () => {
  it('returns the origin or the opaque "null"', () => {
    expect(originOf('https://login.acme.test:8443/a?b=c')).toBe('https://login.acme.test:8443');
    expect(originOf('http://127.0.0.1:5000/')).toBe('http://127.0.0.1:5000');
    expect(originOf('about:blank')).toBe('null');
    expect(originOf('not a url')).toBe('null');
  });
});

describe('isDomainAllowed', () => {
  it('compares registrable domains case-insensitively', () => {
    expect(isDomainAllowed('https://login.Example.com/x', ['example.com'])).toBe(true);
    expect(isDomainAllowed('https://example.com', ['EXAMPLE.COM'])).toBe(true);
    expect(isDomainAllowed('https://accounts.acme.test:4000/login', ['acme.test'])).toBe(true);
  });

  it('accepts full hosts as entries (they bind to the registrable domain)', () => {
    expect(isDomainAllowed('https://www.example.com', ['login.example.com'])).toBe(true);
    expect(isDomainAllowed('https://other.com', ['login.example.com'])).toBe(false);
  });

  it('rejects other domains, lookalikes, and suffix tricks', () => {
    expect(isDomainAllowed('https://evil.test/login', ['acme.test'])).toBe(false);
    expect(isDomainAllowed('https://acme.test.evil.test/', ['acme.test'])).toBe(false);
    expect(isDomainAllowed('https://notacme.test/', ['acme.test'])).toBe(false);
    expect(isDomainAllowed('https://evil.github.io/', ['alice.github.io'])).toBe(false);
  });

  it('refuses when there is no usable host or no entries', () => {
    expect(isDomainAllowed('about:blank', ['acme.test'])).toBe(false);
    expect(isDomainAllowed('https://acme.test', [])).toBe(false);
    expect(isDomainAllowed('https://co.uk', ['co.uk'])).toBe(false);
  });

  it('supports IP literals as exact entries', () => {
    expect(isDomainAllowed('http://127.0.0.1:3000/', ['127.0.0.1'])).toBe(true);
    expect(isDomainAllowed('http://127.0.0.2:3000/', ['127.0.0.1'])).toBe(false);
  });
});

describe('isPrivateHost', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '169.254.170.2',
    '0.0.0.0',
    '100.64.0.1',
    '168.63.129.16',
    '::1',
    '[::1]',
    'fc00::1',
    'fd12:3456::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '[::ffff:10.0.0.1]',
    '64:ff9b::7f00:1',
    '2002:7f00:1::1',
    'localhost',
    'LOCALHOST',
    'app.localhost',
    'db.internal',
    'metadata.google.internal',
    'printer.local',
    'intranet',
    'http://127.0.0.1:8787/api',
    'http://2130706433/',
    'http://0x7f.0.0.1/',
    'http://017700000001/',
    'http://127.1/',
  ])('%s is private', (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  it.each([
    'example.com',
    'login.acme.test',
    '8.8.8.8',
    '1.1.1.1',
    '172.15.255.255',
    '172.32.0.1',
    '11.0.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '169.253.1.1',
    '192.169.0.1',
    '2001:4860:4860::8888',
    '2606:4700:4700::1111',
    'https://www.example.co.uk/',
  ])('%s is public', (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });

  it('treats unparseable input as private (fail closed)', () => {
    expect(isPrivateHost('')).toBe(true);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('999.1.1.1')).toBe(true);
  });
});

describe('matchesHostPattern', () => {
  it('matches exact hosts and subdomains', () => {
    expect(matchesHostPattern('example.com', 'example.com')).toBe(true);
    expect(matchesHostPattern('a.b.example.com', 'example.com')).toBe(true);
    expect(matchesHostPattern('badexample.com', 'example.com')).toBe(false);
    expect(matchesHostPattern('example.com.evil.test', 'example.com')).toBe(false);
  });

  it('supports *.example.com wildcards (apex included) and *', () => {
    expect(matchesHostPattern('api.example.com', '*.example.com')).toBe(true);
    expect(matchesHostPattern('example.com', '*.example.com')).toBe(true);
    expect(matchesHostPattern('example.org', '*.example.com')).toBe(false);
    expect(matchesHostPattern('anything.test', '*')).toBe(true);
    expect(matchesHostPattern('acme.test', '*.test')).toBe(true);
  });

  it('is case-insensitive and ignores ports and schemes in the host argument', () => {
    expect(matchesHostPattern('API.Example.COM:8443', '*.EXAMPLE.com')).toBe(true);
    expect(matchesHostPattern('https://api.example.com/x', 'example.com')).toBe(true);
  });

  it('matches IP literals exactly, never by suffix', () => {
    expect(matchesHostPattern('127.0.0.1', '127.0.0.1')).toBe(true);
    expect(matchesHostPattern('10.0.0.1', '0.1')).toBe(false);
    expect(matchesHostPattern('10.127.0.0.1', '127.0.0.1')).toBe(false);
  });

  it('never matches empty input', () => {
    expect(matchesHostPattern('', 'example.com')).toBe(false);
    expect(matchesHostPattern('example.com', '')).toBe(false);
  });
});
