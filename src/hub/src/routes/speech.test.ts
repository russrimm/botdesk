import { afterEach, describe, expect, it } from 'vitest';
import { createTestHub, type TestHub } from '../test-harness';

describe('chat speech routes', () => {
  let th: TestHub | undefined;
  afterEach(async () => th?.close());

  it('reports disabled capabilities explicitly rather than offering an unconfigured voice', async () => {
    th = await createTestHub();
    const response = await th.api('GET', '/api/chat/capabilities');
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ fast: false, speech: false });
  });

  it('checks message ownership and bot authorship before speech is contacted', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    const me = await th.user();
    const conversationId = await th.s.conversations.botConversationId(me.id, bot.id);
    const message = await th.s.conversations.appendMessage({
      userId: me.id, conversationId, authorId: bot.id, authorKind: 'bot',
      origin: 'user', parts: [{ type: 'text', text: 'Private reply' }],
    });
    expect((await th.api('POST', `/api/messages/${message.id}/speech`, {}, 'other')).status).toBe(404);
    const userMessage = await th.s.conversations.appendMessage({
      userId: me.id, conversationId, authorId: me.id, authorKind: 'user',
      origin: 'user', parts: [{ type: 'text', text: 'Hello' }],
    });
    expect((await th.api('POST', `/api/messages/${userMessage.id}/speech`, {})).status).toBe(400);
    expect((await th.api('POST', `/api/messages/${message.id}/speech`, {})).status).toBe(503);
  });
});
