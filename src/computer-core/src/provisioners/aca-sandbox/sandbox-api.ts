/**
 * `SandboxApi`: the slice of the ACA Sandboxes data plane the provisioner uses, expressed with the SDK's own model types
 * (`@azure/containerapps-sandbox` 2.0.0-beta.1, type-only imports). The real implementation wraps `SandboxGroupClient`;
 * tests inject a fake. (unvalidated live: no sandbox group exists yet; names follow the SDK .d.ts.)
 *
 * Note the SDK has no `beginCreate`: `sandboxes.create` returns the sandbox right away (state `Creating`), so the
 * provisioner polls `get` until it is `Running`.
 */
import type {
  AddPortRequest,
  CreateDiskImageContent,
  CreateSandboxRequest,
  DiskImage,
  EgressPolicy,
  ExecRequest,
  LifecyclePolicy,
  Sandbox,
  SandboxPort,
  Snapshot,
} from '@azure/containerapps-sandbox';

/** Structurally compatible with `@azure/core-auth` `TokenCredential` (what `@azure/identity` returns). */
export interface AzureCredential {
  getToken(scopes: string | string[]): Promise<{ token: string; expiresOnTimestamp: number } | null>;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SandboxApi {
  /** Sandboxes whose labels contain every given label. */
  listSandboxes(labels: Record<string, string>): Promise<Sandbox[]>;
  getSandbox(id: string): Promise<Sandbox>;
  createSandbox(request: CreateSandboxRequest): Promise<Sandbox>;
  /** Suspends the sandbox (state saved as a snapshot). */
  stopSandbox(id: string): Promise<void>;
  resumeSandbox(id: string): Promise<Sandbox>;
  deleteSandbox(id: string): Promise<void>;
  execInSandbox(id: string, request: ExecRequest): Promise<SandboxExecResult>;
  setEgressPolicy(id: string, policy: EgressPolicy): Promise<void>;
  setLifecyclePolicy(id: string, policy: LifecyclePolicy): Promise<void>;
  addPort(id: string, port: AddPortRequest): Promise<SandboxPort>;
  listDiskImages(labels: Record<string, string>): Promise<DiskImage[]>;
  createDiskImage(content: CreateDiskImageContent): Promise<DiskImage>;
  getDiskImage(id: string): Promise<DiskImage>;
  createSnapshot(id: string, labels?: Record<string, string>): Promise<Snapshot>;
  /** True when a group volume with this name exists. */
  volumeExists(name: string): Promise<boolean>;
  createBlobByoVolume(name: string, input: { storageContainerResourceId: string; identityResourceId: string; labels?: Record<string, string> }): Promise<void>;
}

export interface SdkSandboxApiOptions {
  /** Region of the sandbox group, for example `eastus` (used to find the regional data-plane endpoint). */
  region: string;
  subscriptionId: string;
  resourceGroup: string;
  sandboxGroup: string;
  /** Default: `DefaultAzureCredential` (managed identity in Azure, `az login` locally). */
  credential?: AzureCredential;
  /** Overrides the regional endpoint (private endpoints, tests). */
  endpoint?: string;
}

interface ServiceErrorLike {
  statusCode?: number;
  code?: string;
  message?: string;
  details?: { error?: { details?: Array<{ code?: string; message?: string; target?: string }> } };
}

/**
 * The service's own words. A rejected request arrives as a `RestError` whose `message` is generic ("The request is invalid
 * or malformed.") while the reasons sit in `details.error.details[]`; without them a bad egress rule surfaces as an opaque
 * 503. Identical messages are counted once (a policy with five bad patterns reports the same sentence five times).
 */
export function explainServiceError(error: unknown): Error {
  const failure = error as ServiceErrorLike | undefined;
  const details = failure?.details?.error?.details;
  if (!failure || !Array.isArray(details) || details.length === 0) return error instanceof Error ? error : new Error(String(error));
  const counts = new Map<string, number>();
  for (const detail of details) {
    const text = `${detail.target ? `${detail.target}: ` : ''}${detail.message ?? detail.code ?? 'invalid'}`;
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const reasons = [...counts].map(([text, count]) => (count > 1 ? `${text} (x${count})` : text)).join('; ');
  const explained = new Error(`${failure.message ?? 'The sandbox service rejected the request.'} ${reasons}`, { cause: error });
  return Object.assign(explained, { statusCode: failure.statusCode, code: failure.code });
}

/** The real API over `SandboxGroupClient`. The SDK is loaded on first use so importing the package stays cheap. */
export async function createSdkSandboxApi(options: SdkSandboxApiOptions): Promise<SandboxApi> {
  const sdk = await import('@azure/containerapps-sandbox');
  const credential = options.credential ?? new (await import('@azure/identity')).DefaultAzureCredential();
  const client = new sdk.SandboxGroupClient(
    credential,
    options.endpoint ?? sdk.endpointForRegion(options.region),
    options.subscriptionId,
    options.resourceGroup,
    options.sandboxGroup,
  );
  const collect = async <T>(pages: AsyncIterable<T>): Promise<T[]> => {
    const items: T[] = [];
    for await (const item of pages) items.push(item);
    return items;
  };
  const raw: SandboxApi = {
    listSandboxes: (labels) => collect(client.sandboxes.list({ labels })),
    getSandbox: (id) => client.sandboxes.get(id),
    createSandbox: (request) => client.sandboxes.create(request),
    stopSandbox: async (id) => {
      await client.sandboxes.stop(id);
    },
    resumeSandbox: (id) => client.sandboxes.resume(id),
    deleteSandbox: (id) => client.sandboxes.delete(id),
    execInSandbox: async (id, request) => {
      const result = await client.sandboxes.exec(id, request);
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    },
    setEgressPolicy: async (id, policy) => {
      await client.sandboxes.setEgressPolicy(id, policy);
    },
    setLifecyclePolicy: async (id, policy) => {
      await client.sandboxes.setLifecyclePolicy(id, policy);
    },
    addPort: (id, port) => client.sandboxes.addPort(id, port),
    listDiskImages: (labels) => collect(client.diskImages.list({ labels })),
    createDiskImage: (content) => client.diskImages.create(content),
    getDiskImage: (id) => client.diskImages.get(id),
    createSnapshot: (id, labels) => client.sandboxes.createSnapshot(id, labels ? { labels } : undefined),
    volumeExists: async (name) => {
      try {
        await client.volumes.get(name);
        return true;
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) return false;
        throw error;
      }
    },
    createBlobByoVolume: async (name, input) => {
      await client.volumes.createAzureBlobByo(name, {
        storageContainerResourceId: input.storageContainerResourceId,
        auth: { kind: 'ManagedIdentity', identity: { kind: 'UserAssigned', resourceId: input.identityResourceId } },
        ...(input.labels ? { labels: input.labels } : {}),
      });
    },
  };
  // Every call reports the service's own validation messages instead of the generic one.
  return Object.fromEntries(
    Object.entries(raw).map(([name, call]) => [
      name,
      async (...args: unknown[]): Promise<unknown> => {
        try {
          return await (call as (...a: unknown[]) => Promise<unknown>)(...args);
        } catch (error) {
          throw explainServiceError(error);
        }
      },
    ]),
  ) as unknown as SandboxApi;
}
