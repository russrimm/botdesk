/**
 * @botdesk/computer-core/local: the in-process engine and helpers the computer-server runs inside a dedicated computer.
 *
 * The package root also re-exports the hosting-side code (provisioners, Foundry and Windows 365 backends), which pulls
 * the MCP client into any bundle that imports it. The computer-server must not do that: its runtime image installs
 * only what `scripts/build-computer-server.mjs` lists, so import from this entry point instead of the root.
 */
export { LocalChromiumComputer } from './local-chromium';
export type { LocalChromiumOptions } from './local-chromium';
export { isModifierKey, normalizeKey, normalizeKeys, parseKeyChord } from './keys';
export { WorkspaceFs } from './workspace-fs';
