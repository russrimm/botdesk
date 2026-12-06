import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { Bot, Message, MessagePart, ServerEvent } from '@botdesk/shared';
import { startMockHub, type MockHubServer } from './server';

let hub: MockHubServer;
let base = '';

beforeAll(async () => {
  hub = await startMockHub({ port: 0, ambient: false });
  base = `http://127.0.0.1:${hub.port}`;
});
afterAll(async () => {
  await hub.close();
});

async function call(method: string, path: string, body?: unknown, origin: string = base): Promise<{ status: number; text: string; json: unknown; headers: Headers }> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json, headers: res.headers };
}

const get = async <T,>(path: string): Promise<T> => {
  const res = await call('GET', path);
  expect(res.status, `${path}: ${res.text.slice(0, 200)}`).toBe(200);
  return res.json as T;
};

/** Every `'METHOD /api/...'` key declared in the shared contract. */
function contractEndpoints(): string[] {
  const source = readFileSync(resolve(import.meta.dirname, '..', '..', 'shared', 'src', 'api.ts'), 'utf8');
  return Array.from(source.matchAll(/^\s*'((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^']+)':/gm), (m) => m[1] as string);
}

describe('mock hub covers the whole REST contract', () => {
  it('reads a sensible number of endpoints from the contract', () => {
    expect(contractEndpoints().length).toBeGreaterThan(60);
  });

  it('implements every endpoint (no "No such endpoint", no 405, no crash on an empty body)', async () => {
    // A separate hub: the sweep stops, resets and deletes things.
    const sweep = await startMockHub({ port: 0, ambient: false });
    const origin = `http://127.0.0.1:${sweep.port}`;
    try {
      const problems: string[] = [];
      for (const endpoint of contractEndpoints()) {
        const [method, template] = endpoint.split(' ') as [string, string];
        const path = template.replace(/:(\w+)/g, 'unknown_id');
        const withBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
        const res = await call(method, path, withBody ? {} : undefined, origin);
        const message = (res.json as { error?: { message?: string } } | undefined)?.error?.message ?? '';
        if (res.status === 405 || message.startsWith('No such endpoint')) problems.push(`${endpoint}: not implemented (${res.status})`);
        else if (res.status >= 500) problems.push(`${endpoint}: server error ${res.status} ${message}`);
      }
      expect(problems).toEqual([]);
    } finally {
      await sweep.close();
    }
  });

  it('answers errors in the documented { error: { code, message } } shape', async () => {
    const missing = await call('GET', '/api/nope');
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
    const notFound = await call('GET', '/api/bots/unknown_id/memory');
    expect(notFound.status).toBe(404);
    expect((notFound.json as { error: { code: string } }).error.code).toBe('not_found');
    const bad = await fetch(`${base}/api/bots`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('bad_request');
  });
});

describe('mock hub seed data', () => {
  it('has bots (one primary), a group, and every message part type', async () => {
    const { bots } = await get<{ bots: Bot[] }>('/api/bots');
    expect(bots.length).toBeGreaterThanOrEqual(3);
    expect(bots.filter((b) => b.isPrimary)).toHaveLength(1);
    expect(bots.some((b) => b.hidden)).toBe(true);
    const { groups } = await get<{ groups: unknown[] }>('/api/groups');
    expect(groups.length).toBeGreaterThanOrEqual(1);

    const types = new Set<MessagePart['type']>();
    for (const bot of bots) {
      const page = await get<{ items: Message[] }>(`/api/bots/${bot.id}/messages?limit=100`);
      for (const message of page.items) for (const part of message.parts) types.add(part.type);
    }
    expect(Array.from(types).sort()).toEqual(['approval', 'attachment', 'computer', 'draft', 'secure_form', 'suggestion', 'takeover', 'text', 'tool', 'voice_memo']);
  });

  it('has the pending items the UI needs to demo', async () => {
    expect((await get<{ approvals: { status: string }[] }>('/api/approvals')).approvals.some((a) => a.status === 'pending')).toBe(true);
    expect((await get<{ takeovers: { status: string }[] }>('/api/takeovers')).takeovers.some((t) => t.status === 'requested')).toBe(true);
    expect((await get<{ routines: unknown[] }>('/api/routines')).routines.length).toBeGreaterThan(0);
    expect((await get<{ skills: unknown[] }>('/api/skills')).skills.length).toBeGreaterThan(0);
    expect((await get<{ items: unknown[] }>('/api/vault')).items.length).toBeGreaterThan(0);
    expect((await get<{ connectors: unknown[] }>('/api/connectors')).connectors.length).toBeGreaterThan(0);
    expect((await get<{ messages: unknown[] }>('/api/mail/messages')).messages.length).toBeGreaterThan(0);
    const computer = await get<{ computer: { state: string }; screens: unknown[] }>('/api/computer');
    expect(computer.computer.state).toBe('running');
    expect(computer.screens.length).toBeGreaterThan(0);
  });

  it('serves thumbnails and files from /files/:id with real content types', async () => {
    const { bots } = await get<{ bots: Bot[] }>('/api/bots');
    const urls = new Set<string>();
    for (const bot of bots) {
      const page = await get<{ items: Message[] }>(`/api/bots/${bot.id}/messages?limit=100`);
      for (const message of page.items) {
        for (const part of message.parts) {
          if (part.type === 'computer') part.frames.forEach((u) => urls.add(u));
          if (part.type === 'attachment' || part.type === 'voice_memo') urls.add(part.url);
        }
      }
    }
    expect(urls.size).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url, url).toMatch(/^\/files\//);
      const res = await fetch(`${base}${url}`);
      expect(res.status, url).toBe(200);
      expect(res.headers.get('content-type'), url).toMatch(/^(image\/png|audio\/wav|text\/csv|application\/pdf)/);
      expect((await res.arrayBuffer()).byteLength, url).toBeGreaterThan(0);
    }
    expect((await fetch(`${base}/files/does_not_exist`)).status).toBe(404);
  });
});

describe('mock hub never returns secret values', () => {
  const SECRET = 'S3cret-Value-9f2a';

  it('keeps vault passwords, authenticator seeds and secret values write-only', async () => {
    for (const body of [
      { type: 'login', site: 'secret.example.com', username: 'me@example.com', password: SECRET, totpSecret: `${SECRET}-totp` },
      { type: 'secret', name: 'SUPER_TOKEN', value: `${SECRET}-token` },
    ]) {
      const created = await call('POST', '/api/vault', body);
      expect(created.status).toBe(200);
      expect(created.text).not.toContain(SECRET);
    }
    const list = await call('GET', '/api/vault');
    expect(list.text).not.toContain(SECRET);
    const items = (list.json as { items: { id: string; login?: { hasPassword: boolean; hasTotp: boolean } }[] }).items;
    const login = items.find((i) => i.login?.hasTotp);
    expect(login?.login?.hasPassword).toBe(true);
    const patched = await call('PATCH', `/api/vault/${login?.id}`, { password: `${SECRET}-new` });
    expect(patched.text).not.toContain(SECRET);
    expect((await call('GET', '/api/vault')).text).not.toContain(SECRET);
    const imported = await call('POST', '/api/vault/import-csv', { csv: `name,url,username,password\nShop,shop.example.com,a@b.c,${SECRET}-csv` });
    expect(imported.text).not.toContain(SECRET);
    expect((await call('GET', '/api/vault')).text).not.toContain(SECRET);
  });

  it('never exposes secure-form values after they are submitted', async () => {
    const { bots } = await get<{ bots: Bot[] }>('/api/bots');
    const probes = [
      '/api/secure-forms/unknown_id',
      '/api/approvals',
      '/api/takeovers',
      '/api/drafts',
      '/api/audit',
      '/api/notifications',
      '/api/mail/messages',
      ...bots.map((b) => `/api/bots/${b.id}/messages?limit=100`),
      ...bots.map((b) => `/api/bots/${b.id}/memory`),
    ];
    // Find the pending secure form through the conversations that reference forms.
    const formIds: string[] = [];
    for (const bot of bots) {
      const page = await get<{ items: Message[] }>(`/api/bots/${bot.id}/messages?limit=100`);
      for (const message of page.items) for (const part of message.parts) if (part.type === 'secure_form') formIds.push(part.formId);
    }
    let formId = '';
    for (const id of formIds) {
      const { form } = await get<{ form: { status: string } }>(`/api/secure-forms/${id}`);
      if (form.status === 'pending') formId = id;
    }
    expect(formId).not.toBe('');
    const submitted = await call('POST', `/api/secure-forms/${formId}/submit`, { values: { username: 'me@example.com', password: SECRET, otp: '123456' }, saveToVault: true });
    expect(submitted.status).toBe(200);
    expect(submitted.text).not.toContain(SECRET);
    expect((submitted.json as { form: { status: string } }).form.status).toBe('submitted');
    for (const path of [...probes, `/api/secure-forms/${formId}`, '/api/vault']) {
      const res = await call('GET', path);
      expect(res.text, path).not.toContain(SECRET);
    }
  });
});

function collect(url: string, until: (messages: { text?: string; binary?: Buffer; json?: Record<string, unknown> }[]) => boolean, onOpen?: (ws: WebSocket) => void, timeoutMs = 8000): Promise<{ text?: string; binary?: Buffer; json?: Record<string, unknown> }[]> {
  return new Promise((resolveCollect, reject) => {
    const received: { text?: string; binary?: Buffer; json?: Record<string, unknown> }[] = [];
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting on ${url}; got ${received.length} messages`));
    }, timeoutMs);
    ws.on('open', () => onOpen?.(ws));
    ws.on('message', (data, isBinary) => {
      if (isBinary) received.push({ binary: data as Buffer });
      else {
        const text = data.toString();
        let json: Record<string, unknown> | undefined;
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          json = undefined;
        }
        received.push({ text, json });
      }
      if (until(received)) {
        clearTimeout(timer);
        ws.close();
        resolveCollect(received);
      }
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('mock hub sockets', () => {
  it('/ws greets with a hello event and pushes live events', async () => {
    const wsUrl = `ws://127.0.0.1:${hub.port}/ws`;
    const received = await collect(
      wsUrl,
      (m) => m.some((x) => x.json?.['type'] === 'message.created'),
      () => {
        void call('POST', '/mock/scenario?prompt=find%20the%20best%20price&bot=bot_scout');
      },
      12_000,
    );
    expect((received[0]?.json as unknown as ServerEvent).type).toBe('hello');
    expect(received.some((m) => m.json?.['type'] === 'computer.state' || m.json?.['type'] === 'screen.updated' || m.json?.['type'] === 'message.created')).toBe(true);
  });

  it('/ws/screens/:id streams image frames and accepts input', async () => {
    const { screens } = await get<{ screens: { id: string; width: number; height: number }[] }>('/api/computer');
    const screenId = screens[0]?.id as string;
    const taken = await call('POST', `/api/screens/${screenId}/take-control`);
    expect(taken.status).toBe(200);
    const received = await collect(
      `ws://127.0.0.1:${hub.port}/ws/screens/${screenId}`,
      (m) => m.filter((x) => x.binary).length >= 2,
      (ws) => {
        ws.send(JSON.stringify({ type: 'hello', mode: 'control', fps: 10, quality: 70 }));
        ws.send(JSON.stringify({ type: 'input', event: { type: 'mouse', action: 'move', x: 100, y: 80 } }));
        ws.send(JSON.stringify({ type: 'input', event: { type: 'text', text: 'hello' } }));
      },
    );
    const meta = received.find((m) => m.json?.['type'] === 'meta')?.json;
    expect(meta).toMatchObject({ type: 'meta', screenId, width: expect.any(Number), height: expect.any(Number) });
    const frame = received.find((m) => m.binary)?.binary as Buffer;
    expect(Array.from(frame.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(received.some((m) => m.json?.['type'] === 'error')).toBe(false);
    await call('POST', `/api/screens/${screenId}/release-control`);
  });

  it('/ws/screens/:id reports unknown screens', async () => {
    const received = await collect(`ws://127.0.0.1:${hub.port}/ws/screens/nope`, (m) => m.some((x) => x.json?.['type'] === 'error'));
    expect(received[0]?.json).toMatchObject({ type: 'error' });
  });
});
