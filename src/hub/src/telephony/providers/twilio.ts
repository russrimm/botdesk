/**
 * Twilio Programmable Voice as a `TelephonyProvider`: outbound calls through the REST API, a `<Connect><Stream>` Media
 * Stream for the audio, and `X-Twilio-Signature` checks for the webhooks and the stream handshake. It uses `fetch`,
 * `node:crypto` and the hub's `ws`; it never logs.
 *
 * Verified against Twilio's documentation on 2026-12-11:
 * - Calls API:         https://www.twilio.com/docs/voice/api/call-resource
 * - Media Streams:     https://www.twilio.com/docs/voice/twiml/stream and .../media-streams/websocket-messages
 * - Machine detection: https://www.twilio.com/docs/voice/answering-machine-detection
 * - Signatures:        https://www.twilio.com/docs/usage/security#validating-requests
 */
import { createHmac } from 'node:crypto';
import { BotdeskError, type Secret } from '@botdesk/shared';
import type { RawData, WebSocket } from 'ws';
import { safeEqual } from '../../ports/features/util';
import {
  CALL_MAY_EXIST,
  type AudioFormat,
  type CarrierStream,
  type CarrierStreamHandlers,
  type PlaceCallRequest,
  type PlacedCall,
  type ProviderEvent,
  type PublicBaseUrl,
  type StreamHandshake,
  type TelephonyProvider,
  type WebhookRequest,
} from '../provider';

export interface TwilioProviderOptions {
  /** `AC` followed by 32 hex digits. */
  accountSid: string;
  authToken: Secret;
  /** The Twilio number calls are placed from (E.164). */
  fromNumber: string;
  /** `https://api.twilio.com`; `http://127.0.0.1:<port>` for the fake carrier. */
  apiBase: string;
  publicBaseUrl: PublicBaseUrl;
  fetch?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 15_000;
/** The hub ends the call itself at `maxSeconds`; Twilio's own limit is the backstop for a hub that is gone. */
export const TIME_LIMIT_GRACE_SECONDS = 30;
const MAX_TWIML_CHARACTERS = 4000;
const MAX_FRAME_BYTES = 64 * 1024;
const STATUS_EVENTS = ['initiated', 'ringing', 'answered', 'completed'] as const;
const CALL_SID = /^CA[0-9a-fA-F]{32}$/;
const SEND_DIGITS = /^[0-9A-Da-d*#wW]{1,32}$/;
const RECEIVED_DIGIT = /^[0-9A-D*#]$/;
const INVALID_CALL_STATE = 21220;

const MULAW_8K: AudioFormat = { encoding: 'mulaw', sampleRate: 8000 };

const STATUSES: Record<string, Extract<ProviderEvent, { type: 'status' }>['status'] | undefined> = {
  initiated: 'initiated',
  ringing: 'ringing',
  'in-progress': 'answered',
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no_answer',
  failed: 'failed',
  canceled: 'canceled',
};

// -- helpers -------------------------------------------------------------------------------------------------------

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
  '\t': '&#9;',
  '\n': '&#10;',
  '\r': '&#13;',
};
const escapeXmlAttribute = (value: string): string => value.replace(/[&<>"'\t\n\r]/g, (char) => XML_ESCAPES[char] ?? char);

/** No phone number (nor a secret the caller names) may reach a log line, an audit event or the model. */
function scrub(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(/\+\d{7,15}/g, '[number]');
  for (const secret of secrets) if (secret.length >= 6) out = out.replaceAll(secret, '[redacted]');
  return out;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const firstValue = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

const wholeNumber = (value: string | undefined): number | undefined => (value !== undefined && /^\d{1,9}$/.test(value) ? Number(value) : undefined);

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return firstValue(value);
  return undefined;
}

/**
 * Twilio's request signature: base64 HMAC-SHA1, keyed with the account's auth token, of the full URL followed by every
 * POST field as name + value, fields sorted by name. A field sent more than once contributes each distinct value, sorted
 * (the same as Twilio's own SDKs).
 */
export function computeTwilioSignature(authToken: string, url: string, params: Record<string, string | string[]> = {}): string {
  let data = url;
  for (const name of Object.keys(params).sort()) {
    const value = params[name];
    for (const part of Array.isArray(value) ? [...new Set(value)].sort() : [value ?? '']) data += name + part;
  }
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

function unavailable(): BotdeskError {
  return new BotdeskError('internal', 'The phone carrier is unavailable', 502, CALL_MAY_EXIST);
}

/** Twilio's error body: `{ "code": 21211, "message": "...", "more_info": "...", "status": 400 }`. */
function twilioCode(payload: unknown): number | undefined {
  const code = record(payload)?.['code'];
  return typeof code === 'number' ? code : undefined;
}

function carrierError(status: number, payload: unknown, secrets: readonly string[]): BotdeskError {
  if (status === 401 || status === 403) return new BotdeskError('internal', "The hub's carrier credentials were rejected", 502);
  if (status === 429) return new BotdeskError('rate_limited', 'The phone carrier is limiting how fast calls can start. Try again shortly.', 429);
  if (status >= 500) return unavailable();
  const message = record(payload)?.['message'];
  const text = typeof message === 'string' ? scrub(message, secrets).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const code = twilioCode(payload);
  return new BotdeskError(
    'policy_denied',
    text ? `The phone carrier refused the call: ${text}` : 'The phone carrier refused the call',
    422,
    code === undefined ? undefined : { carrierCode: code },
  );
}

function checkApiBase(base: string): string {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new BotdeskError('internal', 'The carrier API base URL is not a valid URL', 500);
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new BotdeskError('internal', 'The carrier API base URL must use https (http is allowed for loopback only)', 500);
  }
  return base.replace(/\/+$/, '');
}

// -- the provider --------------------------------------------------------------------------------------------------

export class TwilioProvider implements TelephonyProvider {
  readonly kind = 'twilio';
  readonly audioFormat: AudioFormat = MULAW_8K;
  readonly #options: TwilioProviderOptions;
  readonly #apiBase: string;
  readonly #fetch: typeof fetch;

  constructor(options: TwilioProviderOptions) {
    this.#options = options;
    this.#apiBase = checkApiBase(options.apiBase);
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async placeCall(request: PlaceCallRequest): Promise<PlacedCall> {
    const form = new URLSearchParams();
    form.set('To', request.to);
    form.set('From', this.#options.fromNumber);
    // Inline TwiML is ignored when `Url` is also sent, so there is no `Url`.
    form.set('Twiml', this.#twiml(request));
    form.set('StatusCallback', request.statusUrl);
    form.set('StatusCallbackMethod', 'POST');
    for (const event of STATUS_EVENTS) form.append('StatusCallbackEvent', event);
    form.set('Timeout', String(Math.min(600, Math.max(1, Math.round(request.ringTimeoutSeconds)))));
    form.set('TimeLimit', String(Math.ceil(request.maxSeconds) + TIME_LIMIT_GRACE_SECONDS));
    form.set('Record', 'false');
    if (request.detectAnsweringMachine) {
      // Asynchronous, so the call (and the stream) carry on while Twilio decides. `SendDigits` would switch detection off.
      form.set('MachineDetection', 'Enable');
      form.set('AsyncAmd', 'true');
      form.set('AsyncAmdStatusCallback', request.amdUrl);
      form.set('AsyncAmdStatusCallbackMethod', 'POST');
    }
    const { status, payload } = await this.#post('Calls.json', form);
    if (status < 200 || status >= 300) throw carrierError(status, payload, [request.token, request.to]);
    const sid = record(payload)?.['sid'];
    if (typeof sid !== 'string' || !CALL_SID.test(sid)) throw new BotdeskError('internal', 'The phone carrier returned an unexpected response', 502, CALL_MAY_EXIST);
    return { providerCallId: sid };
  }

  async hangup(providerCallId: string): Promise<void> {
    if (!CALL_SID.test(providerCallId)) throw new BotdeskError('bad_request', 'That is not a carrier call id', 400);
    const { status, payload } = await this.#post(`Calls/${providerCallId}.json`, new URLSearchParams({ Status: 'completed' }));
    if (status >= 200 && status < 300) return;
    // A call that already ended is gone (404) or not in progress (400, code 21220): the goal is reached.
    if (status === 404 || (status === 400 && twilioCode(payload) === INVALID_CALL_STATE)) return;
    throw carrierError(status, payload, []);
  }

  verifyWebhook(request: WebhookRequest): boolean {
    return this.#verify(request.path, request.headers, request.params, false);
  }

  verifyStream(handshake: StreamHandshake): boolean {
    return this.#verify(handshake.path, handshake.headers, {}, true);
  }

  parseEvent(kind: 'status' | 'amd', params: Record<string, string | string[]>): ProviderEvent | undefined {
    const providerCallId = firstValue(params['CallSid']);
    if (!providerCallId) return undefined;
    if (kind === 'amd') {
      const verdict = firstValue(params['AnsweredBy']);
      if (verdict === 'human' || verdict === 'fax' || verdict === 'unknown') return { type: 'answered_by', providerCallId, answeredBy: verdict };
      return verdict?.startsWith('machine') ? { type: 'answered_by', providerCallId, answeredBy: 'machine' } : undefined;
    }
    const status = STATUSES[firstValue(params['CallStatus']) ?? ''];
    if (!status) return undefined;
    const durationSeconds = wholeNumber(firstValue(params['CallDuration']));
    const sequence = wholeNumber(firstValue(params['SequenceNumber']));
    return {
      type: 'status',
      providerCallId,
      status,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(sequence !== undefined ? { sequence } : {}),
    };
  }

  openStream(socket: WebSocket, handlers: CarrierStreamHandlers): CarrierStream {
    return new TwilioStream(socket, handlers);
  }

  // -- internals -----------------------------------------------------------------------------------------------------

  /**
   * `<Connect><Stream>` blocks the verbs after it until our server closes the WebSocket, so the `<Hangup/>` after it ends
   * the call when the stream drops or is closed: a call is never left open and billing. The `<Stream url>` cannot carry a
   * query string, hence the per-call token as a `<Parameter>` (it arrives as `start.customParameters.token`).
   */
  #twiml(request: PlaceCallRequest): string {
    const parameter = (name: string, value: string): string => `<Parameter name="${name}" value="${escapeXmlAttribute(value)}"/>`;
    const twiml =
      `<Response><Connect><Stream url="${escapeXmlAttribute(request.streamUrl)}">` +
      `${parameter('token', request.token)}${parameter('callId', request.callId)}` +
      '</Stream></Connect><Hangup/></Response>';
    if (twiml.length > MAX_TWIML_CHARACTERS) throw new BotdeskError('bad_request', 'The call instructions are too long for the phone carrier', 400);
    return twiml;
  }

  async #post(resource: string, form: URLSearchParams): Promise<{ status: number; payload: unknown }> {
    const { accountSid, authToken } = this.#options;
    const credentials = Buffer.from(`${accountSid}:${authToken.reveal()}`).toString('base64');
    let response: Response;
    try {
      response = await this.#fetch(`${this.#apiBase}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/${resource}`, {
        method: 'POST',
        headers: { authorization: `Basic ${credentials}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        // The credentials must not follow a redirect anywhere.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw unavailable();
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await response.text());
    } catch {
      payload = undefined;
    }
    return { status: response.status, payload };
  }

  /** Every URL the carrier may have signed, built from the configured public base URL only (never from a Host header). */
  #candidateUrls(path: string, stream: boolean): string[] {
    const configured = this.#options.publicBaseUrl();
    if (!configured || !path.startsWith('/')) return [];
    let base: URL;
    try {
      base = new URL(configured);
    } catch {
      return [];
    }
    const secure = base.protocol === 'https:' || base.protocol === 'wss:';
    // Voice callbacks over HTTPS are signed without the port, over HTTP with it; try the configured port, none and the default.
    const ports = new Set([base.port, '', secure ? '443' : '80']);
    const schemes = stream ? (secure ? ['wss', 'https'] : ['ws', 'http']) : [secure ? 'https' : 'http'];
    // Twilio's documentation suggests a trailing slash when a WebSocket handshake does not verify.
    const paths = path.endsWith('/') ? [path] : [path, `${path}/`];
    const urls: string[] = [];
    for (const scheme of schemes) {
      for (const port of ports) for (const candidate of paths) urls.push(`${scheme}://${base.hostname}${port ? `:${port}` : ''}${candidate}`);
    }
    return urls;
  }

  #verify(path: string, headers: Record<string, string | string[] | undefined>, params: Record<string, string | string[]>, stream: boolean): boolean {
    const signature = headerValue(headers, 'x-twilio-signature');
    if (!signature) return false;
    const urls = this.#candidateUrls(path, stream);
    const token = this.#options.authToken.reveal();
    let valid = false;
    for (const url of urls) valid = safeEqual(computeTwilioSignature(token, url, params), signature) || valid;
    return valid;
  }
}

// -- the media stream ------------------------------------------------------------------------------------------------

const rawBytes = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

/**
 * One Twilio Media Stream on an accepted WebSocket. `onStop` is called exactly once, and only for a stream whose `onStart`
 * returned true: a refused or never-started socket is not a stream of the call, so nothing about it may reach the call.
 */
class TwilioStream implements CarrierStream {
  readonly format: AudioFormat = MULAW_8K;
  readonly #socket: WebSocket;
  readonly #handlers: CarrierStreamHandlers;
  #streamSid: string | undefined;
  #started = false;
  #accepted = false;
  #closing = false;
  #stopped = false;

  constructor(socket: WebSocket, handlers: CarrierStreamHandlers) {
    this.#socket = socket;
    this.#handlers = handlers;
    socket.on('message', (data, isBinary) => this.#onFrame(data, isBinary));
    socket.on('error', (error) => {
      if (this.#accepted && !this.#stopped) this.#report(error);
    });
    socket.on('close', () => this.#stop());
  }

  sendAudio(payload: Buffer): void {
    if (payload.length > 0) this.#send({ event: 'media', media: { payload: payload.toString('base64') } });
  }

  clearAudio(): void {
    this.#send({ event: 'clear' });
  }

  sendMark(name: string): void {
    this.#send({ event: 'mark', mark: { name } });
  }

  sendDigits(digits: string): void {
    if (!SEND_DIGITS.test(digits)) {
      throw new BotdeskError('bad_request', 'Touch tones may only be 0-9, A-D, *, # and w/W pauses, at most 32 at a time', 400);
    }
    this.#send({ event: 'dtmf', dtmf: { digits: digits.replace(/[a-d]/g, (char) => char.toUpperCase()) } });
  }

  close(): void {
    this.#closing = true;
    this.#closeSocket(1000);
  }

  #send(message: Record<string, unknown>): void {
    if (!this.#streamSid || this.#closing || this.#stopped || this.#socket.readyState !== this.#socket.OPEN) return;
    try {
      this.#socket.send(JSON.stringify({ ...message, streamSid: this.#streamSid }));
    } catch (error) {
      this.#report(error);
    }
  }

  #closeSocket(code: number, reason?: string): void {
    try {
      if (this.#socket.readyState === this.#socket.OPEN) this.#socket.close(code, reason);
    } catch {
      // Already closing.
    }
  }

  #report(error: unknown): void {
    try {
      this.#handlers.onError(error instanceof Error ? error : new Error('Unexpected carrier stream failure'));
    } catch {
      // Nothing is left to tell.
    }
  }

  #deliver(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.#report(error);
    }
  }

  #stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#accepted) this.#deliver(() => this.#handlers.onStop());
  }

  #onFrame(data: RawData, isBinary: boolean): void {
    if (isBinary || this.#closing || this.#stopped) return;
    const bytes = rawBytes(data);
    if (bytes.length > MAX_FRAME_BYTES) {
      this.#closing = true;
      this.#closeSocket(1009, 'message too big');
      return;
    }
    let message: Record<string, unknown> | undefined;
    try {
      message = record(JSON.parse(bytes.toString('utf8')));
    } catch {
      return;
    }
    switch (message?.['event']) {
      case 'start':
        this.#onStart(message);
        return;
      case 'media': {
        const media = record(message['media']);
        const payload = media?.['payload'];
        // A bidirectional stream only carries the inbound track; anything else would be our own audio coming back.
        if (!this.#accepted || typeof payload !== 'string' || (media?.['track'] !== undefined && media['track'] !== 'inbound')) return;
        const audio = Buffer.from(payload, 'base64');
        if (audio.length > 0) this.#deliver(() => this.#handlers.onAudio(audio));
        return;
      }
      case 'mark': {
        const name = record(message['mark'])?.['name'];
        if (this.#accepted && typeof name === 'string') this.#deliver(() => this.#handlers.onMark(name));
        return;
      }
      case 'dtmf': {
        const digit = record(message['dtmf'])?.['digit'];
        if (this.#accepted && typeof digit === 'string' && RECEIVED_DIGIT.test(digit)) this.#deliver(() => this.#handlers.onDigit?.(digit));
        return;
      }
      case 'stop':
        this.#stop();
        this.#closeSocket(1000);
        return;
      default:
        // `connected`, and anything Twilio adds later.
    }
  }

  #onStart(message: Record<string, unknown>): void {
    if (this.#started) return;
    const start = record(message['start']);
    const streamSid = start?.['streamSid'] ?? message['streamSid'];
    if (typeof streamSid !== 'string' || !streamSid) return;
    this.#started = true;
    const parameters: Record<string, string> = {};
    for (const [name, value] of Object.entries(record(start?.['customParameters']) ?? {})) if (typeof value === 'string') parameters[name] = value;
    // Set before asking, so a handler that talks back from inside `onStart` is heard.
    this.#streamSid = streamSid;
    let accepted = false;
    try {
      accepted = this.#handlers.onStart({ streamId: streamSid, parameters });
    } catch (error) {
      this.#report(error);
    }
    if (accepted) {
      this.#accepted = true;
      return;
    }
    this.#streamSid = undefined;
    this.#closing = true;
    this.#closeSocket(1008, 'not accepted');
  }
}
