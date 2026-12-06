/** Dropping root: the whole desktop, the browser and every exec run as the unprivileged user (`bot`). */
import { chownSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export interface PasswdEntry {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

export function findUser(name: string, passwdText: string): PasswdEntry | undefined {
  for (const line of passwdText.split('\n')) {
    const parts = line.split(':');
    if (parts[0] === name && parts.length >= 6) {
      return { name, uid: Number(parts[2]), gid: Number(parts[3]), home: parts[5] ?? '/' };
    }
  }
  return undefined;
}

function chownTree(root: string, uid: number, gid: number): void {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    try {
      const info = statSync(current);
      if (info.uid !== uid || info.gid !== gid) chownSync(current, uid, gid);
      if (info.isDirectory()) for (const name of readdirSync(current)) stack.push(path.join(current, name));
    } catch {
      /* a vanished or unreadable entry is not fatal */
    }
  }
}

export interface DropResult {
  dropped: boolean;
  user?: PasswdEntry;
}

/**
 * When running as root and `user` is not root: hands the given directories to the user, then switches uid/gid for the
 * whole process (children inherit it). Does nothing when not root (or on Windows).
 */
export function dropPrivileges(user: string, ownedDirs: string[], log: (message: string) => void): DropResult {
  if (process.getuid?.() !== 0) return { dropped: false };
  if (user === '' || user === 'root') {
    log('running as root (RUN_AS_USER is root)');
    return { dropped: false };
  }
  let passwd: string;
  try {
    passwd = readFileSync('/etc/passwd', 'utf8');
  } catch {
    throw new Error('Cannot read /etc/passwd to drop privileges.');
  }
  const entry = findUser(user, passwd);
  if (!entry) throw new Error(`The user "${user}" does not exist; refusing to run the computer as root. Set RUN_AS_USER or create the user (scripts/install-desktop.sh).`);
  for (const dir of ownedDirs) chownTree(dir, entry.uid, entry.gid);
  // Supplementary groups of root must not survive the switch; the user's own group is enough for the desktop.
  process.setgroups?.([entry.gid]);
  process.setgid?.(entry.gid);
  process.setuid?.(entry.uid);
  process.env.HOME = entry.home;
  process.env.USER = user;
  process.env.LOGNAME = user;
  log(`dropped privileges to ${user} (uid ${entry.uid})`);
  return { dropped: true, user: entry };
}
