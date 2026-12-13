import type { FastifyInstance } from 'fastify';
import { loadConfig, type HubConfig } from './config';
import { createContext, type ContextOverrides, type HubContext } from './context';
import { createHubApp, type HubAppOptions } from './server';
import { registerCoreServices } from './wiring';
import { registerFeatureServices } from './wiring-features';

export interface RunningHub {
  app: FastifyInstance;
  hub: HubContext;
  /** Base URL, e.g. `http://127.0.0.1:8787`. */
  url: string;
  close(): Promise<void>;
}

/** Create the context and register core + feature services (no HTTP server). Used by tests and `startHub`. */
export async function bootstrap(
  config: HubConfig = loadConfig(),
  overrides: ContextOverrides = {},
): Promise<HubContext> {
  const hub = await createContext(config, overrides);
  await registerCoreServices(hub);
  await registerFeatureServices(hub);
  return hub;
}

/** Start the hub. Pass `config.port = 0` for an ephemeral port (tests). */
export async function startHub(
  config: HubConfig = loadConfig(),
  overrides: ContextOverrides = {},
  appOptions: HubAppOptions = {},
): Promise<RunningHub> {
  const hub = await bootstrap(config, overrides);
  if (config.authMode === 'dev' && !['127.0.0.1', '::1', 'localhost'].includes(config.host)) {
    hub.log.warn(
      { host: config.host },
      'AUTH_MODE=dev signs everybody in as one user and the hub listens beyond this machine. Use AUTH_MODE=entra, or HOST=127.0.0.1.',
    );
  }
  const app = await createHubApp(hub, appOptions);
  await app.listen({ port: config.port, host: config.host });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  return {
    app,
    hub,
    url: `http://${host}:${port}`,
    async close() {
      try {
        await app.close();
      } finally {
        // The hub's own hooks and the store close even when the server could not close cleanly.
        await hub.close();
      }
    },
  };
}
