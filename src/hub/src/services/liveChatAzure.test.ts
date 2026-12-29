import { describe, expect, it, vi } from 'vitest';
import { createLiveAzureDependencies } from './liveChatAzure';
import { createTestHub } from '../test-harness';

describe('live Azure protocol', () => {
  it('creates WebRTC with server-selected voice and client delegation, never puts credentials in the answer', async () => {
    const th = await createTestHub();
    try {
      const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(JSON.parse(String(init?.body))).toEqual({
          session: {
            model: 'gpt-live-1.1', instructions: expect.any(String), audio: { output: { voice: 'marin' } }, delegation: { type: 'client' },
            // GPT-Live stays silent until the caller speaks unless the session is created with a request to greet first.
            input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: expect.stringMatching(/greet the user now.*before they say anything/i) }] }],
          },
          transport: { type: 'webrtc', sdp: 'offer' },
        });
        return new Response(JSON.stringify({ session: { id: 'sess_123' }, transport: { type: 'webrtc', sdp: 'answer' } }));
      });
      const deps = createLiveAzureDependencies(th.hub, {
        token: async () => 'fake-token-for-tests', request,
      });
      th.hub.config.liveChat = { enabled: true, endpoint: 'https://example.openai.azure.com/', deployment: 'gpt-live-1.1', voice: 'marin' };
      expect(await deps.create('offer', new AbortController().signal)).toEqual({ remoteId: 'sess_123', sdp: 'answer' });
      expect(request.mock.calls[0]?.[0]).toBe('https://example.openai.azure.com/openai/v1/live/sessions');
      await deps.create('offer', new AbortController().signal, { id: 'x', instructions: 'PERSONA-MARKER' });
      expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body)).session.instructions).toMatch(/PERSONA-MARKER[\s\S]*AI voice assistant|AI voice assistant[\s\S]*PERSONA-MARKER/);
      const throttled = createLiveAzureDependencies(th.hub, {
        token: async () => 'fake-token-for-tests',
        request: async () => new Response(JSON.stringify({ error: { code: 'RateLimitReached', message: 'retry after 60 seconds' } }), { status: 429 }),
      });
      await expect(throttled.create('offer', new AbortController().signal)).rejects.toMatchObject({ code: 'rate_limited', message: expect.stringMatching(/minute/i) });
    } finally { await th.close(); }
  });
});
