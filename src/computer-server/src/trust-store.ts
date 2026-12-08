/**
 * Makes Chromium trust the CAs a platform installed in the system store.
 *
 * Chromium on Linux ignores /etc/ssl/certs: extra roots must be in the NSS database of the user running it
 * (`~/.pki/nssdb`). Hosts that route egress through a TLS-intercepting proxy (ACA Sandbox installs "ADC Egress Proxy Root CA"
 * at boot as /usr/local/share/ca-certificates/adc-proxy-ca.crt) work for curl and fail every https page in the browser with
 * ERR_CERT_AUTHORITY_INVALID. Importing those certificates into the NSS database fixes it. Needs `certutil` (libnss3-tools).
 *
 * Best effort and idempotent: it never throws, and a certificate that is already imported is left alone.
 */
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Where `update-ca-certificates` looks for locally installed CAs (one PEM per `.crt` file). */
export const LOCAL_CA_DIR = '/usr/local/share/ca-certificates';

export interface CommandResult {
  /** Exit code, or `ENOENT` when the program does not exist. */
  code: number | 'ENOENT';
  stdout: string;
  stderr: string;
}

export type CommandRunner = (file: string, args: string[], input?: string) => Promise<CommandResult>;

export interface TrustOptions {
  caDir?: string;
  /** Home of the user running the browser. Default `$HOME`. */
  home?: string;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
}

export interface TrustResult {
  /** Certificates added to the NSS database by this call. */
  imported: number;
  /** Set when something went wrong that leaves the browser without the CA; the reason, for the log. */
  warning?: string;
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;

const runCommand: CommandRunner = (file, args, input) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { timeout: 20_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = !error ? 0 : typeof error.code === 'number' ? error.code : error.code === 'ENOENT' ? 'ENOENT' : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (input !== undefined) child.stdin?.end(input);
  });

interface LocalCertificate {
  nickname: string;
  pem: string;
}

async function readLocalCertificates(caDir: string): Promise<LocalCertificate[]> {
  const names = await readdir(caDir).catch(() => [] as string[]);
  const found = new Map<string, LocalCertificate>();
  for (const name of names.filter((n) => /\.(crt|pem)$/i.test(n)).sort()) {
    const text = await readFile(path.join(caDir, name), 'utf8').catch(() => '');
    for (const block of text.match(PEM_BLOCK) ?? []) {
      try {
        const fingerprint = new X509Certificate(block).fingerprint256.replaceAll(':', '').toLowerCase();
        const nickname = `botdesk-local-ca-${fingerprint.slice(0, 16)}`;
        if (!found.has(nickname)) found.set(nickname, { nickname, pem: `${block}\n` });
      } catch {
        // not a certificate: skip it
      }
    }
  }
  return [...found.values()];
}

const firstLine = (text: string): string => text.trim().split('\n')[0]?.slice(0, 200) ?? '';

export async function trustLocalCertificatesInChromium(options: TrustOptions = {}): Promise<TrustResult> {
  if ((options.platform ?? process.platform) !== 'linux') return { imported: 0 };
  try {
    const certificates = await readLocalCertificates(options.caDir ?? LOCAL_CA_DIR);
    if (certificates.length === 0) return { imported: 0 };

    const run = options.run ?? runCommand;
    const nssDir = path.join(options.home ?? process.env.HOME ?? os.homedir(), '.pki', 'nssdb');
    const database = `sql:${nssDir}`;
    await mkdir(nssDir, { recursive: true });

    const listed = await run('certutil', ['-L', '-d', database]);
    if (listed.code === 'ENOENT') return { imported: 0, warning: 'certutil is not installed (package libnss3-tools), so the browser cannot trust the local CAs' };
    if (listed.code !== 0) {
      const created = await run('certutil', ['-N', '-d', database, '--empty-password']);
      if (created.code !== 0) return { imported: 0, warning: `could not create the NSS database ${nssDir}: ${firstLine(created.stderr)}` };
    }

    let imported = 0;
    const failures: string[] = [];
    for (const certificate of certificates) {
      if (listed.stdout.includes(certificate.nickname)) continue;
      const added = await run('certutil', ['-A', '-d', database, '-n', certificate.nickname, '-t', 'C,,'], certificate.pem);
      if (added.code === 0) imported += 1;
      else failures.push(`${certificate.nickname}: ${firstLine(added.stderr)}`);
    }
    return failures.length > 0 ? { imported, warning: `could not import ${failures.join('; ')}` } : { imported };
  } catch (error) {
    return { imported: 0, warning: `trusting the local CAs failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
