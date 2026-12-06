import { createHmac } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 decode (case-insensitive; spaces, dashes and padding ignored). */
export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 character in TOTP secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export interface TotpOptions {
  /** Epoch milliseconds; defaults to now. */
  timeMs?: number;
  digits?: number;
  periodSeconds?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512';
}

/** RFC 6238 time-based one-time password. */
export function generateTotp(base32Secret: string, opts: TotpOptions = {}): string {
  const { digits = 6, periodSeconds = 30, algorithm = 'sha1' } = opts;
  const counter = Math.floor((opts.timeMs ?? Date.now()) / 1000 / periodSeconds);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(algorithm, base32Decode(base32Secret)).update(buf).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const bin =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** Accepts the current code plus/minus `window` steps (clock skew). */
export function verifyTotp(base32Secret: string, code: string, window = 1, opts: TotpOptions = {}): boolean {
  const { periodSeconds = 30 } = opts;
  const now = opts.timeMs ?? Date.now();
  for (let step = -window; step <= window; step++) {
    if (generateTotp(base32Secret, { ...opts, timeMs: now + step * periodSeconds * 1000 }) === code) return true;
  }
  return false;
}

/** Extract the secret (and parameters) from an `otpauth://totp/...` URI; plain base32 passes through. */
export function parseTotpSecret(input: string): { secret: string } & Pick<TotpOptions, 'digits' | 'periodSeconds' | 'algorithm'> {
  const trimmed = input.trim();
  if (!trimmed.toLowerCase().startsWith('otpauth://')) return { secret: trimmed.replace(/\s+/g, '') };
  const url = new URL(trimmed);
  const secret = url.searchParams.get('secret');
  if (!secret) throw new Error('otpauth URI has no secret');
  const algorithm = url.searchParams.get('algorithm')?.toLowerCase();
  return {
    secret,
    digits: url.searchParams.has('digits') ? Number(url.searchParams.get('digits')) : undefined,
    periodSeconds: url.searchParams.has('period') ? Number(url.searchParams.get('period')) : undefined,
    algorithm: algorithm === 'sha256' || algorithm === 'sha512' ? algorithm : undefined,
  };
}
