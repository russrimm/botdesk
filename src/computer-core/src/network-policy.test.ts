import { describe, expect, it, vi } from 'vitest';
import { BotdeskError, DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import type { NetworkPolicy } from '@botdesk/shared';
import { NetworkPolicyEnforcer } from './network-policy';

function resolverFor(table: Record<string, string[]>) {
  return vi.fn(async (host: string) => {
    const hit = table[host];
    if (!hit) throw new Error(`ENOTFOUND ${host}`);
    return hit;
  });
}

const allowAll: NetworkPolicy = { mode: 'allow-all', hosts: [], blockPrivateRanges: false };

describe('NetworkPolicyEnforcer: private ranges', () => {
  const resolve = resolverFor({
    'public.example.com': ['93.184.216.34'],
    'dual.example.com': ['93.184.216.34', '10.1.2.3'],
    'rebind.example.com': ['127.0.0.1'],
    'v6.example.com': ['2606:2800:220:1:248:1893:25c8:1946'],
    'v6local.example.com': ['::1'],
    'mapped.example.com': ['::ffff:169.254.169.254'],
  });

  it('allows public hosts', async () => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve });
    expect(await enforcer.check('https://public.example.com/path')).toEqual({ allowed: true });
    expect((await enforcer.check('https://v6.example.com/')).allowed).toBe(true);
    expect((await enforcer.check('wss://public.example.com/socket')).allowed).toBe(true);
  });

  it.each([
    'http://127.0.0.1:8787/api/bots',
    'http://localhost:3000/',
    'http://[::1]:3000/',
    'http://10.0.0.4/',
    'http://192.168.1.1/admin',
    'http://172.16.5.5/',
    'http://169.254.169.254/latest/meta-data/',
    'http://168.63.129.16/machine?comp=goalstate',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'ws://127.0.0.1:8787/ws',
  ])('blocks %s', async (url) => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve });
    const verdict = await enforcer.check(url);
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe('private_address');
    expect(verdict.reason).toMatch(/private/i);
  });

  it('blocks hostnames that resolve to a private address (DNS rebinding guard), if ANY address is private', async () => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve });
    for (const host of ['rebind', 'dual', 'v6local', 'mapped']) {
      const verdict = await enforcer.check(`https://${host}.example.com/`);
      expect(verdict.allowed, host).toBe(false);
      expect(verdict.code).toBe('private_address');
    }
    expect((await enforcer.check('https://dual.example.com/')).reason).toContain('10.1.2.3');
  });

  it('fails closed when a name cannot be resolved', async () => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve });
    const verdict = await enforcer.check('https://nxdomain.example.com/');
    expect(verdict).toMatchObject({ allowed: false, code: 'dns_failed' });
  });

  it('fails closed on resolver timeouts', async () => {
    const slow = vi.fn(() => new Promise<string[]>(() => undefined));
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve: slow, dnsTimeoutMs: 20 });
    expect(await enforcer.check('https://slow.example.com/')).toMatchObject({ allowed: false, code: 'dns_failed' });
  });

  it('caches resolutions briefly and shares in-flight lookups', async () => {
    let now = 1_000;
    const counting = resolverFor({ 'public.example.com': ['93.184.216.34'] });
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, {
      resolve: counting,
      dnsCacheMs: 10_000,
      now: () => now,
    });
    await Promise.all([
      enforcer.check('https://public.example.com/a'),
      enforcer.check('https://public.example.com/b'),
      enforcer.check('https://public.example.com/c'),
    ]);
    expect(counting).toHaveBeenCalledTimes(1);
    now += 5_000;
    await enforcer.check('https://public.example.com/d');
    expect(counting).toHaveBeenCalledTimes(1);
    now += 6_000;
    await enforcer.check('https://public.example.com/e');
    expect(counting).toHaveBeenCalledTimes(2);
  });

  it('allowPrivateHosts exempts specific hosts from the private-range check only', async () => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, {
      resolve,
      allowPrivateHosts: ['127.0.0.1', '*.test'],
    });
    expect((await enforcer.check('http://127.0.0.1:4000/')).allowed).toBe(true);
    expect((await enforcer.check('http://login.acme.test:4000/')).allowed).toBe(true);
    // not exempt
    expect((await enforcer.check('http://127.0.0.2:4000/')).allowed).toBe(false);
    expect((await enforcer.check('http://localhost:4000/')).allowed).toBe(false);
    expect((await enforcer.check('http://rebind.example.com/')).allowed).toBe(false);
    // exempt hosts skip DNS entirely
    expect(resolve).not.toHaveBeenCalledWith('login.acme.test');
  });

  it('accepts allowPrivateHosts on the policy object too', async () => {
    const enforcer = new NetworkPolicyEnforcer({ ...DEFAULT_NETWORK_POLICY, allowPrivateHosts: ['*.test'] }, { resolve });
    expect((await enforcer.check('http://acme.test/')).allowed).toBe(true);
  });

  it('does nothing about private ranges when blockPrivateRanges is false', async () => {
    const enforcer = new NetworkPolicyEnforcer(allowAll, { resolve });
    expect((await enforcer.check('http://127.0.0.1:8787/')).allowed).toBe(true);
    expect((await enforcer.check('http://rebind.example.com/')).allowed).toBe(true);
  });
});

describe('NetworkPolicyEnforcer: modes', () => {
  const resolve = resolverFor({
    'acme.test': ['93.184.216.34'],
    'login.acme.test': ['93.184.216.34'],
    'evil.test': ['93.184.216.35'],
    'cdn.evil.test': ['93.184.216.36'],
  });

  it('allow-all permits every public host', async () => {
    const enforcer = new NetworkPolicyEnforcer({ mode: 'allow-all', hosts: ['evil.test'], blockPrivateRanges: true }, { resolve });
    expect((await enforcer.check('https://evil.test/')).allowed).toBe(true);
  });

  it('allow-except blocks listed hosts and their subdomains', async () => {
    const enforcer = new NetworkPolicyEnforcer(
      { mode: 'allow-except', hosts: ['evil.test'], blockPrivateRanges: true },
      { resolve },
    );
    expect((await enforcer.check('https://acme.test/')).allowed).toBe(true);
    const verdict = await enforcer.check('https://cdn.evil.test/x.js');
    expect(verdict).toMatchObject({ allowed: false, code: 'host_blocked' });
    expect(verdict.reason).toMatch(/blocklist/);
  });

  it('allowlist-only permits only listed hosts and their subdomains', async () => {
    const enforcer = new NetworkPolicyEnforcer(
      { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true },
      { resolve },
    );
    expect((await enforcer.check('https://acme.test/')).allowed).toBe(true);
    expect((await enforcer.check('https://login.acme.test/')).allowed).toBe(true);
    const verdict = await enforcer.check('https://evil.test/');
    expect(verdict).toMatchObject({ allowed: false, code: 'host_not_allowed' });
    expect(verdict.reason).toMatch(/allowlist/);
  });

  it('wildcard entries work in both lists', async () => {
    const enforcer = new NetworkPolicyEnforcer(
      { mode: 'allowlist-only', hosts: ['*.acme.test'], blockPrivateRanges: true },
      { resolve },
    );
    expect((await enforcer.check('https://login.acme.test/')).allowed).toBe(true);
    expect((await enforcer.check('https://evil.test/')).allowed).toBe(false);
  });

  it('allowlist-only still blocks private hosts that are on the list', async () => {
    const enforcer = new NetworkPolicyEnforcer(
      { mode: 'allowlist-only', hosts: ['127.0.0.1'], blockPrivateRanges: true },
      { resolve },
    );
    expect(await enforcer.check('http://127.0.0.1/')).toMatchObject({ allowed: false, code: 'private_address' });
  });

  it('allowPrivateHosts never overrides the allowlist', async () => {
    const enforcer = new NetworkPolicyEnforcer(
      { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true },
      { resolve, allowPrivateHosts: ['*.test'] },
    );
    expect((await enforcer.check('http://acme.test/')).allowed).toBe(true);
    expect((await enforcer.check('http://evil.test/')).allowed).toBe(false);
  });
});

describe('NetworkPolicyEnforcer: schemes and malformed input', () => {
  const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve: resolverFor({}) });

  it('allows schemes that never touch the network', async () => {
    for (const url of ['about:blank', 'data:text/html,hello', 'blob:https://acme.test/1234', 'chrome-error://chromewebdata/']) {
      expect((await enforcer.check(url)).allowed, url).toBe(true);
    }
  });

  it.each([
    'file:///C:/Users/me/.ssh/id_rsa',
    'ftp://example.com/x',
    'chrome://settings',
    'view-source:https://example.com',
    'javascript:alert(1)',
  ])('blocks %s', async (url) => {
    const verdict = await enforcer.check(url);
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe('scheme_not_allowed');
  });

  it('blocks invalid URLs', async () => {
    expect(await enforcer.check('not a url')).toMatchObject({ allowed: false, code: 'invalid_url' });
    expect(await enforcer.check('')).toMatchObject({ allowed: false, code: 'invalid_url' });
  });
});

describe('NetworkPolicyEnforcer: helpers', () => {
  it('assertAllowed throws a policy_denied BotdeskError', async () => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve: resolverFor({}) });
    await expect(enforcer.assertAllowed('http://127.0.0.1/')).rejects.toMatchObject({
      name: 'BotdeskError',
      code: 'policy_denied',
      status: 403,
    });
    await expect(enforcer.assertAllowed('http://127.0.0.1/')).rejects.toBeInstanceOf(BotdeskError);
    await expect(enforcer.assertAllowed('about:blank')).resolves.toBeUndefined();
  });

  it('withPolicy swaps the policy but keeps options', async () => {
    const resolve = resolverFor({ 'acme.test': ['93.184.216.34'], 'evil.test': ['93.184.216.35'] });
    const base = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve, allowPrivateHosts: ['127.0.0.1'] });
    const strict = base.withPolicy({ mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true });
    expect((await base.check('https://evil.test/')).allowed).toBe(true);
    expect((await strict.check('https://evil.test/')).allowed).toBe(false);
    expect((await strict.check('http://127.0.0.1/')).allowed).toBe(false); // not on the allowlist
    expect(strict.allowPrivateHosts).toEqual(['127.0.0.1']);
  });

  it('does not alias the caller\'s policy arrays', async () => {
    const hosts = ['evil.test'];
    const policy: NetworkPolicy = { mode: 'allow-except', hosts, blockPrivateRanges: false };
    const enforcer = new NetworkPolicyEnforcer(policy);
    hosts.length = 0;
    expect((await enforcer.check('https://evil.test/')).allowed).toBe(false);
  });
});
