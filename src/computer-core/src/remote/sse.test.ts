import { describe, expect, it } from 'vitest';
import { readSse } from './sse';
import type { SseMessage } from './sse';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(chunks: string[]): Promise<SseMessage[]> {
  const messages: SseMessage[] = [];
  for await (const message of readSse(streamOf(chunks))) messages.push(message);
  return messages;
}

describe('readSse', () => {
  it('parses events, ids and default event names', async () => {
    const messages = await collect(['id: 7\nevent: computer\ndata: {"a":1}\n\n', 'data: plain\n\n']);
    expect(messages).toEqual([
      { event: 'computer', data: '{"a":1}', id: '7' },
      { event: 'message', data: 'plain', id: '7' },
    ]);
  });

  it('handles messages split across chunks, including a CRLF split in the middle', async () => {
    const messages = await collect(['event: fra', 'me\r', '\ndata: one\r\n', '\r', '\nevent: frame\ndata: two\n\n']);
    expect(messages.map((m) => [m.event, m.data])).toEqual([
      ['frame', 'one'],
      ['frame', 'two'],
    ]);
  });

  it('joins multi-line data and ignores unknown fields', async () => {
    const messages = await collect(['retry: 3000\nx-unknown: y\ndata: line1\ndata: line2\n\n']);
    expect(messages).toEqual([{ event: 'message', data: 'line1\nline2' }]);
  });

  it('reports comments as activity without producing a message', async () => {
    let activity = 0;
    const messages: SseMessage[] = [];
    for await (const message of readSse(streamOf([': keep-alive\n\n', 'event: x\ndata: 1\n\n']), { onActivity: () => (activity += 1) })) messages.push(message);
    expect(messages).toHaveLength(1);
    expect(activity).toBeGreaterThanOrEqual(2);
  });

  it('drops a message that the stream cuts off', async () => {
    expect(await collect(['event: a\ndata: complete\n\nevent: b\ndata: cut off'])).toEqual([{ event: 'a', data: 'complete' }]);
  });

  it('stops quietly when the signal aborts', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: first\n\n'));
      },
    });
    const seen: string[] = [];
    for await (const message of readSse(body, { signal: controller.signal })) {
      seen.push(message.data);
      controller.abort();
    }
    expect(seen).toEqual(['first']);
  });
});
