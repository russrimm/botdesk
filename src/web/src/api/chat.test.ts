import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatCapabilities, loadReplySpeech } from './chat';

afterEach(() => vi.unstubAllGlobals());

describe('chat speech extension client', () => {
  it('accepts audio from the authenticated same-origin message route only', async () => {
    let url = '';
    let options: RequestInit | undefined;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      url = input; options = init;
      return new Response('fake-mp3', { headers: { 'content-type': 'audio/mpeg' } });
    });
    const blob = await loadReplySpeech('msg/a?', new AbortController().signal);
    expect(blob.size).toBe(8);
    expect(url).toBe('/api/messages/msg%2Fa%3F/speech');
    expect(options).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'manual', body: '{}' });
  });

  it('surfaces service errors while rejecting login HTML and invalid capabilities', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: { message: 'Speech quota is exhausted.' } }, { status: 429 }));
    await expect(loadReplySpeech('msg', new AbortController().signal)).rejects.toThrow(/quota/);
    vi.stubGlobal('fetch', async () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }));
    await expect(loadReplySpeech('msg', new AbortController().signal)).rejects.toThrow(/invalid audio/);
    vi.stubGlobal('fetch', async () => Response.json({ fast: 'yes' }));
    await expect(chatCapabilities(new AbortController().signal)).rejects.toThrow(/invalid/);
  });
});
