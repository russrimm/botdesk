import { BotdeskError, type BackendKind, type BackendStatus, type Computer, type Id, type NetworkPolicy } from '@botdesk/shared';
import type { HubConfig } from '../../config';
import type { HubContext } from '../../context';
import { missingSettings, registerRemoteBackends } from './backends';

/** Everything a backend needs to build the user's computer (it is NOT started yet). */
export interface BackendContext {
  hub: HubContext;
  userId: Id;
  /** Stable id of the user's computer. */
  computerId: string;
  /** `${home}/computers/<userId>`: local profile, workspace and any other on-disk state of this computer. */
  dataDir: string;
  /** The user's network policy, applied when the computer starts (and pushed again on change). */
  networkPolicy: NetworkPolicy;
}

/**
 * Builds a `Computer` for one user. Heavy dependencies (Playwright, cloud SDKs) must be imported lazily INSIDE the factory
 * (`await import(...)`) so a hub that never uses the backend never loads them.
 */
export type BackendFactory = (ctx: BackendContext) => Promise<Computer> | Computer;

/**
 * What a backend needs from this hub before its factory can build anything. The factory checks the same declaration when it
 * builds, and `BackendRegistry.status` reports it, so a backend that cannot start is never offered. A backend that declares
 * nothing is always available.
 */
export interface BackendRequirements {
  /** The settings it reads, by environment variable name. The unset ones make it unavailable. */
  settings?: (config: HubConfig) => Record<string, unknown>;
  /** Why this host cannot run it at all (for example the wrong operating system), or `undefined` when it can. */
  unsupported?: () => string | undefined;
}

interface Registration {
  factory: BackendFactory;
  requirements?: BackendRequirements;
}

/** Maps a `BackendKind` to its factory. A registry can sit on top of a parent: its own entries win. */
export class BackendRegistry {
  readonly #entries = new Map<BackendKind, Registration>();

  constructor(private readonly parent?: BackendRegistry) {}

  register(kind: BackendKind, factory: BackendFactory, requirements?: BackendRequirements): void {
    this.#entries.set(kind, { factory, ...(requirements ? { requirements } : {}) });
  }

  #entry(kind: BackendKind): Registration | undefined {
    const own = this.#entries.get(kind);
    if (own) return own;
    return this.parent ? this.parent.#entry(kind) : undefined;
  }

  get(kind: BackendKind): BackendFactory | undefined {
    return this.#entry(kind)?.factory;
  }

  has(kind: BackendKind): boolean {
    return this.get(kind) !== undefined;
  }

  /** Whether this hub can build `kind` with its current settings. Nothing is built or started. */
  status(kind: BackendKind, config: HubConfig): BackendStatus {
    const entry = this.#entry(kind);
    if (!entry) return { kind, available: false, reason: 'It is not part of this build.' };
    const reason = entry.requirements?.unsupported?.();
    if (reason) return { kind, available: false, reason };
    const missing = missingSettings(entry.requirements?.settings?.(config) ?? {});
    return missing.length > 0 ? { kind, available: false, missing } : { kind, available: true };
  }
}

/** The process-wide registry. Other modules extend it at import time with `registerBackendFactory`. */
export const defaultBackendRegistry = new BackendRegistry();

/** Plug a backend into every hub in this process (the M2 backends call this). */
export function registerBackendFactory(kind: BackendKind, factory: BackendFactory, requirements?: BackendRequirements): void {
  defaultBackendRegistry.register(kind, factory, requirements);
}

/** Builds the computer, or fails with `computer_unavailable` when the backend is not wired in this build. */
export async function createComputer(
  kind: BackendKind,
  ctx: BackendContext,
  registry: BackendRegistry = defaultBackendRegistry,
): Promise<Computer> {
  const factory = registry.get(kind);
  if (!factory) {
    throw new BotdeskError('computer_unavailable', `The ${kind} backend is not wired in this build.`, 503);
  }
  return factory(ctx);
}

// -- built-in backends --------------------------------------------------------------------------------------------

/** In-process Chromium with a persistent profile under `dataDir`. Playwright is only loaded when this runs. */
registerBackendFactory('local-chromium', async ({ hub, computerId, dataDir, networkPolicy }) => {
  const { LocalChromiumComputer } = await import('@botdesk/computer-core');
  const { headless, launchArgs, allowPrivateHosts } = hub.config.computer;
  return new LocalChromiumComputer({
    id: computerId,
    dataDir,
    headless,
    networkPolicy,
    launchArgs,
    allowPrivateHosts,
  });
});

/** The in-memory fake from `@botdesk/computer-core/testing` (tests, offline demos). */
registerBackendFactory('mock', async ({ computerId }) => {
  const { FakeComputer } = await import('@botdesk/computer-core/testing');
  return new FakeComputer({ id: computerId });
});

/** WSL2 desktop, ACA sandbox, ACA session, Playwright Workspaces and Windows 365 (see `backends.ts`). */
registerRemoteBackends(registerBackendFactory);
