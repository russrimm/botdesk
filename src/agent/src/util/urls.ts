import type { NetworkPolicy } from '@botdesk/shared';

/** Hostnames that must never be reachable from a bot, even when private ranges are otherwise allowed. */
const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata',
  'fd00:ec2::254',
  'instance-data',
]);

const PRIVATE_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.lan',
  '.home',
  '.corp',
  '.home.arpa',
];

function ipv4Octets(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1, 5).map((p) => Number.parseInt(p, 10));
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

function isPrivateIpv4(o: number[]): boolean {
  const [a = 0, b = 0, c = 0] = o;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Parse the 16-bit groups of an IPv6 literal (without brackets). Returns null when malformed. */
function ipv6Groups(host: string): number[] | null {
  let h = host;
  const zone = h.indexOf('%');
  if (zone >= 0) h = h.slice(0, zone);
  const v4tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (v4tail?.[1]) {
    const o = ipv4Octets(v4tail[1]);
    if (!o) return null;
    h = `${h.slice(0, h.length - v4tail[1].length)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const all = halves.length === 1 ? head : [...head, ...Array<string>(missing).fill('0'), ...tail];
  const groups = all.map((g) => Number.parseInt(g || '0', 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

function isPrivateIpv6(host: string): boolean {
  const g = ipv6Groups(host);
  if (!g) return true; // unparseable literal: refuse
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  if (g.every((x) => x === 0)) return true; // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1)
    return true; // ::1
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (includes fd00:ec2::254)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible forms
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return isPrivateIpv4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  return false;
}

function normalizeHost(hostname: string): string {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** True for loopback, RFC1918, link-local, CGNAT, multicast, unique-local, internal-only names and single-label hosts. */
export function isPrivateHostname(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (!h) return true;
  if (h.includes(':')) return isPrivateIpv6(h);
  const v4 = ipv4Octets(h);
  if (v4) return isPrivateIpv4(v4);
  if (h === 'localhost') return true;
  if (!h.includes('.')) return true;
  return PRIVATE_SUFFIXES.some((s) => h.endsWith(s));
}

export function isMetadataHostname(hostname: string): boolean {
  return METADATA_HOSTS.has(normalizeHost(hostname));
}

/** `example.com` and `*.example.com` both match `example.com` and every subdomain of it. */
export function hostMatches(host: string, pattern: string): boolean {
  const h = normalizeHost(host);
  let p = pattern.trim().toLowerCase();
  const asUrl = /^[a-z][a-z0-9+.-]*:\/\//.exec(p);
  if (asUrl) {
    try {
      p = new URL(p).hostname;
    } catch {
      return false;
    }
  }
  p = p.replace(/^\*\./, '').replace(/^\./, '');
  p = normalizeHost(p);
  return !!p && (h === p || h.endsWith(`.${p}`));
}

export function parseUrl(raw: string, base?: string): URL | null {
  try {
    return base ? new URL(raw, base) : new URL(raw);
  } catch {
    return null;
  }
}

/** Accept `example.com/path` as well as full URLs; anything else is returned unchanged. */
export function normalizeUrlInput(raw: string): string {
  const t = raw.trim();
  if (!t) return t;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(t)) return t;
  return `https://${t.replace(/^\/\//, '')}`;
}

export function originOf(raw: string, base?: string): string | null {
  const u = parseUrl(raw, base);
  return u && (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : null;
}

export type NavCheck =
  | { ok: true; url: URL }
  | { ok: false; code: 'invalid' | 'scheme' | 'metadata' | 'private' | 'policy'; reason: string };

/**
 * Navigation guard used by Auto Review (hard deny) and by the tools before they touch the network.
 * Private ranges are refused unless the user's network policy explicitly turned that protection off;
 * cloud metadata endpoints are refused regardless.
 */
export function checkNavigationUrl(raw: string, policy?: NetworkPolicy): NavCheck {
  const input = raw.trim();
  if (!input) return { ok: false, code: 'invalid', reason: 'The URL is empty.' };
  if (input.toLowerCase() === 'about:blank') return { ok: true, url: new URL('about:blank') };
  const url = parseUrl(normalizeUrlInput(input));
  if (!url) return { ok: false, code: 'invalid', reason: 'The URL is not valid.' };
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      ok: false,
      code: 'scheme',
      reason: `Only http and https pages can be opened (not ${url.protocol.replace(':', '')}:).`,
    };
  }
  const host = normalizeHost(url.hostname);
  if (isMetadataHostname(host)) {
    return { ok: false, code: 'metadata', reason: 'Cloud metadata endpoints are never reachable.' };
  }
  if (policy?.blockPrivateRanges !== false && isPrivateHostname(host)) {
    return {
      ok: false,
      code: 'private',
      reason: `${host} is a private or local network address, which bots may not open.`,
    };
  }
  if (policy?.mode === 'allowlist-only' && !policy.hosts.some((p) => hostMatches(host, p))) {
    return {
      ok: false,
      code: 'policy',
      reason: `${host} is not on the allowed sites list for this computer.`,
    };
  }
  if (policy?.mode === 'allow-except' && policy.hosts.some((p) => hostMatches(host, p))) {
    return {
      ok: false,
      code: 'policy',
      reason: `${host} is blocked by this computer's network policy.`,
    };
  }
  return { ok: true, url };
}

/** Hostnames mentioned in free text (used to learn which sites the user named themselves). */
export function hostsInText(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bhttps?:\/\/([^\s/:?#"'<>)]+)/gi)) {
    if (m[1]) out.add(normalizeHost(m[1]));
  }
  for (const m of text.matchAll(/\b((?:[a-z0-9-]+\.)+[a-z]{2,})\b/gi)) {
    if (m[1]) out.add(normalizeHost(m[1]));
  }
  return [...out];
}
