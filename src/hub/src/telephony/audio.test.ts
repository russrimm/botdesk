import { describe, expect, it } from 'vitest';
import { AudioBridge, MULAW_SILENCE, Resampler, mulawDecode, mulawEncode } from './audio';

const encode1 = (sample: number): number => mulawEncode(Int16Array.of(sample))[0] ?? -1;
const decode1 = (code: number): number => mulawDecode(Uint8Array.of(code))[0] ?? NaN;

const tone = (hz: number, rate: number, samples: number, amplitude = 10_000): Int16Array =>
  Int16Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / rate)));

/** Amplitude of the `hz` component of `samples` (a single DFT bin; exact over whole cycles). */
function amplitudeAt(samples: Int16Array, hz: number, rate: number): number {
  let re = 0;
  let im = 0;
  samples.forEach((sample, i) => {
    const angle = (2 * Math.PI * hz * i) / rate;
    re += sample * Math.cos(angle);
    im -= sample * Math.sin(angle);
  });
  return (2 * Math.hypot(re, im)) / samples.length;
}

/** A repeatable pseudo-random signal, so chunking tests are not just a clean tone. */
function noisyTone(samples: number): Int16Array {
  let seed = 12345;
  const base = tone(700, 8000, samples, 8000);
  return base.map((value) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return value + ((seed >> 8) % 2001) - 1000;
  });
}

const concat = (parts: Int16Array[]): Int16Array => {
  const out = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

function inChunks<T extends { length: number; slice(from: number, to: number): T }>(data: T, sizes: number[]): T[] {
  const parts: T[] = [];
  for (let at = 0, i = 0; at < data.length; i += 1) {
    const size = sizes[i % sizes.length] ?? 1;
    parts.push(data.slice(at, at + size));
    at += size;
  }
  return parts;
}

describe('G.711 mu-law', () => {
  it('matches the reference code values', () => {
    expect(MULAW_SILENCE).toBe(0xff);
    expect(encode1(0)).toBe(0xff);
    expect(decode1(0xff)).toBe(0);
    expect(decode1(0x7f)).toBe(0); // negative zero
    expect(encode1(8)).toBe(0xfe);
    expect(decode1(0xfe)).toBe(8);
    expect(decode1(0x7e)).toBe(-8);
    expect(encode1(1000)).toBe(0xce);
    expect(decode1(0xce)).toBe(988);
    expect(encode1(-1000)).toBe(0x4e);
    expect(decode1(0x4e)).toBe(-988);
    // The full-scale codes, and clipping at 32635.
    expect(decode1(0x80)).toBe(32124);
    expect(decode1(0x00)).toBe(-32124);
    expect(encode1(32767)).toBe(0x80);
    expect(encode1(32635)).toBe(0x80);
    expect(encode1(-32768)).toBe(0x00);
  });

  it('round-trips the whole 16-bit range within one quantization step', () => {
    let worst = 0;
    for (let sample = -32768; sample <= 32767; sample += 1) {
      const decoded = decode1(encode1(sample));
      const biased = Math.min(Math.abs(sample), 32635) + 0x84;
      const step = 2 ** (31 - Math.clz32(biased >> 7) + 3);
      const error = Math.abs(decoded - sample);
      if (error >= step) throw new Error(`sample ${sample} decoded to ${decoded} (step ${step})`);
      if (decoded * sample < 0) throw new Error(`sample ${sample} changed sign (${decoded})`);
      worst = Math.max(worst, error / step);
    }
    expect(worst).toBeLessThan(1);
  });

  it('encodes every code it decodes back to the same code (negative zero aside)', () => {
    for (let code = 0; code < 256; code += 1) {
      expect(encode1(decode1(code))).toBe(code === 0x7f ? 0xff : code);
    }
  });

  it('converts whole buffers', () => {
    const pcm = Int16Array.of(0, 1000, -1000, 32767, -32768);
    const bytes = mulawEncode(pcm);
    expect([...bytes]).toEqual([0xff, 0xce, 0x4e, 0x80, 0x00]);
    expect([...mulawDecode(bytes)]).toEqual([0, 988, -988, 32124, -32124]);
    expect(mulawDecode(new Uint8Array(0))).toHaveLength(0);
  });
});

describe('Resampler', () => {
  it('makes three samples from one and one from three', () => {
    expect(new Resampler('up').process(new Int16Array(160))).toHaveLength(480);
    expect(new Resampler('down').process(new Int16Array(480))).toHaveLength(160);
    expect(new Resampler('up').process(new Int16Array(0))).toHaveLength(0);
  });

  it('passes DC at unity gain in both directions', () => {
    const constant = new Int16Array(1200).fill(5000);
    for (const direction of ['up', 'down'] as const) {
      const out = new Resampler(direction).process(constant);
      const settled = out.slice(out.length / 2);
      expect(Math.min(...settled)).toBeGreaterThanOrEqual(4999);
      expect(Math.max(...settled)).toBeLessThanOrEqual(5001);
    }
  });

  it('carries a 1 kHz tone through 8 kHz -> 24 kHz -> 8 kHz with little error', () => {
    const input = tone(1000, 8000, 4000);
    const up = new Resampler('up').process(input);
    expect(up).toHaveLength(12_000);
    const output = new Resampler('down').process(up);
    expect(output).toHaveLength(4000);
    // Linear phase: each stage delays by 36 samples at 24 kHz, which is 24 samples at 8 kHz in total.
    const delay = 24;
    let worst = 0;
    for (let i = 200; i < input.length; i += 1) worst = Math.max(worst, Math.abs((output[i] ?? 0) - (input[i - delay] ?? 0)));
    expect(worst).toBeLessThan(100); // 1% of the amplitude
    expect(amplitudeAt(output.slice(400, 400 + 2400), 1000, 8000)).toBeGreaterThan(9900);
  });

  it('gives the same output however the stream is cut into chunks', () => {
    const input = noisyTone(2400);
    const high = new Resampler('up').process(noisyTone(1000));
    for (const [direction, signal] of [
      ['up', input],
      ['down', high],
      ['down', high.slice(0, 2999)],
    ] as const) {
      const whole = new Resampler(direction).process(signal);
      for (const sizes of [[1], [7], [2, 5, 11, 160], [161, 3, 40, 1, 2], [signal.length]]) {
        const resampler = new Resampler(direction);
        const pieces = inChunks(signal, sizes).map((part) => resampler.process(part));
        expect(concat(pieces)).toEqual(whole);
      }
    }
  });

  it('low-passes before decimating so nothing above 4 kHz folds back', () => {
    const above = tone(5000, 24_000, 7200); // folds to 3 kHz at 8 kHz if it is not filtered out
    const folded = new Resampler('down').process(above).slice(100);
    expect(amplitudeAt(folded, 3000, 8000)).toBeLessThan(100); // under 1% of 10000
    const inBand = new Resampler('down').process(tone(2000, 24_000, 7200)).slice(100);
    expect(amplitudeAt(inBand, 2000, 8000)).toBeGreaterThan(9800);
    const edge = new Resampler('down').process(tone(3000, 24_000, 7200)).slice(100);
    expect(amplitudeAt(edge, 3000, 8000)).toBeGreaterThan(8500);
  });

  it('suppresses the spectral images when it upsamples', () => {
    const up = new Resampler('up').process(tone(3000, 8000, 1600)).slice(300);
    expect(amplitudeAt(up, 3000, 24_000)).toBeGreaterThan(8500);
    expect(amplitudeAt(up, 5000, 24_000)).toBeLessThan(100); // 8 kHz - 3 kHz
    expect(amplitudeAt(up, 11_000, 24_000)).toBeLessThan(100); // 8 kHz + 3 kHz
  });

  it('never wraps around on a full-scale signal', () => {
    const square = Int16Array.from({ length: 800 }, (_, i) => ((i >> 3) & 1 ? -32768 : 32767));
    const out = new Resampler('up').process(square);
    expect(Math.max(...out)).toBeLessThanOrEqual(32767);
    expect(Math.min(...out)).toBeGreaterThanOrEqual(-32768);
    // A square wave overshoots, so a wrap would show up as a jump of more than the full range.
    for (let i = 1; i < out.length; i += 1) expect(Math.abs((out[i] ?? 0) - (out[i - 1] ?? 0))).toBeLessThan(40_000);
  });
});

describe('AudioBridge', () => {
  const MULAW = { encoding: 'mulaw', sampleRate: 8000 } as const;

  it('passes mu-law through untouched when the model speaks mu-law', () => {
    const bridge = new AudioBridge(MULAW, 'g711_ulaw');
    const chunk = Buffer.from([1, 2, 3, 0xff]);
    expect(bridge.toModel(chunk)).toBe(chunk);
    expect(bridge.fromModel(chunk)).toBe(chunk);
  });

  it('turns mu-law into 24 kHz little-endian PCM16 for a PCM16 model', () => {
    const bridge = new AudioBridge(MULAW, 'pcm16');
    const silence = bridge.toModel(Buffer.alloc(160, MULAW_SILENCE));
    expect(silence).toHaveLength(960);
    expect(silence.every((byte) => byte === 0)).toBe(true);

    const loud = bridge.toModel(mulawEncode(tone(1000, 8000, 800)));
    expect(loud).toHaveLength(4800);
    const samples = Int16Array.from({ length: 2400 }, (_, i) => loud.readInt16LE(i * 2));
    expect(amplitudeAt(samples.slice(240), 1000, 24_000)).toBeGreaterThan(9500);
  });

  it('turns PCM16 from the model into mu-law at 8 kHz', () => {
    const bridge = new AudioBridge(MULAW, 'pcm16');
    const silent = bridge.fromModel(Buffer.alloc(960));
    expect(silent).toHaveLength(160);
    expect(silent.every((byte) => byte === MULAW_SILENCE)).toBe(true);

    const pcm = tone(1000, 24_000, 2400);
    const bytes = Buffer.alloc(pcm.length * 2);
    pcm.forEach((sample, i) => bytes.writeInt16LE(sample, i * 2));
    const out = bridge.fromModel(bytes);
    expect(out).toHaveLength(800);
    expect(amplitudeAt(mulawDecode(out).slice(80), 1000, 8000)).toBeGreaterThan(9500);
  });

  it('carries an odd trailing byte over to the next chunk', () => {
    const pcm = tone(900, 24_000, 3000);
    const bytes = Buffer.alloc(pcm.length * 2);
    pcm.forEach((sample, i) => bytes.writeInt16LE(sample, i * 2));
    const whole = new AudioBridge(MULAW, 'pcm16').fromModel(bytes);
    for (const sizes of [[1], [999], [1001, 3, 1, 2, 17]]) {
      const bridge = new AudioBridge(MULAW, 'pcm16');
      const parts = inChunks(bytes, sizes).map((part) => bridge.fromModel(part));
      expect(Buffer.concat(parts).equals(whole)).toBe(true);
    }
    expect(new AudioBridge(MULAW, 'pcm16').fromModel(Buffer.from([7]))).toHaveLength(0);
  });

  it('round-trips a tone carrier -> model -> carrier', () => {
    const bridge = new AudioBridge(MULAW, 'pcm16');
    const sent = mulawEncode(tone(1000, 8000, 4000));
    const back = bridge.fromModel(bridge.toModel(sent));
    expect(back).toHaveLength(sent.length);
    expect(amplitudeAt(mulawDecode(back).slice(400, 400 + 2400), 1000, 8000)).toBeGreaterThan(9500);
  });

  it('refuses carrier formats it cannot convert, with a clear message', () => {
    expect(() => new AudioBridge({ encoding: 'alaw', sampleRate: 8000 }, 'pcm16')).toThrow(/only mu-law at 8000 Hz/);
    expect(() => new AudioBridge({ encoding: 'mulaw', sampleRate: 16_000 }, 'g711_ulaw')).toThrow(/mulaw at 16000 Hz/);
    expect(() => new AudioBridge({ encoding: 'pcm16', sampleRate: 24_000 }, 'pcm16')).toThrow(/Unsupported carrier audio format/);
  });
});
