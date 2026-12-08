import type { AddPortRequest, CreateDiskImageContent, CreateSandboxRequest, DiskImage, EgressPolicy, ExecRequest, LifecyclePolicy, Sandbox, SandboxPort, Snapshot } from '@azure/containerapps-sandbox';
import { DEFAULT_NETWORK_POLICY, LIMITS } from '@botdesk/shared';
import type { NetworkPolicy } from '@botdesk/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcaSandboxProvisioner, INGRESS_SCOPE, cachedToken } from './aca-sandbox-provisioner';
import type { AcaSandboxProvisionerOptions } from './aca-sandbox-provisioner';
import { createAcaSandboxComputer } from './create-aca-sandbox-computer';
import { MAX_TRANSPORT_RULES, PRIVATE_HOST_PATTERNS, PRIVATE_TRANSPORT_TARGETS, buildEgressPolicy } from './egress';
import { buildCreateRequest, computerLabels, identitySettingsFor, isIdentityIsolated, labelValue } from './request';
import type { SandboxRequestSettings } from './request';
import { explainServiceError } from './sandbox-api';
import type { AzureCredential, SandboxApi, SandboxExecResult } from './sandbox-api';

const IDENTITY = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-sandboxes';
const TENANT = '11111111-1111-1111-1111-111111111111';
const HUB_OID = '22222222-2222-2222-2222-222222222222';
const IMAGE = 'myacr.azurecr.io/botdesk-computer:abc123';

const sandboxOf = (partial: Partial<Sandbox> & { id: string }): Sandbox => ({ sourcesRef: {}, resources: {}, ...partial }) as unknown as Sandbox;

class FakeSandboxApi implements SandboxApi {
  readonly sandboxes = new Map<string, Sandbox>();
  readonly diskImages = new Map<string, DiskImage>();
  readonly volumes = new Set<string>();
  readonly log: string[] = [];
  readonly createRequests: CreateSandboxRequest[] = [];
  readonly diskImageRequests: CreateDiskImageContent[] = [];
  readonly egress = new Map<string, EgressPolicy>();
  readonly execs: { id: string; request: ExecRequest }[] = [];
  readonly blobVolumes: { name: string; input: { storageContainerResourceId: string; identityResourceId: string; labels?: Record<string, string> } }[] = [];
  readonly snapshots: { sandboxId: string; labels?: Record<string, string> }[] = [];
  /** `getSandbox` answers `Creating` this many times for a new sandbox before `Running`. */
  creatingPolls = 1;
  imagePolls = 1;
  imageFailure: string | undefined;
  stuckCreating = false;
  private readonly polls = new Map<string, number>();
  private seq = 0;

  private static matches(labels: Record<string, string> | undefined, wanted: Record<string, string>): boolean {
    return Object.entries(wanted).every(([key, value]) => labels?.[key] === value);
  }

  async listSandboxes(labels: Record<string, string>): Promise<Sandbox[]> {
    this.log.push('listSandboxes');
    return [...this.sandboxes.values()].filter((s) => FakeSandboxApi.matches(s.labels, labels));
  }
  async getSandbox(id: string): Promise<Sandbox> {
    this.log.push(`getSandbox ${id}`);
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) throw new Error(`no sandbox ${id}`);
    if (sandbox.state === 'Creating' && !this.stuckCreating) {
      const count = (this.polls.get(id) ?? 0) + 1;
      this.polls.set(id, count);
      if (count > this.creatingPolls) sandbox.state = 'Running';
    }
    return { ...sandbox };
  }
  async createSandbox(request: CreateSandboxRequest): Promise<Sandbox> {
    this.log.push('createSandbox');
    this.createRequests.push(request);
    const id = `sbx-${++this.seq}`;
    const ports = (request.ports ?? []).map((port) => ({ ...port, url: `https://${id}-${port.port}.sandboxes.test` }) as unknown as SandboxPort);
    const sandbox = sandboxOf({ id, labels: request.labels, state: 'Creating', ports, region: 'eastus', ...(request.identitySettings ? { identitySettings: request.identitySettings } : {}) });
    this.sandboxes.set(id, sandbox);
    return { ...sandbox };
  }
  async stopSandbox(id: string): Promise<void> {
    this.log.push(`stopSandbox ${id}`);
    const sandbox = this.sandboxes.get(id);
    if (sandbox) sandbox.state = 'Stopped';
  }
  async resumeSandbox(id: string): Promise<Sandbox> {
    this.log.push(`resumeSandbox ${id}`);
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) throw new Error(`no sandbox ${id}`);
    sandbox.state = 'Running';
    return { ...sandbox };
  }
  async deleteSandbox(id: string): Promise<void> {
    this.log.push(`deleteSandbox ${id}`);
    this.sandboxes.delete(id);
  }
  async execInSandbox(id: string, request: ExecRequest): Promise<SandboxExecResult> {
    this.log.push(`exec ${id}`);
    this.execs.push({ id, request });
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  async setEgressPolicy(id: string, policy: EgressPolicy): Promise<void> {
    this.log.push(`setEgressPolicy ${id}`);
    this.egress.set(id, policy);
  }
  async setLifecyclePolicy(_id: string, _policy: LifecyclePolicy): Promise<void> {
    this.log.push('setLifecyclePolicy');
  }
  async addPort(id: string, port: AddPortRequest): Promise<SandboxPort> {
    this.log.push(`addPort ${id}`);
    const added = { ...port, url: `https://${id}-${port.port}.sandboxes.test` } as unknown as SandboxPort;
    const sandbox = this.sandboxes.get(id);
    if (sandbox) sandbox.ports = [...(sandbox.ports ?? []), added];
    return added;
  }
  async listDiskImages(labels: Record<string, string>): Promise<DiskImage[]> {
    this.log.push('listDiskImages');
    return [...this.diskImages.values()].filter((image) => FakeSandboxApi.matches(image.labels, labels));
  }
  async createDiskImage(content: CreateDiskImageContent): Promise<DiskImage> {
    this.log.push('createDiskImage');
    this.diskImageRequests.push(content);
    const image = { id: `img-${this.diskImages.size + 1}`, name: content.name, labels: content.labels ?? {}, image: {}, status: { state: 'Provisioning', createdAt: '', updatedAt: '' } } as unknown as DiskImage;
    this.diskImages.set(image.id, image);
    return image;
  }
  async getDiskImage(id: string): Promise<DiskImage> {
    this.log.push(`getDiskImage ${id}`);
    const image = this.diskImages.get(id);
    if (!image) throw new Error(`no image ${id}`);
    const count = (this.polls.get(id) ?? 0) + 1;
    this.polls.set(id, count);
    const state = this.imageFailure ? 'Failed' : count > this.imagePolls ? 'Ready' : 'Provisioning';
    return { ...image, status: { state, createdAt: '', updatedAt: '', ...(this.imageFailure ? { errorMessage: this.imageFailure } : {}) } } as unknown as DiskImage;
  }
  async createSnapshot(id: string, labels?: Record<string, string>): Promise<Snapshot> {
    this.log.push(`createSnapshot ${id}`);
    this.snapshots.push({ sandboxId: id, ...(labels ? { labels } : {}) });
    return { id: `snap-${this.snapshots.length}`, createdAtUtc: '' } as unknown as Snapshot;
  }
  async volumeExists(name: string): Promise<boolean> {
    return this.volumes.has(name);
  }
  async createBlobByoVolume(name: string, input: { storageContainerResourceId: string; identityResourceId: string; labels?: Record<string, string> }): Promise<void> {
    this.log.push(`createBlobByoVolume ${name}`);
    this.blobVolumes.push({ name, input });
    this.volumes.add(name);
  }
}

/** The sandbox ingress: needs an Entra-style bearer token; forwards to the "server" which answers /health. */
class FakeIngress {
  healthy = true;
  beforeRespond: (() => void) | undefined;
  readonly requests: { url: string; authorization: string | null; computerToken: string | null; path: string }[] = [];
  fetch: typeof fetch = async (input, init) => {
    this.beforeRespond?.();
    const headers = new Headers(init?.headers);
    const url = new URL(String(input));
    this.requests.push({ url: String(input), authorization: headers.get('authorization'), computerToken: headers.get('x-computer-token'), path: url.pathname });
    if (!headers.get('authorization')?.startsWith('Bearer ')) return new Response('{}', { status: 401 });
    if (!this.healthy) return new Response('not ready', { status: 503 });
    return Response.json({ status: 'ok', protocol: 1 });
  };
}

class FakeCredential implements AzureCredential {
  readonly scopes: (string | string[])[] = [];
  expiresInMs = 3_600_000;
  private count = 0;
  async getToken(scopes: string | string[]): Promise<{ token: string; expiresOnTimestamp: number }> {
    this.scopes.push(scopes);
    this.count += 1;
    return { token: `entra-token-${this.count}`, expiresOnTimestamp: Date.now() + this.expiresInMs };
  }
}

const fastSleep = async (): Promise<void> => undefined;

function make(overrides: Partial<AcaSandboxProvisionerOptions> = {}): { provisioner: AcaSandboxProvisioner; api: FakeSandboxApi; ingress: FakeIngress; credential: FakeCredential } {
  const api = new FakeSandboxApi();
  const ingress = new FakeIngress();
  const credential = new FakeCredential();
  const provisioner = new AcaSandboxProvisioner({
    userId: 'user_1',
    computerId: 'cmp_1',
    image: IMAGE,
    tenantId: TENANT,
    hubObjectId: HUB_OID,
    identityId: IDENTITY,
    api,
    credential,
    fetch: ingress.fetch,
    sleep: fastSleep,
    ...overrides,
  });
  return { provisioner, api, ingress, credential };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('identity settings (security invariant: group identity tokens never exist inside the sandbox)', () => {
  it('uses lifecycle "None" for the identity and fails closed when none is given', () => {
    expect(identitySettingsFor(IDENTITY)).toEqual([{ identity: IDENTITY, lifecycle: 'None' }]);
    expect(identitySettingsFor(false)).toBeUndefined();
    expect(() => identitySettingsFor(undefined)).toThrow(/SANDBOX_IDENTITY_ID is required/);
    expect(() => identitySettingsFor('')).toThrow(/SANDBOX_IDENTITY_ID is required/);
  });

  it('recognizes only sandboxes that isolate the identity', () => {
    const none = { identitySettings: [{ identity: IDENTITY, lifecycle: 'None' as const }] };
    expect(isIdentityIsolated(none, IDENTITY)).toBe(true);
    expect(isIdentityIsolated({ identitySettings: [{ identity: IDENTITY.toUpperCase(), lifecycle: 'None' }] }, IDENTITY)).toBe(true); // resource ids are case-insensitive
    for (const lifecycle of ['Main', 'All', undefined] as const) {
      expect(isIdentityIsolated({ identitySettings: [{ identity: IDENTITY, ...(lifecycle ? { lifecycle } : {}) }] }, IDENTITY), String(lifecycle)).toBe(false);
    }
    expect(isIdentityIsolated({}, IDENTITY)).toBe(false);
    expect(isIdentityIsolated({ identitySettings: [{ identity: '/other', lifecycle: 'None' }] }, IDENTITY)).toBe(false);
    expect(isIdentityIsolated({}, false)).toBe(true);
    expect(isIdentityIsolated(none, undefined)).toBe(false);
  });

  it('refuses to construct a provisioner without a decision', () => {
    const { api } = make();
    expect(() => new AcaSandboxProvisioner({ userId: 'u', computerId: 'c', image: IMAGE, tenantId: TENANT, hubObjectId: HUB_OID, api })).toThrow(/SANDBOX_IDENTITY_ID/);
    expect(() => new AcaSandboxProvisioner({ userId: 'u', computerId: 'c', image: IMAGE, tenantId: TENANT, hubObjectId: HUB_OID })).toThrow(/group settings/);
  });
});

describe('buildCreateRequest', () => {
  const settings = (extra: Partial<SandboxRequestSettings> = {}): SandboxRequestSettings => ({
    userId: 'user_1',
    computerId: 'cmp_1',
    diskImageId: 'img-1',
    tenantId: TENANT,
    hubObjectId: HUB_OID,
    identityId: IDENTITY,
    ...extra,
  });

  it('creates a tier-L sandbox from the disk image with Entra-protected port 8080, identity None, egress policy and memory auto-suspend', () => {
    const request = buildCreateRequest(settings());
    expect(request.sourcesRef).toEqual({ diskImage: { id: 'img-1' } });
    expect(request.resources).toEqual({ cpu: '2000m', memory: '4096Mi' });
    expect(request.identitySettings).toEqual([{ identity: IDENTITY, lifecycle: 'None' }]);
    expect(request.ports).toEqual([{ name: 'computer', port: 8080, protocol: 'Http', auth: { anonymous: false, entraId: { enabled: true, tenantIds: [TENANT], objectIds: [HUB_OID] } } }]);
    expect(request.lifecycle).toEqual({ autoSuspend: { enabled: true, interval: LIMITS.computer.idleSuspendMinutes * 60, mode: 'Memory' } });
    expect(request.labels).toEqual({ app: 'botdesk', 'botdesk-user': 'user_1', 'botdesk-computer': 'cmp_1' });
    expect(request.environment).toMatchObject({ COMPUTER_PORT: '8080', COMPUTER_HOST: '0.0.0.0', COMPUTER_BACKEND: 'aca-sandbox', COMPUTER_STATE_MODE: 'suspendable', DISPLAY: ':99', ENABLE_VNC: '0', RUN_AS_USER: 'bot' });
    expect(request.environment).not.toHaveProperty('COMPUTER_TOKEN');
    expect(request.egressPolicy).toEqual(buildEgressPolicy(DEFAULT_NETWORK_POLICY));
  });

  it('adds the app token, a snapshot source, a data-disk volume and custom resources when asked', () => {
    expect(buildCreateRequest(settings({ computerToken: 'app-token-123' })).environment).toMatchObject({ COMPUTER_TOKEN: 'app-token-123' });
    const restored = buildCreateRequest(settings({ snapshotId: 'snap-9', computerToken: 'app-token-123' }));
    expect(restored.sourcesRef).toEqual({ snapshot: { id: 'snap-9' } });
    // Live: the service answers 400 "Environment cannot be specified when creating a sandbox from a snapshot" (resources likewise).
    expect(restored).not.toHaveProperty('resources');
    expect(restored).not.toHaveProperty('environment');
    const volume = buildCreateRequest(settings({ workspaceVolume: { name: 'ws-user-1', dataDisk: true }, cpu: '4000m', memory: '8192Mi', disk: '20Gi', idleSuspendSeconds: 90 }));
    expect(volume.lifecycle?.autoSuspend).toEqual({ enabled: true, interval: 90, mode: 'Disk' });
    expect(volume.volumes).toEqual([{ volumeName: 'ws-user-1', mountpoint: '/workspace' }]);
    expect(volume.resources).toEqual({ cpu: '4000m', memory: '8192Mi', disk: '20Gi' });
  });

  it('requires the tenant, the Hub object id and an identity decision', () => {
    expect(() => buildCreateRequest(settings({ tenantId: '' }))).toThrow(/tenantId/);
    expect(() => buildCreateRequest(settings({ hubObjectId: '' }))).toThrow(/hubObjectId/);
    expect(() => buildCreateRequest(settings({ identityId: undefined }))).toThrow(/SANDBOX_IDENTITY_ID/);
    expect(buildCreateRequest(settings({ identityId: false }))).not.toHaveProperty('identitySettings');
  });

  it('keeps label values within the platform rules', () => {
    expect(labelValue('user@example.com')).toBe('user-example.com');
    expect(labelValue('a'.repeat(100))).toHaveLength(63);
    expect(labelValue('')).toBe('unknown');
    expect(computerLabels('Ünï/user', 'cmp 1')).toEqual({ app: 'botdesk', 'botdesk-user': '-n--user', 'botdesk-computer': 'cmp-1' });
  });
});

describe('buildEgressPolicy', () => {
  const policy = (extra: Partial<NetworkPolicy>): NetworkPolicy => ({ ...DEFAULT_NETWORK_POLICY, ...extra });

  it('denies private, loopback, metadata and CGNAT hosts first, and private CIDRs on the transport level', () => {
    const egress = buildEgressPolicy(DEFAULT_NETWORK_POLICY);
    const rules = egress.http?.hostRules ?? [];
    expect(egress.http).toMatchObject({ defaultAction: 'Allow', trafficInspection: 'Full', enforcementMode: 'Enforced' });
    expect(rules.every((rule) => rule.action === 'Deny')).toBe(true);
    const denied = rules.map((rule) => rule.pattern);
    for (const pattern of ['169.254.169.254', '168.63.129.16', 'metadata.google.internal', 'localhost', '127.*', '10.*', '192.168.*', '172.16.*', '172.31.*', '100.64.*', '100.127.*', '::1', '*.internal']) {
      expect(denied, pattern).toContain(pattern);
    }
    expect(denied).not.toContain('172.32.*');
    expect(denied).toEqual(PRIVATE_HOST_PATTERNS);
    const transport = egress.transportRules;
    expect(transport?.defaultAction).toBe('Allow');
    const destinations = new Set((transport?.rules ?? []).map((rule) => rule.destination));
    for (const destination of ['169.254.0.0/16', '168.63.129.16/32', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
      expect(destinations.has(destination), destination).toBe(true);
    }
    expect((transport?.rules ?? []).every((rule) => rule.action === 'Deny' && rule.protocol === 'Tcp')).toBe(true);
  });

  // Learned from the live service: it rejected a policy with 25 transport rules (limit 10) and five host patterns
  // (`[::1]`, `fe80:*`, `[fe80:*`, `fc*:*`, `fd*:*`) with HTTP 400, so no sandbox could be created at all.
  it('stays within what the live service accepts: at most 10 transport rules, no bracketed or `prefix:*` host patterns', () => {
    const rules = buildEgressPolicy(DEFAULT_NETWORK_POLICY).transportRules?.rules ?? [];
    expect(rules.length).toBeLessThanOrEqual(MAX_TRANSPORT_RULES);
    expect(rules).toHaveLength(PRIVATE_TRANSPORT_TARGETS.reduce((sum, target) => sum + target.ports.length, 0));
    for (const pattern of PRIVATE_HOST_PATTERNS) {
      expect(pattern, pattern).not.toMatch(/[\s/[\]]/);
      expect(pattern, pattern).not.toMatch(/[^:]:\*$/);
    }
    expect(PRIVATE_HOST_PATTERNS).toEqual(expect.arrayContaining(['::1', 'fe80::*', 'fc*::*', 'fd*::*']));
  });

  it('allowlist-only denies by default and puts the allow rules after the deny rules', () => {
    const egress = buildEgressPolicy(policy({ mode: 'allowlist-only', hosts: ['example.com', '*.acme.test', ' Docs.Example.org '] }));
    expect(egress.http?.defaultAction).toBe('Deny');
    const rules = egress.http?.hostRules ?? [];
    const firstAllow = rules.findIndex((rule) => rule.action === 'Allow');
    expect(rules.slice(0, firstAllow).every((rule) => rule.action === 'Deny')).toBe(true);
    expect(rules.slice(firstAllow)).toEqual([
      { pattern: 'example.com', action: 'Allow' },
      { pattern: '*.example.com', action: 'Allow' },
      { pattern: 'acme.test', action: 'Allow' },
      { pattern: '*.acme.test', action: 'Allow' },
      { pattern: 'docs.example.org', action: 'Allow' },
      { pattern: '*.docs.example.org', action: 'Allow' },
    ]);
  });

  it('allow-except denies the listed hosts and subdomains; allow-all without private blocking has no rules', () => {
    const except = buildEgressPolicy(policy({ mode: 'allow-except', hosts: ['evil.test'] }));
    expect(except.http?.defaultAction).toBe('Allow');
    expect(except.http?.hostRules?.slice(-2)).toEqual([
      { pattern: 'evil.test', action: 'Deny' },
      { pattern: '*.evil.test', action: 'Deny' },
    ]);
    const open = buildEgressPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: false });
    expect(open.http?.hostRules).toEqual([]);
    expect(open).not.toHaveProperty('transportRules');
    expect(buildEgressPolicy(policy({ mode: 'allow-except', hosts: ['', '  ', '.'] })).http?.hostRules?.length).toBe(PRIVATE_HOST_PATTERNS.length);
  });
});

describe('explainServiceError', () => {
  it('adds the validation details a RestError message leaves out, once per distinct message', () => {
    const restError = Object.assign(new Error('The request is invalid or malformed.'), {
      statusCode: 400,
      code: 'InvalidRequest',
      details: {
        error: {
          details: [
            { code: 'InvalidRequest', message: 'Host rule pattern is not a valid hostname pattern.', target: 'EgressPolicy.HostRules' },
            { code: 'InvalidRequest', message: 'Host rule pattern is not a valid hostname pattern.', target: 'EgressPolicy.HostRules' },
            { code: 'InvalidRequest', message: 'transportRules must not exceed 10 rules; received 25', target: 'EgressPolicy.TransportRules' },
          ],
        },
      },
    });
    const explained = explainServiceError(restError);
    expect(explained.message).toContain('The request is invalid or malformed.');
    expect(explained.message).toContain('EgressPolicy.HostRules: Host rule pattern is not a valid hostname pattern. (x2)');
    expect(explained.message).toContain('EgressPolicy.TransportRules: transportRules must not exceed 10 rules; received 25');
    expect(explained).toMatchObject({ statusCode: 400, code: 'InvalidRequest' });
  });

  it('leaves errors without service details as they are', () => {
    const plain = new Error('boom');
    expect(explainServiceError(plain)).toBe(plain);
    expect(explainServiceError('text').message).toBe('text');
  });
});

describe('cachedToken', () => {
  it('caches until a minute before expiry and refreshes after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const credential = new FakeCredential();
    const token = cachedToken(credential, INGRESS_SCOPE);
    expect(await token()).toBe('entra-token-1');
    expect(await token()).toBe('entra-token-1');
    vi.setSystemTime(Date.now() + 3_600_000 - 30_000); // inside the last minute
    expect(await token()).toBe('entra-token-2');
    expect(credential.scopes).toEqual([INGRESS_SCOPE, INGRESS_SCOPE]);
  });

  it('reports a credential that returns no token', async () => {
    const token = cachedToken({ getToken: async () => null }, INGRESS_SCOPE);
    await expect(token()).rejects.toMatchObject({ code: 'unauthorized' });
  });
});

describe('AcaSandboxProvisioner.start', () => {
  it('imports the image, creates the sandbox with the secure request, waits for the server and returns an Entra transport', async () => {
    const { provisioner, api, ingress, credential } = make({ computerToken: 'app-token-123' });
    const { transport, resource } = await provisioner.start();

    // base image imported once from ACR with the group identity
    expect(api.diskImageRequests).toHaveLength(1);
    expect(api.diskImageRequests[0]).toMatchObject({ source: { kind: 'registry', imageUrl: IMAGE, authentication: { identity: { type: 'UserAssigned', identityResourceId: IDENTITY } } } });
    expect(api.diskImageRequests[0]?.labels?.['botdesk-image']).toMatch(/^[0-9a-f]{12}$/);

    // the sandbox
    expect(api.createRequests).toHaveLength(1);
    const request = api.createRequests[0]!;
    expect(request.identitySettings).toEqual([{ identity: IDENTITY, lifecycle: 'None' }]);
    expect(request.ports?.[0]?.auth).toEqual({ anonymous: false, entraId: { enabled: true, tenantIds: [TENANT], objectIds: [HUB_OID] } });
    expect(request.sourcesRef).toEqual({ diskImage: { id: 'img-1' } });
    expect(request.environment).toMatchObject({ COMPUTER_TOKEN: 'app-token-123' });
    expect(api.egress.get('sbx-1')).toEqual(buildEgressPolicy(DEFAULT_NETWORK_POLICY));
    expect(api.log.indexOf('createDiskImage')).toBeLessThan(api.log.indexOf('createSandbox'));
    expect(api.log.indexOf('createSandbox')).toBeLessThan(api.log.indexOf('setEgressPolicy sbx-1'));

    // the transport talks to the port URL with an Entra token for the ingress audience (and the app token)
    expect(resource).toEqual({ sandboxId: 'sbx-1', region: 'eastus', url: 'https://sbx-1-8080.sandboxes.test', image: IMAGE });
    expect(transport.baseUrl).toBe('https://sbx-1-8080.sandboxes.test');
    const response = await transport.fetch('/v1/status');
    expect(response.ok).toBe(true);
    const last = ingress.requests.at(-1)!;
    expect(last).toMatchObject({ path: '/v1/status', authorization: 'Bearer entra-token-1', computerToken: 'app-token-123' });
    expect(credential.scopes).toEqual([INGRESS_SCOPE]);
    expect(INGRESS_SCOPE).toBe('https://auth.adcproxy.io/.default');
  });

  it('omits the app token header when none is configured and never leaks tokens into the resource handles', async () => {
    const { provisioner, ingress } = make();
    const { transport, resource } = await provisioner.start();
    await transport.fetch('/health');
    expect(ingress.requests.at(-1)?.computerToken).toBeNull();
    expect(JSON.stringify(resource)).not.toMatch(/entra-token|app-token/);
  });

  it('reuses the sandbox and the disk image of a computer it already created', async () => {
    const { provisioner, api } = make();
    await provisioner.start();
    const again = make({ api, userId: 'user_1', computerId: 'cmp_1' });
    const result = await again.provisioner.start();
    expect(api.createRequests).toHaveLength(1);
    expect(api.diskImageRequests).toHaveLength(1);
    expect(result.resource.sandboxId).toBe('sbx-1');
  });

  it('resumes a suspended sandbox', async () => {
    const { provisioner, api } = make();
    await provisioner.start();
    await provisioner.stop();
    expect(api.sandboxes.get('sbx-1')?.state).toBe('Stopped');
    const resumed = await provisioner.resume();
    expect(api.log).toContain('resumeSandbox sbx-1');
    expect(api.createRequests).toHaveLength(1);
    expect(resumed.resource.sandboxId).toBe('sbx-1');
  });

  it('keeps different computers apart (labels) and starts concurrent callers once', async () => {
    const { provisioner, api } = make();
    await Promise.all([provisioner.start(), provisioner.start(), provisioner.start()]);
    expect(api.createRequests).toHaveLength(1);
    const other = make({ api, computerId: 'cmp_2' });
    await other.provisioner.start();
    expect(api.createRequests).toHaveLength(2);
    expect(api.createRequests[1]?.labels?.['botdesk-computer']).toBe('cmp_2');
  });

  it('refuses a sandbox whose group identity is not isolated and leaves it alone', async () => {
    const { provisioner, api } = make();
    api.sandboxes.set('legacy', sandboxOf({ id: 'legacy', labels: computerLabels('user_1', 'cmp_1'), state: 'Stopped', identitySettings: [{ identity: IDENTITY, lifecycle: 'All' }] }));
    await expect(provisioner.start()).rejects.toMatchObject({ code: 'forbidden', message: expect.stringContaining('lifecycle "None"') });
    expect(api.log.some((line) => line.startsWith('resumeSandbox') || line === 'createSandbox')).toBe(false);
  });

  it('adds the Entra-protected port when a reused sandbox has none', async () => {
    const { provisioner, api } = make();
    api.sandboxes.set('bare', sandboxOf({ id: 'bare', labels: computerLabels('user_1', 'cmp_1'), state: 'Running', identitySettings: [{ identity: IDENTITY, lifecycle: 'None' }] }));
    const { resource } = await provisioner.start();
    expect(api.log).toContain('addPort bare');
    expect(resource.url).toBe('https://bare-8080.sandboxes.test');
  });

  it('reports a failed image import and a sandbox that never runs', async () => {
    const failing = make();
    failing.api.imageFailure = 'unauthorized: AcrPull is missing';
    await expect(failing.provisioner.start()).rejects.toThrow(/Importing myacr\.azurecr\.io\/botdesk-computer:abc123 failed: unauthorized: AcrPull is missing/);
    expect(failing.api.createRequests).toEqual([]);

    const stuck = make({ readyTimeoutMs: 30, sleep: () => new Promise((resolve) => setTimeout(resolve, 5)) });
    stuck.api.stuckCreating = true;
    await expect(stuck.provisioner.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringContaining('the sandbox to run') });

    const stopFailed = make();
    stopFailed.api.sandboxes.set('bad', sandboxOf({ id: 'bad', labels: computerLabels('user_1', 'cmp_1'), state: 'StopFailed', identitySettings: [{ identity: IDENTITY, lifecycle: 'None' }] }));
    await expect(stopFailed.provisioner.start()).rejects.toMatchObject({ message: expect.stringContaining('failed to stop') });
  });

  it('boots the server itself once when the image entrypoint did not (after 45 s), then waits for it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { provisioner, api, ingress } = make({ sleep: async (ms) => void vi.setSystemTime(Date.now() + ms), readyTimeoutMs: 600_000 });
    let polls = 0;
    ingress.healthy = false;
    ingress.beforeRespond = () => {
      polls += 1;
      if (api.execs.length > 0) ingress.healthy = true; // the server comes up once we started it
    };
    await provisioner.start();
    expect(polls).toBeGreaterThan(10);
    expect(api.execs).toHaveLength(1);
    expect(api.execs[0]).toMatchObject({ request: { user: 'bot', command: expect.stringContaining('/opt/botdesk/computer/main.mjs') } });
  });
});

describe('AcaSandboxProvisioner lifecycle', () => {
  it('stop() and suspend() suspend a running sandbox once; stop() without a sandbox does nothing', async () => {
    const empty = make();
    await empty.provisioner.stop();
    expect(empty.api.log.filter((line) => line.startsWith('stopSandbox'))).toEqual([]);

    const { provisioner, api } = make();
    await provisioner.start();
    await provisioner.stop();
    await provisioner.suspend(); // already stopped
    expect(api.log.filter((line) => line.startsWith('stopSandbox'))).toEqual(['stopSandbox sbx-1']);
  });

  it('maps the sandbox state to the computer state', async () => {
    const { provisioner, api } = make();
    expect(await provisioner.status()).toMatchObject({ state: 'stopped' });
    await provisioner.start();
    expect(await provisioner.status()).toMatchObject({ state: 'running', resource: { sandboxId: 'sbx-1' } });
    const sandbox = api.sandboxes.get('sbx-1')!;
    for (const [state, expected] of [['Stopped', 'suspended'], ['StopFailed', 'error'], ['Creating', 'starting'], ['Idle', 'running']] as const) {
      sandbox.state = state;
      expect((await provisioner.status()).state, state).toBe(expected);
    }
  });

  it('applies network policy changes to the running sandbox and to sandboxes created later', async () => {
    const { provisioner, api } = make();
    const policy: NetworkPolicy = { mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true };
    await provisioner.setNetworkPolicy(policy); // nothing exists yet: remembered only
    expect(api.egress.size).toBe(0);
    await provisioner.start();
    expect(api.createRequests[0]?.egressPolicy).toEqual(buildEgressPolicy(policy));
    await provisioner.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: true });
    expect(api.egress.get('sbx-1')).toEqual(buildEgressPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: true }));
  });

  it('snapshots, destroys and resets only on purpose', async () => {
    const { provisioner, api } = make();
    await expect(provisioner.snapshot()).rejects.toMatchObject({ code: 'not_found' });
    await provisioner.start();
    expect(await provisioner.snapshot({ reason: 'before-reset' })).toBe('snap-1');
    expect(api.snapshots[0]).toEqual({ sandboxId: 'sbx-1', labels: { reason: 'before-reset', app: 'botdesk', 'botdesk-user': 'user_1', 'botdesk-computer': 'cmp_1' } });

    await expect(provisioner.destroy({ confirm: false })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(provisioner.reset({ confirm: false })).rejects.toMatchObject({ code: 'bad_request' });
    expect(api.sandboxes.size).toBe(1);

    const fresh = await provisioner.reset({ confirm: true });
    expect(api.log).toContain('deleteSandbox sbx-1');
    expect(fresh.resource.sandboxId).toBe('sbx-2');
    expect(api.createRequests[1]?.sourcesRef).toEqual({ diskImage: { id: 'img-1' } });

    const restored = await provisioner.reset({ confirm: true, snapshotId: 'snap-1' });
    expect(api.createRequests[2]?.sourcesRef).toEqual({ snapshot: { id: 'snap-1' } });
    expect(api.createRequests[2]).toHaveProperty('identitySettings', [{ identity: IDENTITY, lifecycle: 'None' }]);
    expect(restored.resource.sandboxId).toBe('sbx-3');
  });
});

describe('workspace volume', () => {
  it('creates a missing customer-owned Blob volume with managed-identity access and mounts it', async () => {
    const { provisioner, api } = make({ workspaceVolume: { name: 'ws-user-1', dataDisk: true, storageContainerResourceId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/acct/blobServices/default/containers/ws' } });
    await provisioner.start();
    expect(api.blobVolumes).toEqual([{ name: 'ws-user-1', input: { storageContainerResourceId: expect.stringContaining('/containers/ws'), identityResourceId: IDENTITY, labels: { app: 'botdesk' } } }]);
    expect(api.createRequests[0]?.volumes).toEqual([{ volumeName: 'ws-user-1', mountpoint: '/workspace' }]);
    expect(api.createRequests[0]?.lifecycle?.autoSuspend?.mode).toBe('Disk');
  });

  it('uses an existing volume and explains a missing one', async () => {
    const existing = make({ workspaceVolume: { name: 'ws-user-1' } });
    existing.api.volumes.add('ws-user-1');
    await existing.provisioner.start();
    expect(existing.api.blobVolumes).toEqual([]);
    expect(existing.api.createRequests[0]?.lifecycle?.autoSuspend?.mode).toBe('Memory');

    const missing = make({ workspaceVolume: { name: 'ws-user-2' } });
    await expect(missing.provisioner.start()).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('ws-user-2') });
  });
});

describe('createAcaSandboxComputer', () => {
  const env = { SANDBOX_IMAGE: IMAGE, AZURE_TENANT_ID: TENANT, SANDBOX_IDENTITY_ID: IDENTITY, SANDBOX_GROUP: 'sg', SANDBOX_REGION: 'eastus', AZURE_SUBSCRIPTION_ID: 'sub', AZURE_RESOURCE_GROUP: 'rg' };

  it('reads its settings from the environment and is a suspendable aca-sandbox computer', () => {
    const computer = createAcaSandboxComputer({ id: 'cmp_1', userId: 'u1', computerId: 'cmp_1', hubObjectId: HUB_OID, env });
    expect(computer).toMatchObject({ id: 'cmp_1', backend: 'aca-sandbox' });
    expect(computer.capabilities.state).toBe('suspendable');
  });

  it('fails closed without SANDBOX_IDENTITY_ID and names what is missing', () => {
    const { SANDBOX_IDENTITY_ID: _drop, ...withoutIdentity } = env;
    void _drop;
    expect(() => createAcaSandboxComputer({ id: 'c', userId: 'u', computerId: 'c', hubObjectId: HUB_OID, env: withoutIdentity })).toThrow(/SANDBOX_IDENTITY_ID is required/);
    expect(() => createAcaSandboxComputer({ id: 'c', userId: 'u', computerId: 'c', hubObjectId: HUB_OID, env: { ...env, SANDBOX_IMAGE: '' } })).toThrow(/image/);
    expect(() => createAcaSandboxComputer({ id: 'c', userId: 'u', computerId: 'c', hubObjectId: HUB_OID, env: { ...env, AZURE_TENANT_ID: '' } })).toThrow(/tenant/);
    expect(() => createAcaSandboxComputer({ id: 'c', userId: 'u', computerId: 'c', hubObjectId: HUB_OID, env: { ...env, SANDBOX_GROUP: '' } })).toThrow(/SANDBOX_GROUP/);
  });

  it('takes explicit options over the environment and allows the documented opt-out', () => {
    const api = new FakeSandboxApi();
    const computer = createAcaSandboxComputer({ id: 'c', userId: 'u', computerId: 'c', hubObjectId: HUB_OID, image: IMAGE, tenantId: TENANT, identityId: false, api, env: {} });
    expect(computer.backend).toBe('aca-sandbox');
  });
});
