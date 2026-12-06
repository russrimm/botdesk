import { loadConfig } from './config';
import { startHub } from './start';

const config = loadConfig();
const running = await startHub(config);
running.hub.log.info(
  { url: running.url, auth: config.authMode, backend: config.backend, model: config.modelMode, store: config.store },
  'BotDesk hub started',
);

const shutdown = async (signal: string): Promise<void> => {
  running.hub.log.info({ signal }, 'shutting down');
  await running.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
