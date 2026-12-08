import { defineConfig } from 'vitest/config';

const browserTests = [
  'src/computer-core/src/local-chromium.*.test.ts',
  'src/computer-core/src/network-guard.test.ts',
  'src/computer-core/src/backends/**/*.dom.test.ts',
  'src/computer-server/src/remote-computer.integration.test.ts',
  'src/hub/src/integration.test.ts',
];

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'tests/**/*.test.ts'],
    exclude: [
      '**/node_modules/**', '**/dist/**', 'tests/e2e/**',
      ...(process.env.BOTDESK_TEST_TIER === 'unit' ? browserTests : []),
    ],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Many test files start a real Chromium; all cores at once starves them on a shared or busy machine.
    maxWorkers: '50%',
  },
});
