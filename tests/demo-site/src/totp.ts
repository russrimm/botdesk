/** RFC 6238 TOTP (HMAC-SHA1, 30 s steps, 6 digits by default) and RFC 4648 base32. Test fixture only. */
import { createHmac } from 'node:crypto';

/** The base32 secret every demo account uses for two-step verification. */
export const DEMO_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[=\s]+/g, '');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(bytes);
}

export interface TotpOptions {
  stepSeconds?: number;
  digits?: number;
}

function hotp(key: Buffer, counter: number, digits: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', key).update(message).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    ((hmac[offset + 1] ?? 0) << 16) |
    ((hmac[offset + 2] ?? 0) << 8) |
    (hmac[offset + 3] ?? 0);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The TOTP code for `secret` (base32) at `nowMs` (epoch milliseconds). */
export function generateTotp(
  secret: string = DEMO_TOTP_SECRET,
  nowMs: number = Date.now(),
  { stepSeconds = 30, digits = 6 }: TotpOptions = {},
): string {
  return hotp(base32Decode(secret), Math.floor(nowMs / 1000 / stepSeconds), digits);
}

/** True when `code` matches the TOTP for `secret` within `window` steps either side of `nowMs`. */
export function verifyTotp(
  code: string,
  secret: string = DEMO_TOTP_SECRET,
  nowMs: number = Date.now(),
  window = 1,
  { stepSeconds = 30, digits = 6 }: TotpOptions = {},
): boolean {
  if (!new RegExp(`^\\d{${digits}}$`).test(code)) return false;
  const key = base32Decode(secret);
  const counter = Math.floor(nowMs / 1000 / stepSeconds);
  for (let delta = -window; delta <= window; delta++) {
    if (hotp(key, counter + delta, digits) === code) return true;
  }
  return false;
}
