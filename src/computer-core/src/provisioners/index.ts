/** Provisioners: how a computer-server is started and reached (dedicated WSL2 distro, ACA Sandbox, ACA dynamic session). */
export type { ComputerProvisioner, ProvisionResult, ProvisionerStatus, ResetOptions } from './types';

// -- WSL2 (local-linux-desktop) --
export { WslProvisioner, defaultStateDir } from './wsl/wsl-provisioner';
export type { WslProvisionerOptions } from './wsl/wsl-provisioner';
export { NodeWslRunner } from './wsl/runner';
export type { WslChild, WslRunOptions, WslRunResult, WslRunner, WslSpawnOptions } from './wsl/runner';
export { DEFAULT_DISTRO_NAME, WslDistro, assertManagedDistroName, parseDistroList } from './wsl/distro';
export { wslConf } from './wsl/setup';
export { createWslComputer } from './wsl/create-wsl-computer';
export type { WslComputerOptions } from './wsl/create-wsl-computer';

// -- ACA Sandbox (aca-sandbox) --
export { AcaSandboxProvisioner, INGRESS_SCOPE, cachedToken } from './aca-sandbox/aca-sandbox-provisioner';
export type { AcaSandboxProvisionerOptions } from './aca-sandbox/aca-sandbox-provisioner';
export { buildCreateRequest, identitySettingsFor, isIdentityIsolated, computerLabels } from './aca-sandbox/request';
export type { SandboxRequestSettings } from './aca-sandbox/request';
export { buildEgressPolicy } from './aca-sandbox/egress';
export { createSdkSandboxApi } from './aca-sandbox/sandbox-api';
export type { AzureCredential, SandboxApi, SandboxExecResult, SdkSandboxApiOptions } from './aca-sandbox/sandbox-api';
export { createAcaSandboxComputer } from './aca-sandbox/create-aca-sandbox-computer';
export type { AcaSandboxComputerOptions } from './aca-sandbox/create-aca-sandbox-computer';

// -- ACA dynamic session (aca-session) --
export { AcaSessionProvisioner } from './aca-session/aca-session-provisioner';
export type { AcaSessionProvisionerOptions, SessionView } from './aca-session/aca-session-provisioner';
export { SESSION_API_VERSION, SESSION_SCOPE, deriveSessionIdentifier, isValidSessionIdentifier } from './aca-session/session-api';
export { persistAroundSession } from './aca-session/persist';
export type { SessionPersistence, SessionPersistenceOptions, StateBlobStore } from './aca-session/persist';
export { createAcaSessionComputer } from './aca-session/create-aca-session-computer';
export type { AcaSessionComputerOptions } from './aca-session/create-aca-session-computer';
