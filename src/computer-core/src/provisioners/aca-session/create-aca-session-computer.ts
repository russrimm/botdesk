import { BotdeskError } from '@botdesk/shared';
import { RemoteComputer } from '../../remote/remote-computer';
import type { RemoteComputerOptions } from '../../remote/remote-computer';
import { AcaSessionProvisioner } from './aca-session-provisioner';
import type { AcaSessionProvisionerOptions } from './aca-session-provisioner';

type Env = Record<string, string | undefined>;

export interface AcaSessionComputerOptions extends Omit<AcaSessionProvisionerOptions, 'poolEndpoint'> {
  /** The computer's id (stable per user). */
  id: string;
  /** Default: `SESSION_POOL_ENDPOINT`. */
  poolEndpoint?: string;
  env?: Env;
  remote?: Pick<RemoteComputerOptions, 'pollIntervalMs' | 'sse' | 'capabilities' | 'requestTimeoutMs'>;
}

/**
 * The `aca-session` backend: a `RemoteComputer` over a computer-server in an ephemeral ACA dynamic session. Its state is
 * reset on release; wrap `start`/`stop` with `persistAroundSession(blobStore)` to keep files and browser sign-ins.
 * (unvalidated live)
 */
export function createAcaSessionComputer(options: AcaSessionComputerOptions): RemoteComputer {
  const { id, env = process.env, remote, poolEndpoint, ...rest } = options;
  const endpoint = poolEndpoint ?? env.SESSION_POOL_ENDPOINT;
  if (!endpoint) throw new BotdeskError('bad_request', 'The session pool endpoint is required (poolEndpoint or SESSION_POOL_ENDPOINT).', 400);
  const provisioner = new AcaSessionProvisioner({ ...rest, poolEndpoint: endpoint });
  return new RemoteComputer({ id, backend: 'aca-session', provisioner, ...(remote ?? {}) });
}
