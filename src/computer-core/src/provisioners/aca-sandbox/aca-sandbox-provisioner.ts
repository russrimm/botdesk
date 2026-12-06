/**
 * `AcaSandboxProvisioner`: one ACA Sandbox microVM per user computer, running the BotDesk image (the same
 * `scripts/install-desktop.sh` desktop as the WSL distro). (unvalidated live: no sandbox group exists yet; written against
 * the SDK .d.ts and the documentation at sandboxes.azure.com/docs.)
 *
 *  - find the computer's sandbox by labels (`botdesk-user`, `botdesk-computer`) or create it from a group disk image that
 *    is imported from the OCI image in ACR (managed-identity registry auth, AcrPull on the group identity),
 *  - port 8080 with Microsoft Entra authentication restricted to the Hub identity (tenant + object id); the transport sends
 *    an Entra token for the ingress audience (`https://auth.adcproxy.io`),
 *  - `identitySettings` lifecycle `None` for the group identity: no token inside the sandbox (fails closed when unset),
 *  - an egress policy that blocks private ranges and metadata endpoints, lifecycle auto-suspend (memory mode),
 *  - `stop()` suspends (memory + disk state kept), `reset()` recreates from the base image or a snapshot,
 *  - optional group volume mounted at /workspace.
 */
import { createHash } from 'node:crypto';
import type { AddPortRequest, CreateDiskImageContent, DiskImage, Sandbox, SandboxPort } from '@azure/containerapps-sandbox';
import { BotdeskError, DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import type { NetworkPolicy } from '@botdesk/shared';
import { createFetchTransport } from '../../remote/transport';
import type { Transport } from '../../remote/transport';
import type { ComputerProvisioner, ProvisionResult, ProvisionerStatus, ResetOptions } from '../types';
import { buildEgressPolicy } from './egress';
import {
  COMPUTER_PORT,
  COMPUTER_PORT_NAME,
  LABEL_IMAGE,
  buildCreateRequest,
  computerLabels,
  identitySettingsFor,
  isIdentityIsolated,
} from './request';
import type { SandboxRequestSettings } from './request';
import { createSdkSandboxApi } from './sandbox-api';
import type { AzureCredential, SandboxApi, SdkSandboxApiOptions } from './sandbox-api';

/** Audience of the sandbox ingress (documented at sandboxes.azure.com/docs/sandboxes/sandbox/ingress-auth). */
export const INGRESS_SCOPE = 'https://auth.adcproxy.io/.default';

export interface AcaSandboxProvisionerOptions {
  userId: string;
  computerId: string;
  /** The OCI image of the computer in ACR (env `SANDBOX_IMAGE`), for example `myacr.azurecr.io/computer:abc123`. */
  image: string;
  /** Entra tenant of the port authentication (env `AZURE_TENANT_ID`). */
  tenantId: string;
  /** Object id of the Hub's identity: the only caller the port admits. */
  hubObjectId: string;
  /** Resource id of the group's user-assigned identity (env `SANDBOX_IDENTITY_ID`). `false` = explicit opt-out. */
  identityId?: string | false;
  /** The real API settings (ignored when `api` is injected). */
  group?: Omit<SdkSandboxApiOptions, 'credential'>;
  /** Injected API (tests, other clients). */
  api?: SandboxApi;
  credential?: AzureCredential;
  /** Skip the image import and boot from this group disk image id. */
  diskImageId?: string;
  port?: number;
  cpu?: string;
  memory?: string;
  disk?: string;
  idleSuspendSeconds?: number;
  networkPolicy?: NetworkPolicy;
  /** Group volume mounted at /workspace; with `storageContainerResourceId` a missing volume is created (customer-owned Blob). */
  workspaceVolume?: { name: string; dataDisk?: boolean; storageContainerResourceId?: string };
  /** App-level token for the computer-server (`COMPUTER_TOKEN` + `X-Computer-Token`), next to the Entra authentication. */
  computerToken?: string;
  /** Wait for the sandbox and the server. Default 240000 ms. */
  readyTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type SandboxState = NonNullable<Sandbox['state']>;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Caches a token until a minute before it expires. */
export function cachedToken(credential: AzureCredential, scope: string): () => Promise<string> {
  let cache: { token: string; expiresAt: number } | undefined;
  return async () => {
    if (cache && cache.expiresAt - Date.now() > 60_000) return cache.token;
    const fresh = await credential.getToken(scope);
    if (!fresh) throw new BotdeskError('unauthorized', 'The Azure credential returned no token for the sandbox ingress.', 401);
    cache = { token: fresh.token, expiresAt: fresh.expiresOnTimestamp };
    return fresh.token;
  };
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export class AcaSandboxProvisioner implements ComputerProvisioner {
  readonly kind = 'aca-sandbox' as const;
  private readonly options: AcaSandboxProvisionerOptions;
  private api: SandboxApi | undefined;
  private credential: AzureCredential | undefined;
  private sandboxId: string | undefined;
  private networkPolicy: NetworkPolicy;
  private starting: Promise<ProvisionResult> | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly doFetch: typeof fetch;

  constructor(options: AcaSandboxProvisionerOptions) {
    if (!options.api && !options.group) throw new BotdeskError('bad_request', 'Provide the sandbox group settings (group) or an api.', 400);
    this.options = options;
    this.api = options.api;
    this.credential = options.credential;
    this.networkPolicy = options.networkPolicy ?? DEFAULT_NETWORK_POLICY;
    this.sleep = options.sleep ?? defaultSleep;
    this.doFetch = options.fetch ?? fetch;
    // Fail at construction, not on the first sandbox: the identity decision is a security setting.
    identitySettingsFor(options.identityId);
  }

  private get identityId(): string | false | undefined {
    return this.options.identityId;
  }

  private async getApi(): Promise<SandboxApi> {
    if (!this.api) {
      const group = this.options.group as Omit<SdkSandboxApiOptions, 'credential'>;
      this.api = await createSdkSandboxApi({ ...group, ...(this.options.credential ? { credential: this.options.credential } : {}) });
    }
    return this.api;
  }

  private async getCredential(): Promise<AzureCredential> {
    if (!this.credential) {
      this.credential = new (await import('@azure/identity')).DefaultAzureCredential();
    }
    return this.credential;
  }

  private async pollUntil<T>(label: string, read: () => Promise<T | undefined>, timeoutMs: number, intervalMs = 2000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new BotdeskError('computer_unavailable', `Timed out waiting for ${label}.`, 503);
      await this.sleep(intervalMs);
    }
  }

  private get readyTimeout(): number {
    return this.options.readyTimeoutMs ?? 240_000;
  }

  // -------------------------------------------------------------------------------------------------------------
  // base image
  // -------------------------------------------------------------------------------------------------------------

  /** The group disk image built from the OCI image; imported once per image tag, reused afterwards. */
  async ensureDiskImage(): Promise<string> {
    if (this.options.diskImageId) return this.options.diskImageId;
    const api = await this.getApi();
    const label = shortHash(this.options.image);
    const existing = (await api.listDiskImages({ [LABEL_IMAGE]: label }))[0];
    let image: DiskImage;
    if (existing) {
      image = existing;
    } else {
      const identity = this.identityId;
      const content: CreateDiskImageContent = {
        source: {
          kind: 'registry',
          imageUrl: this.options.image,
          // The group identity pulls from ACR (AcrPull); a public image needs no authentication.
          ...(identity ? { authentication: { identity: { type: 'UserAssigned' as const, identityResourceId: identity } } } : {}),
        },
        name: `botdesk-computer-${label}`,
        labels: { [LABEL_IMAGE]: label },
      };
      image = await api.createDiskImage(content);
    }
    const ready = await this.pollUntil(
      'the computer disk image',
      async () => {
        const current = await api.getDiskImage(image.id);
        const state = current.status.state.toLowerCase();
        if (/fail|error/.test(state)) {
          throw new BotdeskError('computer_unavailable', `Importing ${this.options.image} failed: ${current.status.errorMessage ?? state}`, 503);
        }
        return /ready|succeeded|complete/.test(state) ? current : undefined;
      },
      this.readyTimeout * 3,
      5000,
    );
    return ready.id;
  }

  private async ensureWorkspaceVolume(): Promise<void> {
    const volume = this.options.workspaceVolume;
    if (!volume) return;
    const api = await this.getApi();
    if (await api.volumeExists(volume.name)) return;
    if (!volume.storageContainerResourceId) {
      throw new BotdeskError('not_found', `The group volume "${volume.name}" does not exist and no storageContainerResourceId was given to create it.`, 404);
    }
    const identity = this.identityId;
    if (!identity) throw new BotdeskError('bad_request', 'Creating a customer-owned Blob volume needs identityId (managed identity access).', 400);
    await api.createBlobByoVolume(volume.name, { storageContainerResourceId: volume.storageContainerResourceId, identityResourceId: identity, labels: { app: 'botdesk' } });
  }

  // -------------------------------------------------------------------------------------------------------------
  // sandbox
  // -------------------------------------------------------------------------------------------------------------

  private labels(): Record<string, string> {
    return computerLabels(this.options.userId, this.options.computerId);
  }

  private settings(extra: Partial<SandboxRequestSettings> = {}): SandboxRequestSettings {
    const o = this.options;
    return {
      userId: o.userId,
      computerId: o.computerId,
      tenantId: o.tenantId,
      hubObjectId: o.hubObjectId,
      identityId: o.identityId,
      networkPolicy: this.networkPolicy,
      ...(o.port !== undefined ? { port: o.port } : {}),
      ...(o.cpu ? { cpu: o.cpu } : {}),
      ...(o.memory ? { memory: o.memory } : {}),
      ...(o.disk ? { disk: o.disk } : {}),
      ...(o.idleSuspendSeconds !== undefined ? { idleSuspendSeconds: o.idleSuspendSeconds } : {}),
      ...(o.workspaceVolume ? { workspaceVolume: { name: o.workspaceVolume.name, ...(o.workspaceVolume.dataDisk ? { dataDisk: true } : {}) } } : {}),
      ...(o.computerToken ? { computerToken: o.computerToken } : {}),
      ...extra,
    };
  }

  private async createSandbox(snapshotId?: string): Promise<Sandbox> {
    const api = await this.getApi();
    await this.ensureWorkspaceVolume();
    const diskImageId = snapshotId ? undefined : await this.ensureDiskImage();
    const request = buildCreateRequest(this.settings({ ...(diskImageId ? { diskImageId } : {}), ...(snapshotId ? { snapshotId } : {}) }));
    return api.createSandbox(request);
  }

  private async waitRunning(id: string): Promise<Sandbox> {
    const api = await this.getApi();
    return this.pollUntil(
      'the sandbox to run',
      async () => {
        const sandbox = await api.getSandbox(id);
        const state: SandboxState | undefined = sandbox.state;
        if (state === 'Running' || state === 'Idle') return sandbox;
        if (state === 'StopFailed') throw new BotdeskError('computer_unavailable', 'The sandbox failed to stop and cannot be used.', 503);
        return undefined;
      },
      this.readyTimeout,
      1000,
    );
  }

  /** The port entry of the sandbox; added with Entra authentication when it is missing. */
  private async ensurePort(sandbox: Sandbox): Promise<SandboxPort> {
    const port = this.options.port ?? COMPUTER_PORT;
    const existing = (sandbox.ports ?? []).find((p) => p.port === port);
    if (existing) return existing;
    const api = await this.getApi();
    const request: AddPortRequest = {
      name: COMPUTER_PORT_NAME,
      port,
      protocol: 'Http',
      auth: { anonymous: false, entraId: { enabled: true, tenantIds: [this.options.tenantId], objectIds: [this.options.hubObjectId] } },
    };
    return api.addPort(sandbox.id, request);
  }

  private async transportFor(url: string): Promise<Transport> {
    const token = cachedToken(await this.getCredential(), INGRESS_SCOPE);
    const appToken = this.options.computerToken;
    return createFetchTransport({
      baseUrl: url,
      headers: async () => ({ authorization: `Bearer ${await token()}`, ...(appToken ? { 'x-computer-token': appToken } : {}) }),
      fetch: this.doFetch,
      retries: 3,
      timeoutMs: 60_000,
    });
  }

  private async healthy(transport: Transport): Promise<boolean> {
    try {
      const response = await transport.fetch('/health', { timeoutMs: 8000, retry: 'never' });
      return response.ok;
    } catch {
      return false;
    }
  }

  private async waitForServer(sandboxId: string, transport: Transport): Promise<void> {
    const api = await this.getApi();
    let startedByExec = false;
    const started = Date.now();
    await this.pollUntil(
      'the computer-server in the sandbox',
      async () => {
        if (await this.healthy(transport)) return true;
        // A memory resume continues the running server, a disk resume or a fresh boot starts the image entrypoint.
        // If neither produced a server, start it ourselves once.
        if (!startedByExec && Date.now() - started > 45_000) {
          startedByExec = true;
          await api
            .execInSandbox(sandboxId, {
              command: 'nohup /usr/local/bin/node /opt/botdesk/computer/main.mjs > /var/log/botdesk/computer.log 2>&1 &',
              user: 'bot',
            })
            .catch(() => undefined);
        }
        return undefined;
      },
      this.readyTimeout,
      3000,
    );
  }

  start(): Promise<ProvisionResult> {
    this.starting ??= this.doStart().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async doStart(): Promise<ProvisionResult> {
    const api = await this.getApi();
    const found = (await api.listSandboxes(this.labels()))[0];
    let sandbox: Sandbox;
    if (found) {
      if (!isIdentityIsolated(found, this.identityId)) {
        throw new BotdeskError(
          'forbidden',
          `Sandbox ${found.id} was not created with identitySettings lifecycle "None" for the group identity; its tokens would be exposed inside the sandbox. Delete it (reset) so it is recreated safely.`,
          403,
        );
      }
      sandbox = found;
      if (found.state === 'Stopped') sandbox = await api.resumeSandbox(found.id);
    } else {
      sandbox = await this.createSandbox();
    }
    this.sandboxId = sandbox.id;
    sandbox = await this.waitRunning(sandbox.id);
    // The policy is cheap to apply and keeps a reused sandbox in line with the current setting.
    await api.setEgressPolicy(sandbox.id, buildEgressPolicy(this.networkPolicy));
    const port = await this.ensurePort(sandbox);
    const transport = await this.transportFor(port.url);
    await this.waitForServer(sandbox.id, transport);
    return { transport, resource: this.resource(sandbox, port) };
  }

  private resource(sandbox: Sandbox, port: SandboxPort): Record<string, string> {
    return {
      sandboxId: sandbox.id,
      ...(sandbox.region ? { region: sandbox.region } : {}),
      ...(this.options.group?.sandboxGroup ? { sandboxGroup: this.options.group.sandboxGroup } : {}),
      url: port.url,
      image: this.options.image,
    };
  }

  /** Suspends the sandbox: memory and disk are kept, compute stops. */
  async stop(_opts?: { suspend?: boolean }): Promise<void> {
    const id = await this.currentId();
    if (!id) return;
    const api = await this.getApi();
    const sandbox = await api.getSandbox(id);
    if (sandbox.state === 'Stopped') return;
    await api.stopSandbox(id);
  }

  suspend(): Promise<void> {
    return this.stop({ suspend: true });
  }

  async resume(): Promise<ProvisionResult> {
    return this.start();
  }

  private async currentId(): Promise<string | undefined> {
    if (this.sandboxId) return this.sandboxId;
    const api = await this.getApi();
    this.sandboxId = (await api.listSandboxes(this.labels()))[0]?.id;
    return this.sandboxId;
  }

  async status(): Promise<ProvisionerStatus> {
    const api = await this.getApi();
    const sandbox = (await api.listSandboxes(this.labels()))[0];
    if (!sandbox) return { state: 'stopped', detail: 'No sandbox exists for this computer yet.' };
    const state = sandbox.state === 'Running' || sandbox.state === 'Idle' ? 'running' : sandbox.state === 'Stopped' ? 'suspended' : sandbox.state === 'StopFailed' ? 'error' : 'starting';
    return { state, resource: { sandboxId: sandbox.id } };
  }

  /** Applies a network policy to the running sandbox (the Hub calls this next to the browser engine's own policy). */
  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    this.networkPolicy = { mode: policy.mode, hosts: [...policy.hosts], blockPrivateRanges: policy.blockPrivateRanges };
    const id = await this.currentId();
    if (!id) return;
    await (await this.getApi()).setEgressPolicy(id, buildEgressPolicy(this.networkPolicy));
  }

  /** A snapshot of the running sandbox (restore later with `reset({ confirm: true, snapshotId })`). */
  async snapshot(labels?: Record<string, string>): Promise<string> {
    const id = await this.currentId();
    if (!id) throw new BotdeskError('not_found', 'There is no sandbox to snapshot.', 404);
    const snapshot = await (await this.getApi()).createSnapshot(id, { ...(labels ?? {}), ...this.labels() });
    return snapshot.id;
  }

  /** Deletes the sandbox (its disk and memory state). */
  async destroy(opts: ResetOptions): Promise<void> {
    if (!opts?.confirm) throw new BotdeskError('bad_request', 'Deleting the sandbox drops its state. Pass { confirm: true }.', 400);
    const id = await this.currentId();
    if (!id) return;
    await (await this.getApi()).deleteSandbox(id);
    this.sandboxId = undefined;
  }

  /** Recreates the sandbox from the base image, or from `snapshotId`. Requires `confirm: true`. */
  async reset(opts: ResetOptions & { snapshotId?: string }): Promise<ProvisionResult> {
    if (!opts?.confirm) throw new BotdeskError('bad_request', 'Resetting the computer recreates its sandbox. Pass { confirm: true }.', 400);
    await this.destroy(opts);
    const api = await this.getApi();
    let sandbox = await this.createSandbox(opts.snapshotId);
    this.sandboxId = sandbox.id;
    sandbox = await this.waitRunning(sandbox.id);
    await api.setEgressPolicy(sandbox.id, buildEgressPolicy(this.networkPolicy));
    const port = await this.ensurePort(sandbox);
    const transport = await this.transportFor(port.url);
    await this.waitForServer(sandbox.id, transport);
    return { transport, resource: this.resource(sandbox, port) };
  }
}
