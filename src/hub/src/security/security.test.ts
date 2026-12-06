import { describe, expect, it } from 'vitest';
import { Secret } from '@botdesk/shared';
import { EnvelopeCrypto, LocalKeyProvider, StaticKeyProvider } from './crypto';
import { base32Decode, generateTotp, parseTotpSecret, verifyTotp } from './totp';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('EnvelopeCrypto', () => {
  const crypto = new EnvelopeCrypto(new StaticKeyProvider());

  it('round-trips and returns a redacting Secret', async () => {
    const blob = await crypto.seal('hunter2-correct-horse', 'usr_1:vi_1:password');
    expect(JSON.stringify(blob)).not.toContain('hunter2');
    const secret = await crypto.open(blob, 'usr_1:vi_1:password');
    expect(secret).toBeInstanceOf(Secret);
    expect(secret.reveal()).toBe('hunter2-correct-horse');
    expect(JSON.stringify({ secret })).not.toContain('hunter2');
    expect(String(secret)).toBe('[REDACTED]');
  });

  it('uses a fresh data key and nonce each time', async () => {
    const a = await crypto.seal('same');
    const b = await crypto.seal('same');
    expect(a.ct).not.toBe(b.ct);
    expect(a.wrapped).not.toBe(b.wrapped);
  });

  it('binds ciphertext to its AAD and detects tampering', async () => {
    const blob = await crypto.seal('value', 'usr_1:vi_1:password');
    await expect(crypto.open(blob, 'usr_1:vi_2:password')).rejects.toThrow();
    const tampered = { ...blob, ct: Buffer.from('AAAA' + blob.ct).toString('base64') };
    await expect(crypto.open(tampered, 'usr_1:vi_1:password')).rejects.toThrow();
  });

  it('cannot be opened with a different master key', async () => {
    const blob = await crypto.seal('value');
    const other = new EnvelopeCrypto(new StaticKeyProvider());
    await expect(other.open(blob)).rejects.toThrow();
  });
});

describe('LocalKeyProvider', () => {
  it('persists a master key and reopens it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botdesk-keys-'));
    try {
      const first = new EnvelopeCrypto(LocalKeyProvider.open(dir));
      const blob = await first.seal('persisted');
      const second = new EnvelopeCrypto(LocalKeyProvider.open(dir));
      expect((await second.open(blob)).reveal()).toBe('persisted');
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      // The stored key material must not be the raw master key on Windows (DPAPI-protected).
      if (process.platform === 'win32') {
        const stored = readFileSync(join(dir, files[0] as string), 'utf8').trim();
        expect(stored.length).toBeGreaterThan(44);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('TOTP (RFC 6238 SHA-1 vectors)', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII "12345678901234567890"
  const vectors: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];

  it.each(vectors)('time %i -> %s', (seconds, expected) => {
    expect(generateTotp(secret, { timeMs: seconds * 1000, digits: 8 })).toBe(expected);
    expect(generateTotp(secret, { timeMs: seconds * 1000, digits: 6 })).toBe(expected.slice(-6));
  });

  it('verifies within the skew window only', () => {
    const now = 1_700_000_000_000;
    const code = generateTotp(secret, { timeMs: now });
    expect(verifyTotp(secret, code, 1, { timeMs: now + 30_000 })).toBe(true);
    expect(verifyTotp(secret, code, 1, { timeMs: now + 120_000 })).toBe(false);
  });

  it('decodes base32 loosely and parses otpauth URIs', () => {
    expect(base32Decode('gezd gnbv-gy3t qojq====').toString()).toBe('1234567890');
    const parsed = parseTotpSecret('otpauth://totp/Acme:demo?secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256');
    expect(parsed).toEqual({ secret: 'JBSWY3DPEHPK3PXP', digits: 8, periodSeconds: 60, algorithm: 'sha256' });
    expect(parseTotpSecret('JBSW Y3DP EHPK 3PXP').secret).toBe('JBSWY3DPEHPK3PXP');
    expect(() => base32Decode('not*base32')).toThrow();
  });
});
