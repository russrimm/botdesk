import { defineConfig } from 'vitest/config';

/** The opt-in live suite (`npm run test:wsl -w @botdesk/computer-server`): a real WSL2 distro, long timeouts, one file at a time. */
export default defineConfig({
  test: {
    include: ['test/**/*.live.ts'],
    environment: 'node',
    env: { BOTDESK_WSL_LIVE: '1' },
    testTimeout: 240_000,
    hookTimeout: 600_000,
    fileParallelism: false,
    reporters: ['verbose'],
  },
});
