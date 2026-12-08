/** Per-test scratch directories, kept inside the package (gitignored) instead of the system temp directory. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const baseDir = process.env.BOTDESK_TEST_TMP ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp');

export async function makeTempDir(prefix = 'cs-'): Promise<string> {
  await mkdir(baseDir, { recursive: true });
  return mkdtemp(path.join(baseDir, prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => undefined);
}

/** Config variables that keep a test host inside `dir`: on Linux `WORKSPACE_DIR` otherwise defaults to the real `/workspace`. */
export function dirEnv(dir: string): { DATA_DIR: string; WORKSPACE_DIR: string } {
  return { DATA_DIR: dir, WORKSPACE_DIR: path.join(dir, 'workspace') };
}

/** Polls until `check` returns a truthy value (or throws a timeout error). */
export async function waitFor<T>(check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 5000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
