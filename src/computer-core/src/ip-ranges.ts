/**
 * IP classification helpers: which addresses are private, loopback, link-local, or otherwise
 * not a legitimate public destination for a bot's browser or a server-side fetch (SSRF guard).
 */
import { isIP } from 'node:net';

type Octets = readonly [number, number, number, number];

/** Azure platform "WireServer" (DHCP/DNS/health probes). Public-looking, but it must never be reachable from a sandbox. */
const AZURE_WIRESERVER: Octets = [168, 63, 129, 16];

function parseIPv4(s: string): Octets | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1, 5).map((p) => Number.parseInt(p, 10));
  if (o.some((p) => p < 0 || p > 255)) return null;
  return [o[0]!, o[1]!, o[2]!, o[3]!];
}

/** Parse an IPv6 literal (no brackets, optional zone) into eight 16-bit groups. */
function parseIPv6(input: string): number[] | null {
  let s = input;
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (tail?.[1]) {
    const o = parseIPv4(tail[1]);
    if (!o) return null;
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    s = `${s.slice(0, s.length - tail[1].length)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 1) {
    groups = head;
  } else {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill('0'), ...rest];
  }
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? Number.parseInt(g, 16) : Number.NaN));
  return out.some((g) => Number.isNaN(g)) ? null : out;
}

function isPrivateIPv4([a, b, c, d]: Octets): boolean {
  return (
    a === 0 || // "this" network
    a === 10 || // RFC 1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT (RFC 6598)
    (a === 169 && b === 254) || // link-local, includes IMDS 169.254.169.254 / ECS 169.254.170.2
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 168) || // RFC 1918
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 || // multicast, reserved, broadcast
    (a === AZURE_WIRESERVER[0] && b === AZURE_WIRESERVER[1] && c === AZURE_WIRESERVER[2] && d === AZURE_WIRESERVER[3])
  );
}

function isPrivateIPv6(g: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const embedded = (hi: number, lo: number): boolean => isPrivateIPv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  if (g.every((x) => x === 0)) return true; // ::
  if (zeroPrefix && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1
  if (zeroPrefix && g4 === 0 && g5 === 0xffff) return embedded(g6, g7); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zeroPrefix && g4 === 0 && g5 === 0) return embedded(g6, g7); // ::a.b.c.d (IPv4-compatible)
  if (zeroPrefix && g4 === 0xffff && g5 === 0) return embedded(g6, g7); // ::ffff:0:a.b.c.d (SIIT)
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return embedded(g6, g7); // NAT64
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true; // local-use NAT64
  if (g0 === 0x2002) return embedded(g1, g2); // 6to4 embeds the IPv4 address
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (includes fd00:ec2::254, the AWS IMDS address)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  return false;
}

/**
 * True when the IP literal is private, loopback, link-local, multicast, reserved, or a known cloud
 * metadata/platform address. Accepts bracketed IPv6 and zone ids. Anything that is not a valid IP literal
 * is reported as private (fail closed).
 */
export function isPrivateAddress(ip: string): boolean {
  let s = ip.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const family = isIP(s);
  if (family === 4) {
    const o = parseIPv4(s);
    return o ? isPrivateIPv4(o) : true;
  }
  if (family === 6) {
    const g = parseIPv6(s);
    return g ? isPrivateIPv6(g) : true;
  }
  return true;
}
