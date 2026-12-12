/**
 * The model side of a call: a client for the Realtime API (speech in, speech out) over a WebSocket. It speaks the
 * OpenAI-compatible Realtime protocol that Azure OpenAI GPT realtime deployments and MAI Realtime 1 (limited-access
 * preview) expose at `wss://<resource>/openai/v1/realtime?model=<deployment>`, authenticated with a Microsoft Entra bearer
 * token (the Foundry account has key authentication off). What changes to switch models is documented in
 * docs/VOICE-CALLS.md: the deployment name, and `VOICE_REALTIME_AUDIO` if the model has no G.711 mu-law.
 *
 * The session talks to this interface, so it stays testable against `FakeRealtimeServer` (`telephony/testing.ts`).
 * All audio crossing this interface is in the CARRIER's format (`carrierFormat`, mu-law 8 kHz for Twilio); when the model
 * wants another format (PCM16 at 24 kHz) the client converts both ways with `audio.ts`.
 */
import { BotdeskError } from '@botdesk/shared';
import WebSocket, { type RawData } from 'ws';
import { oneLine, stripControlChars } from '../ports/features/util';
import { AudioBridge } from './audio';
import type { AudioFormat } from './provider';

export interface RealtimeToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments (an object schema). */
  parameters: Record<string, unknown>;
}

export interface RealtimeSessionConfig {
  /** The whole system prompt of the voice model (`instructions.ts`). */
  instructions: string;
  tools: RealtimeToolSpec[];
  /** Voice name, e.g. `alloy`. */
  voice: string;
  /** Deployment name of a transcription model. Without it the other party's speech is not transcribed. */
  transcriptionModel?: string;
  /** Server voice-activity-detection tuning. */
  turnDetection?: { threshold?: number; prefixPaddingMs?: number; silenceDurationMs?: number };
  /**
   * Whether the model answers on its own when the other party stops talking (`turn_detection.create_response`). The call
   * starts with it OFF so that nothing is said before the AI disclosure; the session turns it on afterwards.
   */
  autoResponse: boolean;
}

export interface RealtimeUsage {
  inputAudioTokens: number;
  outputAudioTokens: number;
  inputTextTokens: number;
  outputTextTokens: number;
}

export interface RealtimeToolCall {
  callId: string;
  name: string;
  /** The JSON arguments as the model wrote them (not validated). */
  arguments: string;
}

export interface RealtimeHandlers {
  /** Assistant audio in the carrier's format. */
  onAudio(chunk: Buffer, info: { responseId: string; itemId: string }): void;
  /** The text of something the assistant said. `interrupted` when it was cut short (cancelled or truncated). */
  onAssistantTranscript(text: string, info: { responseId: string; itemId: string; interrupted: boolean }): void;
  /** What the other party said, transcribed after they finished. */
  onCallerTranscript(text: string, info: { itemId: string }): void;
  /** The server heard the other party start (or stop) speaking. */
  onSpeechStarted(): void;
  onSpeechStopped(): void;
  /** `tag` is the one passed to `createResponse`; responses the server started on its own have none. */
  onResponseCreated(responseId: string, info: { tag?: string }): void;
  /** A response ended: completed, cancelled, failed or cut off. */
  onResponseDone(info: {
    responseId: string;
    tag?: string;
    status: 'completed' | 'cancelled' | 'failed' | 'incomplete';
    usage?: RealtimeUsage;
  }): void;
  /** The model wants to run one of the session's tools. Answer with `submitToolOutput`. */
  onToolCall(call: RealtimeToolCall): void;
  /** The service reported an error. `fatal`: the client has already closed (handshake refused, auth failed, socket error). */
  onError(error: Error, info: { fatal: boolean }): void;
  /** The socket closed, for any reason. Always called exactly once, after `connect()` succeeded. */
  onClose(info: { code: number; reason: string }): void;
}

export interface RealtimeClient {
  /**
   * Open the socket and configure the session. Resolves after the service confirmed the configuration. Rejects (without
   * calling `onClose`) when the handshake or the configuration fails.
   */
  connect(): Promise<void>;
  /** Audio from the other party, in the carrier's format. Dropped silently while not connected. */
  appendAudio(chunk: Buffer): void;
  /**
   * Make the model respond now; `instructions` apply to this response only (the AI disclosure uses that), `tag` comes back
   * in `onResponseCreated` / `onResponseDone`. While a response is still running the request is queued (one at most) and
   * sent when it ends, so callers never hit "conversation already has an active response".
   */
  createResponse(options?: { instructions?: string; tag?: string }): void;
  /** Cancel the response that is running, if any. */
  cancelResponse(): void;
  /** Cut what the model thinks it said to what was really played: `audioEndMs` from the start of the assistant item. */
  truncate(itemId: string, audioEndMs: number): void;
  /** Put a note from the hub (the owner's answer, a time-out) into the conversation as a system message. No response is created. */
  addSystemMessage(text: string): void;
  /** Answer a tool call. With `respond` the model continues (a queued `createResponse`, see above); without it it stays quiet. */
  submitToolOutput(callId: string, output: string, options?: { respond?: boolean }): void;
  /** Turn the server's automatic answering on or off. */
  setAutoResponse(enabled: boolean): void;
  close(code?: number, reason?: string): void;
}

/** Makes a client for one call. The hub builds one factory from its settings; tests build one aimed at a fake server. */
export type RealtimeFactory = (handlers: RealtimeHandlers, config: RealtimeSessionConfig) => RealtimeClient;

export interface RealtimeClientOptions {
  /** `https://<resource>.cognitiveservices.azure.com` or `.openai.azure.com`. `https` maps to `wss`; `http` to `ws` for loopback tests only. */
  endpoint: string;
  /** The realtime deployment name, sent as `?model=`. */
  deployment: string;
  /** Resolves a bearer token for each connection (Entra in Azure; a fixed string in tests). */
  tokenProvider: () => Promise<string>;
  /** The audio of the carrier stream, which is what this client takes and gives. */
  carrierFormat: AudioFormat;
  /** What to ask the model for: `g711_ulaw` (no conversion for Twilio) or `pcm16` at 24 kHz (converted here). */
  modelAudio: 'g711_ulaw' | 'pcm16';
  config: RealtimeSessionConfig;
  handlers: RealtimeHandlers;
  /** Milliseconds to wait for the handshake and the session confirmation. Default 10000. */
  connectTimeoutMs?: number;
}

// -- the Realtime WebSocket client ---------------------------------------------------------------------------------------

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_INCOMING_BYTES = 8 * 1024 * 1024;
/** Live speech that waits this long in a stalled socket is worse than none: new audio is dropped instead of piling up. */
const MAX_BUFFERED_AUDIO_BYTES = 2 * 1024 * 1024;
const CLOSE_GRACE_MS = 5000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
/** Errors that are normal in a barge-in race and need nothing from the hub. */
const BENIGN_ERRORS = new Set(['response_cancel_not_active', 'item_truncate_invalid_item_id']);
const ALREADY_ACTIVE = 'conversation_already_has_active_response';

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const tokens = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
/** Text from outside, made safe for a log line or an error message. */
const plain = (value: string, max: number): string => oneLine(stripControlChars(value, ' '), max);

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
}

/**
 * `wss://<resource>/openai/v1/realtime?model=<deployment>` for a resource endpoint such as
 * `https://<name>.cognitiveservices.azure.com/`. An existing `/openai/v1[/realtime]` suffix is dropped. There is no
 * `api-version`. A bearer token never goes over cleartext: `http` is accepted only for a loopback host (tests), and
 * becomes `ws`.
 */
export function realtimeUrl(endpoint: string, deployment: string): string {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new BotdeskError('internal', 'The voice model endpoint is not a valid URL', 500);
  }
  if (url.username || url.password) throw new BotdeskError('internal', 'The voice model endpoint must not contain credentials', 500);
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  const cleartext = url.protocol === 'http:' || url.protocol === 'ws:';
  if (!secure && !(cleartext && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new BotdeskError('internal', 'The voice model endpoint must use https (http is allowed for loopback only)', 500);
  }
  if (!deployment.trim()) throw new BotdeskError('internal', 'The voice model deployment name is empty', 500);
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/openai\/v1(?:\/realtime)?$/i, '');
  const target = new URL(`${secure ? 'wss' : 'ws'}://${url.host}${prefix}/openai/v1/realtime`);
  target.searchParams.set('model', deployment);
  return target.toString();
}

const audioFormat = (model: RealtimeClientOptions['modelAudio']): Json =>
  model === 'g711_ulaw' ? { type: 'audio/pcmu' } : { type: 'audio/pcm', rate: 24000 };

/** Never includes the token: only the status the service answered with. */
function handshakeError(status: number): BotdeskError {
  if (status === 401 || status === 403) return new BotdeskError('internal', `The voice model rejected the hub's credentials (HTTP ${status})`, 502);
  if (status === 404) return new BotdeskError('internal', 'The voice model endpoint or deployment was not found (HTTP 404)', 502);
  if (status === 429) return new BotdeskError('rate_limited', 'The voice model is limiting new connections (HTTP 429). Try again shortly.', 429);
  return new BotdeskError('internal', `The voice model refused the connection (HTTP ${status})`, 502);
}

interface ResponseRequest {
  instructions?: string;
  tag?: string;
}

class RealtimeSocketClient implements RealtimeClient {
  readonly #options: RealtimeClientOptions;
  readonly #url: string;
  readonly #handlers: RealtimeHandlers;
  readonly #input: AudioBridge;
  #output: AudioBridge;
  #state: 'idle' | 'connecting' | 'open' | 'closing' | 'closed' = 'idle';
  #socket: WebSocket | undefined;
  #connection: Promise<void> | undefined;
  #settle: { resolve(): void; reject(error: Error): void } | undefined;
  #timer: NodeJS.Timeout | undefined;
  #graceTimer: NodeJS.Timeout | undefined;
  #sentSessionUpdate = false;
  /** `connect()` succeeded, so `onClose` is owed exactly once. */
  #connected = false;
  #closeReported = false;
  #autoResponse: boolean;
  #sequence = 0;
  #activeResponse: string | undefined;
  /** A `response.create` was sent and its `response.created` has not arrived yet. */
  #creating = false;
  #pending: ResponseRequest | undefined;
  #lastCreate: { eventId: string; request: ResponseRequest } | undefined;
  readonly #cancelled = new Set<string>();
  readonly #truncated = new Set<string>();
  readonly #tags = new Map<string, string | undefined>();
  readonly #transcripts = new Map<string, { responseId: string; text: string; reported: boolean }>();
  readonly #reportedCalls = new Set<string>();

  constructor(options: RealtimeClientOptions) {
    this.#options = options;
    this.#handlers = options.handlers;
    this.#url = realtimeUrl(options.endpoint, options.deployment);
    this.#input = new AudioBridge(options.carrierFormat, options.modelAudio);
    this.#output = new AudioBridge(options.carrierFormat, options.modelAudio);
    this.#autoResponse = options.config.autoResponse;
  }

  connect(): Promise<void> {
    if (this.#connection) return this.#connection;
    if (this.#state !== 'idle') return Promise.reject(new BotdeskError('conflict', 'This voice model client was closed before it connected', 409));
    this.#state = 'connecting';
    this.#connection = new Promise<void>((resolve, reject) => {
      this.#settle = { resolve, reject };
      this.#timer = setTimeout(
        () => this.#failConnect(new BotdeskError('internal', 'Timed out connecting to the voice model', 504)),
        this.#options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      );
    });
    void this.#openSocket();
    return this.#connection;
  }

  appendAudio(chunk: Buffer): void {
    const socket = this.#socket;
    if (this.#state !== 'open' || !socket || chunk.length === 0 || socket.bufferedAmount > MAX_BUFFERED_AUDIO_BYTES) return;
    const audio = this.#input.toModel(chunk);
    if (audio.length > 0) this.#send({ type: 'input_audio_buffer.append', audio: audio.toString('base64') });
  }

  createResponse(options: { instructions?: string; tag?: string } = {}): void {
    if (this.#state !== 'open') return;
    const request: ResponseRequest = {
      ...(options.instructions ? { instructions: options.instructions } : {}),
      ...(options.tag !== undefined ? { tag: options.tag } : {}),
    };
    // The API refuses a second response while one runs: the newest request waits, and goes out when the response ends.
    if (this.#busy()) {
      this.#pending = request;
      return;
    }
    this.#pending = undefined;
    this.#sendResponseCreate(request);
  }

  cancelResponse(): void {
    const id = this.#activeResponse;
    if (this.#state !== 'open' || !id) return;
    this.#cancelled.add(id);
    this.#send({ type: 'response.cancel', response_id: id });
  }

  truncate(itemId: string, audioEndMs: number): void {
    this.#truncated.add(itemId);
    this.#send({ type: 'conversation.item.truncate', item_id: itemId, content_index: 0, audio_end_ms: Math.max(0, Math.floor(audioEndMs)) });
  }

  addSystemMessage(text: string): void {
    this.#send({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] } });
  }

  submitToolOutput(callId: string, output: string, options: { respond?: boolean } = {}): void {
    this.#send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output } });
    if (options.respond) this.createResponse();
  }

  setAutoResponse(enabled: boolean): void {
    this.#autoResponse = enabled;
    // The whole `turn_detection` goes again: the service may replace the object rather than merge into it.
    this.#send({ type: 'session.update', session: { type: 'realtime', audio: { input: { turn_detection: this.#turnDetection() } } } });
  }

  close(code = 1000, reason = ''): void {
    if (this.#state === 'idle') {
      this.#state = 'closed';
      return;
    }
    if (this.#state === 'connecting') {
      this.#failConnect(new BotdeskError('conflict', 'The voice model client was closed while it was connecting', 409));
      return;
    }
    if (this.#state !== 'open') return;
    this.#state = 'closing';
    const socket = this.#socket;
    if (!socket) return;
    try {
      const valid = (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
      socket.close(valid ? code : 1000, Buffer.from(reason).subarray(0, 120).toString('utf8').replace(/\uFFFD+$/, ''));
    } catch {
      socket.terminate();
      return;
    }
    // A peer that never answers the close must not keep the call's resources.
    this.#graceTimer = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS);
    this.#graceTimer.unref();
  }

  // -- connecting ----------------------------------------------------------------------------------------------------------

  async #openSocket(): Promise<void> {
    let token: unknown;
    try {
      token = await this.#options.tokenProvider();
    } catch {
      this.#failConnect(new BotdeskError('internal', 'Could not get an access token for the voice model', 502));
      return;
    }
    if (this.#state !== 'connecting') return;
    // Only characters that can sit in a header value: a token with anything else would be an injection, not a token.
    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) {
      this.#failConnect(new BotdeskError('internal', 'The access token for the voice model is not usable', 502));
      return;
    }
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.#url, {
        headers: { Authorization: `Bearer ${token}` },
        perMessageDeflate: false,
        maxPayload: MAX_INCOMING_BYTES,
      });
    } catch {
      this.#failConnect(new BotdeskError('internal', 'Could not open a connection to the voice model', 502));
      return;
    }
    this.#socket = socket;
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      this.#failConnect(handshakeError(response.statusCode ?? 0));
    });
    socket.on('error', (error) => this.#onSocketError(socket, error));
    socket.on('message', (data, isBinary) => {
      if (this.#socket === socket && !isBinary) this.#onMessage(data);
    });
    socket.on('close', (code, reason) => this.#onSocketClose(socket, code, reason));
  }

  #failConnect(error: Error): void {
    const settle = this.#settle;
    if (!settle) return;
    this.#settle = undefined;
    clearTimeout(this.#timer);
    this.#state = 'closed';
    this.#socket?.terminate();
    settle.reject(error);
  }

  #sessionUpdate(): Json {
    const { config, modelAudio } = this.#options;
    const format = audioFormat(modelAudio);
    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: config.instructions,
        output_modalities: ['audio'],
        audio: {
          input: {
            format,
            // Azure wants the NAME OF A TRANSCRIPTION DEPLOYMENT here; without one the other party is not transcribed.
            ...(config.transcriptionModel ? { transcription: { model: config.transcriptionModel } } : {}),
            turn_detection: this.#turnDetection(),
          },
          output: { format, voice: config.voice },
        },
        tools: config.tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters })),
        tool_choice: 'auto',
      },
    };
  }

  #turnDetection(): Json {
    const detection = this.#options.config.turnDetection ?? {};
    return {
      type: 'server_vad',
      threshold: detection.threshold ?? 0.5,
      prefix_padding_ms: detection.prefixPaddingMs ?? 300,
      silence_duration_ms: detection.silenceDurationMs ?? 500,
      create_response: this.#autoResponse,
      interrupt_response: true,
    };
  }

  // -- the socket ----------------------------------------------------------------------------------------------------------

  #onSocketError(socket: WebSocket, error: Error): void {
    if (this.#socket !== socket) return;
    if (this.#state === 'connecting') {
      const code = (error as NodeJS.ErrnoException).code;
      const detail = typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code) ? ` (${code})` : '';
      this.#failConnect(new BotdeskError('internal', `Could not connect to the voice model${detail}`, 502));
      return;
    }
    if (this.#state !== 'open') return;
    // The client is closed before anyone is told, as `onError(..., { fatal: true })` promises.
    this.#state = 'closing';
    this.#call(() => this.#handlers.onError(error, { fatal: true }));
    socket.terminate();
  }

  #onSocketClose(socket: WebSocket, code: number, reason: Buffer): void {
    if (this.#socket !== socket) return;
    clearTimeout(this.#graceTimer);
    if (this.#state === 'connecting') {
      this.#failConnect(new BotdeskError('internal', `The voice model closed the connection before it was ready (code ${code})`, 502));
      return;
    }
    this.#state = 'closed';
    this.#pending = undefined;
    if (!this.#connected || this.#closeReported) return;
    this.#closeReported = true;
    this.#call(() => this.#handlers.onClose({ code, reason: plain(reason.toString('utf8'), 123) }));
  }

  /** Handlers are the caller's code: whatever they throw must not escape into the socket's event loop. */
  #call(work: () => void): void {
    try {
      work();
    } catch (error) {
      try {
        this.#handlers.onError(error instanceof Error ? error : new Error('A voice model handler failed'), { fatal: false });
      } catch {
        // Nothing is left to tell.
      }
    }
  }

  #write(event: Json): boolean {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }

  #send(event: Json): boolean {
    return this.#state === 'open' && this.#write(event);
  }

  // -- what the service sends ------------------------------------------------------------------------------------------

  #onMessage(data: RawData): void {
    let event: Json | undefined;
    try {
      event = record(JSON.parse(rawText(data)));
    } catch {
      return;
    }
    const type = str(event?.['type']);
    if (!event || !type) return;
    if (this.#state === 'connecting') this.#onSetupEvent(type, event);
    else if (this.#state === 'open') this.#onEvent(type, event);
  }

  /** The service sends `session.created`; we configure the session; `session.updated` says it took. */
  #onSetupEvent(type: string, event: Json): void {
    if (type === 'session.created' && !this.#sentSessionUpdate) {
      this.#sentSessionUpdate = true;
      this.#write(this.#sessionUpdate());
    } else if (type === 'session.updated' && this.#sentSessionUpdate) {
      const settle = this.#settle;
      this.#settle = undefined;
      clearTimeout(this.#timer);
      this.#connected = true;
      this.#state = 'open';
      settle?.resolve();
    } else if (type === 'error') {
      const error = record(event['error']);
      const code = str(error?.['code']) ?? str(error?.['type']) ?? 'error';
      const message = plain(str(error?.['message']) ?? '', 200);
      this.#failConnect(new BotdeskError('internal', `The voice model refused the session configuration: ${code}${message ? `: ${message}` : ''}`, 502));
    }
  }

  #onEvent(type: string, event: Json): void {
    switch (type) {
      case 'response.created':
        return this.#onResponseCreated(event);
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        return this.#onAudio(event);
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        return this.#onTranscriptDelta(event);
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        return this.#onTranscriptDone(event);
      case 'response.output_item.done': {
        const item = record(event['item']);
        if (item?.['type'] === 'function_call') this.#reportToolCall(item);
        return;
      }
      case 'response.done':
        return this.#onResponseDone(event);
      case 'input_audio_buffer.speech_started':
        return this.#call(() => this.#handlers.onSpeechStarted());
      case 'input_audio_buffer.speech_stopped':
        return this.#call(() => this.#handlers.onSpeechStopped());
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = str(event['transcript']);
        if (transcript?.trim()) this.#call(() => this.#handlers.onCallerTranscript(transcript, { itemId: str(event['item_id']) ?? '' }));
        return;
      }
      case 'error':
        return this.#onServiceError(event);
      default:
        // Everything else the service announces is of no use to a call.
    }
  }

  #onResponseCreated(event: Json): void {
    const response = record(event['response']);
    const id = str(response?.['id']);
    if (!id) return;
    this.#creating = false;
    this.#activeResponse = id;
    const tag = str(record(response?.['metadata'])?.['tag']);
    this.#tags.set(id, tag);
    this.#call(() => this.#handlers.onResponseCreated(id, tag === undefined ? {} : { tag }));
  }

  #onAudio(event: Json): void {
    const delta = str(event['delta']);
    if (!delta) return;
    const chunk = this.#output.fromModel(Buffer.from(delta, 'base64'));
    if (chunk.length === 0) return;
    this.#call(() => this.#handlers.onAudio(chunk, { responseId: str(event['response_id']) ?? '', itemId: str(event['item_id']) ?? '' }));
  }

  #onTranscriptDelta(event: Json): void {
    const itemId = str(event['item_id']);
    const delta = str(event['delta']);
    if (!itemId || !delta) return;
    const entry = this.#transcripts.get(itemId) ?? { responseId: str(event['response_id']) ?? '', text: '', reported: false };
    entry.text += delta;
    this.#transcripts.set(itemId, entry);
  }

  #onTranscriptDone(event: Json): void {
    const itemId = str(event['item_id']);
    if (!itemId) return;
    const responseId = str(event['response_id']) ?? this.#transcripts.get(itemId)?.responseId ?? '';
    const entry = this.#transcripts.get(itemId) ?? { responseId, text: '', reported: false };
    entry.text = str(event['transcript']) ?? entry.text;
    this.#transcripts.set(itemId, entry);
    this.#reportTranscript(itemId, entry, this.#cancelled.has(responseId));
  }

  #reportTranscript(itemId: string, entry: { responseId: string; text: string; reported: boolean }, interrupted: boolean): void {
    if (entry.reported || !entry.text) return;
    entry.reported = true;
    const info = { responseId: entry.responseId, itemId, interrupted: interrupted || this.#truncated.has(itemId) };
    this.#call(() => this.#handlers.onAssistantTranscript(entry.text, info));
  }

  /** One report per `call_id`, from `response.output_item.done` or, when that was missed, from `response.done`. */
  #reportToolCall(item: Json): void {
    const callId = str(item['call_id']);
    const name = str(item['name']);
    if (!callId || !name || this.#reportedCalls.has(callId)) return;
    this.#reportedCalls.add(callId);
    const args = str(item['arguments']) ?? '';
    this.#call(() => this.#handlers.onToolCall({ callId, name, arguments: args }));
  }

  #onResponseDone(event: Json): void {
    const response = record(event['response']);
    const id = str(response?.['id']) ?? this.#activeResponse ?? '';
    const reported = str(response?.['status']);
    const status = reported === undefined || reported === 'completed' ? 'completed' : reported === 'cancelled' || reported === 'incomplete' ? reported : 'failed';
    const output = Array.isArray(response?.['output']) ? (response['output'] as unknown[]) : [];
    for (const item of output) {
      const entry = record(item);
      if (entry?.['type'] === 'function_call') this.#reportToolCall(entry);
    }
    // A response that was cut short may never finish its transcript: what the deltas added up to is what was said.
    for (const [itemId, entry] of this.#transcripts) {
      if (entry.responseId !== id) continue;
      this.#reportTranscript(itemId, entry, status !== 'completed' || this.#cancelled.has(id));
      this.#transcripts.delete(itemId);
    }
    const usage = record(response?.['usage']);
    const tag = str(record(response?.['metadata'])?.['tag']) ?? this.#tags.get(id);
    this.#tags.delete(id);
    this.#cancelled.delete(id);
    if (this.#activeResponse === id) {
      this.#activeResponse = undefined;
      // The next response starts a fresh stream: no resampler history or odd byte of this one may leak into it.
      this.#output = new AudioBridge(this.#options.carrierFormat, this.#options.modelAudio);
    }
    this.#call(() =>
      this.#handlers.onResponseDone({
        responseId: id,
        status,
        ...(tag !== undefined ? { tag } : {}),
        ...(usage
          ? {
              usage: {
                inputAudioTokens: tokens(record(usage['input_token_details'])?.['audio_tokens']),
                outputAudioTokens: tokens(record(usage['output_token_details'])?.['audio_tokens']),
                inputTextTokens: tokens(record(usage['input_token_details'])?.['text_tokens']),
                outputTextTokens: tokens(record(usage['output_token_details'])?.['text_tokens']),
              },
            }
          : {}),
      }),
    );
    this.#sendPending();
  }

  #onServiceError(event: Json): void {
    const error = record(event['error']);
    const code = str(error?.['code']);
    if (code && BENIGN_ERRORS.has(code)) return;
    const eventId = str(error?.['event_id']);
    if (eventId && this.#lastCreate?.eventId === eventId) {
      // Our own `response.create` did not start a response; nothing is coming for it.
      this.#creating = false;
      // Another response got there first (server VAD): ours goes out when that one ends.
      if (code === ALREADY_ACTIVE) this.#pending ??= this.#lastCreate.request;
      this.#lastCreate = undefined;
    }
    const message = plain(str(error?.['message']) ?? '', 200);
    const label = code ?? str(error?.['type']) ?? 'error';
    this.#call(() => this.#handlers.onError(new BotdeskError('model_error', `The voice model reported an error: ${label}${message ? `: ${message}` : ''}`, 502, { code: label }), { fatal: false }));
    // A queued request that was waiting on a response that never started may go now; one refused for being early waits.
    if (code !== ALREADY_ACTIVE) this.#sendPending();
  }

  // -- one response at a time ----------------------------------------------------------------------------------------------

  #busy(): boolean {
    return this.#creating || this.#activeResponse !== undefined;
  }

  #sendResponseCreate(request: ResponseRequest): void {
    this.#sequence += 1;
    const eventId = `hub_${this.#sequence}`;
    const response: Json = {
      ...(request.instructions ? { instructions: request.instructions } : {}),
      ...(request.tag !== undefined ? { metadata: { tag: request.tag } } : {}),
    };
    this.#lastCreate = { eventId, request };
    this.#creating = this.#send({ type: 'response.create', event_id: eventId, ...(Object.keys(response).length > 0 ? { response } : {}) });
  }

  #sendPending(): void {
    if (this.#state !== 'open' || this.#busy() || !this.#pending) return;
    const next = this.#pending;
    this.#pending = undefined;
    this.#sendResponseCreate(next);
  }
}

/**
 * A client for one call's voice model session. Throws a `BotdeskError` right away when the endpoint cannot be used
 * (not a URL, cleartext to a non-loopback host, no deployment) and an `Error` when the carrier's audio format cannot be
 * converted; `connect()` is where network and service failures show up.
 */
export function createRealtimeClient(options: RealtimeClientOptions): RealtimeClient {
  return new RealtimeSocketClient(options);
}
