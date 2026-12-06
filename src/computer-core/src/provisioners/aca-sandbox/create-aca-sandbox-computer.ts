import { BotdeskError } from '@botdesk/shared';
import { RemoteComputer } from '../../remote/remote-computer';
import type { RemoteComputerOptions } from '../../remote/remote-computer';
import { AcaSandboxProvisioner } from './aca-sandbox-provisioner';
import type { AcaSandboxProvisionerOptions } from './aca-sandbox-provisioner';

type Env = Record<string, string | undefined>;

export interface AcaSandboxComputerOptions extends Omit<AcaSandboxProvisionerOptions, 'image' | 'tenantId' | 'identityId' | 'group'> {
  /** The computer's id (stable per user). */
  id: string;
  /** Defaults: `SANDBOX_IMAGE`, `AZURE_TENANT_ID`, `SANDBOX_IDENTITY_ID`, and the group from `SANDBOX_GROUP`, `SANDBOX_REGION`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`. */
  image?: string;
  tenantId?: string;
  /** `SANDBOX_IDENTITY_ID` by default. Required (fails closed) unless `false`. */
  identityId?: string | false;
  group?: AcaSandboxProvisionerOptions['group'];
  /** Environment to read the defaults from. Default `process.env`. */
  env?: Env;
  remote?: Pick<RemoteComputerOptions, 'pollIntervalMs' | 'sse' | 'capabilities' | 'requestTimeoutMs'>;
}

/**
 * The `aca-sandbox` backend: a `RemoteComputer` over a computer-server in an ACA Sandbox microVM (suspend/resume keeps
 * state). Settings the Hub already has in its environment are read from `env`. (unvalidated live)
 */
export function createAcaSandboxComputer(options: AcaSandboxComputerOptions): RemoteComputer {
  const { id, env = process.env, remote, image, tenantId, identityId, group, ...rest } = options;
  const resolvedImage = image ?? env.SANDBOX_IMAGE;
  const resolvedTenant = tenantId ?? env.AZURE_TENANT_ID;
  if (!resolvedImage) throw new BotdeskError('bad_request', 'The computer image is required (image or SANDBOX_IMAGE).', 400);
  if (!resolvedTenant) throw new BotdeskError('bad_request', 'The Entra tenant is required (tenantId or AZURE_TENANT_ID).', 400);
  const resolvedGroup =
    group ??
    (rest.api
      ? undefined
      : {
          region: env.SANDBOX_REGION ?? '',
          subscriptionId: env.AZURE_SUBSCRIPTION_ID ?? '',
          resourceGroup: env.AZURE_RESOURCE_GROUP ?? '',
          sandboxGroup: env.SANDBOX_GROUP ?? '',
        });
  if (resolvedGroup && Object.values(resolvedGroup).some((value) => value === '')) {
    throw new BotdeskError('bad_request', 'The sandbox group needs SANDBOX_REGION, AZURE_SUBSCRIPTION_ID, AZURE_RESOURCE_GROUP and SANDBOX_GROUP.', 400);
  }
  const provisioner = new AcaSandboxProvisioner({
    ...rest,
    image: resolvedImage,
    tenantId: resolvedTenant,
    identityId: identityId ?? env.SANDBOX_IDENTITY_ID,
    ...(resolvedGroup ? { group: resolvedGroup } : {}),
  });
  return new RemoteComputer({ id, backend: 'aca-sandbox', provisioner, ...(remote ?? {}) });
}
