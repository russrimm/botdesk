/**
 * Network policy enforcement shared by the browser computer (request interception) and the hub's
 * `web_fetch` SSRF guard.
 *
 * `check(url)` answers "may this URL be fetched?" for a policy of mode `allow-all`, `allow-except`
 * (blocklist) or `allowlist-only`. With `blockPrivateRanges` it also refuses private, loopback, link-local
 * and metadata destinations, including hostnames that RESOLVE to such addresses (DNS-rebinding guard).
 *
 * Callers that follow redirects themselves must call `check` for every hop.
 */
import dns from 'node:dns';
import { isIP } from 'node:net';
import type { BrowserContext } from 'playwright';
import { BotdeskError, DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import type { NetworkPolicy } from '@botdesk/shared';
import { hostnameOf, isPrivateHost, matchesHostPattern } from './domain-binding';
import { isPrivateAddress } from './ip-ranges';
import { installNetworkGuard } from './network-guard';

export type NetworkBlockCode =
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'host_blocked'
  | 'host_not_allowed'
  | 'private_address'
  | 'dns_failed';

export interface NetworkCheckResult {
  allowed: boolean;
  /** Human-readable explanation when `allowed` is false. Safe to show to the user and the model. */
  reason?: string;
  code?: NetworkBlockCode;
}

export type NetworkPolicyWithExceptions = NetworkPolicy & {
  /** Hosts (exact, subdomain, or `*.example.com`) exempt from the private-range check. Intended for tests and local fixtures. */
  allowPrivateHosts?: string[];
};

export interface NetworkPolicyEnforcerOptions {
  /** Hosts (exact, subdomain, or `*.example.com`) exempt from the private-range check, e.g. `127.0.0.1` or `*.test` in tests. */
  allowPrivateHosts?: string[];
  /** Resolver override (tests). Defaults to `dns.promises.lookup(host, { all: true })`. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** How long resolved addresses are cached. Default 30 s. */
  dnsCacheMs?: number;
  /** Give up resolving after this long (the request is then blocked). Default 5 s. */
  dnsTimeoutMs?: number;
  now?: () => number;
}

/** Schemes that never touch the network. */
const LOCAL_SCHEMES = new Set(['about:', 'data:', 'blob:', 'chrome-error:']);
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const MAX_DNS_CACHE_ENTRIES = 500;
const NEGATIVE_CACHE_MS = 5_000;

async function defaultResolve(hostname: string): Promise<string[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dns timeout')), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export class NetworkPolicyEnforcer {
  readonly policy: NetworkPolicy;
  readonly allowPrivateHosts: readonly string[];
  private readonly resolver: (hostname: string) => Promise<string[]>;
  private readonly cacheMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { addresses?: string[]; expires: number }>();
  private readonly inflight = new Map<string, Promise<string[]>>();

  constructor(
    policy: NetworkPolicyWithExceptions = DEFAULT_NETWORK_POLICY,
    options: NetworkPolicyEnforcerOptions = {},
  ) {
    this.policy = { mode: policy.mode, hosts: [...policy.hosts], blockPrivateRanges: policy.blockPrivateRanges };
    this.allowPrivateHosts = [...(policy.allowPrivateHosts ?? []), ...(options.allowPrivateHosts ?? [])];
    this.resolver = options.resolve ?? defaultResolve;
    this.cacheMs = options.dnsCacheMs ?? 30_000;
    this.timeoutMs = options.dnsTimeoutMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  /** A new enforcer for a different policy that keeps this one's options (and DNS cache). */
  withPolicy(policy: NetworkPolicy): NetworkPolicyEnforcer {
    const next = new NetworkPolicyEnforcer(policy, {
      allowPrivateHosts: [...this.allowPrivateHosts],
      resolve: (host) => this.resolveCached(host),
      dnsCacheMs: this.cacheMs,
      dnsTimeoutMs: this.timeoutMs,
      now: this.now,
    });
    return next;
  }

  async check(url: string): Promise<NetworkCheckResult> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return blocked('invalid_url', 'Blocked by network policy: the URL is not valid.');
    }

    if (LOCAL_SCHEMES.has(parsed.protocol)) return { allowed: true };
    if (!NETWORK_SCHEMES.has(parsed.protocol)) {
      return blocked(
        'scheme_not_allowed',
        `Blocked by network policy: ${parsed.protocol.replace(':', '')}: URLs are not allowed.`,
      );
    }

    const host = hostnameOf(parsed.hostname);
    if (!host) return blocked('invalid_url', 'Blocked by network policy: the URL has no host.');

    if (this.policy.mode === 'allow-except' && this.policy.hosts.some((p) => matchesHostPattern(host, p))) {
      return blocked('host_blocked', `Blocked by network policy: ${host} is on the blocklist.`);
    }
    if (this.policy.mode === 'allowlist-only' && !this.policy.hosts.some((p) => matchesHostPattern(host, p))) {
      return blocked('host_not_allowed', `Blocked by network policy: ${host} is not in the allowlist.`);
    }

    if (this.policy.blockPrivateRanges && !this.allowPrivateHosts.some((p) => matchesHostPattern(host, p))) {
      return this.checkPrivate(host);
    }
    return { allowed: true };
  }

  /** Throws `BotdeskError('policy_denied')` when `check` refuses the URL. */
  async assertAllowed(url: string): Promise<void> {
    const verdict = await this.check(url);
    if (!verdict.allowed) {
      throw new BotdeskError('policy_denied', verdict.reason ?? 'Blocked by network policy.', 403, {
        code: verdict.code,
      });
    }
  }

  /**
   * Enforces this policy on a Playwright browser context: `context.route('**\/*')` aborts blocked requests with
   * `blockedbyclient`, WebSockets to blocked hosts are closed, and every redirect hop is checked.
   */
  install(context: BrowserContext): Promise<void> {
    return installNetworkGuard(context, { enforcer: () => this });
  }

  private async checkPrivate(host: string): Promise<NetworkCheckResult> {
    if (isIP(host)) {
      return isPrivateAddress(host)
        ? blocked('private_address', `Blocked by network policy: ${host} is a private network address.`)
        : { allowed: true };
    }
    if (isPrivateHost(host)) {
      return blocked('private_address', `Blocked by network policy: ${host} is a private or local network name.`);
    }
    let addresses: string[];
    try {
      addresses = await this.resolveCached(host);
    } catch {
      return blocked('dns_failed', `Blocked by network policy: ${host} could not be resolved.`);
    }
    if (addresses.length === 0) {
      return blocked('dns_failed', `Blocked by network policy: ${host} did not resolve to any address.`);
    }
    const privateAddress = addresses.find((a) => isPrivateAddress(a));
    if (privateAddress) {
      return blocked(
        'private_address',
        `Blocked by network policy: ${host} resolves to a private network address (${privateAddress}).`,
      );
    }
    return { allowed: true };
  }

  private resolveCached(host: string): Promise<string[]> {
    const hit = this.cache.get(host);
    if (hit && hit.expires > this.now()) {
      return hit.addresses ? Promise.resolve(hit.addresses) : Promise.reject(new Error('dns lookup failed'));
    }
    const pending = this.inflight.get(host);
    if (pending) return pending;
    const lookup = withTimeout(this.resolver(host), this.timeoutMs)
      .then(
        (addresses) => {
          this.remember(host, { addresses, expires: this.now() + this.cacheMs });
          return addresses;
        },
        (error: unknown) => {
          // Failures are cached briefly so a dead name is not re-resolved for every sub-request.
          this.remember(host, { expires: this.now() + Math.min(this.cacheMs, NEGATIVE_CACHE_MS) });
          throw error;
        },
      )
      .finally(() => {
        this.inflight.delete(host);
      });
    this.inflight.set(host, lookup);
    return lookup;
  }

  private remember(host: string, entry: { addresses?: string[]; expires: number }): void {
    if (this.cache.size >= MAX_DNS_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(host, entry);
  }
}

function blocked(code: NetworkBlockCode, reason: string): NetworkCheckResult {
  return { allowed: false, reason, code };
}
