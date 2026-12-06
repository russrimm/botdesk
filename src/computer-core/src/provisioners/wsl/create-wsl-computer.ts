import { RemoteComputer } from '../../remote/remote-computer';
import type { RemoteComputerOptions } from '../../remote/remote-computer';
import { WslProvisioner } from './wsl-provisioner';
import type { WslProvisionerOptions } from './wsl-provisioner';

export interface WslComputerOptions extends WslProvisionerOptions {
  /** The computer's id (stable per user). */
  id: string;
  /** Passed to the `RemoteComputer`. */
  remote?: Pick<RemoteComputerOptions, 'pollIntervalMs' | 'sse' | 'capabilities' | 'requestTimeoutMs'>;
}

/**
 * The `local-linux-desktop` backend: a `RemoteComputer` over a computer-server running in the dedicated WSL2 distro
 * `botdesk-computer`. `start()` starts the supervisor (the distro must be set up first: `scripts/wsl-setup.ps1`, or
 * `autoSetup: true`); `stop()` stops it.
 */
export function createWslComputer(options: WslComputerOptions): RemoteComputer {
  const { id, remote, ...provisionerOptions } = options;
  const provisioner = new WslProvisioner(provisionerOptions);
  return new RemoteComputer({ id, backend: 'local-linux-desktop', provisioner, ...(remote ?? {}) });
}
