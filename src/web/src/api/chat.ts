import { ApiError } from './client';

export interface ChatCapabilities {
  fast: boolean;
  speech: boolean;
  deployment: string;
  voice: string;
}

async function checkResponse(response: Response): Promise<void> {
  if (response.ok && !response.redirected) return;
  if (response.type === 'opaqueredirect' || response.redirected) throw new ApiError(401, 'unauthorized', 'Sign in again to use chat speech.');
  const body: unknown = await response.json().catch(() => undefined);
  const message = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  const text = message && typeof message === 'object' && 'message' in message && typeof message.message === 'string'
    ? message.message : `Chat speech request failed (${response.status}).`;
  throw new ApiError(response.status, 'model_error', text);
}

export async function chatCapabilities(signal: AbortSignal): Promise<ChatCapabilities> {
  const response = await fetch('/api/chat/capabilities', { credentials: 'same-origin', redirect: 'manual', signal });
  await checkResponse(response);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('fast' in body) || typeof body.fast !== 'boolean'
    || !('speech' in body) || typeof body.speech !== 'boolean'
    || !('voice' in body) || typeof body.voice !== 'string'
    || !('deployment' in body) || typeof body.deployment !== 'string') {
    throw new Error('Chat capabilities returned an invalid response.');
  }
  return { fast: body.fast, speech: body.speech, voice: body.voice, deployment: body.deployment };
}

export async function loadReplySpeech(messageId: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(`/api/messages/${encodeURIComponent(messageId)}/speech`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
  });
  await checkResponse(response);
  if (!response.headers.get('content-type')?.startsWith('audio/')) throw new Error('Speech returned an invalid audio response.');
  const audio = await response.blob();
  if (!audio.size || audio.size > 4 * 1024 * 1024) throw new Error('Speech returned empty or oversized audio.');
  return audio;
}
