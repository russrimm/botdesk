import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateVAPIDKeys } from 'web-push';
import type { HubConfig } from '../config';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const FILE = 'vapid.json';

function isValidPair(value: unknown): value is { publicKey: string; privateKey: string } {
  const v = value as { publicKey?: unknown; privateKey?: unknown } | null;
  return (
    typeof v?.publicKey === 'string' &&
    v.publicKey.length > 40 &&
    typeof v?.privateKey === 'string' &&
    v.privateKey.length > 20
  );
}

/**
 * VAPID keys for Web Push: from `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` when both are set, otherwise generated once and
 * persisted in `${BOTDESK_HOME}/vapid.json` (mode 0600; the private key never leaves this file and the process).
 * With `persist: false` (tests) new keys live in memory only.
 */
export function loadOrCreateVapid(
  config: Pick<HubConfig, 'home' | 'vapid'>,
  persist = true,
): VapidKeys {
  const { publicKey, privateKey, subject } = config.vapid;
  if (publicKey && privateKey) return { publicKey, privateKey, subject };

  const file = join(config.home, FILE);
  if (persist && existsSync(file)) {
    try {
      const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (isValidPair(stored))
        return { publicKey: stored.publicKey, privateKey: stored.privateKey, subject };
    } catch {
      // A corrupt file is replaced below; subscriptions made with the old keys stop working and are pruned on send.
    }
  }
  const generated = generateVAPIDKeys();
  if (persist) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(generated), { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // Windows ignores POSIX modes; the file lives in the user's profile directory.
    }
  }
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}
