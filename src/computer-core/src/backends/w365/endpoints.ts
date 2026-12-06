/**
 * Where bearer tokens are sent. `sessionApiBase` comes from configuration; `computerUrl` comes from the Checkout response,
 * so it is checked before any token is sent to it: https (loopback may use http for tests) and either the registrable
 * domain of the session API or an explicitly allowed host pattern.
 */
import { BotdeskError } from '@botdesk/shared';
import { matchesHostPattern, registrableDomain } from '../../domain-binding';
import { W365Error } from './errors';
import type { CheckoutResult } from './types';
import { isLoopbackHost } from './util';

export function assertSessionApiBase(base: string): string {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new BotdeskError('bad_request', 'The Windows 365 for Agents session API base is not a valid URL.', 400);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new BotdeskError('bad_request', 'The Windows 365 for Agents session API base must use https.', 400);
  }
  return base.replace(/\/+$/, '');
}

export interface ResolvedComputer {
  computerUrl: string;
  computerId: string;
  screenshareUrl: string | undefined;
  /** `{computerUrl}/mcp?api-version=...` */
  mcpUrl: string;
}

function trusted(url: URL, sessionApiBase: string, allowedHosts: readonly string[]): boolean {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) return false;
  if (isLoopbackHost(url.hostname)) return true;
  if (allowedHosts.some((pattern) => matchesHostPattern(url.hostname, pattern))) return true;
  const own = registrableDomain(new URL(sessionApiBase).hostname);
  return own !== null && registrableDomain(url.hostname) === own;
}

/** `computerId` is embedded in `computerUrl` as `/computers/{computerId}` (docs). */
function computerIdOf(url: URL): string | undefined {
  return /\/computers\/([^/?#]+)/.exec(url.pathname)?.[1];
}

export function resolveComputer(
  checkout: CheckoutResult,
  options: {
    sessionApiBase: string;
    mcpApiVersion: string;
    overrides?: { computerUrl?: string; computerId?: string; screenshareUrl?: string };
    allowedHosts?: readonly string[];
  },
): ResolvedComputer {
  const raw = options.overrides?.computerUrl ?? checkout.computerUrl;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new W365Error('The checkout returned a computer URL that is not valid.', { kind: 'rejected', executed: 'maybe' });
  }
  if (!options.overrides?.computerUrl && !trusted(url, options.sessionApiBase, options.allowedHosts ?? [])) {
    throw new W365Error(
      `The checkout returned a computer URL on an unexpected host (${url.hostname}). Add it to allowedComputerHosts if it is a Windows 365 host.`,
      { kind: 'rejected', executed: 'maybe' },
    );
  }
  const computerId = options.overrides?.computerId ?? computerIdOf(url);
  if (!computerId) {
    throw new W365Error('The computer URL does not contain a computer id (/computers/{computerId}).', { kind: 'rejected', executed: 'maybe' });
  }
  const computerUrl = url.href.replace(/\/+$/, '');
  const mcp = new URL(computerUrl);
  mcp.pathname = `${mcp.pathname.replace(/\/+$/, '')}/mcp`;
  mcp.searchParams.set('api-version', options.mcpApiVersion);
  return {
    computerUrl,
    computerId,
    screenshareUrl: options.overrides?.screenshareUrl ?? checkout.screenshareUrl,
    mcpUrl: mcp.href,
  };
}
