/**
 * Domain binding and host classification.
 *
 * `registrableDomain` (eTLD+1 via tldts) is the unit of trust for secret filling: a secret may be
 * typed only into a page whose registrable domain is in the secret's `allowedDomains`.
 */
import { isIP } from 'node:net';
import { parse } from 'tldts';
import { isPrivateAddress } from './ip-ranges';

/** Hostnames that name cloud metadata services. */
const METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'metadata.azure.com',
  'metadata.tencentyun.com',
]);

/** Name suffixes that only exist on private networks (RFC 6761/6762/8375 plus common intranet conventions). */
const PRIVATE_SUFFIXES = [
  '.localhost',
  '.internal',
  '.local',
  '.localdomain',
  '.intranet',
  '.lan',
  '.home',
  '.corp',
  '.home.arpa',
];

function toUrl(input: string): URL | null {
  const s = input.trim();
  if (!s) return null;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return new URL(s);
    // A bare IPv6 literal such as `::1` or `fe80::1`.
    if (!s.startsWith('[') && (s.match(/:/g)?.length ?? 0) >= 2 && !s.includes('/')) return new URL(`http://[${s}]`);
    return new URL(`http://${s}`);
  } catch {
    return null;
  }
}

/**
 * Canonical hostname of a host string or URL: lowercase, punycode, no port, no brackets, no trailing dot.
 * Numeric IPv4 shorthands (`127.1`, `0x7f.0.0.1`, `2130706433`) are normalized the way browsers do.
 * Returns null when the input has no usable host (`file:`, `about:blank`, garbage).
 */
export function hostnameOf(hostOrUrl: string): string | null {
  const url = toUrl(hostOrUrl);
  if (!url) return null;
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host || null;
}

/**
 * The registrable domain (eTLD+1) of a host or URL, or null when there is none.
 * - IP literals and `localhost` return the host itself.
 * - Unknown TLDs such as `.test` use the last two labels (`login.acme.test` -> `acme.test`).
 * - Private suffixes (`github.io`, `azurewebsites.net`, ...) count as public suffixes, so two tenants of a shared
 *   hosting domain never share a registrable domain.
 * - Public suffixes themselves (`co.uk`) have no registrable domain.
 */
export function registrableDomain(hostOrUrl: string): string | null {
  const host = hostnameOf(hostOrUrl);
  if (!host) return null;
  if (isIP(host) || host === 'localhost') return host;
  const parsed = parse(host, { allowPrivateDomains: true, extractHostname: false });
  if (parsed.domain) return parsed.domain;
  // A single label ("intranet") is its own registrable domain; a multi-label public suffix is not.
  return host.includes('.') ? null : host;
}

/** The origin of a URL, or `'null'` for opaque origins (`about:blank`, `data:`, `file:`) and invalid input. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'null';
  }
}

/**
 * True when the registrable domain of `urlOrHost` equals the registrable domain of any entry.
 * Entries may be domains (`example.com`) or full hosts (`login.example.com`); comparison is case-insensitive.
 */
export function isDomainAllowed(urlOrHost: string, allowedDomains: readonly string[]): boolean {
  const domain = registrableDomain(urlOrHost);
  if (!domain) return false;
  return allowedDomains.some((entry) => registrableDomain(entry) === domain);
}

/** True for private, loopback and link-local addresses, `localhost`, `*.localhost`, `*.internal`, metadata hosts and intranet names. */
export function isPrivateHost(host: string): boolean {
  const h = hostnameOf(host);
  if (!h) return true;
  if (isIP(h)) return isPrivateAddress(h);
  if (h === 'localhost' || METADATA_HOSTS.has(h)) return true;
  if (PRIVATE_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  // Single-label names ("intranet", "printer") only resolve through the local search domain.
  return !h.includes('.');
}

/**
 * Host pattern match used by network policies: an exact host, any subdomain of it, or the wildcard form
 * `*.example.com` (which also matches `example.com` itself). `*` matches every host. IP literals match exactly.
 */
export function matchesHostPattern(host: string, pattern: string): boolean {
  const h = hostnameOf(host);
  const raw = pattern.trim().toLowerCase();
  if (!h || !raw) return false;
  if (raw === '*') return true;
  const stripped = raw.replace(/^\*\./, '').replace(/^\./, '');
  const p = hostnameOf(stripped);
  if (!p) return false;
  if (isIP(h) || isIP(p)) return h === p;
  return h === p || h.endsWith(`.${p}`);
}
