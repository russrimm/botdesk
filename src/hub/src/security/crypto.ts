import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Secret } from '@botdesk/shared';

/** Wraps and unwraps per-item data keys. The master key never leaves the provider. */
export interface KeyProvider {
  /** Stable id recorded in every sealed blob (supports key rotation). */
  readonly id: string;
  wrap(dek: Uint8Array): Promise<string>;
  unwrap(wrapped: string): Promise<Uint8Array>;
}

export interface SealedBlob {
  v: 1;
  alg: 'A256GCM';
  kid: string;
  wrapped: string;
  iv: string;
  tag: string;
  ct: string;
}

const b64 = (data: Uint8Array): string => Buffer.from(data).toString('base64');
const unb64 = (text: string): Buffer => Buffer.from(text, 'base64');

function aesGcmEncrypt(key: Uint8Array, plain: Uint8Array, aad?: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv, ct, tag: cipher.getAuthTag() };
}

function aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, ct: Uint8Array, tag: Uint8Array, aad?: string) {
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * Envelope encryption: a fresh 256-bit data key per value, wrapped by the `KeyProvider`.
 * `aad` (e.g. `userId:itemId:field`) binds ciphertext to its record so blobs cannot be swapped.
 */
export class EnvelopeCrypto {
  constructor(private readonly keys: KeyProvider) {}

  async seal(plain: string | Uint8Array, aad?: string): Promise<SealedBlob> {
    const dek = randomBytes(32);
    const bytes = typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain;
    const { iv, ct, tag } = aesGcmEncrypt(dek, bytes, aad);
    const wrapped = await this.keys.wrap(dek);
    dek.fill(0);
    return { v: 1, alg: 'A256GCM', kid: this.keys.id, wrapped, iv: b64(iv), tag: b64(tag), ct: b64(ct) };
  }

  /** Decrypts into a `Secret` so the plaintext cannot be logged or serialized by accident. */
  async open(blob: SealedBlob, aad?: string): Promise<Secret> {
    const dek = await this.keys.unwrap(blob.wrapped);
    try {
      const plain = aesGcmDecrypt(dek, unb64(blob.iv), unb64(blob.ct), unb64(blob.tag), aad);
      return new Secret(plain.toString('utf8'));
    } finally {
      dek.fill(0);
    }
  }
}

/** In-memory master key: tests and ephemeral runs. */
export class StaticKeyProvider implements KeyProvider {
  readonly id: string;
  readonly #master: Buffer;

  constructor(master: Uint8Array = randomBytes(32), id = 'static-1') {
    if (master.length !== 32) throw new Error('Master key must be 32 bytes');
    this.#master = Buffer.from(master);
    this.id = id;
  }

  async wrap(dek: Uint8Array): Promise<string> {
    const { iv, ct, tag } = aesGcmEncrypt(this.#master, dek);
    return ['v1', b64(iv), b64(tag), b64(ct)].join('.');
  }

  async unwrap(wrapped: string): Promise<Uint8Array> {
    const [version, iv, tag, ct] = wrapped.split('.');
    if (version !== 'v1' || !iv || !tag || !ct) throw new Error('Unsupported wrapped key format');
    return aesGcmDecrypt(this.#master, unb64(iv), unb64(ct), unb64(tag));
  }
}

const DPAPI_PROTECT = `
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String($env:BOTDESK_DPAPI_IN)
$out = [System.Security.Cryptography.ProtectedData]::Protect($in, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($out))`;

const DPAPI_UNPROTECT = DPAPI_PROTECT.replace('::Protect(', '::Unprotect(');

function dpapi(script: string, inputB64: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, BOTDESK_DPAPI_IN: inputB64 },
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

/**
 * Local development key provider. The 256-bit master key is generated once under `dir` and,
 * on Windows, protected with DPAPI (current user). Elsewhere it is stored with mode 0600.
 * Development only; Azure uses `KeyVaultKeyProvider`.
 */
export class LocalKeyProvider extends StaticKeyProvider {
  static open(dir: string): LocalKeyProvider {
    mkdirSync(dir, { recursive: true });
    const windows = process.platform === 'win32';
    const file = join(dir, windows ? 'master.key.dpapi' : 'master.key');
    let master: Buffer;
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf8').trim();
      master = Buffer.from(windows ? dpapi(DPAPI_UNPROTECT, stored) : stored, 'base64');
    } else {
      master = randomBytes(32);
      const encoded = windows ? dpapi(DPAPI_PROTECT, master.toString('base64')) : master.toString('base64');
      writeFileSync(file, encoded, { encoding: 'utf8', mode: 0o600 });
      if (!windows) chmodSync(file, 0o600);
    }
    return new LocalKeyProvider(master, 'local-1');
  }
}
