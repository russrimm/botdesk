/** Minimal Server-Sent Events reader for `fetch` response bodies (WHATWG `text/event-stream` parsing rules). */

export interface SseMessage {
  /** The `event:` field; `message` when absent. */
  event: string;
  /** `data:` lines joined with `\n`. */
  data: string;
  /** The last `id:` field seen on this stream, when any. */
  id?: string;
}

/**
 * Yields complete messages as they arrive. Comment lines (`: keep-alive`) produce no message but call `onActivity`,
 * as does every received chunk, so callers can detect a stalled connection. Ends when the stream ends or `signal`
 * aborts (no error is thrown for an abort). A message that is cut off by the end of the stream is dropped.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  options: { signal?: AbortSignal; onActivity?: () => void } = {},
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  let buffer = '';
  let event = '';
  let data: string[] = [];
  let lastId: string | undefined;

  const dispatch = (): SseMessage | undefined => {
    if (data.length === 0) {
      event = '';
      return undefined;
    }
    const message: SseMessage = { event: event || 'message', data: data.join('\n') };
    if (lastId !== undefined) message.id = lastId;
    event = '';
    data = [];
    return message;
  };

  const handleLine = (line: string): SseMessage | undefined => {
    if (line === '') return dispatch();
    if (line.startsWith(':')) {
      options.onActivity?.();
      return undefined;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'id' && !value.includes('\0')) lastId = value;
    // `retry` and unknown fields are ignored
    return undefined;
  };

  try {
    for (;;) {
      if (options.signal?.aborted) return;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (options.signal?.aborted) return;
        throw error;
      }
      if (chunk.done) return;
      options.onActivity?.();
      buffer += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        // A trailing "\r" may be the first half of "\r\n": wait for the next chunk before treating it as a line end.
        const match = /\r\n|\n|\r(?!$)/.exec(buffer);
        if (!match) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const message = handleLine(line);
        if (message) yield message;
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => undefined);
  }
}
