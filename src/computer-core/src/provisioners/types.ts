/**
 * Provisioners: how a computer-server gets started and reached. One interface, three hosting strategies
 * (`wsl`, `aca-sandbox`, `aca-session`); `createXxxComputer` factories wrap a provisioner in a `RemoteComputer`.
 */
import type { BackendKind, ComputerState, NetworkPolicy } from '@botdesk/shared';
import type { Transport } from '../remote/transport';

export interface ProvisionResult {
  /** Reaches the computer-server (adds the host's authentication). */
  transport: Transport;
  /** Backend resource handles for the Hub's `ComputerRecord.resource` (sandbox id, session id, WSL distro). Never secrets. */
  resource: Record<string, string>;
}

export interface ProvisionerStatus {
  /** What the hosting layer says (the server's own state is read through `RemoteComputer.status()`). */
  state: ComputerState;
  detail?: string;
  resource?: Record<string, string>;
}

export interface ResetOptions {
  /** Resets throw away the computer's disk. They run only with an explicit `confirm: true`. */
  confirm: boolean;
}

export interface ComputerProvisioner {
  readonly kind: Extract<BackendKind, 'local-linux-desktop' | 'aca-sandbox' | 'aca-session'>;
  /** Creates what is missing, starts the server, waits until it is healthy. Idempotent. */
  start(): Promise<ProvisionResult>;
  /** `suspend: true` keeps state where the host supports it (sandboxes); otherwise the computer is released. */
  stop(opts?: { suspend?: boolean }): Promise<void>;
  suspend?(): Promise<void>;
  resume?(): Promise<ProvisionResult>;
  /** Recreates the computer from its base image. Requires `confirm: true`. */
  reset?(opts: ResetOptions): Promise<ProvisionResult>;
  status?(): Promise<ProvisionerStatus>;
  /** Applies the network policy at the host's network layer (sandbox egress rules), next to the browser engine's own policy. */
  setNetworkPolicy?(policy: NetworkPolicy): Promise<void>;
}
