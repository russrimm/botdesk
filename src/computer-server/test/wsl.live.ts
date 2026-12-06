/**
 * LIVE validation of the Linux desktop computer inside the dedicated WSL2 distro `botdesk-computer`.
 *
 * Opt-in (it needs the distro, takes a minute and drives a real X display):
 *   npm run test:wsl -w @botdesk/computer-server        (rebuilds the bundle, deploys it, runs this file)
 * It is not part of `npm test`: the file is not named *.test.ts, and it only runs with BOTDESK_WSL_LIVE=1.
 *
 * One-time setup: `scripts\wsl-setup.ps1` (creates the distro, installs the desktop). The test starts the supervisor
 * through `WslProvisioner`, verifies everything FROM WINDOWS over http://127.0.0.1:<port>, and stops the supervisor again.
 * The distro itself stays installed. Never touches the machine's own distros.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { WslProvisioner, defaultStateDir } from '@botdesk/computer-core/provisioners';
import { RemoteComputer } from '@botdesk/computer-core/remote';
import { Secret } from '@botdesk/shared';
import type { Frame, SecretFillRequest } from '@botdesk/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const LIVE = process.env.BOTDESK_WSL_LIVE === '1';
const PORT = Number(process.env.BOTDESK_WSL_PORT ?? 18080);
/** Random per run, so a stray server from an earlier run can never answer for this one. */
const SITE_PORT = 20_000 + Math.floor(Math.random() * 20_000);
const PASSWORD = `Zx9!wsl-live-${randomBytes(6).toString('hex')}`;
const USERNAME = 'live.user@example.test';
/** Typed through xdotool; the shell inside xterm evaluates 6*7, so seeing MARKER-42 proves the keystrokes were executed. */
const TYPED_COMMAND = 'echo MARKER-$((6*7)) > /workspace/live-typed.txt; echo MARKER-$((6*7))';
/** Removes what the test created. `[s]`/`[x]` keep pkill from matching the shell that runs this line. */
const CLEANUP = "pkill -f '[s]ite/server.py'; pkill -x xterm; rm -rf /workspace/site /workspace/live-*";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const pngSize = (data: Uint8Array): { width: number; height: number } => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
};

function refOf(snapshotText: string, pattern: RegExp): string {
  for (const line of snapshotText.split('\n')) {
    const match = pattern.test(line) ? /\[ref=([A-Za-z0-9]+)\]/.exec(line) : null;
    if (match?.[1]) return match[1];
  }
  throw new Error(`No snapshot line matches ${String(pattern)}:\n${snapshotText}`);
}

const SITE_PY = `import hashlib, html, json
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs

PAGE = """<!doctype html><html><head><title>Live login</title></head><body>
<h1>Live login</h1>
<form method="post" action="/login">
<p><label>Username <input type="text" name="username" autocomplete="off"></label></p>
<p><label>Password <input type="password" name="password" autocomplete="off"></label></p>
<p><button type="submit">Sign in</button></p>
</form></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body, ctype="text/html; charset=utf-8"):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/login"):
            self._send(200, PAGE)
        else:
            self._send(404, "not found", "text/plain")

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        form = parse_qs(self.rfile.read(length).decode("utf-8"))
        username = form.get("username", [""])[0]
        password = form.get("password", [""])[0]
        record = {
            "username": username,
            "passwordSha256": hashlib.sha256(password.encode("utf-8")).hexdigest(),
            "passwordLength": len(password),
        }
        with open("/workspace/site/received.json", "w") as handle:
            json.dump(record, handle)
        self._send(200, "<!doctype html><title>Welcome</title><h1>Welcome, %s</h1>" % html.escape(username))

    def log_message(self, fmt, *args):
        pass


HTTPServer(("127.0.0.1", ${SITE_PORT}), Handler).serve_forever()
`;

describe.skipIf(!LIVE)('live: the Linux desktop computer in the dedicated WSL2 distro', () => {
  let provisioner: WslProvisioner;
  let computer: RemoteComputer;
  let token: string;
  let base: string;
  /** Everything the agent side saw while secrets were involved (must never contain the password). */
  const exchanged: unknown[] = [];

  const sh = async (command: string, env?: Record<string, string>): Promise<string> => {
    const result = await computer.exec(command, env ? { env } : {});
    return result.stdout.trim();
  };
  const waitUntil = async (what: string, check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await check().catch(() => false)) return;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await sleep(250);
    }
  };

  beforeAll(async () => {
    // Per-request log lines are noise here; everything else the supervisor says is shown.
    provisioner = new WslProvisioner({ port: PORT, onLog: (line) => !/incoming request|request completed/.test(line) && process.stdout.write(`    [wsl] ${line}\n`) });
    expect(await provisioner.distro.exists(), 'the distro botdesk-computer must exist: run scripts\\wsl-setup.ps1').toBe(true);
    await provisioner.stop(); // a supervisor from an earlier run would keep serving the old bundle
    expect(typeof (await provisioner.deploy())).toBe('boolean');
    token = readFileSync(path.join(defaultStateDir(), `${provisioner.distro.name}.token`), 'utf8').trim();
    computer = new RemoteComputer({ id: 'live-wsl', backend: 'local-linux-desktop', provisioner });
    await computer.start();
    base = computer.resource.url ?? `http://127.0.0.1:${PORT}`;
  });

  afterAll(async () => {
    if (!computer) return;
    // `[s]` keeps pkill from matching the very shell that runs this command line.
    await sh(`${CLEANUP}; true`).catch(() => undefined);
    await computer.stop().catch(() => undefined);
  });

  it('serves /health without a token and everything else only with it', async () => {
    const health = await fetch(`${base}/health`);
    expect(await health.json()).toEqual({ status: 'ok', protocol: 1 });
    expect((await fetch(`${base}/v1/status`)).status).toBe(401);
    expect((await fetch(`${base}/v1/status`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const status = (await (await fetch(`${base}/v1/status`, { headers: { authorization: `Bearer ${token}` } })).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ protocol: 1, state: 'running', desktop: { available: true, driver: 'xdotool', width: 1280, height: 800 }, browser: { headless: false } });
    expect(computer.capabilities).toMatchObject({ desktopApps: true, state: 'persistent', frameStreaming: 'push' });
    expect(computer.resource).toMatchObject({ distro: 'botdesk-computer', port: String(PORT) });
  });

  it('runs the desktop stack as the unprivileged bot user and keeps the token out of commands', async () => {
    expect(await sh('id -un')).toBe('bot');
    expect(await sh('pwd')).toBe('/workspace');
    const processes = await sh('ps -eo user:12,args');
    expect(processes).toMatch(/^bot\s+Xvfb :99 /m);
    expect(processes).toMatch(/^bot\s+openbox/m);
    expect(processes).toMatch(/^bot\s+\/usr\/local\/bin\/node \/opt\/botdesk\/computer\/main\.mjs/m);
    expect(await sh('echo "${COMPUTER_TOKEN:-unset}"')).toBe('unset');
    expect(await sh('. /etc/os-release && echo "$VERSION_ID"')).toBe('24.04');
  });

  it('desktop screen: the whole X display, in both formats, one exclusive seat', async () => {
    const desktop = await computer.openScreen({ kind: 'desktop', botId: 'bot_live', label: 'Live desktop' });
    try {
      expect(desktop).toMatchObject({ kind: 'desktop', width: 1280, height: 800, botId: 'bot_live' });
      const png = await computer.screenshot(desktop.id, { format: 'png' });
      expect(png).toMatchObject({ mime: 'image/png', width: 1280, height: 800 });
      expect(pngSize(png.data)).toEqual({ width: 1280, height: 800 });
      expect(png.data.length).toBeGreaterThan(2000);
      const jpeg = await computer.screenshot(desktop.id, { format: 'jpeg', quality: 60 });
      expect(Array.from(jpeg.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
      expect(jpeg.width).toBe(1280);
      await expect(computer.openScreen({ kind: 'desktop', botId: 'someone_else' })).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      await computer.closeScreen(desktop.id);
    }
  });

  it('desktop screen: clicks and types into a real application (xterm); the screen shows what the shell printed', async () => {
    const desktop = await computer.openScreen({ kind: 'desktop', botId: 'bot_live' });
    try {
      await sh('rm -f /workspace/live-*');
      await sh('nohup xterm -fa Monospace -fs 26 -geometry 62x20+20+40 -bg black -fg white -title live-xterm >/dev/null 2>&1 &');
      await waitUntil('the xterm window', async () => (await sh('xdotool search --onlyvisible --class xterm | head -1')) !== '');
      await sleep(1000);
      const before = await computer.screenshot(desktop.id, { format: 'png' });

      expect(await computer.act(desktop.id, [{ type: 'click', x: 400, y: 200 }, { type: 'type', text: TYPED_COMMAND }, { type: 'keypress', keys: ['ENTER'] }, { type: 'wait', ms: 700 }])).toMatchObject({ ok: true });
      // the shell inside xterm evaluated the arithmetic that the keystrokes spelled: the input reached the application
      await waitUntil('the typed command to run', async () => (await sh('cat /workspace/live-typed.txt')) === 'MARKER-42');

      // the screenshot shows it: OCR (tesseract inside the distro) reads the printed marker back
      const after = await computer.screenshot(desktop.id, { format: 'png' });
      expect(sha256(after.data)).not.toBe(sha256(before.data));
      await computer.writeFile('live-shot-after.png', after.data);
      const ocr = await sh('tesseract /workspace/live-shot-after.png - --psm 6 2>/dev/null');
      expect(ocr).toMatch(/MARKER[-\s]{0,3}42/i);
      expect((await computer.pageInfo(desktop.id)).title.length).toBeGreaterThan(0);

      // key combinations: Ctrl+C interrupts a long sleep, so the next typed command can still run
      await computer.act(desktop.id, [
        { type: 'type', text: 'sleep 300; echo SLEPT > /workspace/live-slept.txt' },
        { type: 'keypress', keys: ['ENTER'] },
        { type: 'wait', ms: 500 },
        { type: 'keypress', keys: ['CTRL', 'C'] },
        { type: 'wait', ms: 400 },
        { type: 'type', text: 'echo CTRLC-OK > /workspace/live-ctrlc.txt' },
        { type: 'keypress', keys: ['ENTER'] },
        { type: 'wait', ms: 500 },
      ]);
      await waitUntil('Ctrl+C to free the shell', async () => (await sh('cat /workspace/live-ctrlc.txt')) === 'CTRLC-OK');
      expect(await sh('cat /workspace/live-slept.txt 2>/dev/null || echo not-slept')).toBe('not-slept');
    } finally {
      await sh('pkill -x xterm; true');
      await computer.closeScreen(desktop.id);
    }
  });

  it('desktop screen: frames stream over SSE', async () => {
    const desktop = await computer.openScreen({ kind: 'desktop', botId: 'bot_live' });
    const frames: Frame[] = [];
    const stop = computer.subscribeFrames(desktop.id, (frame) => frames.push(frame), { fps: 5, quality: 50 });
    try {
      await waitUntil('three frames', async () => frames.length >= 3, 15_000);
      expect(frames[0]).toMatchObject({ screenId: desktop.id, mime: 'image/jpeg', width: 1280, height: 800 });
      expect(Array.from(frames[0]!.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
      expect(computer.capabilities.frameStreaming).toBe('push');
    } finally {
      stop();
      await computer.closeScreen(desktop.id);
    }
  });

  describe('browser screen on a page served from inside the distro', () => {
    const secret = (value: string, extra: Partial<SecretFillRequest> = {}): SecretFillRequest => ({ value: new Secret(value), kind: 'password', allowedDomains: ['127.0.0.1'], ...extra });
    let screenId = '';

    beforeAll(async () => {
      await computer.writeFile('site/server.py', encode(SITE_PY));
      await sh('nohup python3 /workspace/site/server.py > /workspace/site/server.log 2>&1 &');
      await waitUntil('the python site', async () => (await sh(`curl -s http://127.0.0.1:${SITE_PORT}/login`)).includes('Live login'));
    });

    it('is blocked by the default network policy (private addresses) until the policy is relaxed', async () => {
      const screen = await computer.openScreen({ label: 'Live login', url: 'about:blank' });
      screenId = screen.id;
      const blocked = await computer.semantic(screenId, { type: 'navigate', url: `http://127.0.0.1:${SITE_PORT}/login` });
      expect(blocked).toMatchObject({ ok: false, error: expect.stringMatching(/private network address/i) });
      await computer.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: false });
      const allowed = await computer.semantic(screenId, { type: 'navigate', url: `http://127.0.0.1:${SITE_PORT}/login` });
      expect(allowed).toMatchObject({ ok: true, url: `http://127.0.0.1:${SITE_PORT}/login`, title: 'Live login' });
    });

    it('is headed Chromium on the X display: its window is visible to the desktop', async () => {
      expect((await sh('xdotool search --onlyvisible --class chrom | head -3')).length).toBeGreaterThan(0);
      expect(await computer.screenshot(screenId, { format: 'png' })).toMatchObject({ width: 1280, height: 800 });
      expect((await computer.snapshot(screenId)).text).toContain('Live login');
    });

    it('fills username and password securely and the page really receives them', async () => {
      const text = (await computer.snapshot(screenId)).text;
      const user = await computer.fillSecret(screenId, secret(USERNAME, { kind: 'username', ref: refOf(text, /textbox "Username"/) }));
      const pass = await computer.fillSecret(screenId, secret(PASSWORD, { ref: refOf(text, /textbox "Password"/) }));
      exchanged.push(user, pass);
      expect(user).toEqual({ ok: true, origin: `http://127.0.0.1:${SITE_PORT}` });
      expect(pass).toEqual({ ok: true, origin: `http://127.0.0.1:${SITE_PORT}` });

      const filled = await computer.snapshot(screenId);
      exchanged.push(filled);
      expect(filled.text).toContain('[redacted]'); // the model sees that the field is filled, never the value
      const submit = await computer.semantic(screenId, { type: 'click', ref: refOf(filled.text, /button "Sign in"/) });
      exchanged.push(submit);
      expect(submit).toMatchObject({ ok: true });
      await waitUntil('the welcome page', async () => (await computer.pageInfo(screenId)).title === 'Welcome');
      expect((await computer.extract(screenId)).markdown).toContain(`Welcome, ${USERNAME}`);

      // the page's server received the real values (a hash proves the password without writing it anywhere)
      const received = JSON.parse(decode(await computer.readFile('site/received.json'))) as Record<string, unknown>;
      expect(received).toEqual({ username: USERNAME, passwordSha256: sha256(PASSWORD), passwordLength: PASSWORD.length });
    });

    it('refuses a fill on a domain the secret is not bound to, and a non-password target', async () => {
      await computer.semantic(screenId, { type: 'navigate', url: `http://127.0.0.1:${SITE_PORT}/login` });
      const text = (await computer.snapshot(screenId)).text;
      const refused = await computer.fillSecret(screenId, secret(PASSWORD, { allowedDomains: ['example.com'], ref: refOf(text, /textbox "Password"/) }));
      exchanged.push(refused);
      expect(refused).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: `http://127.0.0.1:${SITE_PORT}` });
      expect((await computer.snapshot(screenId)).text).not.toContain('[redacted]');
      expect(await computer.fillSecret(screenId, secret(PASSWORD, { ref: refOf(text, /textbox "Username"/) }))).toMatchObject({ ok: false, reason: 'not_password_field' });
    });

    it('never leaves the password in the supervisor log, in any response, in exported state or on the disk', async () => {
      const bundle = gunzipSync(await computer.exportState()).toString('latin1');
      const log = provisioner.recentLog().join('\n');
      expect([JSON.stringify(exchanged), log, bundle].join('\n')).not.toContain(PASSWORD);
      expect(log).not.toContain(token);
      expect(log.length).toBeGreaterThan(0);
      // nothing on the computer's disks contains the value (workspace, server data, browser profile)
      expect(await sh('grep -rIlF -e "$NEEDLE" /workspace /var/lib/botdesk 2>/dev/null | head -5; true', { NEEDLE: PASSWORD })).toBe('');
      // Chromium's password manager stored nothing
      const saved = await sh(`python3 - <<'PY'
import glob, sqlite3
total = 0
for path in glob.glob('/var/lib/botdesk/**/Login Data', recursive=True):
    try:
        con = sqlite3.connect('file:' + path + '?mode=ro', uri=True)
        total += con.execute('select count(*) from logins').fetchone()[0]
    except Exception:
        pass
print(total)
PY`);
      expect(saved).toBe('0');
    });
  });

  it('exec and files are confined to the workspace; the environment is allow-listed', async () => {
    const written = await computer.exec('printf hello-from-linux > live-exec.txt && cat live-exec.txt && whoami');
    expect(written).toMatchObject({ exitCode: 0, timedOut: false });
    expect(written.stdout).toBe('hello-from-linuxbot\n');
    expect(await computer.exec('exit 7')).toMatchObject({ exitCode: 7 });
    expect(await computer.exec('sleep 5', { timeoutMs: 400 })).toMatchObject({ timedOut: true });
    await expect(computer.exec('echo x', { cwd: '/etc' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(computer.exec('echo x', { env: { LD_PRELOAD: '/tmp/x.so' } })).rejects.toMatchObject({ code: 'forbidden' });

    const bytes = Uint8Array.from([0, 1, 2, 253, 254, 255]);
    await computer.writeFile('live-data/blob.bin', bytes);
    expect(Array.from(await computer.readFile('live-data/blob.bin'))).toEqual(Array.from(bytes));
    expect((await computer.listFiles('live-data')).map((entry) => [entry.name, entry.size])).toEqual([['blob.bin', 6]]);
    expect(await sh('stat -c "%U" /workspace/live-data/blob.bin')).toBe('bot');
    for (const bad of ['../etc/passwd', '../../etc/shadow', 'a/../../b']) {
      await expect(computer.readFile(bad), bad).rejects.toMatchObject({ code: 'forbidden' });
      await expect(computer.writeFile(bad, encode('x')), bad).rejects.toMatchObject({ code: 'forbidden' });
    }
    await sh('ln -sf /etc/passwd /workspace/live-link.txt');
    await expect(computer.readFile('live-link.txt')).rejects.toMatchObject({ code: 'forbidden' }); // a link out of the workspace is refused
  });

  it('exports and imports state: workspace files and the browser session travel together', async () => {
    await sh('rm -f /workspace/live-link.txt');
    await computer.writeFile('live-state/keep.txt', encode('travels with the computer'));
    const bundle = await computer.exportState();
    const raw = gunzipSync(bundle).toString('latin1');
    expect(raw).toContain('manifest.json');
    expect(raw).toContain('workspace/live-state/keep.txt');
    expect(raw).toContain('browser/storage-state.json');

    await computer.writeFile('live-state/keep.txt', encode('changed'));
    await computer.writeFile('live-state/extra.txt', encode('not in the bundle'));
    await computer.importState(bundle);
    expect(decode(await computer.readFile('live-state/keep.txt'))).toBe('travels with the computer');
    await expect(computer.readFile('live-state/extra.txt')).rejects.toMatchObject({ code: 'not_found' });
    await expect(computer.importState(encode('definitely not a bundle'))).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('stops cleanly: the supervisor and the whole desktop stack are gone, the distro stays installed', async () => {
    await sh(`${CLEANUP}; true`);
    await computer.stop();
    await waitUntil('the port to close', async () => {
      try {
        await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
        return false;
      } catch {
        return true;
      }
    }, 15_000);
    // `[X]vfb` style patterns: the distro's own `sh -c` must not match itself
    const leftovers = await provisioner.distro.exec(['sh', '-c', 'ps -eo args | grep -cE "^(Xvfb|openbox|/opt/botdesk/browsers/[^ ]*/chrome|/usr/local/bin/node /opt/botdesk/computer/main.mjs)" || true'], { timeoutMs: 20_000 });
    expect(leftovers.stdout.trim()).toBe('0');
    expect(await provisioner.distro.exists()).toBe(true);
    expect((await provisioner.status()).state).toBe('stopped');
    // the display clients left before the display server: no "fatal IO error on X server" noise in the shutdown log
    const log = provisioner.recentLog().join('\n');
    expect(log).toContain('shutting down');
    expect(log).not.toMatch(/XIO:\s+fatal IO error/);
  });
});
