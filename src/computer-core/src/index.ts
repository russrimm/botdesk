/**
 * @botdesk/computer-core public API.
 *
 * - `LocalChromiumComputer`: the in-process browser computer (Playwright persistent context).
 * - Security utilities: domain binding, host classification, network policy enforcement, secret filling rules.
 * - `extractMarkdown`: readable Markdown extraction (also usable for server-side `web_fetch`).
 * - Test doubles live under `@botdesk/computer-core/testing`.
 */
export { LocalChromiumComputer } from './local-chromium';
export type { LocalChromiumOptions } from './local-chromium';

export {
  hostnameOf,
  isDomainAllowed,
  isPrivateHost,
  matchesHostPattern,
  originOf,
  registrableDomain,
} from './domain-binding';
export { isPrivateAddress } from './ip-ranges';

export { NetworkPolicyEnforcer } from './network-policy';
export type {
  NetworkBlockCode,
  NetworkCheckResult,
  NetworkPolicyEnforcerOptions,
  NetworkPolicyWithExceptions,
} from './network-policy';
export { attachRedirectGuard, installNetworkGuard, installNetworkPolicy } from './network-guard';
export type { NetworkGuardHooks } from './network-guard';

export { DEFAULT_EXTRACT_MAX_CHARS, extractMarkdown } from './extract';
export type { ExtractMarkdownInput } from './extract';

export { isPlaywrightDebugLoggingEnabled } from './secret-fill';
export { isModifierKey, normalizeKey, normalizeKeys, parseKeyChord } from './keys';
export { WorkspaceFs } from './workspace-fs';

// -- remote: the computer protocol and its client (the server lives in @botdesk/computer-server) --
export * from './remote';

// -- provisioners: hosting strategies for the Linux desktop computer (WSL2, ACA Sandbox, ACA session) --
export * from './provisioners';

// -- Microsoft-hosted back-ends: Playwright Workspaces remote MCP (foundry-browser), Windows 365 for Agents (w365-agents) --
export * from './backends';
