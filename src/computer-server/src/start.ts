/** Starts the HTTP server for a host: listen, graceful close. Used by `main.ts` and by tests (port 0 = ephemeral). */
import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from './config';
import { createHost } from './host';
import type { HostOverrides } from './host';
import type { LinuxDesktopComputer } from './linux-desktop-computer';
import { createComputerServer } from './server';

export interface RunningServer {
  app: FastifyInstance;
  computer: LinuxDesktopComputer;
  /** The port actually bound. */
  port: number;
  /** Address to use from the same machine. */
  url: string;
  close(): Promise<void>;
}

export interface StartOptions {
  overrides?: HostOverrides;
  /** Fastify logger option. Default: JSON lines at `config.logLevel` with credentials redacted and no bodies. */
  logger?: Parameters<typeof createComputerServer>[0]['logger'];
  /** Use an existing host instead of building one. */
  computer?: LinuxDesktopComputer;
}

export function productionLogger(level: string): NonNullable<Parameters<typeof createComputerServer>[0]['logger']> {
  return {
    level,
    redact: { paths: ['req.headers.authorization', 'req.headers["x-computer-token"]'], censor: '[redacted]' },
    serializers: {
      // Method and path only: no query string, no headers, no body.
      req: (request: { method?: string; url?: string }) => ({ method: request.method, url: (request.url ?? '').split('?')[0] }),
    },
    // A closed pipe (the process that started us died) must not crash the computer.
    stream: {
      write: (line: string): void => {
        try {
          process.stdout.write(line);
        } catch {
          /* dropped */
        }
      },
    },
  };
}

export async function startServer(config: ServerConfig, options: StartOptions = {}): Promise<RunningServer> {
  const computer = options.computer ?? createHost(config, options.overrides);
  const app = await createComputerServer({
    computer,
    token: config.token,
    logger: options.logger ?? productionLogger(config.logLevel),
  });
  await app.listen({ port: config.port, host: config.host });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return {
    app,
    computer,
    port,
    url: `http://${host}:${port}`,
    close: async () => {
      await app.close();
      await computer.dispose();
    },
  };
}
