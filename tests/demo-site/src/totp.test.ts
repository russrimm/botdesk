import { describe, expect, it } from 'vitest';
import { base32Decode, generateTotp, verifyTotp } from './totp';

describe('totp (RFC 6238, SHA-1)', () => {
  // Appendix B vectors for the ASCII secret "12345678901234567890" (8 digits).
  const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
  ])('matches the RFC vector at T=%i', (seconds, expected) => {
    expect(generateTotp(rfcSecret, seconds * 1000, { digits: 8 })).toBe(expected);
    expect(generateTotp(rfcSecret, seconds * 1000)).toBe(expected.slice(-6));
  });

  it('decodes base32 with padding, spaces, and lowercase', () => {
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ').toString('ascii')).toBe('12345678901234567890');
    expect(base32Decode('mfrg gzdf mz== ').toString('ascii')).toBe('abcdef');
    expect(() => base32Decode('not base32!')).toThrow();
  });

  it('verifies within +/- one step and nowhere else', () => {
    const now = 1_700_000_000_000;
    const code = generateTotp('JBSWY3DPEHPK3PXP', now);
    expect(verifyTotp(code, 'JBSWY3DPEHPK3PXP', now)).toBe(true);
    expect(verifyTotp(code, 'JBSWY3DPEHPK3PXP', now + 30_000)).toBe(true);
    expect(verifyTotp(code, 'JBSWY3DPEHPK3PXP', now - 30_000)).toBe(true);
    expect(verifyTotp(code, 'JBSWY3DPEHPK3PXP', now + 90_000)).toBe(false);
    expect(verifyTotp('12345', 'JBSWY3DPEHPK3PXP', now)).toBe(false);
    expect(verifyTotp('abcdef', 'JBSWY3DPEHPK3PXP', now)).toBe(false);
  });
});
