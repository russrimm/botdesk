import { BotdeskError, type BackendKind, type Computer, type Id, type NetworkPolicy } from '@botdesk/shared';
import type { HubContext } from '../../context';
import { registerRemoteBackends } from './backends';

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

/** Maps a `BackendKind` to its factory. A registry can sit on top of a parent: its own entries win. */
export class BackendRegistry {
  readonly #factories = new Map<BackendKind, BackendFactory>();

  constructor(private readonly parent?: BackendRegistry) {}

  register(kind: BackendKind, factory: BackendFactory): void {
    this.#factories.set(kind, factory);
  }

  get(kind: BackendKind): BackendFactory | undefined {
    return this.#factories.get(kind) ?? this.parent?.get(kind);
  }

  has(kind: BackendKind): boolean {
    return this.get(kind) !== undefined;
  }
}

/** The process-wide registry. Other modules extend it at import time with `registerBackendFactory`. */
export const defaultBackendRegistry = new BackendRegistry();

/** Plug a backend into every hub in this process (the M2 backends call this). */
export function registerBackendFactory(kind: BackendKind, factory: BackendFactory): void {
  defaultBackendRegistry.register(kind, factory);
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
