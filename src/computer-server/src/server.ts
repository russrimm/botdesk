/**
 * The computer-server HTTP app (Fastify). Thin adapters from the protocol (`@botdesk/computer-core/remote`) to
 * `LinuxDesktopComputer`. Bodies are never logged; secrets are wrapped in `Secret` the moment the body is parsed.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Fastify from 'fastify';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from 'fastify';
import type { z } from 'zod';
import { BotdeskError, Secret } from '@botdesk/shared';
import type { ComputerAction, Frame, SemanticAction } from '@botdesk/shared';
import {
  HEADERS,
  MAX_FILE_BYTES,
  MAX_JSON_BODY_BYTES,
  MAX_STATE_BUNDLE_BYTES,
  PROTOCOL_VERSION,
  actBodySchema,
  controllerBodySchema,
  describeQuerySchema,
  encodeFrameEvent,
  errorBody,
  eventsQuerySchema,
  execBodySchema,
  extractBodySchema,
  fillSecretBodySchema,
  formatSse,
  framesQuerySchema,
  humanInputSchema,
  importStateQuerySchema,
  networkPolicySchema,
  openScreenBodySchema,
  pathQuerySchema,
  requiredPathQuerySchema,
  screenshotQuerySchema,
  semanticBodySchema,
  snapshotQuerySchema,
} from '@botdesk/computer-core/remote';
import type { FrameMetaEvent, HealthBody } from '@botdesk/computer-core/remote';
import { isAuthorized } from './auth';
import type { LinuxDesktopComputer } from './linux-desktop-computer';

export interface CreateServerOptions {
  computer: LinuxDesktopComputer;
  /** Bearer token; omit for an open server (the platform authenticates). */
  token?: string | undefined;
  /** Fastify logger option; default off. Never receives request bodies. */
  logger?: FastifyServerOptions['logger'];
  /** SSE keep-alive comment interval. Default 15000 ms. */
  keepAliveMs?: number;
  /** Server-side cap for imported bundles. Default `MAX_STATE_BUNDLE_BYTES`. */
  maxImportBytes?: number;
}

const STATUS_CODE: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'limit_exceeded',
  415: 'bad_request',
  429: 'rate_limited',
};

function parseOrThrow<S extends z.ZodType>(schema: S, data: unknown, what: string, hideDetails = false): z.infer<S> {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || '(body)'))].slice(0, 8);
  const detail = hideDetails
    ? `check the fields: ${fields.join(', ')}`
    : result.error.issues
        .slice(0, 4)
        .map((issue) => `${issue.path.join('.') || '(body)'}: ${issue.message}`)
        .join('; ');
  throw new BotdeskError('bad_request', `Invalid ${what} (${detail}).`, 400);
}

class ByteLimit extends Transform {
  private seen = 0;
  constructor(private readonly limit: number) {
    super();
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void): void {
    this.seen += chunk.length;
    if (this.seen > this.limit) callback(new BotdeskError('limit_exceeded', `The upload is larger than ${this.limit} bytes.`, 413));
    else callback(null, chunk);
  }
}

export async function createComputerServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const { computer } = options;
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const maxImportBytes = options.maxImportBytes ?? MAX_STATE_BUNDLE_BYTES;
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: MAX_JSON_BODY_BYTES,
  });
  const openStreams = new Set<() => void>();

  // -- bodies ------------------------------------------------------------------------------------------------------
  // Own JSON parser: an empty body is "no body" (curl and proxies add the header to body-less calls), and a malformed
  // body is reported without any fragment of it, because V8's parse errors quote the text (fill-secret carries a secret).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: MAX_JSON_BODY_BYTES }, (_request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(text, (key, value: unknown) => (key === '__proto__' ? undefined : value)));
    } catch {
      done(new BotdeskError('bad_request', 'The request body is not valid JSON.', 400), undefined);
    }
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE_BYTES + 1024 }, (_request, body, done) => {
    done(null, body);
  });
  // State bundles are streamed to disk, never buffered: the parser hands the raw payload stream to the route.
  app.addContentTypeParser('application/gzip', (_request, payload, done) => {
    done(null, payload);
  });

  // -- authentication: everything except /health ----------------------------------------------------------------
  app.addHook('onRequest', async (request, reply) => {
    const route = request.url.split('?')[0];
    if (route === '/health') return;
    if (!isAuthorized(options.token, request.headers)) {
      return reply.code(401).header('www-authenticate', 'Bearer').send(errorBody('unauthorized', 'A valid computer token is required.'));
    }
    return undefined;
  });

  // -- errors ------------------------------------------------------------------------------------------------------
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof BotdeskError) {
      void reply.code(error.status).send(errorBody(error.code, error.message));
      return;
    }
    const status = typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err: { name: error.name, code: error.code } }, 'request failed');
      void reply.code(500).send(errorBody('internal', 'The computer could not process the request.'));
      return;
    }
    // Fastify's own client errors (bad JSON, body too large, wrong media type): the message never echoes the body.
    void reply.code(status).send(errorBody(STATUS_CODE[status] ?? 'bad_request', error.message.slice(0, 300)));
  });
  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send(errorBody('not_found', 'No such route.'));
  });

  const screenId = (request: FastifyRequest): string => String((request.params as { id?: string }).id ?? '');

  // -- liveness and status ---------------------------------------------------------------------------------------
  app.get('/health', async (): Promise<HealthBody> => ({ status: 'ok', protocol: PROTOCOL_VERSION }));
  app.get('/v1/status', async () => computer.serverStatus());
  app.post('/v1/start', async () => {
    await computer.start();
    return computer.serverStatus();
  });
  app.post('/v1/stop', async () => {
    await computer.stop();
    return computer.serverStatus();
  });

  // -- screens -----------------------------------------------------------------------------------------------------
  app.post('/v1/screens', async (request, reply) => {
    const body = parseOrThrow(openScreenBodySchema, request.body ?? {}, 'open-screen request');
    const info = await computer.openScreen(body);
    return reply.code(201).send(info);
  });
  app.get('/v1/screens', async () => ({ screens: await computer.listScreens() }));
  app.get('/v1/screens/:id', async (request) => computer.getScreen(screenId(request)));
  app.delete('/v1/screens/:id', async (request) => {
    await computer.closeScreen(screenId(request));
    return { ok: true };
  });

  const sendFrameBytes = (reply: FastifyReply, frame: Frame): FastifyReply =>
    reply
      .header('content-type', frame.mime)
      .header('cache-control', 'no-store')
      .header(HEADERS.width, String(frame.width))
      .header(HEADERS.height, String(frame.height))
      .header(HEADERS.seq, String(frame.seq))
      .header(HEADERS.timestamp, String(frame.ts))
      .send(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));

  app.get('/v1/screens/:id/screenshot', async (request, reply) => {
    const query = parseOrThrow(screenshotQuerySchema, request.query, 'screenshot query');
    const frame = await computer.screenshot(screenId(request), {
      ...(query.format ? { format: query.format } : {}),
      ...(query.quality !== undefined ? { quality: query.quality } : {}),
    });
    return sendFrameBytes(reply, frame);
  });
  app.post('/v1/screens/:id/act', async (request) => {
    const body = parseOrThrow(actBodySchema, request.body, 'act request');
    return computer.act(screenId(request), body.actions as unknown as ComputerAction[]);
  });
  app.get('/v1/screens/:id/page', async (request) => computer.pageInfo(screenId(request)));
  app.get('/v1/screens/:id/describe', async (request) => {
    const query = parseOrThrow(describeQuerySchema, request.query, 'describe query');
    return { target: await computer.describeAt(screenId(request), query.x, query.y) };
  });

  // -- semantic mode and secrets ---------------------------------------------------------------------------------
  app.get('/v1/screens/:id/snapshot', async (request) => {
    const query = parseOrThrow(snapshotQuerySchema, request.query, 'snapshot query');
    return computer.snapshot(screenId(request), {
      ...(query.depth !== undefined ? { depth: query.depth } : {}),
      ...(query.maxChars !== undefined ? { maxChars: query.maxChars } : {}),
    });
  });
  app.post('/v1/screens/:id/semantic', async (request) => {
    const body = parseOrThrow(semanticBodySchema, request.body, 'semantic request');
    return computer.semantic(screenId(request), body.action as unknown as SemanticAction);
  });
  app.post('/v1/screens/:id/extract', async (request) => {
    const body = parseOrThrow(extractBodySchema, request.body ?? {}, 'extract request');
    return computer.extract(screenId(request), body);
  });
  app.post('/v1/screens/:id/fill-secret', async (request) => {
    // The value is wrapped before anything else touches the body; failures never include what was sent.
    const body = parseOrThrow(fillSecretBodySchema, request.body, 'fill-secret request', true);
    const { value, ...rest } = body;
    return computer.fillSecret(screenId(request), { ...rest, value: new Secret(value) });
  });

  // -- take-over -----------------------------------------------------------------------------------------------------
  app.post('/v1/screens/:id/input', async (request) => {
    const event = parseOrThrow(humanInputSchema, request.body, 'input event');
    await computer.handleInput(screenId(request), event);
    return { ok: true };
  });
  app.post('/v1/screens/:id/controller', async (request) => {
    const body = parseOrThrow(controllerBodySchema, request.body, 'controller request');
    const id = screenId(request);
    await computer.getScreen(id); // 404 for an unknown screen
    computer.setController(id, body.controller);
    return computer.getScreen(id);
  });

  // -- live frames (SSE) -----------------------------------------------------------------------------------------
  app.get('/v1/screens/:id/frames', async (request, reply) => {
    const query = parseOrThrow(framesQuerySchema, request.query, 'frames query');
    const id = screenId(request);
    const info = await computer.getScreen(id);
    const fps = query.fps ?? 5;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const meta: FrameMetaEvent = { screenId: id, width: info.width, height: info.height, fps };
    raw.write(formatSse('meta', meta));

    let closed = false;
    let busy = false;
    let pending: Frame | undefined;
    const writeFrame = (frame: Frame): void => {
      if (closed) return;
      busy = !raw.write(formatSse('frame', encodeFrameEvent(frame), frame.seq));
      if (busy) {
        raw.once('drain', () => {
          busy = false;
          const next = pending;
          pending = undefined;
          if (next) writeFrame(next);
        });
      }
    };
    const unsubscribeFrames = computer.subscribeFrames(
      id,
      (frame) => {
        // A slow reader gets the newest frame once it drains, not a queue of stale ones.
        if (busy) pending = frame;
        else writeFrame(frame);
      },
      { fps, ...(query.quality !== undefined ? { quality: query.quality } : {}) },
    );
    const offEvents = computer.on((event) => {
      if (event.type === 'screen-closed' && event.screenId === id) finish('ended');
    });
    const keepAlive = setInterval(() => {
      if (!closed && !busy) raw.write(': keep-alive\n\n');
    }, keepAliveMs);
    keepAlive.unref?.();
    function finish(reason: 'ended' | 'client'): void {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      unsubscribeFrames();
      offEvents();
      openStreams.delete(closeNow);
      if (reason === 'ended') raw.write(formatSse('ended', {}));
      raw.end();
    }
    function closeNow(): void {
      finish('client');
    }
    openStreams.add(closeNow);
    request.raw.on('close', () => finish('client'));
  });

  // -- events (SSE stream or long-poll) ------------------------------------------------------------------------
  app.get('/v1/events', async (request, reply) => {
    const query = parseOrThrow(eventsQuerySchema, request.query, 'events query');
    const accept = String(request.headers.accept ?? '');
    const lastEventId = Number(request.headers['last-event-id']);
    if (!accept.includes('text/event-stream')) {
      const since = query.since ?? computer.events.latest;
      const abort = new AbortController();
      request.raw.on('close', () => abort.abort());
      const events = await computer.events.waitFor(since, query.waitMs ?? 0, abort.signal);
      return { events, next: events.length > 0 ? (events[events.length - 1]?.seq ?? since) : since };
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const since = Number.isFinite(lastEventId) ? lastEventId : (query.since ?? computer.events.latest);
    raw.write(formatSse('hello', { protocol: PROTOCOL_VERSION, seq: computer.events.latest }));
    let closed = false;
    const send = (seq: number, event: unknown): void => {
      if (!closed) raw.write(formatSse('computer', event, seq));
    };
    for (const envelope of computer.events.since(since)) send(envelope.seq, envelope.event);
    const off = computer.events.subscribe((envelope) => send(envelope.seq, envelope.event));
    const keepAlive = setInterval(() => {
      if (!closed) raw.write(': keep-alive\n\n');
    }, keepAliveMs);
    keepAlive.unref?.();
    const finish = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      off();
      openStreams.delete(finish);
      raw.end();
    };
    openStreams.add(finish);
    request.raw.on('close', finish);
  });

  // -- shell, files ------------------------------------------------------------------------------------------------
  app.post('/v1/exec', async (request) => {
    const body = parseOrThrow(execBodySchema, request.body, 'exec request');
    return computer.exec(body.command, {
      ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
      ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
      ...(body.env !== undefined ? { env: body.env } : {}),
    });
  });
  app.get('/v1/files', async (request, reply) => {
    const query = parseOrThrow(requiredPathQuerySchema, request.query, 'files query');
    const data = await computer.readFile(query.path);
    return reply.header('content-type', 'application/octet-stream').header('cache-control', 'no-store').send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  });
  app.put('/v1/files', async (request) => {
    const query = parseOrThrow(requiredPathQuerySchema, request.query, 'files query');
    const body = request.body;
    if (!(body instanceof Uint8Array)) throw new BotdeskError('bad_request', 'Send the file as application/octet-stream.', 400);
    await computer.writeFile(query.path, new Uint8Array(body));
    return { ok: true, size: body.byteLength };
  });
  app.get('/v1/files/list', async (request) => {
    const query = parseOrThrow(pathQuerySchema, request.query, 'files query');
    return { entries: await computer.listFiles(query.path) };
  });

  // -- state, network policy ---------------------------------------------------------------------------------------
  app.post('/v1/state/export', async (request, reply) => {
    const bundle = await computer.exportStateFile();
    const stream = createReadStream(bundle.path);
    const cleanup = (): void => {
      void bundle.cleanup();
    };
    stream.on('close', cleanup);
    request.raw.on('close', () => stream.destroy());
    return reply.header('content-type', 'application/gzip').header('content-length', String(bundle.size)).header('cache-control', 'no-store').send(stream);
  });
  app.post('/v1/state/import', async (request) => {
    const query = parseOrThrow(importStateQuerySchema, request.query, 'import query');
    const payload = request.body;
    if (!payload || typeof (payload as { pipe?: unknown }).pipe !== 'function') {
      throw new BotdeskError('bad_request', 'Send the state bundle as application/gzip.', 400);
    }
    const dir = path.join(computer.tmpDir, 'imports');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `upload-${Date.now()}-${Math.random().toString(16).slice(2)}.tar.gz`);
    try {
      await pipeline(payload as NodeJS.ReadableStream, new ByteLimit(maxImportBytes), createWriteStream(file, { mode: 0o600 }));
      return await computer.importStateFile(file, query.mode);
    } finally {
      await rm(file, { force: true });
    }
  });
  app.put('/v1/network-policy', async (request) => {
    const policy = parseOrThrow(networkPolicySchema, request.body, 'network policy');
    await computer.setNetworkPolicy(policy);
    return { networkPolicy: computer.getNetworkPolicy() };
  });

  app.addHook('onClose', async () => {
    for (const close of [...openStreams]) close();
  });

  return app;
}
