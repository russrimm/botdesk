import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { BotdeskError } from '@botdesk/shared';
import { mulawDecode, mulawEncode } from './audio';
import type { AudioFormat } from './provider';
import {
  createRealtimeClient,
  realtimeUrl,
  type RealtimeClient,
  type RealtimeHandlers,
  type RealtimeSessionConfig,
  type RealtimeToolCall,
  type RealtimeUsage,
} from './realtime-client';
import { FakeRealtimeServer, type FakeRealtimeOptions } from './testing';

type Json = Record<string, unknown>;

const CARRIER: AudioFormat = { encoding: 'mulaw', sampleRate: 8000 };
const CONFIG: RealtimeSessionConfig = {
  instructions: 'You are a phone assistant. Be brief.',
  tools: [{ name: 'end_call', description: 'Hang up.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } }],
  voice: 'alloy',
  autoResponse: false,
};

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds a scripted response open until the test says so. */
function gate(): { promise: Promise<void>; open(): void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function failure(work: Promise<unknown>): Promise<BotdeskError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof BotdeskError) return error;
    throw error;
  }
  throw new Error('Expected the operation to fail');
}

interface Log {
  audio: { chunk: Buffer; responseId: string; itemId: string }[];
  assistant: { text: string; responseId: string; itemId: string; interrupted: boolean }[];
  caller: { text: string; itemId: string }[];
  speech: string[];
  created: { responseId: string; tag?: string }[];
  done: { responseId: string; tag?: string; status: string; usage?: RealtimeUsage }[];
  tools: RealtimeToolCall[];
  errors: { error: Error; fatal: boolean }[];
  closes: { code: number; reason: string }[];
}

function recorder(extra: Partial<RealtimeHandlers> = {}): { log: Log; handlers: RealtimeHandlers } {
  const log: Log = { audio: [], assistant: [], caller: [], speech: [], created: [], done: [], tools: [], errors: [], closes: [] };
  const handlers: RealtimeHandlers = {
    onAudio: (chunk, info) => log.audio.push({ chunk, ...info }),
    onAssistantTranscript: (text, info) => log.assistant.push({ text, ...info }),
    onCallerTranscript: (text, info) => log.caller.push({ text, ...info }),
    onSpeechStarted: () => log.speech.push('started'),
    onSpeechStopped: () => log.speech.push('stopped'),
    onResponseCreated: (responseId, info) => log.created.push({ responseId, ...info }),
    onResponseDone: (info) => log.done.push(info),
    onToolCall: (call) => log.tools.push(call),
    onError: (error, info) => log.errors.push({ error, fatal: info.fatal }),
    onClose: (info) => log.closes.push(info),
    ...extra,
  };
  return { log, handlers };
}

const creates = (server: FakeRealtimeServer): Json[] => server.received.filter((event) => event['type'] === 'response.create');
const countOf = (server: FakeRealtimeServer, type: string): number => server.received.filter((event) => event['type'] === type).length;

interface Rig {
  server: FakeRealtimeServer;
  client: RealtimeClient;
  log: Log;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function rig(
  options: {
    audio?: 'g711_ulaw' | 'pcm16';
    config?: Partial<RealtimeSessionConfig>;
    server?: FakeRealtimeOptions;
    /** Handlers that replace the recording ones; they get the client and the log. */
    handlers?: (client: () => RealtimeClient, log: Log) => Partial<RealtimeHandlers>;
    connect?: boolean;
  } = {},
): Promise<Rig> {
  const server = await FakeRealtimeServer.start(options.server);
  cleanup.push(() => server.stop());
  const holder: { client?: RealtimeClient } = {};
  const recording = recorder();
  const { log } = recording;
  const handlers: RealtimeHandlers = { ...recording.handlers, ...options.handlers?.(() => holder.client as RealtimeClient, log) };
  const client = createRealtimeClient({
    endpoint: server.url,
    deployment: 'gpt-realtime-demo',
    tokenProvider: async () => server.token,
    carrierFormat: CARRIER,
    modelAudio: options.audio ?? 'g711_ulaw',
    config: { ...CONFIG, ...options.config },
    handlers,
  });
  holder.client = client;
  cleanup.push(() => client.close());
  if (options.connect !== false) await client.connect();
  return { server, client, log };
}

/** A model that is not the fake: it says exactly what a test tells it to, for protocol corners the fake does not produce. */
class RawModel {
  static async start(options: { greet?: boolean; confirm?: boolean } = {}): Promise<RawModel> {
    const model = new RawModel(options);
    await new Promise<void>((resolve) => model.#server.once('listening', resolve));
    cleanup.push(() => model.stop());
    return model;
  }

  readonly received: Json[] = [];
  readonly sockets = new Set<WebSocket>();
  onEvent: ((event: Json) => void) | undefined;
  readonly #server: WebSocketServer;

  private constructor(options: { greet?: boolean; confirm?: boolean }) {
    this.#server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.#server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      if (options.greet !== false) this.send({ type: 'session.created', session: {} });
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as Json;
        this.received.push(event);
        if (event['type'] === 'session.update' && options.confirm !== false && this.received.filter((e) => e['type'] === 'session.update').length === 1) {
          this.send({ type: 'session.updated', session: event['session'] });
        }
        this.onEvent?.(event);
      });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  send(event: Json): void {
    for (const socket of this.sockets) socket.send(JSON.stringify(event));
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

async function rawRig(
  options: {
    audio?: 'g711_ulaw' | 'pcm16';
    model?: Parameters<typeof RawModel.start>[0];
    connect?: boolean;
    handlers?: (client: () => RealtimeClient, log: Log) => Partial<RealtimeHandlers>;
  } = {},
) {
  const model = await RawModel.start(options.model);
  const recording = recorder();
  const { log } = recording;
  const holder: { client?: RealtimeClient } = {};
  const client = createRealtimeClient({
    endpoint: model.url,
    deployment: 'demo',
    tokenProvider: async () => 'raw-test-token',
    carrierFormat: CARRIER,
    modelAudio: options.audio ?? 'g711_ulaw',
    config: CONFIG,
    handlers: { ...recording.handlers, ...options.handlers?.(() => holder.client as RealtimeClient, log) },
    connectTimeoutMs: 1000,
  });
  holder.client = client;
  cleanup.push(() => client.close());
  if (options.connect !== false) await client.connect();
  return { model, client, log };
}

const response = (id: string, extra: Json = {}): Json => ({ id, object: 'realtime.response', status: 'in_progress', output: [], metadata: null, ...extra });

// -- the endpoint --------------------------------------------------------------------------------------------------------

describe('realtimeUrl', () => {
  it('builds the GA WebSocket URL for a resource endpoint', () => {
    const wanted = 'wss://my-resource.cognitiveservices.azure.com/openai/v1/realtime?model=gpt-rt';
    for (const endpoint of [
      'https://my-resource.cognitiveservices.azure.com',
      'https://my-resource.cognitiveservices.azure.com/',
      'https://my-resource.cognitiveservices.azure.com//',
      'https://my-resource.cognitiveservices.azure.com/openai/v1',
      'https://my-resource.cognitiveservices.azure.com/openai/v1/',
      'https://my-resource.cognitiveservices.azure.com/openai/v1/realtime',
      'https://my-resource.cognitiveservices.azure.com/openai/v1/realtime/',
      'https://my-resource.cognitiveservices.azure.com/?api-version=2025-04-01#x',
      '  https://my-resource.cognitiveservices.azure.com/  ',
      'wss://my-resource.cognitiveservices.azure.com',
    ]) {
      expect(realtimeUrl(endpoint, 'gpt-rt'), endpoint).toBe(wanted);
    }
    expect(realtimeUrl('https://x.openai.azure.com:8443', 'd')).toBe('wss://x.openai.azure.com:8443/openai/v1/realtime?model=d');
    expect(realtimeUrl('https://gateway.example.com/azure/', 'd')).toBe('wss://gateway.example.com/azure/openai/v1/realtime?model=d');
    expect(realtimeUrl('https://x.openai.azure.com', 'my deploy&x')).toBe('wss://x.openai.azure.com/openai/v1/realtime?model=my+deploy%26x');
  });

  it('never sends the model an api-version', () => {
    expect(realtimeUrl('https://x.openai.azure.com', 'd')).not.toContain('api-version');
  });

  it('maps http to ws for loopback hosts only', () => {
    expect(realtimeUrl('http://127.0.0.1:4321', 'd')).toBe('ws://127.0.0.1:4321/openai/v1/realtime?model=d');
    expect(realtimeUrl('http://localhost', 'd')).toBe('ws://localhost/openai/v1/realtime?model=d');
    expect(realtimeUrl('http://[::1]:9', 'd')).toBe('ws://[::1]:9/openai/v1/realtime?model=d');
    for (const endpoint of ['http://realtime.example.com', 'ws://realtime.example.com', 'http://10.0.0.5', 'http://127.0.0.1.example.com', 'ftp://x.example.com', 'not a url', '']) {
      expect(() => realtimeUrl(endpoint, 'd'), endpoint).toThrow(BotdeskError);
    }
  });

  it('refuses credentials in the endpoint and an empty deployment', () => {
    expect(() => realtimeUrl('https://user:secret@x.openai.azure.com', 'd')).toThrow(/credentials/);
    expect(() => realtimeUrl('https://x.openai.azure.com', '  ')).toThrow(/deployment/);
  });
});

// -- connecting -----------------------------------------------------------------------------------------------------------

describe('connect', () => {
  it('opens /openai/v1/realtime?model=<deployment> with the bearer token and nothing else', async () => {
    const { server } = await rig();
    expect(server.handshakes).toEqual([{ path: '/openai/v1/realtime', query: { model: 'gpt-realtime-demo' }, authorization: `Bearer ${server.token}` }]);
    expect(server.connections).toBe(1);
  });

  it('asks for a fresh token on every connection', async () => {
    const server = await FakeRealtimeServer.start();
    cleanup.push(() => server.stop());
    let calls = 0;
    for (let i = 0; i < 2; i += 1) {
      const client = createRealtimeClient({
        endpoint: server.url,
        deployment: 'd',
        tokenProvider: async () => {
          calls += 1;
          return server.token;
        },
        carrierFormat: CARRIER,
        modelAudio: 'g711_ulaw',
        config: CONFIG,
        handlers: recorder().handlers,
      });
      cleanup.push(() => client.close());
      await client.connect();
    }
    expect(calls).toBe(2);
  });

  it('configures the session once, after session.created, and resolves after session.updated', async () => {
    const { server } = await rig();
    expect(server.received.map((event) => event['type'])).toEqual(['session.update']);
    expect(server.sessionConfig).toBeDefined();
  });

  it('sends the GA session for mu-law with a transcription deployment', async () => {
    const { server } = await rig({ config: { transcriptionModel: 'gpt-4o-transcribe-deployment' } });
    expect(server.sessionConfig).toEqual({
      type: 'realtime',
      instructions: CONFIG.instructions,
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          transcription: { model: 'gpt-4o-transcribe-deployment' },
          turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500, create_response: false, interrupt_response: true },
        },
        output: { format: { type: 'audio/pcmu' }, voice: 'alloy' },
      },
      tools: [{ type: 'function', name: 'end_call', description: 'Hang up.', parameters: CONFIG.tools[0]?.parameters }],
      tool_choice: 'auto',
    });
  });

  it('sends the GA session for PCM16 without a transcription model, with the tuning it was given', async () => {
    const { server } = await rig({
      audio: 'pcm16',
      config: { turnDetection: { threshold: 0.7, prefixPaddingMs: 100, silenceDurationMs: 800 }, autoResponse: true, tools: [], voice: 'marin' },
    });
    expect(server.sessionConfig).toEqual({
      type: 'realtime',
      instructions: CONFIG.instructions,
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          turn_detection: { type: 'server_vad', threshold: 0.7, prefix_padding_ms: 100, silence_duration_ms: 800, create_response: true, interrupt_response: true },
        },
        output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin' },
      },
      tools: [],
      tool_choice: 'auto',
    });
    expect(server.sessionConfig).not.toHaveProperty('audio.input.transcription');
  });

  it('refuses a cleartext endpoint to a real host before it asks for a token', () => {
    let asked = false;
    expect(() =>
      createRealtimeClient({
        endpoint: 'http://realtime.example.com',
        deployment: 'd',
        tokenProvider: async () => {
          asked = true;
          return 'secret-token';
        },
        carrierFormat: CARRIER,
        modelAudio: 'g711_ulaw',
        config: CONFIG,
        handlers: recorder().handlers,
      }),
    ).toThrow(/https/);
    expect(asked).toBe(false);
  });

  it('refuses a carrier format it cannot convert', () => {
    expect(() =>
      createRealtimeClient({
        endpoint: 'https://x.openai.azure.com',
        deployment: 'd',
        tokenProvider: async () => 'token',
        carrierFormat: { encoding: 'alaw', sampleRate: 8000 },
        modelAudio: 'pcm16',
        config: CONFIG,
        handlers: recorder().handlers,
      }),
    ).toThrow(/only mu-law at 8000 Hz/);
  });

  it('rejects a refused handshake without the token in the message, and never calls onClose', async () => {
    const server = await FakeRealtimeServer.start({ token: 'the-right-secret-token' });
    cleanup.push(() => server.stop());
    const { log, handlers } = recorder();
    const wrong = 'a-wrong-secret-token-123';
    const client = createRealtimeClient({
      endpoint: server.url,
      deployment: 'd',
      tokenProvider: async () => wrong,
      carrierFormat: CARRIER,
      modelAudio: 'g711_ulaw',
      config: CONFIG,
      handlers,
    });
    const error = await failure(client.connect());
    expect(error).toMatchObject({ code: 'internal', status: 502 });
    expect(error.message).toBe("The voice model rejected the hub's credentials (HTTP 401)");
    expect(JSON.stringify({ m: error.message, d: error.details, s: error.stack })).not.toContain(wrong);
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain('the-right-secret-token');
    expect(server.handshakes).toEqual([{ path: '/openai/v1/realtime', query: { model: 'd' }, authorization: `Bearer ${wrong}` }]);
    expect(server.connections).toBe(0);
    await settle();
    expect(log.closes).toEqual([]);
    expect(log.errors).toEqual([]);
    // The client is spent: asking again gives the same answer, it does not try again on its own.
    expect(await failure(client.connect())).toBe(error);
    expect(server.handshakes).toHaveLength(1);
  });

  it('says what went wrong for a missing deployment, without guessing', async () => {
    const server = await FakeRealtimeServer.start();
    cleanup.push(() => server.stop());
    const client = createRealtimeClient({
      endpoint: `${server.url}/wrong-prefix`,
      deployment: 'd',
      tokenProvider: async () => server.token,
      carrierFormat: CARRIER,
      modelAudio: 'g711_ulaw',
      config: CONFIG,
      handlers: recorder().handlers,
    });
    expect((await failure(client.connect())).message).toBe('The voice model endpoint or deployment was not found (HTTP 404)');
  });

  it('fails cleanly when the token cannot be had or cannot be put in a header', async () => {
    const server = await FakeRealtimeServer.start();
    cleanup.push(() => server.stop());
    const make = (tokenProvider: () => Promise<string>) =>
      createRealtimeClient({ endpoint: server.url, deployment: 'd', tokenProvider, carrierFormat: CARRIER, modelAudio: 'g711_ulaw', config: CONFIG, handlers: recorder().handlers });
    const broken = await failure(make(async () => Promise.reject(new Error('AADSTS70011 secret detail'))).connect());
    expect(broken.message).toBe('Could not get an access token for the voice model');
    const injected = await failure(make(async () => 'good\r\nX-Evil: 1').connect());
    expect(injected.message).toBe('The access token for the voice model is not usable');
    expect(injected.message).not.toContain('Evil');
    expect((await failure(make(async () => '').connect())).code).toBe('internal');
    expect(server.handshakes).toEqual([]);
  });

  it('times out when the service never sends session.created, and closes the socket', async () => {
    const model = await RawModel.start({ greet: false });
    const { log, handlers } = recorder();
    const client = createRealtimeClient({
      endpoint: model.url,
      deployment: 'd',
      tokenProvider: async () => 'raw-test-token',
      carrierFormat: CARRIER,
      modelAudio: 'g711_ulaw',
      config: CONFIG,
      handlers,
      connectTimeoutMs: 150,
    });
    const started = Date.now();
    const error = await failure(client.connect());
    expect(error).toMatchObject({ code: 'internal', status: 504, message: 'Timed out connecting to the voice model' });
    expect(Date.now() - started).toBeLessThan(10_000);
    await until(() => model.sockets.size === 0, 'the socket to be closed');
    expect(log.closes).toEqual([]);
  });

  it('times out when the handshake itself never completes', async () => {
    const hang = createServer();
    hang.on('upgrade', () => undefined);
    await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
      hang.closeAllConnections();
      hang.close();
    });
    const client = createRealtimeClient({
      endpoint: `http://127.0.0.1:${(hang.address() as AddressInfo).port}`,
      deployment: 'd',
      tokenProvider: async () => 'raw-test-token',
      carrierFormat: CARRIER,
      modelAudio: 'g711_ulaw',
      config: CONFIG,
      handlers: recorder().handlers,
      connectTimeoutMs: 120,
    });
    expect((await failure(client.connect())).status).toBe(504);
  });

  it('reports a service that is not there', async () => {
    const server = await FakeRealtimeServer.start();
    const url = server.url;
    await server.stop();
    const client = createRealtimeClient({ endpoint: url, deployment: 'd', tokenProvider: async () => 'raw-test-token', carrierFormat: CARRIER, modelAudio: 'g711_ulaw', config: CONFIG, handlers: recorder().handlers, connectTimeoutMs: 2000 });
    expect((await failure(client.connect())).message).toMatch(/^Could not connect to the voice model( \(ECONNREFUSED\))?$/);
  });

  it('rejects, with the service\'s reason, when the session configuration is refused', async () => {
    const model = await RawModel.start({ confirm: false });
    model.onEvent = (event) => {
      if (event['type'] === 'session.update') model.send({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_value', message: "Unsupported audio format 'audio/pcmu'.\nTry pcm." } });
    };
    const client = createRealtimeClient({ endpoint: model.url, deployment: 'd', tokenProvider: async () => 'raw-test-token', carrierFormat: CARRIER, modelAudio: 'g711_ulaw', config: CONFIG, handlers: recorder().handlers, connectTimeoutMs: 1000 });
    const error = await failure(client.connect());
    expect(error.message).toBe("The voice model refused the session configuration: invalid_value: Unsupported audio format 'audio/pcmu'. Try pcm.");
    await until(() => model.sockets.size === 0, 'the socket to be closed');
  });

  it('rejects, and closes the socket, when the service hangs up during the setup', async () => {
    const model = await RawModel.start({ confirm: false });
    model.onEvent = () => [...model.sockets].forEach((socket) => socket.close(1011, 'overloaded'));
    const client = createRealtimeClient({ endpoint: model.url, deployment: 'd', tokenProvider: async () => 'raw-test-token', carrierFormat: CARRIER, modelAudio: 'g711_ulaw', config: CONFIG, handlers: recorder().handlers, connectTimeoutMs: 1000 });
    expect((await failure(client.connect())).message).toBe('The voice model closed the connection before it was ready (code 1011)');
  });

  it('can be closed while it connects, and connects once however often it is asked', async () => {
    const model = await RawModel.start({ greet: false });
    const client = createRealtimeClient({ endpoint: model.url, deployment: 'd', tokenProvider: async () => 'raw-test-token', carrierFormat: CARRIER, modelAudio: 'g711_ulaw', config: CONFIG, handlers: recorder().handlers, connectTimeoutMs: 3000 });
    const first = client.connect();
    expect(client.connect()).toBe(first);
    await until(() => model.sockets.size === 1, 'the socket');
    client.close();
    expect((await failure(first)).code).toBe('conflict');
    await until(() => model.sockets.size === 0, 'the socket to be closed');

    const idle = createRealtimeClient({ endpoint: model.url, deployment: 'd', tokenProvider: async () => 'raw-test-token', carrierFormat: CARRIER, modelAudio: 'g711_ulaw', config: CONFIG, handlers: recorder().handlers });
    idle.close();
    expect((await failure(idle.connect())).code).toBe('conflict');
  });
});

// -- audio ------------------------------------------------------------------------------------------------------------------

describe('audio', () => {
  it('passes mu-law through both ways when the model speaks mu-law', async () => {
    const { server, client, log } = await rig();
    const frame = Buffer.from(Array.from({ length: 160 }, (_, i) => i));
    client.appendAudio(frame);
    client.appendAudio(Buffer.alloc(0));
    await until(() => server.audioChunks.length === 1, 'audio at the model');
    expect(server.audioChunks[0]).toEqual(frame);
    expect(server.audioBytes).toBe(160);

    client.createResponse();
    await until(() => log.done.length === 1, 'the response');
    expect(log.audio.length).toBe(5);
    expect(log.audio.every((entry) => entry.chunk.length === 160 && entry.chunk.every((byte) => byte === 0x7f))).toBe(true);
    expect(log.audio[0]).toMatchObject({ responseId: log.created[0]?.responseId, itemId: expect.stringMatching(/^item_/) });
  });

  it('converts to 24 kHz PCM16 for the model and back to 8 kHz mu-law for the carrier', async () => {
    const { server, client, log } = await rig({ audio: 'pcm16' });
    const tone = Int16Array.from({ length: 800 }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 1000 * i) / 8000)));
    client.appendAudio(mulawEncode(tone).subarray(0, 160));
    client.appendAudio(mulawEncode(tone).subarray(160));
    await until(() => server.audioBytes === 4800, 'converted audio');
    expect(server.audioChunks.map((chunk) => chunk.length)).toEqual([960, 3840]);
    // 1 kHz stays 1 kHz: the zero crossings of the 24 kHz signal are 12 samples apart.
    const pcm = Buffer.concat(server.audioChunks);
    const samples = Int16Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2));
    const crossings = samples.slice(240).reduce((count, sample, i, all) => count + (i > 0 && (all[i - 1] ?? 0) < 0 !== sample < 0 ? 1 : 0), 0);
    expect(crossings).toBeGreaterThan(170);
    expect(crossings).toBeLessThan(190);

    client.createResponse();
    await until(() => log.done.length === 1, 'the response');
    // The fake sent 100 ms of 24 kHz silence in 20 ms chunks; the carrier gets 8 kHz mu-law silence.
    expect(log.audio.length).toBe(5);
    expect(log.audio.every((entry) => entry.chunk.length === 160 && entry.chunk.every((byte) => byte === 0xff))).toBe(true);
    expect(Array.from(mulawDecode(log.audio[0]?.chunk ?? Buffer.alloc(0))).every((sample) => sample === 0)).toBe(true);
  });

  it('drops audio before it is connected and after it is closed, silently', async () => {
    const early = await rig({ connect: false });
    early.client.appendAudio(Buffer.alloc(160, 0x55));
    await early.client.connect();
    await settle();
    expect(early.server.audioChunks).toEqual([]);

    const { server, client, log } = await rig();
    client.appendAudio(Buffer.alloc(160, 1));
    client.close();
    client.appendAudio(Buffer.alloc(160, 2));
    await until(() => log.closes.length === 1, 'close');
    client.appendAudio(Buffer.alloc(160, 3));
    await settle();
    expect(server.audioChunks).toEqual([Buffer.alloc(160, 1)]);
  });

  it('starts every response with a clean output stream', async () => {
    const { model, log } = await rawRig({ audio: 'pcm16' });
    const delta = (bytes: Buffer, n: number): Json => ({ type: 'response.output_audio.delta', response_id: `resp_${n}`, item_id: `item_${n}`, delta: bytes.toString('base64') });
    model.send({ type: 'response.created', response: response('resp_1') });
    // 961 bytes: 480 whole samples and one stray byte, which belongs to nothing.
    model.send(delta(Buffer.alloc(961, 0x01), 1));
    model.send({ type: 'response.done', response: response('resp_1', { status: 'completed' }) });
    model.send({ type: 'response.created', response: response('resp_2') });
    model.send(delta(Buffer.alloc(960), 2));
    await until(() => log.audio.length === 2, 'both chunks');
    // Silence in, silence out: had the stray byte or the filter history of the first response been carried over, the
    // first samples of the second would not be silence.
    expect(log.audio[1]?.chunk.every((byte) => byte === 0xff)).toBe(true);
    expect(log.audio[1]?.chunk).toHaveLength(160);
  });
});

// -- responses -----------------------------------------------------------------------------------------------------------------

describe('one response at a time', () => {
  it('asks for a response and echoes the tag and instructions', async () => {
    const { server, client, log } = await rig();
    client.createResponse({ instructions: 'Say you are an AI assistant.', tag: 'disclosure' });
    await until(() => log.done.length === 1, 'the response');
    const sent = creates(server)[0];
    expect(sent).toEqual({ type: 'response.create', event_id: expect.any(String), response: { instructions: 'Say you are an AI assistant.', metadata: { tag: 'disclosure' } } });
    expect(log.created).toEqual([{ responseId: expect.any(String), tag: 'disclosure' }]);
    expect(log.done[0]).toMatchObject({ status: 'completed', tag: 'disclosure' });
    expect(log.assistant).toEqual([{ text: 'OK.', responseId: log.created[0]?.responseId, itemId: expect.any(String), interrupted: false }]);

    client.createResponse();
    await until(() => log.done.length === 2, 'the second response');
    expect(creates(server)[1]).not.toHaveProperty('response');
    expect(log.created[1]).not.toHaveProperty('tag');
    expect(log.errors).toEqual([]);
  });

  it('queues the newest request while a response runs and sends it when that one is done', async () => {
    const { server, client, log } = await rig();
    const running = gate();
    server.respond(async (r) => {
      // The response stays active until the test lets go of it.
      await running.promise;
      r.say('First.');
    });
    server.respond((r) => r.say('Third.'));
    client.createResponse({ tag: 'a' });
    await until(() => log.created.length === 1, 'the first response');
    client.createResponse({ tag: 'b' });
    client.createResponse({ tag: 'c' });
    await settle();
    expect(creates(server)).toHaveLength(1);
    running.open();
    await until(() => log.done.length === 2, 'both responses');
    expect(creates(server).map((event) => (event['response'] as Json | undefined)?.['metadata'])).toEqual([{ tag: 'a' }, { tag: 'c' }]);
    expect(log.done.map((entry) => entry.tag)).toEqual(['a', 'c']);
    expect(log.assistant.map((entry) => entry.text)).toEqual(['First.', 'Third.']);
    // The fake errors when the one-response rule is broken: it never was.
    expect(log.errors).toEqual([]);
  });

  it('does not send a second request in the moment before response.created arrives', async () => {
    const { server, client, log } = await rig();
    client.createResponse({ tag: 'x' });
    client.createResponse({ tag: 'y' });
    expect(creates(server).length).toBeLessThanOrEqual(1);
    await until(() => log.done.length === 2, 'both responses');
    expect(log.done.map((entry) => entry.tag)).toEqual(['x', 'y']);
    expect(log.errors).toEqual([]);
  });

  it('may ask for a response from inside onResponseDone', async () => {
    let asked = false;
    const { server, client, log } = await rig({
      handlers: (get) => ({
        onResponseDone: (info) => {
          asked ||= info.tag === 'first';
          if (info.tag === 'first') get().createResponse({ tag: 'follow-up' });
        },
      }),
    });
    client.createResponse({ tag: 'first' });
    await until(() => countOf(server, 'response.create') === 2 && asked, 'the follow-up');
    await until(() => log.created.length === 2, 'the follow-up response');
    expect(creates(server).map((event) => (event['response'] as Json)['metadata'])).toEqual([{ tag: 'first' }, { tag: 'follow-up' }]);
    expect(log.errors).toEqual([]);
  });

  it('queues its request behind a response that server VAD started', async () => {
    const { server, client, log } = await rig({ config: { autoResponse: true } });
    const running = gate();
    server.respond(async (r) => {
      await running.promise;
      r.say('Automatic answer.');
    });
    await server.hear('are you there?');
    await until(() => log.created.length === 1, 'the automatic response');
    client.createResponse({ tag: 'mine' });
    await settle();
    expect(creates(server)).toHaveLength(0);
    running.open();
    await until(() => log.done.length === 2, 'both responses');
    expect(log.done.map((entry) => entry.tag)).toEqual([undefined, 'mine']);
    expect(log.errors).toEqual([]);
  });

  it('requeues its own request, and reports the error, when server VAD started a response first', async () => {
    const { model, client, log } = await rawRig();
    client.createResponse({ tag: 'mine' });
    await until(() => model.received.some((event) => event['type'] === 'response.create'), 'response.create');
    const create = model.received.find((event) => event['type'] === 'response.create');
    // VAD got there first: its response is created, then ours is refused.
    model.send({ type: 'response.created', response: response('resp_vad') });
    model.send({ type: 'error', error: { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'busy', event_id: create?.['event_id'] } });
    await until(() => log.errors.length === 1, 'the error');
    expect(log.errors[0]?.error.message).toBe('The voice model reported an error: conversation_already_has_active_response: busy');
    expect(model.received.filter((event) => event['type'] === 'response.create')).toHaveLength(1);
    model.send({ type: 'response.done', response: response('resp_vad', { status: 'completed' }) });
    await until(() => model.received.filter((event) => event['type'] === 'response.create').length === 2, 'the retry');
    expect((model.received.filter((event) => event['type'] === 'response.create')[1]?.['response'] as Json)['metadata']).toEqual({ tag: 'mine' });
  });

  it('does not wedge when a response.create is refused for another reason', async () => {
    const { model, client, log } = await rawRig();
    client.createResponse({ tag: 'one' });
    client.createResponse({ tag: 'two' });
    await until(() => model.received.some((event) => event['type'] === 'response.create'), 'response.create');
    const first = model.received.find((event) => event['type'] === 'response.create');
    model.send({ type: 'error', error: { type: 'server_error', code: 'internal_error', message: 'try again', event_id: first?.['event_id'] } });
    await until(() => model.received.filter((event) => event['type'] === 'response.create').length === 2, 'the queued request');
    expect(log.errors).toHaveLength(1);
  });
});

describe('barge-in', () => {
  it('cancels only a response that is running, and reports the cut-off transcript as interrupted', async () => {
    const { server, client, log } = await rig();
    client.cancelResponse();
    await settle();
    expect(countOf(server, 'response.cancel')).toBe(0);

    server.respond((r) => {
      r.say('This is a long answer', { ms: 2000 });
      r.wait(5000);
    });
    client.createResponse();
    await until(() => log.audio.length === 100, 'the audio');
    const itemId = log.audio[0]?.itemId ?? '';
    client.cancelResponse();
    await until(() => log.done.length === 1, 'the end of the response');
    expect(log.done[0]?.status).toBe('cancelled');
    expect(countOf(server, 'response.cancel')).toBe(1);
    expect(server.received.find((event) => event['type'] === 'response.cancel')).toMatchObject({ response_id: log.created[0]?.responseId });
    // The service never finished the transcript of the cut-off item: what the deltas said is what we report.
    expect(log.assistant).toEqual([{ text: 'This is a long answer', responseId: log.created[0]?.responseId, itemId, interrupted: true }]);

    client.truncate(itemId, 500);
    client.cancelResponse();
    await until(() => countOf(server, 'conversation.item.truncate') === 1, 'truncate');
    expect(server.received.find((event) => event['type'] === 'conversation.item.truncate')).toEqual({ type: 'conversation.item.truncate', item_id: itemId, content_index: 0, audio_end_ms: 500 });
    await settle();
    expect(countOf(server, 'response.cancel')).toBe(1);
    expect(log.errors).toEqual([]);
  });

  it('drops the benign errors of a barge-in race, but reports every other one', async () => {
    const { server, client, log } = await rig();
    client.truncate('item_that_is_not_there', 100);
    await until(() => countOf(server, 'conversation.item.truncate') === 1, 'truncate');
    await settle();
    expect(log.errors).toEqual([]);

    server.sendError('response_cancel_not_active', 'nothing to cancel');
    server.sendError('item_truncate_invalid_item_id', 'no such item');
    server.sendError('rate_limit_exceeded', 'Slow down.\u0007 Token abc');
    await until(() => log.errors.length === 1, 'the one reported error');
    await settle();
    expect(log.errors).toHaveLength(1);
    expect(log.errors[0]?.fatal).toBe(false);
    expect(log.errors[0]?.error).toBeInstanceOf(BotdeskError);
    expect(log.errors[0]?.error).toMatchObject({ code: 'model_error', status: 502, details: { code: 'rate_limit_exceeded' } });
    expect(log.errors[0]?.error.message).toBe('The voice model reported an error: rate_limit_exceeded: Slow down. Token abc');
  });

  it('works through the race the hub runs into: speech starts, the hub cancels and truncates, the service already did', async () => {
    const { server, client, log } = await rig({
      handlers: (get, recorded) => ({
        onSpeechStarted: () => {
          recorded.speech.push('started');
          get().cancelResponse();
          get().truncate(recorded.audio[0]?.itemId ?? 'item_unknown', 200);
        },
      }),
    });
    server.respond((r) => {
      r.say('Let me tell you a long story', { ms: 1000 });
      r.wait(5000);
    });
    client.createResponse();
    await until(() => log.audio.length === 50, 'the assistant to be speaking');
    await server.hear('Hello?', { transcribe: false });
    await until(() => log.done.length === 1, 'the interrupted response');
    expect(log.done[0]?.status).toBe('cancelled');
    expect(log.speech).toEqual(['started', 'stopped']);
    // The service had already stopped the response when the hub's cancel arrived: not an error to the hub.
    await until(() => countOf(server, 'response.cancel') === 1, 'the hub cancel');
    await settle(100);
    expect(log.errors).toEqual([]);
    expect(log.assistant).toEqual([{ text: 'Let me tell you a long story', responseId: log.created[0]?.responseId, itemId: expect.any(String), interrupted: true }]);
  });
});

describe('what the other party says', () => {
  it('reports speech and the transcript, and answers on its own only when asked to', async () => {
    const { server, client, log } = await rig({ config: { transcriptionModel: 'transcribe' } });
    await server.hear('Hello, who is this?');
    await until(() => log.caller.length === 1, 'the transcript');
    expect(log.speech).toEqual(['started', 'stopped']);
    expect(log.caller).toEqual([{ text: 'Hello, who is this?', itemId: expect.stringMatching(/^item_/) }]);
    await settle();
    expect(log.created).toEqual([]);

    client.setAutoResponse(true);
    await until(() => countOf(server, 'session.update') === 2, 'the update');
    expect(server.sessionConfig).toEqual({
      type: 'realtime',
      audio: { input: { turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500, create_response: true, interrupt_response: true } } },
    });
    await server.hear('Anyone there?');
    await until(() => log.done.length === 1, 'the automatic answer');
    expect(log.created[0]).not.toHaveProperty('tag');

    client.setAutoResponse(false);
    await until(() => countOf(server, 'session.update') === 3, 'the update');
    await server.hear('Hello?');
    await settle(100);
    expect(log.created).toHaveLength(1);
    expect(log.caller.map((entry) => entry.text)).toEqual(['Hello, who is this?', 'Anyone there?', 'Hello?']);
  });

  it('keeps the tuning when it flips auto-response', async () => {
    const { server, client } = await rig({ config: { turnDetection: { threshold: 0.9 }, autoResponse: true } });
    client.setAutoResponse(false);
    await until(() => countOf(server, 'session.update') === 2, 'the update');
    expect(server.sessionConfig).toMatchObject({ audio: { input: { turn_detection: { threshold: 0.9, create_response: false } } } });
  });

  it('skips a missing or empty transcript', async () => {
    const { server, log } = await rig();
    await server.hear('Words.', { transcribe: false });
    await server.hear('   ');
    await settle(100);
    expect(log.caller).toEqual([]);
    expect(log.speech).toEqual(['started', 'stopped', 'started', 'stopped']);
  });

  it('adds a note from the hub to the conversation without a response', async () => {
    const { server, client, log } = await rig();
    client.addSystemMessage('The owner answered: yes.');
    await until(() => countOf(server, 'conversation.item.create') === 1, 'the note');
    expect(server.received.find((event) => event['type'] === 'conversation.item.create')).toEqual({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'The owner answered: yes.' }] },
    });
    await settle();
    expect(log.created).toEqual([]);
    expect(log.errors).toEqual([]);
  });
});

describe('tools', () => {
  it('reports a tool call once, takes the output and lets the model continue', async () => {
    const { server, client, log } = await rig();
    server.respond((r) => {
      r.say('Let me hang up.');
      r.toolCall('end_call', { reason: 'done' });
      // The response goes on a moment, so the hub answers while it is still running, like in a call.
      r.wait(400);
    });
    server.respond((r) => r.say('Goodbye.'));
    client.createResponse();
    await until(() => log.tools.length === 1, 'the tool call');
    expect(log.tools[0]).toEqual({ callId: expect.stringMatching(/^call_/), name: 'end_call', arguments: '{"reason":"done"}' });
    client.submitToolOutput(log.tools[0]?.callId ?? '', '{"ok":true}', { respond: true });
    await until(() => log.done.length === 2, 'the continuation');
    expect(log.tools).toHaveLength(1);
    expect(server.received.find((event) => event['type'] === 'conversation.item.create')).toEqual({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: log.tools[0]?.callId, output: '{"ok":true}' },
    });
    expect(log.assistant.map((entry) => entry.text)).toEqual(['Let me hang up.', 'Goodbye.']);
    expect(creates(server)).toHaveLength(2);
    expect(log.errors).toEqual([]);
  });

  it('stays quiet after a tool output when it is not asked to respond', async () => {
    const { server, client, log } = await rig();
    server.respond((r) => r.toolCall('end_call', { reason: 'x' }));
    client.createResponse();
    await until(() => log.done.length === 1, 'the response');
    client.submitToolOutput(log.tools[0]?.callId ?? '', 'noted', { respond: false });
    client.submitToolOutput(log.tools[0]?.callId ?? '', 'noted twice');
    await settle(100);
    expect(creates(server)).toHaveLength(1);
    expect(countOf(server, 'conversation.item.create')).toBe(2);
    expect(log.errors).toEqual([]);
  });

  it('reports a tool call that only shows up in response.done, and not twice', async () => {
    const { model, log } = await rawRig();
    const call = { id: 'item_1', type: 'function_call', name: 'press_keys', call_id: 'call_1', arguments: '{"digits":"1"}' };
    model.send({ type: 'response.created', response: response('resp_1') });
    model.send({ type: 'response.done', response: response('resp_1', { status: 'completed', output: [call] }) });
    model.send({ type: 'response.created', response: response('resp_2') });
    model.send({ type: 'response.output_item.done', item: { ...call, id: 'item_2', call_id: 'call_2', name: 'end_call', arguments: '{}' } });
    model.send({ type: 'response.done', response: response('resp_2', { status: 'completed', output: [{ ...call, call_id: 'call_2', name: 'end_call', arguments: '{}' }] }) });
    await until(() => log.done.length === 2, 'both responses');
    expect(log.tools).toEqual([
      { callId: 'call_1', name: 'press_keys', arguments: '{"digits":"1"}' },
      { callId: 'call_2', name: 'end_call', arguments: '{}' },
    ]);
  });

  it('ignores output items that are not function calls', async () => {
    const { model, log } = await rawRig();
    model.send({ type: 'response.output_item.done', item: { id: 'item_1', type: 'message', role: 'assistant', content: [] } });
    model.send({ type: 'response.output_item.done', item: { id: 'item_2', type: 'function_call', name: 'x' } });
    model.send({ type: 'response.output_item.done' });
    await settle(60);
    expect(log.tools).toEqual([]);
  });
});

describe('response results', () => {
  it('maps the usage the service reports', async () => {
    const { server, client, log } = await rig();
    server.respond((r) => {
      r.say('Hi.');
      r.usage({ inputAudioTokens: 120, outputAudioTokens: 80, inputTextTokens: 30, outputTextTokens: 10 });
    });
    client.createResponse();
    await until(() => log.done.length === 1, 'the response');
    expect(log.done[0]?.usage).toEqual({ inputAudioTokens: 120, outputAudioTokens: 80, inputTextTokens: 30, outputTextTokens: 10 });
  });

  it('copes with usage that is missing, partial or odd', async () => {
    const { model, log } = await rawRig();
    model.send({ type: 'response.created', response: response('resp_1') });
    model.send({ type: 'response.done', response: response('resp_1', { status: 'completed' }) });
    model.send({ type: 'response.created', response: response('resp_2') });
    model.send({ type: 'response.done', response: response('resp_2', { status: 'completed', usage: { input_token_details: { audio_tokens: 7.9, text_tokens: -3 }, output_token_details: { audio_tokens: 'many' } } }) });
    await until(() => log.done.length === 2, 'both');
    expect(log.done[0]).not.toHaveProperty('usage');
    expect(log.done[1]?.usage).toEqual({ inputAudioTokens: 7, outputAudioTokens: 0, inputTextTokens: 0, outputTextTokens: 0 });
  });

  it('maps every way a response can end', async () => {
    const { server, client, log } = await rig();
    for (const status of ['completed', 'cancelled', 'failed', 'incomplete'] as const) {
      server.respond((r) => {
        r.say('Partial speech');
        r.status(status);
      });
      client.createResponse({ tag: status });
      await until(() => log.done.length === ['completed', 'cancelled', 'failed', 'incomplete'].indexOf(status) + 1, status);
    }
    expect(log.done.map((entry) => [entry.tag, entry.status])).toEqual([
      ['completed', 'completed'],
      ['cancelled', 'cancelled'],
      ['failed', 'failed'],
      ['incomplete', 'incomplete'],
    ]);
    // A response that did not complete reports what it got to say, as cut off; a completed one as said.
    expect(log.assistant.map((entry) => entry.interrupted)).toEqual([false, true, true, true]);
    expect(log.assistant.every((entry) => entry.text === 'Partial speech')).toBe(true);
  });

  it('maps a status it does not know to failed', async () => {
    const { model, log } = await rawRig();
    model.send({ type: 'response.created', response: response('resp_1') });
    model.send({ type: 'response.done', response: response('resp_1', { status: 'in_progress' }) });
    await until(() => log.done.length === 1, 'done');
    expect(log.done[0]?.status).toBe('failed');
  });
});

describe('transcripts of the assistant', () => {
  it('accepts the legacy event names', async () => {
    const { model, log } = await rawRig({ audio: 'g711_ulaw' });
    model.send({ type: 'response.created', response: response('resp_1') });
    model.send({ type: 'response.audio.delta', response_id: 'resp_1', item_id: 'item_1', delta: Buffer.alloc(160, 0x7f).toString('base64') });
    model.send({ type: 'response.audio_transcript.delta', response_id: 'resp_1', item_id: 'item_1', delta: 'Hello ' });
    model.send({ type: 'response.audio_transcript.delta', response_id: 'resp_1', item_id: 'item_1', delta: 'there' });
    model.send({ type: 'response.audio_transcript.done', response_id: 'resp_1', item_id: 'item_1', transcript: 'Hello there.' });
    model.send({ type: 'response.done', response: response('resp_1', { status: 'completed' }) });
    await until(() => log.done.length === 1, 'done');
    expect(log.audio).toHaveLength(1);
    expect(log.assistant).toEqual([{ text: 'Hello there.', responseId: 'resp_1', itemId: 'item_1', interrupted: false }]);
  });

  it('reports a transcript that finishes after a cancel once, as interrupted', async () => {
    const { model, client, log } = await rawRig();
    model.send({ type: 'response.created', response: response('resp_1') });
    model.send({ type: 'response.output_audio_transcript.delta', response_id: 'resp_1', item_id: 'item_1', delta: 'I was say' });
    await until(() => log.created.length === 1, 'created');
    client.cancelResponse();
    model.send({ type: 'response.output_audio_transcript.done', response_id: 'resp_1', item_id: 'item_1', transcript: 'I was say' });
    model.send({ type: 'response.done', response: response('resp_1', { status: 'cancelled' }) });
    await until(() => log.done.length === 1, 'done');
    expect(log.assistant).toEqual([{ text: 'I was say', responseId: 'resp_1', itemId: 'item_1', interrupted: true }]);
  });

  it('flags the item the hub truncated as interrupted', async () => {
    const { model, client, log } = await rawRig();
    model.send({ type: 'response.created', response: response('resp_1') });
    await until(() => log.created.length === 1, 'created');
    client.truncate('item_1', 300);
    model.send({ type: 'response.output_audio_transcript.done', response_id: 'resp_1', item_id: 'item_1', transcript: 'Said and then some.' });
    model.send({ type: 'response.done', response: response('resp_1', { status: 'completed' }) });
    await until(() => log.done.length === 1, 'done');
    expect(log.assistant).toEqual([{ text: 'Said and then some.', responseId: 'resp_1', itemId: 'item_1', interrupted: true }]);
  });
});

// -- the end ---------------------------------------------------------------------------------------------------------------------

describe('closing', () => {
  it('reports a dropped connection once', async () => {
    const { server, client, log } = await rig();
    server.dropConnection(1011);
    await until(() => log.closes.length === 1, 'onClose');
    expect(log.closes[0]?.code).toBe(1011);
    client.close();
    client.close(1000, 'again');
    await settle(100);
    expect(log.closes).toHaveLength(1);
    expect(log.errors).toEqual([]);
    expect(server.connections).toBe(0);
  });

  it('reports its own close once, with the code and reason it gave', async () => {
    const { client, log } = await rig();
    client.close(1000, 'call ended');
    client.close();
    await until(() => log.closes.length === 1, 'onClose');
    await settle(100);
    expect(log.closes).toEqual([{ code: 1000, reason: 'call ended' }]);
  });

  it('cleans up a close code or reason the protocol would not allow', async () => {
    const { client, log } = await rig();
    client.close(1005, 'é'.repeat(100));
    await until(() => log.closes.length === 1, 'onClose');
    expect(log.closes[0]?.code).toBe(1000);
    expect(Buffer.byteLength(log.closes[0]?.reason ?? '')).toBeLessThanOrEqual(123);
  });

  it('is closed already when it reports a fatal socket error, and then reports the close', async () => {
    const { model, log } = await rawRig({
      handlers: (get, recorded) => ({
        onError: (error, info) => {
          recorded.errors.push({ error, fatal: info.fatal });
          // `fatal` means closed: nothing goes out any more.
          get().appendAudio(Buffer.alloc(160, 7));
          get().createResponse({ tag: 'too late' });
          get().addSystemMessage('too late');
        },
      }),
    });
    // Bytes that are not a WebSocket frame (all reserved bits set): the client's parser fails.
    const [socket] = [...model.sockets];
    (socket as unknown as { _socket: { write(data: Buffer): void } })._socket.write(Buffer.from([0xf1, 0x00]));
    await until(() => log.closes.length === 1, 'onClose');
    expect(log.errors.map((entry) => entry.fatal)).toEqual([true]);
    expect(log.closes).toHaveLength(1);
    expect(model.received.map((event) => event['type'])).toEqual(['session.update']);
  });
});

describe('robustness', () => {
  it('ignores events it does not use and frames it cannot read', async () => {
    const { model, client, log } = await rawRig();
    model.send({ type: 'rate_limits.updated', rate_limits: [] });
    model.send({ type: 'conversation.item.added', item: {} });
    model.send({ type: 'response.content_part.added' });
    model.send({ type: 42 });
    model.send({ no: 'type' });
    for (const socket of model.sockets) {
      socket.send('this is not json');
      socket.send('[]');
      socket.send(Buffer.from([1, 2, 3]));
    }
    model.send({ type: 'response.output_audio.delta', item_id: 'x' });
    model.send({ type: 'response.output_audio.delta', delta: '' });
    model.send({ type: 'input_audio_buffer.speech_started' });
    await until(() => log.speech.length === 1, 'speech');
    expect(log.errors).toEqual([]);
    expect(log.audio).toEqual([]);
    client.appendAudio(Buffer.alloc(160, 9));
    await until(() => model.received.some((event) => event['type'] === 'input_audio_buffer.append'), 'audio still flows');
  });

  it('does not let a throwing handler break the stream', async () => {
    const { model, log } = await rawRig({
      handlers: (_get, recorded) => ({
        onSpeechStarted: () => {
          recorded.speech.push('started');
          throw new Error('handler bug');
        },
      }),
    });
    model.send({ type: 'input_audio_buffer.speech_started' });
    model.send({ type: 'input_audio_buffer.speech_stopped' });
    await until(() => log.speech.length === 2, 'the next event');
    expect(log.errors.map((entry) => [entry.error.message, entry.fatal])).toEqual([['handler bug', false]]);
  });

  it('never puts the token or audio into an error', async () => {
    const { server, log } = await rig();
    server.sendError('invalid_value', 'A message that mentions nothing secret');
    await until(() => log.errors.length === 1, 'the error');
    const text = JSON.stringify({ message: log.errors[0]?.error.message, details: (log.errors[0]?.error as BotdeskError).details });
    expect(text).not.toContain(server.token);
    expect(text).not.toMatch(/AAAA|base64/);
  });
});

// -- the fake itself ---------------------------------------------------------------------------------------------------------------

describe('FakeRealtimeServer', () => {
  async function raw(token?: string) {
    const server = await FakeRealtimeServer.start({ token: 'fake-token-for-tests' });
    cleanup.push(() => server.stop());
    const ws = new WebSocket(`${server.url.replace('http', 'ws')}/openai/v1/realtime?model=m`, { headers: { Authorization: `Bearer ${token ?? server.token}` } });
    const events: Json[] = [];
    ws.on('message', (data) => events.push(JSON.parse(data.toString()) as Json));
    cleanup.push(() => ws.terminate());
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await until(() => events.length === 1, 'session.created');
    return { server, ws, events, send: (event: Json) => ws.send(JSON.stringify(event)) };
  }
  const update = (extra: Json = {}): Json => ({ type: 'session.update', session: { type: 'realtime', ...extra } });

  it('enforces the bearer token, the path and the model on the handshake', async () => {
    const server = await FakeRealtimeServer.start();
    cleanup.push(() => server.stop());
    const status = (path: string, token: string | undefined) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${server.url.replace('http', 'ws')}${path}`, token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } });
        ws.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
        ws.once('open', () => {
          ws.terminate();
          resolve(101);
        });
        ws.once('error', () => undefined);
      });
    expect(await status('/openai/v1/realtime?model=m', 'wrong')).toBe(401);
    expect(await status('/openai/v1/realtime?model=m', undefined)).toBe(401);
    expect(await status('/openai/v1/other?model=m', server.token)).toBe(404);
    expect(await status('/openai/v1/realtime', server.token)).toBe(400);
    expect(await status('/openai/v1/realtime?model=m', server.token)).toBe(101);
    expect(server.handshakes.map((entry) => entry.authorization)).toEqual(['Bearer wrong', undefined, `Bearer ${server.token}`, `Bearer ${server.token}`, `Bearer ${server.token}`]);
  });

  it('says session.created, then session.updated after each valid update, and refuses the legacy format', async () => {
    const { events, send, server } = await raw();
    expect(events[0]).toMatchObject({ type: 'session.created', session: { type: 'realtime', model: 'm' } });
    send(update({ audio: { input: { format: { type: 'audio/pcmu' } } } }));
    await until(() => events.length === 2, 'session.updated');
    expect(events[1]).toMatchObject({ type: 'session.updated', session: { audio: { input: { format: { type: 'audio/pcmu' } }, output: { voice: 'alloy' } } } });
    expect(server.sessionConfig).toEqual({ type: 'realtime', audio: { input: { format: { type: 'audio/pcmu' } } } });

    send(update({ audio: { input: { format: 'g711_ulaw' } } }));
    send({ type: 'session.update', session: {} });
    send(update({ audio: { input: { transcription: { model: '' } } } }));
    send(update({ tools: [{ name: 'no_type' }] }));
    await until(() => events.length === 6, 'the errors');
    expect(events.slice(2).map((event) => (event['error'] as Json)['code'])).toEqual(['invalid_value', 'missing_required_parameter', 'invalid_value', 'invalid_value']);
  });

  it('refuses a second response.create while one runs, and knows when a cancel has nothing to cancel', async () => {
    const { server, events, send } = await raw();
    const running = gate();
    server.respond(async (r) => {
      await running.promise;
      r.say('hi');
    });
    send({ type: 'response.cancel' });
    await until(() => events.length === 2, 'the cancel error');
    expect((events[1]?.['error'] as Json)['code']).toBe('response_cancel_not_active');

    send({ type: 'response.create', response: { metadata: { tag: 't' } } });
    send({ type: 'response.create' });
    await until(() => events.some((event) => event['type'] === 'error' && (event['error'] as Json)['code'] === 'conversation_already_has_active_response'), 'the second create error');
    // A cancel for a response that is not the running one is refused, too.
    send({ type: 'response.cancel', response_id: 'resp_somebody_else' });
    await until(() => events.filter((event) => event['type'] === 'error').length === 3, 'the cancel error for the wrong response');
    running.open();
    await until(() => events.some((event) => event['type'] === 'response.done'), 'response.done');
    const errors = events.filter((event) => event['type'] === 'error').map((event) => (event['error'] as Json)['code']);
    expect(errors).toEqual(['response_cancel_not_active', 'conversation_already_has_active_response', 'response_cancel_not_active']);
    const created = events.find((event) => event['type'] === 'response.created');
    const done = events.find((event) => event['type'] === 'response.done');
    expect((created?.['response'] as Json)['metadata']).toEqual({ tag: 't' });
    expect((done?.['response'] as Json)['metadata']).toEqual({ tag: 't' });
    expect((done?.['response'] as Json)['status']).toBe('completed');
  });

  it('emits the GA event sequence for a spoken answer and a tool call, with usage', async () => {
    const { server, events, send } = await raw();
    send(update({ audio: { output: { format: { type: 'audio/pcmu' } } } }));
    server.respond((r) => {
      r.say('One two', { ms: 40 });
      r.toolCall('lookup', { q: 'x' });
      r.usage({ outputAudioTokens: 5, inputTextTokens: 2 });
    });
    send({ type: 'response.create' });
    await until(() => events.some((event) => event['type'] === 'response.done'), 'response.done');
    expect(events.slice(2).map((event) => event['type'])).toEqual([
      'response.created',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_audio.delta',
      'response.output_audio_transcript.delta',
      'response.output_audio.delta',
      'response.output_audio_transcript.delta',
      'response.output_audio.done',
      'response.output_audio_transcript.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.done',
    ]);
    const delta = events.find((event) => event['type'] === 'response.output_audio.delta');
    expect(Buffer.from(String(delta?.['delta']), 'base64')).toEqual(Buffer.alloc(160, 0x7f));
    const done = (events.at(-1)?.['response'] as Json) ?? {};
    expect(done['usage']).toEqual({
      total_tokens: 7,
      input_tokens: 2,
      output_tokens: 5,
      input_token_details: { audio_tokens: 0, text_tokens: 2, cached_tokens: 0 },
      output_token_details: { audio_tokens: 5, text_tokens: 0 },
    });
    expect((done['output'] as Json[]).map((item) => item['type'])).toEqual(['message', 'function_call']);
  });

  it('speaks PCM16 at 24 kHz until told otherwise', async () => {
    const { server, events, send } = await raw();
    server.respond((r) => r.say('x', { ms: 20 }));
    send({ type: 'response.create' });
    await until(() => events.some((event) => event['type'] === 'response.done'), 'response.done');
    const delta = events.find((event) => event['type'] === 'response.output_audio.delta');
    expect(Buffer.from(String(delta?.['delta']), 'base64')).toEqual(Buffer.alloc(960));
  });

  it('checks truncate and tool outputs the way the service does', async () => {
    const { server, events, send } = await raw();
    server.respond((r) => {
      r.say('hello', { ms: 100 });
      r.toolCall('t', {});
    });
    send({ type: 'response.create' });
    await until(() => events.some((event) => event['type'] === 'response.done'), 'response.done');
    const item = events.find((event) => event['type'] === 'response.output_item.done' && (event['item'] as Json)['type'] === 'message');
    const itemId = String((item?.['item'] as Json)['id']);
    const call = events.find((event) => event['type'] === 'response.output_item.done' && (event['item'] as Json)['type'] === 'function_call');
    const callId = String((call?.['item'] as Json)['call_id']);
    const before = events.length;
    send({ type: 'conversation.item.truncate', item_id: 'item_nope', content_index: 0, audio_end_ms: 10 });
    send({ type: 'conversation.item.truncate', item_id: itemId, content_index: 0, audio_end_ms: 5000 });
    send({ type: 'conversation.item.truncate', item_id: itemId, content_index: 0, audio_end_ms: 100 });
    send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_nope', output: 'x' } });
    send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: 'fine' } });
    send({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'note' }] } });
    send({ type: 'conversation.item.create', item: { type: 'message', role: 'robot', content: [] } });
    send({ type: 'no.such.event' });
    send({ type: 'response.create', response: { metadata: { tag: 5 } } });
    await until(() => events.length >= before + 11, 'the answers');
    const after = events.slice(before).map((event) => (event['type'] === 'error' ? (event['error'] as Json)['code'] : event['type']));
    expect(after).toEqual([
      'item_truncate_invalid_item_id',
      'invalid_value',
      'conversation.item.truncated',
      'invalid_value',
      'conversation.item.added',
      'conversation.item.done',
      'conversation.item.added',
      'conversation.item.done',
      'invalid_value',
      'unknown_event',
      'invalid_value',
    ]);
  });

  it('interrupts a response when speech starts, and answers on its own only if create_response is on', async () => {
    const { server, events, send } = await raw();
    send(update({ audio: { input: { turn_detection: { type: 'server_vad', create_response: false, interrupt_response: true } } } }));
    server.respond((r) => {
      r.say('long', { ms: 100 });
      r.wait(5000);
    });
    send({ type: 'response.create' });
    await until(() => events.some((event) => event['type'] === 'response.output_audio.delta'), 'audio');
    await server.hear('stop');
    expect(events.map((event) => event['type']).slice(-5)).toEqual([
      'input_audio_buffer.speech_started',
      'response.done',
      'input_audio_buffer.speech_stopped',
      'input_audio_buffer.committed',
      'conversation.item.input_audio_transcription.completed',
    ]);
    const done = events.find((event) => event['type'] === 'response.done');
    expect(((done?.['response'] as Json)['status_details'] as Json)['reason']).toBe('turn_detected');
    await settle();
    expect(events.filter((event) => event['type'] === 'response.created')).toHaveLength(1);

    send(update({ audio: { input: { turn_detection: { type: 'server_vad', create_response: true } } } }));
    await settle();
    await server.hear('again');
    await until(() => events.filter((event) => event['type'] === 'response.created').length === 2, 'the automatic response');
  });

  it('lets a test wait for what the client sent, and tells it clearly when that never happens', async () => {
    const { server, send } = await raw();
    const waiting = server.waitFor((received) => received.some((event) => event['type'] === 'response.cancel'), 2000);
    send({ type: 'response.cancel' });
    await waiting;
    await expect(server.waitFor(() => false, 30)).rejects.toThrow(/Timed out after 30 ms/);
  });
});
