import { afterEach, describe, expect, it } from 'vitest';
import { createTestHub, type TestHub } from '../test-harness';

describe('request body limits', () => {
  let th: TestHub;
  afterEach(async () => {
    await th.close();
  });

  it('keeps ordinary routes at 1 MiB and gives only the file-taking routes more room', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    const huge = 'x'.repeat(1536 * 1024);

    const rule = await th.api('POST', '/api/rules', { effect: 'ask', text: huge });
    expect(rule.status).toBe(413);
    expect(rule.json.error.code).toBe('bad_request');

    // Messages may carry attachments, so the body is read; the text limit then answers 400, not 413.
    const message = await th.api('POST', `/api/bots/${bot.id}/messages`, { text: huge });
    expect(message.status).toBe(400);
    // A CSV import is read too (the importer then rejects what it cannot use).
    const csv = await th.api('POST', '/api/vault/import-csv', { csv: `url,username,password\n${'a,b,c\n'.repeat(300_000)}` });
    expect(csv.status).not.toBe(413);
    // The dev script endpoint takes bigger scripts.
    const script = await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: huge }] } });
    expect(script.status).toBe(200);
    await th.idle();
  });

  it('refuses an unauthenticated caller before reading the body', async () => {
    th = await createTestHub({ env: { AUTH_MODE: 'entra', PUBLIC_BASE_URL: 'https://app.test' } });
    const res = await th.app.inject({
      method: 'POST',
      url: '/api/bots/bot_x/messages',
      payload: { text: 'y'.repeat(2 * 1024 * 1024) },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'unauthorized', message: 'Sign in required' } });
    // Existing routes refuse before reading anything; paths that do not exist stay a plain 404; /api/health stays open.
    expect((await th.app.inject({ method: 'GET', url: '/api/vault' })).statusCode).toBe(401);
    expect((await th.app.inject({ method: 'GET', url: '/api/nope' })).statusCode).toBe(404);
    expect((await th.app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });
});
