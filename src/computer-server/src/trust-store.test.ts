import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trustLocalCertificatesInChromium } from './trust-store';
import type { CommandResult, CommandRunner } from './trust-store';

// A throwaway self-signed certificate (no private key kept): only its fingerprint and PEM framing matter here.
const CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBlzCCAT2gAwIBAgIUaCJMb4qu3aWMpfXHyTs8gGLV6BYwCgYIKoZIzj0EAwIw
IDEeMBwGA1UEAwwVQm90RGVzayBUZXN0IFByb3h5IENBMCAXDTI2MTIwNjE4NTYz
M1oYDzIxMjYxMTEyMTg1NjMzWjAgMR4wHAYDVQQDDBVCb3REZXNrIFRlc3QgUHJv
eHkgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQgsT/Lh4jMShUqSoMlCSkg
Xgj+B4IbBlgJGKfQWZAdrcXm3/UaonkMaQheV1LSlyrQe1qFBjZetA7+gGjSL7FM
o1MwUTAdBgNVHQ4EFgQUWtiitxERywciqgPSdDweKCL4RAIwHwYDVR0jBBgwFoAU
WtiitxERywciqgPSdDweKCL4RAIwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQD
AgNIADBFAiAnx8mkge7xtDpA/v14WxYGxGVnvPHf8rXPgdVwaFy72wIhAM7v/pA1
vVvt1B00xk9N8d6xXMDq7WTCBf8d4istOTkH
-----END CERTIFICATE-----`;

interface Call {
  args: string[];
  input?: string;
}

/** A certutil that keeps its nicknames in memory, like an NSS database would. */
function fakeCertutil(options: { databaseExists: boolean; failAdd?: boolean }) {
  const calls: Call[] = [];
  const nicknames: string[] = [];
  let exists = options.databaseExists;
  const run: CommandRunner = async (file, args, input) => {
    calls.push({ args, ...(input !== undefined ? { input } : {}) });
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    expect(file).toBe('certutil');
    if (args[0] === '-L') return exists ? ok(nicknames.map((n) => `${n}   C,,\n`).join('')) : { code: 255, stdout: '', stderr: 'SEC_ERROR_BAD_DATABASE' };
    if (args[0] === '-N') {
      exists = true;
      return ok();
    }
    if (options.failAdd) return { code: 255, stdout: '', stderr: 'SEC_ERROR_INVALID_ARGS\nmore' };
    nicknames.push(args[args.indexOf('-n') + 1] ?? '');
    return ok();
  };
  return { run, calls, nicknames };
}

describe('trustLocalCertificatesInChromium', () => {
  let root: string;
  let caDir: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'botdesk-trust-'));
    caDir = path.join(root, 'ca');
    home = path.join(root, 'home');
    mkdirSync(caDir);
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('creates the NSS database and imports each locally installed CA once, with SSL trust', async () => {
    writeFileSync(path.join(caDir, 'proxy.crt'), `${CA_PEM}\n`);
    writeFileSync(path.join(caDir, 'README.txt'), 'not a certificate');
    const certutil = fakeCertutil({ databaseExists: false });

    const first = await trustLocalCertificatesInChromium({ caDir, home, platform: 'linux', run: certutil.run });
    expect(first).toEqual({ imported: 1 });
    expect(certutil.calls.map((c) => c.args[0])).toEqual(['-L', '-N', '-A']);
    const add = certutil.calls[2]!;
    expect(add.args).toEqual(expect.arrayContaining(['-d', `sql:${path.join(home, '.pki', 'nssdb')}`, '-t', 'C,,']));
    expect(add.args[add.args.indexOf('-n') + 1]).toMatch(/^botdesk-local-ca-[0-9a-f]{16}$/);
    expect(add.input).toContain('-----BEGIN CERTIFICATE-----');

    const second = await trustLocalCertificatesInChromium({ caDir, home, platform: 'linux', run: certutil.run });
    expect(second).toEqual({ imported: 0 });
    expect(certutil.nicknames).toHaveLength(1);
  });

  it('reports a missing certutil and failed imports without throwing', async () => {
    writeFileSync(path.join(caDir, 'proxy.crt'), CA_PEM);
    const missing = await trustLocalCertificatesInChromium({
      caDir,
      home,
      platform: 'linux',
      run: async () => ({ code: 'ENOENT', stdout: '', stderr: '' }),
    });
    expect(missing.imported).toBe(0);
    expect(missing.warning).toContain('libnss3-tools');

    const failing = fakeCertutil({ databaseExists: true, failAdd: true });
    const failed = await trustLocalCertificatesInChromium({ caDir, home, platform: 'linux', run: failing.run });
    expect(failed.imported).toBe(0);
    expect(failed.warning).toContain('SEC_ERROR_INVALID_ARGS');
  });

  it('does nothing off Linux or when no CA is installed', async () => {
    writeFileSync(path.join(caDir, 'proxy.crt'), CA_PEM);
    const certutil = fakeCertutil({ databaseExists: true });
    expect(await trustLocalCertificatesInChromium({ caDir, home, platform: 'win32', run: certutil.run })).toEqual({ imported: 0 });
    expect(await trustLocalCertificatesInChromium({ caDir: path.join(root, 'none'), home, platform: 'linux', run: certutil.run })).toEqual({ imported: 0 });
    expect(certutil.calls).toHaveLength(0);
  });
});
