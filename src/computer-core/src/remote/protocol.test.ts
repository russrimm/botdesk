import { describe, expect, it } from 'vitest';
import {
  STATE_BUNDLE_ENTRIES,
  actBodySchema,
  controllerBodySchema,
  decodeFrameEvent,
  encodeFrameEvent,
  errorBody,
  execBodySchema,
  fillSecretBodySchema,
  formatSse,
  humanInputSchema,
  isErrorBody,
  networkPolicySchema,
  openScreenBodySchema,
  screenPath,
  stateManifestSchema,
} from './protocol';

describe('protocol schemas', () => {
  it('validates act batches structurally so the engine can report per-action errors', () => {
    expect(actBodySchema.safeParse({ actions: [{ type: 'click', x: 1, y: 2 }, { type: 'drag', path: [] }, { type: 'not-an-action' }] }).success).toBe(true);
    expect(actBodySchema.safeParse({ actions: [{ x: 1 }] }).success).toBe(false);
    expect(actBodySchema.safeParse({ actions: 'click' }).success).toBe(false);
    expect(actBodySchema.safeParse({ actions: Array.from({ length: 201 }, () => ({ type: 'wait' })) }).success).toBe(false);
  });

  it('requires a non-empty value and known kinds for fill-secret', () => {
    const ok = { value: 'x', kind: 'password', allowedDomains: ['example.com'] };
    expect(fillSecretBodySchema.safeParse(ok).success).toBe(true);
    expect(fillSecretBodySchema.safeParse({ ...ok, value: '' }).success).toBe(false);
    expect(fillSecretBodySchema.safeParse({ ...ok, kind: 'card' }).success).toBe(false);
    expect(fillSecretBodySchema.safeParse({ ...ok, allowedDomains: 'example.com' }).success).toBe(false);
  });

  it('accepts the three human input shapes and rejects others', () => {
    expect(humanInputSchema.safeParse({ type: 'mouse', action: 'click', x: 1, y: 2, button: 'left' }).success).toBe(true);
    expect(humanInputSchema.safeParse({ type: 'key', action: 'press', key: 'Enter', modifiers: ['Control'] }).success).toBe(true);
    expect(humanInputSchema.safeParse({ type: 'text', text: 'héllo' }).success).toBe(true);
    expect(humanInputSchema.safeParse({ type: 'mouse', action: 'teleport', x: 1, y: 2 }).success).toBe(false);
    expect(humanInputSchema.safeParse({ type: 'gesture' }).success).toBe(false);
  });

  it('bounds screen sizes, exec timeouts and controllers', () => {
    expect(openScreenBodySchema.safeParse({ kind: 'desktop', width: 1280, height: 800 }).success).toBe(true);
    expect(openScreenBodySchema.safeParse({ kind: 'tablet' }).success).toBe(false);
    expect(openScreenBodySchema.safeParse({ width: 50 }).success).toBe(false);
    expect(execBodySchema.safeParse({ command: 'ls', timeoutMs: 0 }).success).toBe(false);
    expect(controllerBodySchema.safeParse({ controller: 'human' }).success).toBe(true);
    expect(controllerBodySchema.safeParse({ controller: 'root' }).success).toBe(false);
    expect(networkPolicySchema.safeParse({ mode: 'allowlist-only', hosts: ['a.com'], blockPrivateRanges: true }).success).toBe(true);
    expect(networkPolicySchema.safeParse({ mode: 'deny-all', hosts: [], blockPrivateRanges: true }).success).toBe(false);
  });

  it('describes the state bundle manifest', () => {
    const manifest = { format: 'botdesk-computer-state', version: 1, createdAt: new Date().toISOString(), protocol: 1, workspace: { files: 2, bytes: 10 }, browser: { storageState: true } };
    expect(stateManifestSchema.safeParse(manifest).success).toBe(true);
    expect(stateManifestSchema.safeParse({ ...manifest, format: 'other' }).success).toBe(false);
    expect(STATE_BUNDLE_ENTRIES.workspacePrefix).toBe('workspace/');
  });
});

describe('protocol helpers', () => {
  it('builds screen paths and error bodies', () => {
    expect(screenPath('scr_1', '/act')).toBe('/v1/screens/scr_1/act');
    expect(screenPath('a/b c')).toBe('/v1/screens/a%2Fb%20c');
    expect(isErrorBody(errorBody('not_found', 'gone'))).toBe(true);
    expect(isErrorBody({ error: 'x' })).toBe(false);
  });

  it('formats SSE messages and round-trips frames', () => {
    expect(formatSse('frame', { a: 1 }, 5)).toBe('id: 5\nevent: frame\ndata: {"a":1}\n\n');
    const frame = { screenId: 's', mime: 'image/jpeg' as const, data: new Uint8Array([0xff, 0xd8, 0xff, 0x00, 1, 2, 3]), width: 10, height: 20, ts: 123, seq: 9 };
    const wire = encodeFrameEvent(frame);
    expect(typeof wire.data).toBe('string');
    expect(decodeFrameEvent('s', JSON.parse(JSON.stringify(wire)))).toEqual(frame);
  });
});
