/**
 * The carrier port: everything the call bridge needs from a telephone carrier, and nothing carrier specific.
 * `providers/twilio.ts` is the first adapter. Another carrier (Teams Phone, a SIP trunk) implements this interface and
 * is chosen in `wiring-features.ts`; nothing else in the hub changes. docs/VOICE-CALLS.md ("Add a carrier") walks through it.
 *
 * The carrier reaches the hub in three ways, all under `/hooks/telephony/` and never through the signed-in user's
 * session: status callbacks (`POST .../status/:callId`), answering-machine verdicts (`POST .../amd/:callId`) and the media
 * stream (`GET .../stream/:callId`, a WebSocket). Each is authenticated by the carrier's signature, the stream also by the
 * per-call token the call was created with.
 */
import type { WebSocket } from 'ws';
import { BotdeskError } from '@botdesk/shared';

/** The audio a carrier stream carries. Twilio Media Streams: `mulaw` at 8000 Hz. */
export interface AudioFormat {
  encoding: 'mulaw' | 'alaw' | 'pcm16';
  sampleRate: number;
}

/** Everything needed to place one outbound call. */
export interface PlaceCallRequest {
  /** BotDesk's id for the call. The URLs below carry it. */
  callId: string;
  /** Destination in E.164. */
  to: string;
  /**
   * Per-call secret. The carrier hands it back when it opens the media stream; only its hash is kept by the hub. Never
   * put it in a URL: request URLs end up in logs.
   */
  token: string;
  /**
   * The carrier ends the call after about this long even if the hub is gone (a call must never be left open and billing).
   * Adapters may add a small margin: the hub itself ends the call at its own limits first.
   */
  maxSeconds: number;
  ringTimeoutSeconds: number;
  /** `wss://<public host>/hooks/telephony/stream/<callId>`. */
  streamUrl: string;
  /** `https://<public host>/hooks/telephony/status/<callId>`. */
  statusUrl: string;
  /** `https://<public host>/hooks/telephony/amd/<callId>`. */
  amdUrl: string;
  /** Ask the carrier to tell a person from an answering machine, so the hub can hang up on voicemail. */
  detectAnsweringMachine: boolean;
}

export interface PlacedCall {
  /** The carrier's id for the call (a Twilio `CallSid`). Webhooks must carry it. */
  providerCallId: string;
}

/** What a carrier tells the hub, normalized. */
export type ProviderEvent =
  | {
      type: 'status';
      providerCallId: string;
      status: 'initiated' | 'ringing' | 'answered' | 'completed' | 'busy' | 'no_answer' | 'failed' | 'canceled';
      /** Billed seconds, when the carrier reports them (on `completed`). */
      durationSeconds?: number;
      /** Carrier sequence number, when it sends one; the hub ignores events that are not newer than the last one. */
      sequence?: number;
    }
  | { type: 'answered_by'; providerCallId: string; answeredBy: 'human' | 'machine' | 'fax' | 'unknown' };

/** An inbound webhook as the hub received it (the body already decoded). */
export interface WebhookRequest {
  /** The request path without host or query, e.g. `/hooks/telephony/status/call_abc`. */
  path: string;
  headers: Record<string, string | string[] | undefined>;
  /** Every decoded form field. A field the carrier repeats keeps all its values: signatures cover each of them. */
  params: Record<string, string | string[]>;
}

/** The WebSocket upgrade request of a media stream, before it is accepted. */
export interface StreamHandshake {
  path: string;
  headers: Record<string, string | string[] | undefined>;
}

/** One live, bidirectional media stream of a call. All audio is in `format`. */
export interface CarrierStream {
  readonly format: AudioFormat;
  /** Play audio into the call. Chunks are queued and played in order. */
  sendAudio(payload: Buffer): void;
  /** Drop the audio queued but not yet played (the other party started talking over the assistant). */
  clearAudio(): void;
  /** Ask the carrier to call `onMark(name)` once everything sent so far has been played (or was cleared). */
  sendMark(name: string): void;
  /** Press touch-tone keys (`0-9`, `A-D`, `*`, `#`; `w` and `W` pause). Played in order with the audio. */
  sendDigits(digits: string): void;
  /** Close the stream. The carrier then runs whatever follows (the hub makes that a hang-up). */
  close(): void;
}

export interface CarrierStreamHandlers {
  /**
   * The carrier's `start` message: the stream id plus the custom parameters it was created with (`token`, `callId`).
   * Return false to refuse; the adapter then closes the socket and sends nothing else on it.
   */
  onStart(info: { streamId: string; parameters: Record<string, string> }): boolean;
  /** Audio from the other party, in `format`. */
  onAudio(payload: Buffer): void;
  /** The carrier finished playing up to the mark `name` (or discarded it after a clear). */
  onMark(name: string): void;
  /** The other party pressed a key (an IVR does not, a person might). */
  onDigit?(digit: string): void;
  /**
   * The stream ended: the call ended or the carrier closed it. Called only for a stream whose `onStart` returned true: a
   * socket that was refused (wrong token) or never started is not a stream of the call, so it can neither end the call nor
   * report errors about it.
   */
  onStop(): void;
  onError(error: Error): void;
}

export interface TelephonyProvider {
  /** `twilio`, ... */
  readonly kind: string;
  /** The audio `CarrierStream` carries. */
  readonly audioFormat: AudioFormat;
  /**
   * Create the call. Resolves once the carrier accepted it (dialing has begun); it does not wait for an answer. It throws a
   * `BotdeskError`; when it is unclear whether the carrier created the call anyway (no answer at all, a server error), the
   * error carries `CALL_MAY_EXIST` as its details.
   */
  placeCall(request: PlaceCallRequest): Promise<PlacedCall>;
  /** End a call (also cancels one that is still ringing). Idempotent: an ended call is not an error. */
  hangup(providerCallId: string): Promise<void>;
  /** True when the webhook really came from the carrier (signature check). */
  verifyWebhook(request: WebhookRequest): boolean;
  /** True when the media-stream handshake really came from the carrier (signature check). */
  verifyStream(handshake: StreamHandshake): boolean;
  /** The carrier's call-status or answering-machine webhook as a `ProviderEvent`; undefined when it is not one we use. */
  parseEvent(kind: 'status' | 'amd', params: Record<string, string | string[]>): ProviderEvent | undefined;
  /** Speak the carrier's media-stream protocol on an accepted WebSocket. */
  openStream(socket: WebSocket, handlers: CarrierStreamHandlers): CarrierStream;
}

/** Where the carrier can reach this hub, for building callback URLs. `undefined` until `PUBLIC_BASE_URL` is set. */
export type PublicBaseUrl = () => string | undefined;

/**
 * Details of a `placeCall` error that leaves it unknown whether the carrier created the call: the hub then counts the attempt
 * toward the daily limits, and hangs the call up if the carrier later reports it.
 */
export const CALL_MAY_EXIST = { callMayExist: true } as const;

export function callMayExist(error: unknown): boolean {
  return error instanceof BotdeskError && (error.details as { callMayExist?: unknown } | undefined)?.callMayExist === true;
}

/** `https://host` -> `wss://host`; `http://127.0.0.1:1` -> `ws://127.0.0.1:1` (tests only). */
export function toWebSocketUrl(httpUrl: string): string {
  return httpUrl.replace(/^http/i, 'ws');
}
