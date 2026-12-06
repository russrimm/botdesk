import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/*.d.ts',
      'infra/**',
      '.azure/**',
      '.botdesk/**',
      'src/web/public/**',
      'src/web/dev-dist/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'off',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        WebSocket: 'readonly',
        URL: 'readonly',
        Buffer: 'readonly',
        AbortController: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        queueMicrotask: 'readonly',
        structuredClone: 'readonly',
      },
    },
  },
  // Web client (src/web): React hooks rules. Scoped so other packages are unaffected.
  {
    ...reactHooks.configs.flat.recommended,
    files: ['src/web/**/*.{ts,tsx}'],
  },
  // Computer-server: bundled into the computer image, which installs only a short list of runtime packages. The
  // computer-core root also re-exports the hosting-side backends (MCP client, Azure SDKs), so use the /local entry.
  {
    files: ['src/computer-server/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@botdesk/computer-core',
              message:
                'Import from "@botdesk/computer-core/local" or "/remote": the package root re-exports hosting-side code the computer image does not install.',
            },
          ],
        },
      ],
    },
  },
);
