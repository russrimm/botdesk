import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEndpoint } from '@botdesk/shared';
import { createTestHub, type TestHub } from '../test-harness';

/** Parses `src/shared/src/api.ts` with the TypeScript compiler API and returns every key of `ApiEndpoints`. */
function apiEndpointKeys(): string[] {
  const file = fileURLToPath(new URL('../../../shared/src/api.ts', import.meta.url));
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const keys: string[] = [];
  source.forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node) || node.name.text !== 'ApiEndpoints') return;
    for (const member of node.members) {
      if (ts.isPropertySignature(member) && ts.isStringLiteral(member.name)) keys.push(member.name.text);
    }
  });
  return keys;
}

describe('ApiEndpoints coverage', () => {
  let th: TestHub;
  beforeAll(async () => {
    th = await createTestHub();
  });
  afterAll(async () => {
    await th.close();
  });

  it('finds the contract', () => {
    const keys = apiEndpointKeys();
    expect(keys.length).toBeGreaterThan(80);
    expect(keys).toContain('GET /api/bots');
    expect(keys).toContain('POST /api/vault/import-csv');
    expect(keys).toContain('GET /api/routines');
  });

  it('registers every endpoint of the contract (hub-core and hub-features)', () => {
    const missing = apiEndpointKeys().filter((key) => {
      const { method, path } = parseEndpoint(key);
      return !th.app.hasRoute({ method: method as 'GET', url: path });
    });
    expect(missing).toEqual([]);
  });

  it('serves the non-ApiEndpoints routes hub-core owns', () => {
    expect(th.app.hasRoute({ method: 'GET', url: '/files/:id' })).toBe(true);
    expect(th.app.hasRoute({ method: 'GET', url: '/ws/screens/:screenId' })).toBe(true);
    expect(th.app.hasRoute({ method: 'POST', url: '/api/dev/model-script' })).toBe(true);
  });
});
