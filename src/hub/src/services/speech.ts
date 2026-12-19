import { DefaultAzureCredential } from '@azure/identity';
import { createTokenProvider } from '@botdesk/agent';
import { BotdeskError } from '@botdesk/shared';
import type { HubConfig } from '../config';
import { withTimeout } from '../util/async';

type SpeechConfig = HubConfig['chat']['speech'];
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;

function xmlText(text: string): string {
  return text.replace(/[<>&"']/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char] ?? char);
}

export class SpeechSynthesizer {
  readonly #fetch: typeof fetch;
  readonly #token: () => Promise<string>;
  readonly #closing = new AbortController();
  #active = 0;

  constructor(
    private readonly config: SpeechConfig,
    deps: { fetch?: typeof fetch; tokenProvider?: () => Promise<string> } = {},
  ) {
    this.#fetch = deps.fetch ?? globalThis.fetch;
    this.#token = deps.tokenProvider ?? createTokenProvider(new DefaultAzureCredential());
  }

  close(): void {
    this.#closing.abort();
  }

  async synthesize(text: string, cancellation?: AbortSignal): Promise<Buffer> {
    if (!text.trim() || text.length > 8000) throw new BotdeskError('bad_request', 'Speech needs between 1 and 8000 characters of reply text.', 400);
    if (!this.config.region || !this.config.resourceId) throw new BotdeskError('model_error', 'Dragon HD speech is not configured on this hub.', 503);
    if (this.#active >= 2) throw new BotdeskError('rate_limited', 'Speech is busy. Try again after the current reply.', 429);
    const signal = AbortSignal.any([this.#closing.signal, AbortSignal.timeout(45_000), ...(cancellation ? [cancellation] : [])]);
    signal.throwIfAborted();
    this.#active++;
    try {
      const token = await withTimeout(this.#token(), 10_000, undefined);
      signal.throwIfAborted();
      if (!token) throw new BotdeskError('model_error', 'Speech authentication timed out. Check Azure sign-in.', 502);
      const response = await this.#fetch(`https://${this.config.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: 'POST',
        headers: {
          authorization: `Bearer aad#${this.config.resourceId}#${token}`,
          'content-type': 'application/ssml+xml',
          'x-microsoft-outputformat': 'audio-24khz-48kbitrate-mono-mp3',
          'user-agent': 'BotDesk',
        },
        body: `<speak version="1.0" xml:lang="en-US"><voice name="${this.config.voice}">${xmlText(text)}</voice></speak>`,
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        const guidance = response.status === 401 || response.status === 403
          ? 'Check Azure sign-in and the resource-scoped Speech User role.'
          : 'Check Speech service availability, regional voice support, and quota.';
        throw new BotdeskError('model_error', `Dragon HD speech failed (${response.status}). ${guidance}`, response.status === 429 ? 429 : 502);
      }
      if (!response.headers.get('content-type')?.toLowerCase().startsWith('audio/')) {
        await response.body?.cancel();
        throw new BotdeskError('model_error', 'Speech returned an invalid audio response.', 502);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      if (response.body) {
        for await (const chunk of response.body) {
          total += chunk.byteLength;
          if (total > MAX_AUDIO_BYTES) throw new BotdeskError('model_error', 'Speech audio was too large. Try a shorter reply.', 502);
          chunks.push(Buffer.from(chunk));
        }
      }
      if (!total) throw new BotdeskError('model_error', 'Speech returned no audio.', 502);
      return Buffer.concat(chunks, total);
    } catch (error) {
      if (error instanceof BotdeskError) throw error;
      if (cancellation?.aborted || this.#closing.signal.aborted) throw new BotdeskError('model_error', 'Speech was stopped.', 499);
      throw new BotdeskError('model_error', signal.aborted
        ? 'Speech timed out. Your text reply is still available.'
        : 'Speech could not connect or authenticate. Check Azure sign-in and Speech network access.', 502);
    } finally {
      this.#active--;
    }
  }
}
