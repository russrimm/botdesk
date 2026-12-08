/**
 * Builds the `CreateSandboxRequest` for a BotDesk computer. Typed against the SDK (`@azure/containerapps-sandbox`
 * 2.0.0-beta.1 .d.ts), so a renamed field is a compile error. (unvalidated live)
 *
 * Security properties of every sandbox created here:
 *  - `identitySettings: [{ identity: <SANDBOX_IDENTITY_ID>, lifecycle: 'None' }]`. The `id-sandboxes` user-assigned
 *    identity is attached to the sandbox GROUP for AcrPull and Blob access. With any lifecycle other than `None` its
 *    tokens would be served INSIDE the sandbox to untrusted code (BotDesk security invariant 7).
 *  - The computer port is protected by Microsoft Entra ingress authentication restricted to the Hub's identity
 *    (tenant id + object id); the ingress proxy checks this outside the sandbox and strips the token.
 *  - An egress policy blocks private ranges and metadata endpoints.
 */
import type { CreateSandboxRequest, EgressPolicy, IdentitySetting } from '@azure/containerapps-sandbox';
import { BotdeskError, DEFAULT_NETWORK_POLICY, LIMITS } from '@botdesk/shared';
import type { NetworkPolicy } from '@botdesk/shared';
import { buildEgressPolicy } from './egress';

export const COMPUTER_PORT = 8080;
export const COMPUTER_PORT_NAME = 'computer';
export const LABEL_APP = 'app';
export const LABEL_USER = 'botdesk-user';
export const LABEL_COMPUTER = 'botdesk-computer';
export const LABEL_IMAGE = 'botdesk-image';

export interface SandboxRequestSettings {
  userId: string;
  computerId: string;
  /** Group disk image to boot from (created from the OCI image by the provisioner). */
  diskImageId?: string;
  /** Restore from this snapshot instead of the base image (CPU, memory, disk and the environment then come from the snapshot). */
  snapshotId?: string;
  port?: number;
  /** Entra tenant of the port authentication. Required: scripted callers need a tenant on the port. */
  tenantId: string;
  /** Object id of the Hub's identity (the only caller the port admits). */
  hubObjectId: string;
  /**
   * Resource id of the group's user-assigned identity (env `SANDBOX_IDENTITY_ID`). `false` is the explicit, risky opt-out
   * for groups without an identity.
   */
  identityId: string | false | undefined;
  /** Resource tier L: 2 vCPU / 4 GiB. */
  cpu?: string;
  memory?: string;
  disk?: string;
  /** Idle seconds before auto-suspend. Default `LIMITS.computer.idleSuspendMinutes` minutes. */
  idleSuspendSeconds?: number;
  networkPolicy?: NetworkPolicy;
  /** Group volume mounted at /workspace (a data-disk volume forces Disk suspend mode). */
  workspaceVolume?: { name: string; dataDisk?: boolean };
  /** Optional app-level token (`COMPUTER_TOKEN`): defense in depth next to the Entra port authentication. */
  computerToken?: string;
  environment?: Record<string, string>;
}

/** Label values: letters, digits, `-`, `_`, `.`, at most 63 characters. */
export function labelValue(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 63);
  return cleaned || 'unknown';
}

export function computerLabels(userId: string, computerId: string): Record<string, string> {
  return { [LABEL_APP]: 'botdesk', [LABEL_USER]: labelValue(userId), [LABEL_COMPUTER]: labelValue(computerId) };
}

/** Fails closed: a sandbox must not be created without deciding what happens to the group identity. */
export function identitySettingsFor(identityId: string | false | undefined): IdentitySetting[] | undefined {
  if (identityId === false) return undefined;
  if (!identityId) {
    throw new BotdeskError(
      'bad_request',
      'SANDBOX_IDENTITY_ID is required: sandboxes must be created with identitySettings lifecycle "None" for the group identity so its tokens are not exposed inside the sandbox. Set it to the resource id of the id-sandboxes identity (or pass identityId: false only for a group without identities).',
      400,
    );
  }
  return [{ identity: identityId, lifecycle: 'None' }];
}

export function buildCreateRequest(settings: SandboxRequestSettings): CreateSandboxRequest {
  const identitySettings = identitySettingsFor(settings.identityId);
  if (!settings.tenantId) throw new BotdeskError('bad_request', 'tenantId is required for the Entra-protected computer port.', 400);
  if (!settings.hubObjectId) throw new BotdeskError('bad_request', 'hubObjectId is required: the port admits only the Hub identity.', 400);
  const port = settings.port ?? COMPUTER_PORT;
  const idle = settings.idleSuspendSeconds ?? LIMITS.computer.idleSuspendMinutes * 60;
  const policy: EgressPolicy = buildEgressPolicy(settings.networkPolicy ?? DEFAULT_NETWORK_POLICY);
  return {
    labels: computerLabels(settings.userId, settings.computerId),
    sourcesRef: settings.snapshotId ? { snapshot: { id: settings.snapshotId } } : { diskImage: { id: settings.diskImageId ?? '' } },
    // A snapshot carries its own resources and environment (live: the service rejects either on a restore, 400 InvalidRequest).
    // The environment holds the app-level token, which the Hub derives from a stable secret, so the restored computer still accepts it.
    ...(settings.snapshotId
      ? {}
      : {
          resources: { cpu: settings.cpu ?? '2000m', memory: settings.memory ?? '4096Mi', ...(settings.disk ? { disk: settings.disk } : {}) },
          environment: {
            COMPUTER_PORT: String(port),
            COMPUTER_HOST: '0.0.0.0',
            COMPUTER_BACKEND: 'aca-sandbox',
            COMPUTER_STATE_MODE: 'suspendable',
            DISPLAY: ':99',
            ENABLE_VNC: '0',
            RUN_AS_USER: 'bot',
            ...(settings.computerToken ? { COMPUTER_TOKEN: settings.computerToken } : {}),
            ...(settings.environment ?? {}),
          },
        }),
    ports: [
      {
        name: COMPUTER_PORT_NAME,
        port,
        protocol: 'Http',
        auth: { anonymous: false, entraId: { enabled: true, tenantIds: [settings.tenantId], objectIds: [settings.hubObjectId] } },
      },
    ],
    egressPolicy: policy,
    lifecycle: {
      // Memory snapshots are not available with data-disk volumes.
      autoSuspend: { enabled: true, interval: idle, mode: settings.workspaceVolume?.dataDisk ? 'Disk' : 'Memory' },
    },
    ...(identitySettings ? { identitySettings } : {}),
    ...(settings.workspaceVolume ? { volumes: [{ volumeName: settings.workspaceVolume.name, mountpoint: '/workspace' }] } : {}),
  };
}

/** True when the sandbox keeps the group identity away from the code running inside it. */
export function isIdentityIsolated(sandbox: { identitySettings?: IdentitySetting[] }, identityId: string | false | undefined): boolean {
  if (identityId === false) return true;
  if (!identityId) return false;
  return (sandbox.identitySettings ?? []).some((s) => s.identity.toLowerCase() === identityId.toLowerCase() && s.lifecycle === 'None');
}
