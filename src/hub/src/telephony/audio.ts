/**
 * Audio for the call bridge: G.711 mu-law (ITU-T G.711), a streaming resampler between 8 kHz and 24 kHz PCM16, and the
 * `AudioBridge` that joins the carrier's audio format to the one the voice model is asked for.
 */
import type { AudioFormat } from './provider';

/** A mu-law byte that decodes to digital silence. */
export const MULAW_SILENCE = 0xff;

const BIAS = 0x84;
const CLIP = 32635;

function encodeSample(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(sample < 0 ? -sample : sample, CLIP) + BIAS;
  // `magnitude >> 7` is 1..255, so its highest set bit (0..7) is the segment.
  const segment = 31 - Math.clz32(magnitude >> 7);
  const mantissa = (magnitude >> (segment + 3)) & 0x0f;
  return ~(sign | (segment << 4) | mantissa) & 0xff;
}

const DECODE_TABLE = (() => {
  const table = new Int16Array(256);
  for (let code = 0; code < 256; code += 1) {
    const inverted = ~code & 0xff;
    const magnitude = (((inverted & 0x0f) << 3) + BIAS) * (1 << ((inverted >> 4) & 7)) - BIAS;
    table[code] = inverted & 0x80 ? -magnitude : magnitude;
  }
  return table;
})();

/** 16-bit linear PCM to G.711 mu-law, one byte per sample. */
export function mulawEncode(pcm: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = encodeSample(pcm[i] ?? 0);
  return out;
}

/** G.711 mu-law to 16-bit linear PCM. */
export function mulawDecode(bytes: Uint8Array): Int16Array {
  const out = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = DECODE_TABLE[bytes[i] ?? MULAW_SILENCE] ?? 0;
  return out;
}

// -- resampling between 8 kHz and 24 kHz -----------------------------------------------------------------------------

const FACTOR = 3;
const HIGH_RATE_HZ = 24_000;
/** Pass up to about 3.1 kHz, fully stopped from about 4.1 kHz: the 8 kHz side cannot carry more than 4 kHz. */
const CUTOFF_HZ = 3600;
/** Odd, so the filter is symmetric around a whole sample. */
const TAPS = 73;
const CENTER = (TAPS - 1) / 2;
const TAPS_PER_PHASE = Math.ceil(TAPS / FACTOR);

/** Hamming-windowed sinc low-pass at 24 kHz with unity gain at DC. */
const LOW_PASS = (() => {
  const taps = new Float64Array(TAPS);
  const normalizedCutoff = CUTOFF_HZ / HIGH_RATE_HZ;
  let sum = 0;
  for (let i = 0; i < TAPS; i += 1) {
    const x = (i - CENTER) * 2 * Math.PI * normalizedCutoff;
    const sinc = i === CENTER ? 1 : Math.sin(x) / x;
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (TAPS - 1));
    taps[i] = sinc * window;
    sum += taps[i] ?? 0;
  }
  return taps.map((tap) => tap / sum);
})();

/** The same filter with the zero-stuffing gain of 3 folded in, padded to a whole number of taps per phase. */
const INTERPOLATOR = (() => {
  const taps = new Float64Array(TAPS_PER_PHASE * FACTOR);
  LOW_PASS.forEach((tap, i) => {
    taps[i] = tap * FACTOR;
  });
  return taps;
})();

const toInt16 = (value: number): number => Math.max(-32768, Math.min(32767, Math.round(value)));

/**
 * Streaming PCM16 resampler between 8 kHz and 24 kHz (factor 3). `up` turns N samples into 3N, `down` turns 3N into N
 * (any other count too: the leftover phase carries to the next call). The filter history is kept between calls, so the
 * output does not depend on how the stream is cut into chunks and chunk joins are seamless. The filter is linear phase:
 * every stage delays the signal by 36 samples at 24 kHz (1.5 ms).
 */
export class Resampler {
  readonly #direction: 'up' | 'down';
  #history: Float64Array;
  /** `down` only: input samples to skip before the next output sample. */
  #skip = 0;

  constructor(direction: 'up' | 'down') {
    this.#direction = direction;
    this.#history = new Float64Array(direction === 'up' ? TAPS_PER_PHASE - 1 : TAPS - 1);
  }

  process(input: Int16Array): Int16Array {
    const lead = this.#history.length;
    const signal = new Float64Array(lead + input.length);
    signal.set(this.#history);
    for (let i = 0; i < input.length; i += 1) signal[lead + i] = input[i] ?? 0;
    const out = this.#direction === 'up' ? this.#interpolate(signal, input.length) : this.#decimate(signal, input.length);
    this.#history = signal.slice(signal.length - lead);
    return out;
  }

  #interpolate(signal: Float64Array, count: number): Int16Array {
    const lead = this.#history.length;
    const out = new Int16Array(count * FACTOR);
    for (let t = 0; t < count; t += 1) {
      for (let phase = 0; phase < FACTOR; phase += 1) {
        let acc = 0;
        for (let k = 0; k < TAPS_PER_PHASE; k += 1) {
          acc += (INTERPOLATOR[k * FACTOR + phase] ?? 0) * (signal[lead + t - k] ?? 0);
        }
        out[t * FACTOR + phase] = toInt16(acc);
      }
    }
    return out;
  }

  #decimate(signal: Float64Array, count: number): Int16Array {
    const lead = this.#history.length;
    const out = new Int16Array(Math.max(0, Math.ceil((count - this.#skip) / FACTOR)));
    let t = this.#skip;
    for (let produced = 0; t < count; produced += 1, t += FACTOR) {
      let acc = 0;
      for (let i = 0; i < TAPS; i += 1) acc += (LOW_PASS[i] ?? 0) * (signal[lead + t - i] ?? 0);
      out[produced] = toInt16(acc);
    }
    this.#skip = t - count;
    return out;
  }
}

// -- carrier <-> model --------------------------------------------------------------------------------------------------

/** What the voice model is asked to send and receive: G.711 mu-law as is, or little-endian PCM16 at 24 kHz. */
export type ModelAudioFormat = 'g711_ulaw' | 'pcm16';

/**
 * Converts between the carrier's audio and the model's. Mu-law at 8 kHz on both sides passes through untouched; PCM16
 * means decode, resample to 24 kHz and little-endian bytes (and the reverse). One bridge per call: it keeps the filter
 * state of each direction.
 */
export class AudioBridge {
  readonly #passThrough: boolean;
  readonly #up = new Resampler('up');
  readonly #down = new Resampler('down');
  #strayByte: number | undefined;

  constructor(carrier: AudioFormat, model: ModelAudioFormat) {
    if (carrier.encoding !== 'mulaw' || carrier.sampleRate !== 8000) {
      throw new Error(
        `Unsupported carrier audio format ${carrier.encoding} at ${carrier.sampleRate} Hz: only mu-law at 8000 Hz is supported.`,
      );
    }
    if (model !== 'g711_ulaw' && model !== 'pcm16') throw new Error(`Unsupported model audio format ${String(model)}.`);
    this.#passThrough = model === 'g711_ulaw';
  }

  /** Audio from the carrier, in the format the model takes. */
  toModel(chunk: Buffer): Buffer {
    if (this.#passThrough) return chunk;
    const pcm = this.#up.process(mulawDecode(chunk));
    const out = Buffer.allocUnsafe(pcm.length * 2);
    for (let i = 0; i < pcm.length; i += 1) out.writeInt16LE(pcm[i] ?? 0, i * 2);
    return out;
  }

  /** Audio from the model, in the carrier's format. An odd trailing byte of PCM16 waits for the next chunk. */
  fromModel(chunk: Buffer): Buffer {
    if (this.#passThrough) return chunk;
    const bytes = this.#strayByte === undefined ? chunk : Buffer.concat([Buffer.of(this.#strayByte), chunk]);
    const whole = bytes.length - (bytes.length % 2);
    this.#strayByte = whole < bytes.length ? bytes[whole] : undefined;
    const pcm = new Int16Array(whole / 2);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = bytes.readInt16LE(i * 2);
    return mulawEncode(this.#down.process(pcm));
  }
}
