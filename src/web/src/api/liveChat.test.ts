import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLiveCapabilities, parseLiveEvent } from './liveChat';

describe('native voice wire validation', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('refuses malformed fragments and untrusted model/tool events', () => {
    expect(() => parseLiveEvent(JSON.stringify({ type: 'fragment', fragment: { delta: 'hi', start_ms: -1 } }))).toThrow();
    expect(() => parseLiveEvent(JSON.stringify({ type: 'tool', arguments: 'run' }))).toThrow();
    expect(parseLiveEvent(JSON.stringify({ type: 'closed', confirmed: false }))).toEqual({ type: 'closed', confirmed: false });
  });
  it('does not offer native voice on redirected authentication or invalid configuration', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, redirected: true }));
    await expect(loadLiveCapabilities(new AbortController().signal)).rejects.toThrow(/Sign in/);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ enabled: true })));
    await expect(loadLiveCapabilities(new AbortController().signal)).rejects.toThrow(/invalid/i);
  });
  it('accepts a bounded persona list and rejects malformed entries', async () => {
    const body = { enabled: true, model: 'm', voice: 'marin', preview: true, maxDurationMs: 300_000 };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ...body, personas: [{ id: 'comedian', name: 'Comedian', tagline: 'Jokes' }] })));
    expect((await loadLiveCapabilities(new AbortController().signal)).personas).toEqual([{ id: 'comedian', name: 'Comedian', tagline: 'Jokes' }]);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ...body, personas: [{ id: 'x' }] })));
    await expect(loadLiveCapabilities(new AbortController().signal)).rejects.toThrow(/invalid/i);
  });
});
