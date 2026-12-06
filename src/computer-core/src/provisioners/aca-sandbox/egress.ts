/**
 * `NetworkPolicy` (the Hub's model) as an ACA Sandboxes egress policy (the SDK's `EgressPolicy`).
 *
 * The sandbox egress proxy matches the host name of HTTP(S) requests (`http.hostRules`, glob patterns) and raw TCP/UDP
 * destinations (`transportRules`, IPv4 CIDR + one port). "Block private ranges" therefore becomes deny rules for the
 * well-known private and metadata host names, for IP-literal hosts in the private ranges, and for the metadata
 * endpoints on the transport level.
 *
 * Limits worth knowing:
 *  - allow rules match https only (the proxy cannot bind a plain-http Host header to an IP),
 *  - a host name that RESOLVES to a private address is not caught by name rules (the browser engine's own policy resolves
 *    and checks, and the transport rules below add the network-level layer for the ports they cover),
 *  - found against the live service (not documented): host patterns must be a host name or a glob without a scheme, path,
 *    port, brackets or whitespace (`[::1]`, `fe80:*` and `fd*:*` were rejected; `::1` and `fe80::*` are accepted), and a
 *    policy may carry at most {@link MAX_TRANSPORT_RULES} transport rules.
 */
import type { EgressHostRule, EgressPolicy, TransportEgressRule } from '@azure/containerapps-sandbox';
import type { NetworkPolicy } from '@botdesk/shared';

/** Host names that only exist on private networks or name cloud metadata services. */
export const PRIVATE_HOST_PATTERNS: string[] = [
  'localhost',
  '*.localhost',
  '*.internal',
  '*.local',
  '*.localdomain',
  '*.lan',
  '*.home.arpa',
  'metadata',
  'metadata.google.internal',
  'metadata.azure.com',
  'instance-data',
  // IP-literal hosts in the private, loopback, link-local and CGNAT ranges (IPv4)
  '0.*',
  '10.*',
  '127.*',
  '169.254.*',
  '192.168.*',
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`),
  ...Array.from({ length: 64 }, (_, i) => `100.${64 + i}.*`),
  // IPv6 literals, in the `::` forms the service accepts (it rejects brackets and a lone `prefix:*`)
  '::1',
  'fe80::*',
  'fc*::*',
  'fd*::*',
  // Azure wire server and the other metadata addresses
  '168.63.129.16',
  '169.254.169.254',
];

/** The service rejects a policy with more transport rules than this (one IPv4 CIDR and one port per rule). */
export const MAX_TRANSPORT_RULES = 10;

/**
 * Raw TCP destinations denied when private ranges are blocked, most valuable first, within {@link MAX_TRANSPORT_RULES}:
 * the instance metadata service, the Azure wire server and its extension channel, then the RFC 1918 ranges on the two
 * ports a name that resolves to a private address would use, then CGNAT. Loopback is left out on purpose: it never leaves
 * the VM, and `127.*` is already a host rule.
 */
export const PRIVATE_TRANSPORT_TARGETS: ReadonlyArray<{ destination: string; ports: readonly number[] }> = [
  { destination: '169.254.0.0/16', ports: [80] },
  { destination: '168.63.129.16/32', ports: [80, 32526] },
  { destination: '10.0.0.0/8', ports: [80, 443] },
  { destination: '172.16.0.0/12', ports: [80, 443] },
  { destination: '192.168.0.0/16', ports: [80, 443] },
  { destination: '100.64.0.0/10', ports: [80] },
];

function hostRules(hosts: string[], action: 'Allow' | 'Deny'): EgressHostRule[] {
  const rules: EgressHostRule[] = [];
  for (const raw of hosts) {
    const host = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
    if (!host) continue;
    // A host entry covers the host and every subdomain, like `matchesHostPattern` in the browser engine.
    rules.push({ pattern: host, action });
    rules.push({ pattern: `*.${host}`, action });
  }
  return rules;
}

function privateTransportRules(): TransportEgressRule[] {
  return PRIVATE_TRANSPORT_TARGETS.flatMap(({ destination, ports }) =>
    ports.map((port): TransportEgressRule => ({ action: 'Deny', protocol: 'Tcp', destination, port })),
  );
}

export function buildEgressPolicy(policy: NetworkPolicy): EgressPolicy {
  const rules: EgressHostRule[] = [];
  // Deny rules come first: "block private ranges" must win over every allow entry.
  if (policy.blockPrivateRanges) rules.push(...PRIVATE_HOST_PATTERNS.map((pattern): EgressHostRule => ({ pattern, action: 'Deny' })));
  let defaultAction: 'Allow' | 'Deny' = 'Allow';
  if (policy.mode === 'allow-except') rules.push(...hostRules(policy.hosts, 'Deny'));
  if (policy.mode === 'allowlist-only') {
    defaultAction = 'Deny';
    rules.push(...hostRules(policy.hosts, 'Allow'));
  }
  return {
    http: {
      defaultAction,
      hostRules: rules,
      trafficInspection: 'Full',
      enforcementMode: 'Enforced',
    },
    ...(policy.blockPrivateRanges ? { transportRules: { defaultAction: 'Allow' as const, rules: privateTransportRules() } } : {}),
  };
}
