/** Per-test scratch directories. Kept inside the package (gitignored) instead of the system temp directory. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const baseDir =
  process.env.BOTDESK_TEST_TMP ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp');

export async function makeTempDir(prefix = 'cc-'): Promise<string> {
  await mkdir(baseDir, { recursive: true });
  return mkdtemp(path.join(baseDir, prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => undefined);
}
