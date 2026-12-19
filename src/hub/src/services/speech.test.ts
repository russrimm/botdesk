import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpeechSynthesizer } from './speech';

const config = {
  region: 'eastus',
  resourceId: '/subscriptions/test/resourceGroups/test/providers/Microsoft.CognitiveServices/accounts/speech-test',
  voice: 'en-US-Tiana:DragonHDFlashLatestNeural',
};

describe('Dragon HD synthesis', () => {
  afterEach(() => vi.useRealTimers());

  it('limits concurrent synthesis and frees the slots when requests stop', async () => {
    let started: (() => void) | undefined;
    let requests = 0;
    const bothStarted = new Promise<void>((resolve) => { started = resolve; });
    const service = new SpeechSynthesizer(config, {
      tokenProvider: async () => 'fake-token',
      fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
        if (++requests === 2) started?.();
      }),
    });
    const first = new AbortController();
    const second = new AbortController();
    const pending = Promise.allSettled([service.synthesize('First', first.signal), service.synthesize('Second', second.signal)]);
    await expect(service.synthesize('Third')).rejects.toThrow(/busy/i);
    await bothStarted;
    first.abort();
    second.abort();
    const stopped = await pending;
    expect(stopped.every((result) => result.status === 'rejected')).toBe(true);
    service.close();
    await expect(service.synthesize('After shutdown')).rejects.not.toThrow(/busy/i);
  });

  it('bounds authentication time and reports the failure without starting synthesis', async () => {
    vi.useFakeTimers();
    const service = new SpeechSynthesizer(config, {
      tokenProvider: () => new Promise<string>(() => {}),
      fetch: async () => { throw new Error('must not fetch without a token'); },
    });
    const failure = expect(service.synthesize('Hello')).rejects.toThrow(/authentication timed out/i);
    await vi.advanceTimersByTimeAsync(10_000);
    await failure;
  });

  it('uses resource-bound Entra auth and escapes text rather than accepting SSML instructions', async () => {
    let sent: RequestInit | undefined;
    let url = '';
    const service = new SpeechSynthesizer(config, {
      tokenProvider: async () => 'fake-token',
      fetch: async (input, init) => {
        url = String(input); sent = init;
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 1]), { headers: { 'content-type': 'audio/mpeg' } });
      },
    });
    const audio = await service.synthesize('Hello & <voice name="other">world</voice>');
    expect(audio.byteLength).toBe(4);
    expect(url).toBe('https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');
    expect(new Headers(sent?.headers).get('authorization')).toBe(`Bearer aad#${config.resourceId}#fake-token`);
    expect(String(sent?.body)).toContain('Hello &amp; &lt;voice');
    expect(String(sent?.body)).toContain('en-US-Tiana:DragonHDFlashLatestNeural');
  });

  it('rejects empty or oversized text before contacting Speech', async () => {
    const service = new SpeechSynthesizer(config, { tokenProvider: async () => { throw new Error('must not fetch token'); } });
    await expect(service.synthesize(' ')).rejects.toThrow(/text/i);
    await expect(service.synthesize('x'.repeat(8001))).rejects.toThrow(/8000/);
  });

  it('does not expose provider response bodies or tokens on errors', async () => {
    const service = new SpeechSynthesizer(config, {
      tokenProvider: async () => 'fake-token',
      fetch: async () => new Response('sensitive provider diagnostics', { status: 403 }),
    });
    await expect(service.synthesize('Hello')).rejects.toThrow(/403/);
    await expect(service.synthesize('Hello')).rejects.not.toThrow(/sensitive|fake-token/);
  });

  it('rejects invalid and oversized upstream audio instead of returning success-shaped data', async () => {
    const invalid = new SpeechSynthesizer(config, {
      tokenProvider: async () => 'fake-token',
      fetch: async () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }),
    });
    await expect(invalid.synthesize('Hello')).rejects.toThrow(/audio/i);
    const huge = new SpeechSynthesizer(config, {
      tokenProvider: async () => 'fake-token',
      fetch: async () => new Response(new Uint8Array(4 * 1024 * 1024 + 1), { headers: { 'content-type': 'audio/mpeg' } }),
    });
    await expect(huge.synthesize('Hello')).rejects.toThrow(/large/i);
  });
});
