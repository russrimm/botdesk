# Computer server and the Linux desktop computer

BotDesk's Linux desktop computer is a **computer-server** (`src/computer-server`) that runs *inside* a Linux desktop, a
**`RemoteComputer`** client (`src/computer-core/src/remote`) that implements the shared `Computer` interface against it, and
three **provisioners** (`src/computer-core/src/provisioners`) that decide where that Linux desktop lives:

| Hosting strategy | `BackendKind` | `capabilities.state` | Status |
| --- | --- | --- | --- |
| Dedicated WSL2 distro `botdesk-computer` | `local-linux-desktop` | `persistent` | **validated live** (this machine) |
| ACA Sandbox microVM | `aca-sandbox` | `suspendable` | **validated live** (20 checks, 2026-12-06; section 4.2) |
| ACA dynamic session (custom container pool) | `aca-session` | `ephemeral` | (unvalidated): pool exists in Bicep, nothing was allocated |

One protocol, many hosts: the HTTP/JSON protocol is identical everywhere. Hosting strategies differ only in how the server is
started and how a `Transport` reaches it.

```
Hub / agent                         Linux desktop (WSL2 distro | sandbox | session)
┌──────────────────┐   HTTP/JSON    ┌───────────────────────────────────────────────────────────┐
│ RemoteComputer   │ ─────────────▶ │ supervisor (main.mjs)                                     │
│  + Transport     │   + SSE frames │   Xvfb :99  ─ openbox ─ [x11vnc + noVNC, debug only]      │
│  (auth, retry)   │                │   Fastify server ─ LinuxDesktopComputer                   │
└──────────────────┘                │      browser screens  = headed Chromium (LocalChromium…)  │
        ▲                           │      desktop screen   = whole X display (xdotool)         │
        │ provisioner               │      exec / files (/workspace) / state bundle             │
        └── wsl.exe | Sandbox SDK |  └───────────────────────────────────────────────────────────┘
            session-pool REST
```

## 1. Two screen kinds

- **`browser`**: a tab of the headed Chromium that an embedded `LocalChromiumComputer` runs on the Xvfb display
  (`headless: false`). Parallel, DOM-aware: semantic mode (snapshot, refs), `describeAt`, secure fill, live frames.
- **`desktop`**: one screen for the **whole X display**, for non-browser apps (an editor, a terminal, LibreOffice...).
  Pixel mode only and **exclusive**: a second `openScreen({ kind: 'desktop' })` by another bot is refused with `409 conflict`;
  the same bot gets its seat back. `snapshot`, `extract`, `fillSecret` are refused (`describeAt` answers `null`).
  Capture and input go through a `DesktopDriver`: `XdotoolDriver` (real) and `FakeDesktopDriver` (tests).
  Input is `xdotool` (click, double click, move, drag with button down/up, scroll as buttons 4-7, `type` with a delay,
  key combinations mapped to X key names). Capture picks the fastest tool that works: `scrot`, then `import`, then `xwd`.

| 1280x800 capture in WSL2 | JPEG | PNG |
| --- | --- | --- |
| `scrot` (default) | ~27 ms | ~70 ms |
| ImageMagick `import -window root` | ~70 ms | ~120 ms |
| `xwd` piped to `convert` | ~95 ms | n/a |

## 2. Protocol v1 (`remote/protocol.ts`, `PROTOCOL_VERSION = 1`)

The types and zod schemas live in `protocol.ts` and are shared by the server and the client.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness (open, reveals nothing else). `{ status: 'ok', protocol: 1 }` |
| `GET /v1/status` | Server state, version, capabilities, desktop and browser info |
| `POST /v1/start`, `POST /v1/stop` | Start or stop the embedded browser (the host keeps running) |
| `POST /v1/screens`, `GET /v1/screens`, `GET/DELETE /v1/screens/:id` | Open (`kind`, `botId`, `label`, `url`), list, read, close |
| `GET /v1/screens/:id/screenshot?format&quality` | Image bytes; `X-Width`, `X-Height`, `X-Seq`, `X-Timestamp` headers |
| `POST .../act` | Batched pixel actions (stop at the first failure) |
| `GET .../page`, `GET .../describe?x&y` | URL and title; what is under a coordinate |
| `GET .../snapshot`, `POST .../semantic`, `POST .../extract` | Accessibility snapshot with refs, semantic actions, page text as Markdown |
| `POST .../fill-secret` | Secure fill (see "Secrets") |
| `POST .../input`, `POST .../controller` | Human take-over: forwarded input, who controls the screen |
| `GET .../frames?fps&quality` | Live frames as Server-Sent Events (`meta`, `frame` with base64 JPEG, `ended`) |
| `GET /v1/events` | Computer events: SSE (`hello`, `computer`) or long-poll `?since&waitMs` (ring buffer of 500) |
| `POST /v1/exec` | Run a command as `bot` in `/workspace` |
| `GET/PUT /v1/files?path`, `GET /v1/files/list?path` | Workspace files (octet-stream), confined to `/workspace` |
| `POST /v1/state/export`, `POST /v1/state/import?mode=replace\|merge` | State bundle (gzip stream, never buffered) |
| `PUT /v1/network-policy` | Replace the browser engine's `NetworkPolicy` |

**Errors.** Every non-2xx answer is `{ "error": { "code", "message" } }` with the `BotdeskError` code. Per-action failures of `act`,
`semantic` and `fill-secret` are *not* errors: they are `200` answers with `ok: false`, exactly like the in-process computers.
A malformed JSON body gets a fixed message that never quotes any part of it. An empty body under a JSON content type is "no body".

**Authentication.** When the server has `COMPUTER_TOKEN`, every route except `/health` needs `Authorization: Bearer <token>` **or**
`X-Computer-Token: <token>` (constant-time comparison; either header may carry it). The second header exists because platform ingresses
(the Entra-protected sandbox port, the session pool) consume `Authorization` and strip it before forwarding. Without `COMPUTER_TOKEN`
the server is open and the platform authenticates callers.

**Secrets.** `fill-secret` carries the plaintext value from the Hub to the computer: it has to reach the page, so it transits the
transport (TLS for hosted computers, a loopback socket for WSL). The client refuses to send it over plain http to a non-loopback host,
never retries it, never follows redirects, and answers failures with a generic message. The server wraps the value in `Secret` the moment
the body is parsed, never logs bodies, hands it to the browser engine (which checks the domain binding and types it), and never returns,
persists or exports it. `X-Computer-Token` and bodies are never logged.

**Frames and events.** The client uses SSE and falls back to polling screenshots (frames) or long-polling (events) when a proxy buffers
or strips the stream; it then reports `capabilities.frameStreaming = 'poll'`. Events resume from the last id after a reconnect.

### State bundle `botdesk-computer-state` v1

A gzip-compressed POSIX tar archive:

```
manifest.json                 { format, version, createdAt, protocol, workspace: { files, bytes }, browser: { storageState } }  (first entry)
browser/storage-state.json    Playwright storageState (cookies + localStorage), when a browser is available
workspace/<relative path>     every regular file of /workspace (directories are implied)
```

Links, devices and sockets are never exported. Import scans the whole archive first, so a bad bundle cannot half-replace the
workspace; it refuses unsafe paths (`..`, absolute, drive letters, `\`), ignores links, enforces size limits and streams to disk.
A reader must reject an unknown `format` or a `version` newer than it understands. `mode=replace` (default) swaps the workspace,
`merge` adds to it. The Hub orchestrates upload and download to Blob for sessions (`persistAroundSession`); for sandboxes
suspend/resume keeps the state.

## 3. The server (`src/computer-server`)

`main.ts` has two modes: `supervise` (default: Xvfb, openbox, optional x11vnc + websockify/noVNC on loopback, then the HTTP server
in-process) and `serve` (HTTP server only, for tests and hosts that provide a display). The supervisor restarts crashed children with
backoff, treats a crash loop of an essential child as fatal, stops children in reverse start order (openbox before Xvfb), kills leftovers
of an earlier run, writes a pid file, and shuts down gracefully on SIGTERM. Started as root it chowns its directories and drops to `bot`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPUTER_PORT`, then `PORT` | `8080` | Listen port (a blank value counts as unset) |
| `COMPUTER_HOST` | `0.0.0.0` | Listen address |
| `COMPUTER_TOKEN` | unset | Bearer token; unset = open (the platform authenticates) |
| `DISPLAY`, `DISPLAY_SIZE` | `:99`, `1280x800x24` | X display and Xvfb screen |
| `DATA_DIR`, `WORKSPACE_DIR` | `/var/lib/botdesk`, `/workspace` | Browser profile and server state; files the bot may use |
| `BROWSER_HEADLESS` | `0` | `1` = headless Chromium instead of headed on the display |
| `DESKTOP_ENABLED`, `DESKTOP_CAPTURE` | `1` on Linux, `auto` | Offer the `desktop` screen; `auto\|scrot\|import\|xwd` |
| `ENABLE_VNC`, `VNC_PORT`, `NOVNC_PORT`, `VNC_PASSWORD` | `0`, `5900`, `6080` | x11vnc + noVNC for humans debugging locally (loopback only; off in Azure) |
| `RUN_AS_USER`, `PID_FILE`, `LOG_LEVEL` | `bot`, unset, `info` | Privilege drop, pid file for the supervisor, log level |
| `COMPUTER_BACKEND`, `COMPUTER_STATE_MODE`, `COMPUTER_ID` | `local-linux-desktop`, `persistent`, `computer` | What `status` reports |
| `ALLOW_PRIVATE_HOSTS`, `BROWSER_ARGS`, `MAX_SCREENS` | none, none, `20` | Private hosts exempt from the policy (tests), extra Chromium switches, screen cap |

`exec` runs `bash -c` as `bot` in `/workspace` (a `cwd` must stay inside it) with a timeout (exit code 124), 1 MiB per output stream,
at most 4 concurrent commands, process-tree kill, and an environment allow-list. Callers cannot set `LD_*`, `BASH_ENV`, `PATH`,
`NODE_OPTIONS`, `COMPUTER_*`, `PORT`. The server's own environment (including the token) is never inherited by commands.
Files go through `WorkspaceFs` (real-path containment; a symlink that points out of the workspace is refused).

### Image and build contract

- `scripts/install-desktop.sh` is the **single source of truth** for the desktop (apt packages for Xvfb, openbox, xdotool, scrot,
  ImageMagick, x11vnc, noVNC, fonts, xterm; Node 24 from the official tarball, SHA-256 verified; Playwright **1.65.1** with Chromium and
  system dependencies in `/opt/botdesk/browsers`; the unprivileged `bot` user (uid 10001); `/workspace`). Options: `INSTALL_LIBREOFFICE=1`,
  `INSTALL_TEST_TOOLS=1` (tesseract, for the live tests), `CLEAN_APT=1`. The WSL setup and the Dockerfile both run it.
- `src/computer-server/Dockerfile` (Ubuntu 24.04, **build context = repository root**, first line `# botdesk:context=.`) builds the bundle in
  a Node stage, then runs `install-desktop.sh`, installs the bundle's runtime dependencies, runs as `bot`, `EXPOSE 8080`, health check on
  `/health`, `ENTRYPOINT` = the supervisor. The infra post-provision hook reads `EXPOSE` as the session-pool target port; the server
  listens on `COMPUTER_PORT`, then `PORT`, default 8080. The image is built remotely in ACR Tasks (no local Docker) and has run as an ACA Sandbox (section 4.2).
- `npm run build:computer` (`scripts/build-computer-server.mjs`) bundles `src/computer-server/src/main.ts` with esbuild into
  `dist/computer-server/{main.mjs,package.json}`. Playwright stays external; jsdom, readability and turndown load at runtime and are runtime
  dependencies of the generated `package.json`. The build fails if the Playwright version of the script differs from the workspace's, and if
  `main.mjs` statically imports a package that `package.json` does not list (the first sandbox image crashed at start because the bundle imported the
  MCP client through the `@botdesk/computer-core` root). Server code imports the in-process engine from `@botdesk/computer-core/local`, never the root
  (an ESLint rule enforces it); CI runs the build.
- Keep `*.sh` and the Dockerfile on LF line endings (suggested `.gitattributes`: `*.sh text eol=lf`, `src/computer-server/Dockerfile text eol=lf`).
  The WSL setup and the Dockerfile also strip CRs, so a Windows checkout still works.

## 4. Hosting strategies

### 4.1 WSL2: dedicated distro `botdesk-computer` (validated live)

```powershell
scripts\wsl-setup.ps1              # once: creates the distro, installs the desktop, deploys the bundle (10-20 min, hundreds of MB)
scripts\wsl-status.ps1             # distro and server state
scripts\wsl-start.ps1 [-Vnc]       # run the server until Ctrl+C (the Hub does this itself through createWslComputer)
scripts\wsl-stop.ps1 [-Terminate]  # stop the supervisor (the distro stays installed); -Terminate also frees the distro's memory
scripts\wsl-remove.ps1 -Yes        # unregister the distro and DELETE its disk (without -Yes it only explains)
scripts\wsl-test.ps1               # opt-in live validation (below)
```

How it works (`provisioners/wsl`): `wsl --install --no-launch -d Ubuntu-24.04 --name botdesk-computer --location <dir>` when this WSL
supports `--name` (retry with `--web-download`), otherwise `wsl --import` of the official Ubuntu 24.04 WSL rootfs (SHA-256 verified).
`/etc/wsl.conf` disables drive automount and Windows interop, turns systemd off and mounts a writable tmpfs over `/tmp/.X11-unix` (WSLg
mounts it read-only). The supervisor runs as a long-lived `wsl.exe` child as user `bot`; the bearer token is generated once
(`%LOCALAPPDATA%\botdesk\wsl\botdesk-computer.token`) and reaches Linux through `WSLENV`, never on a command line. The server listens on
`127.0.0.1:18080` inside the distro and is reached through WSL2 localhost forwarding; readiness is `/health` plus an authenticated
`/v1/status`. A supervisor that already runs with our token is reused; a different token is replaced; a foreign process on the port is an error.
**Safety:** only names matching `botdesk-*` can be created, terminated or unregistered; `Ubuntu-24.04` and `PCMClawUbuntu` are never
touched. `remove` and `reset` need an explicit `confirm`.

Live validation (`npm run test:wsl -w @botdesk/computer-server`, or `scripts\wsl-test.ps1`): builds the bundle, deploys it, starts the supervisor
and checks from Windows: `/health` open and `/v1/status` token-gated; Xvfb, openbox and the server run as `bot`; a full-display desktop
screenshot (1280x800, PNG and JPEG) and the single-seat rule; xdotool typing and clicking into a real `xterm` (the shell evaluates what was
typed, proven by a file side effect and by OCR of the screenshot; Ctrl+C works); SSE frames; a headed-Chromium login on a page served from
inside the distro through `fillSecret` (the page receives the real value, proven by SHA-256; default policy blocks private addresses;
`domain_mismatch` and `not_password_field` are refused); the password is absent from the supervisor log, every response, an exported
bundle and the whole disk, and Chromium's password manager stored nothing; exec and files (confinement, symlink escape refused); state
export/import; clean stop with no leftover process. It is not part of `npm test` (the file is `test/wsl.live.ts`; it runs only with
`BOTDESK_WSL_LIVE=1`, which the dedicated config sets).

### 4.2 ACA Sandbox (validated live)

`createAcaSandboxComputer` -> `AcaSandboxProvisioner` (typed against `@azure/containerapps-sandbox` 2.0.0-beta.1; the SDK client is behind the
`SandboxApi` interface, so tests use a fake). Per user computer it finds a sandbox by the labels `botdesk-user` and `botdesk-computer` or
creates one:

1. Imports the BotDesk OCI image from ACR as a group **disk image** (`diskImages.create({ source: { kind: 'registry', imageUrl,
   authentication: { identity: { type: 'UserAssigned', identityResourceId } } } })`, once per image tag, found again by the `botdesk-image` label).
2. `sandboxes.create` (there is no `beginCreate`; the provisioner polls `get` until `Running`) with tier L (`cpu: '2000m'`, `memory: '4096Mi'`).
3. **`identitySettings: [{ identity: <SANDBOX_IDENTITY_ID>, lifecycle: 'None' }]`.** SDK field names: `CreateSandboxRequest.identitySettings:
   IdentitySetting[]`, `IdentitySetting { identity: string; lifecycle?: 'None' | 'Main' | 'All' }`. The `id-sandboxes` user-assigned identity is attached to
   the sandbox *group* for AcrPull and Blob access; with any lifecycle other than `None` its tokens would be served **inside** the sandbox to untrusted code
   (BotDesk security invariant 7). The provisioner **fails closed**: it throws at construction without `SANDBOX_IDENTITY_ID` (`identityId: false` is the explicit
   opt-out for a group without identities), and it refuses to reuse a sandbox that was not created with `lifecycle: 'None'` for that identity.
4. Port 8080 with **Microsoft Entra authentication restricted to the Hub**: `ports: [{ name: 'computer', port: 8080, protocol: 'Http', auth: { anonymous: false,
   entraId: { enabled: true, tenantIds: [AZURE_TENANT_ID], objectIds: [hubObjectId] } } }]`. The `Transport` adds `Authorization: Bearer <Entra token>` for the ingress
   audience (scope `https://auth.adcproxy.io/.default`, cached until a minute before expiry). The ingress consumes and strips the token, so an optional
   `computerToken` (`COMPUTER_TOKEN` in the sandbox + `X-Computer-Token` from the client) adds defense in depth.
5. Egress policy from the `NetworkPolicy` (`EgressPolicy.http.hostRules` with deny rules for private, loopback, link-local, CGNAT and metadata names first,
   `transportRules` denying private CIDRs; allow-list and block-list modes), re-applied on every start and on `setNetworkPolicy`.
6. `lifecycle.autoSuspend { enabled: true, interval: <idle seconds>, mode: 'Memory' }` (`'Disk'` when a data-disk volume is mounted). `stop()` suspends (memory and disk
   kept), `resume()` resumes the same sandbox, `snapshot()`, `destroy({ confirm })` and `reset({ confirm, snapshotId? })` recreate it. Optional customer-owned Blob
   group volume mounted at `/workspace`.
7. Waits for `/health`; if the image entrypoint did not start the server within 45 s, starts it once through `exec` as `bot`.

Settings read from the environment by the factory: `SANDBOX_IMAGE`, `AZURE_TENANT_ID`, `SANDBOX_IDENTITY_ID`, `SANDBOX_GROUP`, `SANDBOX_REGION`,
`AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`.

**Live validation (2026-12-06).** `scripts/live-aca-sandbox.mjs` drives the provisioner and `RemoteComputer` against a real sandbox group (no hub, no model) and passed
all 20 checks: disk image import, create, the Entra-protected port (no credentials 401, Entra token without the app token 401, both 200), the stored request shape,
identity lifecycle `None`, a shell as `bot`, files, a desktop screenshot, Chromium reading https://example.com, egress (public web reachable, metadata, wire server and private
addresses blocked, allow-list mode and back), identity isolation with every egress block lifted (no `IDENTITY_ENDPOINT`, no IMDS token) against a positive control that does serve a token
(lifecycle `All`), suspend and resume (a running process and a file survive), snapshot and restore, and delete. Run it with `node node_modules/tsx/dist/cli.mjs scripts/live-aca-sandbox.mjs`
(settings from `azd env get-values`; it needs the data-plane role *Container Apps SandboxGroup Data Owner* on the group and cleans up what it creates). What it found and fixed:

- **The image crashed at start** (`ERR_MODULE_NOT_FOUND`): the server bundle imported the MCP client through the computer-core root. See the build guard in section 3.
- **Egress policy limits.** `transportRules` accept at most 10 rules (one IPv4 CIDR and one port list each), so the private ranges are covered by exactly 10; host patterns must be a hostname or glob without
  scheme, port, brackets or spaces, so IPv6 loopback and private ranges are `::1`, `fe80::*`, `fc*::*` and `fd*::*` (the bracketed forms were rejected). Validation errors list each problem without an index, so
  the provisioner now prints the service's detail lines (`explainServiceError`).
- **TLS interception.** All https egress goes through a proxy that re-signs with its own CA (`ADC Egress Proxy Root CA`), installed at boot as `/usr/local/share/ca-certificates/adc-proxy-ca.crt`.
  `curl`, `git` and Python trust it through the system store; Chromium reads only its NSS database, so every https page failed with `ERR_CERT_AUTHORITY_INVALID`. `src/computer-server/src/trust-store.ts` imports the
  locally installed CAs into `~/.pki/nssdb` before each browser start (needs `certutil`, package `libnss3-tools`), and the image sets `NODE_EXTRA_CA_CERTS` (passed through the `exec` allow-list) for `node` and `npm`.
  Tools with their own CA bundle (for example `pip`) need `REQUESTS_CA_BUNDLE` or `PIP_CERT` pointed at `/etc/ssl/certs/ca-certificates.crt`.
- **Snapshot restore.** The service rejects `environment` (like `resources`) when a sandbox is created from a snapshot, and the restored sandbox keeps the snapshot's environment. That includes `COMPUTER_TOKEN`, which is
  why the hub derives it from a stable secret.
- Timings: the group disk image import takes about 55 s once per image tag (2 s when it exists), a new sandbox answers in about 7 s, suspend takes about 7 s, resume about 4 s and a snapshot restore about 6 s.

**The hub's managed identity as the port caller** was checked separately: a one-off Container Apps job running as `id-hub` called a sandbox whose port admitted only that identity's object ID. Its token
(`oid` = the identity's principal ID, `idtyp=app`, the ingress audience) was accepted: 200 on `/v1/status` with the app token, 401 `A valid computer token is required.` without it, and `exec` ran as `bot`; a signed-in
user was refused with 403. So an `objectIds` entry works with a managed identity's principal ID.

Not covered: the hub's own use of the data-plane role (the assignment exists; the run used a signed-in user holding the same role), the optional Blob and data-disk volumes, and the hub's end-to-end path through the PWA.

### 4.3 ACA dynamic session (unvalidated live)

`createAcaSessionComputer` -> `AcaSessionProvisioner`. Requests go to the pool management endpoint with `?identifier=<id>`; the path after it is forwarded to the container's
target port (the pool sets `PORT`; the image exposes 8080). Token scope `https://dynamicsessions.io/.default`; the Hub identity needs the "Azure ContainerApps Session Executor"
role on the pool. Management calls: `POST /.management/getSession` and `/.management/stopSession` with `identifier` and `api-version=2025-02-02-preview` ("not found" is a
`400 SessionWithIdentifierNotFound`). The identifier (4-128 characters of `[A-Za-z0-9|\-&^%$#(){}[\];<>]`) is derived as `bd-` + HMAC-SHA256(salt, `userId\ncomputerId`) so it is
stable and unguessable; the resource handle exposes only a hash (`sessionRef`) and the pool host. The first request allocates the session (the provisioner polls `/health`
through 4xx/5xx while it starts); `keepAliveMs` optionally pings `/health` to extend the lifetime.
Sessions are **ephemeral**: the disk is destroyed with the session. Hub-side `persistAroundSession(blobStore)` exports the state to Blob before `stop` and imports it after `start`
(`start`, `stop`, `checkpoint`, `autoCheckpoint`); a corrupt saved state is reported, not fatal, and the computer is released even when saving fails.

## 5. Factories for the Hub's backend registry

```ts
import { createWslComputer, createAcaSandboxComputer, createAcaSessionComputer } from '@botdesk/computer-core/provisioners'; // also re-exported from '@botdesk/computer-core'

// local-linux-desktop
createWslComputer(options: WslComputerOptions): RemoteComputer
interface WslComputerOptions {
  id: string;                          // the computer's id (stable per user)
  distroName?: string;                 // 'botdesk-computer'; must start with 'botdesk-'
  port?: number;                       // 18080 on Windows 127.0.0.1
  autoSetup?: boolean;                 // start() runs the slow setup when the distro is missing (default false: run scripts\wsl-setup.ps1)
  terminateOnStop?: boolean;           // wsl --terminate on stop (frees memory)
  enableVnc?: boolean; headlessBrowser?: boolean; extraEnv?: Record<string, string>;
  installLibreOffice?: boolean; installTestTools?: boolean;
  token?: string;                      // default: generated once under %LOCALAPPDATA%\botdesk\wsl
  stateDir?: string; installDir?: string; repoRoot?: string; bundleDir?: string; installScriptPath?: string;
  baseDistro?: string; rootfsUrl?: string; forceImport?: boolean; readyTimeoutMs?: number;
  runner?: WslRunner; fetch?: typeof fetch; onLog?: (line: string) => void;      // injectable for tests
  remote?: Pick<RemoteComputerOptions, 'pollIntervalMs' | 'sse' | 'capabilities' | 'requestTimeoutMs'>;
}

// aca-sandbox
createAcaSandboxComputer(options: AcaSandboxComputerOptions): RemoteComputer
interface AcaSandboxComputerOptions {
  id: string; userId: string; computerId: string;
  hubObjectId: string;                 // object id of the Hub identity: the only caller the port admits
  image?: string;                      // else SANDBOX_IMAGE
  tenantId?: string;                   // else AZURE_TENANT_ID
  identityId?: string | false;         // else SANDBOX_IDENTITY_ID; required (fails closed) unless false
  group?: { region: string; subscriptionId: string; resourceGroup: string; sandboxGroup: string; endpoint?: string };  // else SANDBOX_REGION, AZURE_SUBSCRIPTION_ID, AZURE_RESOURCE_GROUP, SANDBOX_GROUP
  credential?: AzureCredential;        // default DefaultAzureCredential
  api?: SandboxApi;                    // injected SDK client (tests)
  computerToken?: string;              // optional app token next to Entra auth
  diskImageId?: string; port?: number; cpu?: string; memory?: string; disk?: string; idleSuspendSeconds?: number;
  networkPolicy?: NetworkPolicy;
  workspaceVolume?: { name: string; dataDisk?: boolean; storageContainerResourceId?: string };
  readyTimeoutMs?: number; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>;
  env?: Record<string, string | undefined>;   // default process.env
  remote?: Pick<RemoteComputerOptions, 'pollIntervalMs' | 'sse' | 'capabilities' | 'requestTimeoutMs'>;
}

// aca-session
createAcaSessionComputer(options: AcaSessionComputerOptions): RemoteComputer
interface AcaSessionComputerOptions {
  id: string;
  poolEndpoint?: string;               // else SESSION_POOL_ENDPOINT (https)
  identifier?: string;                 // or userId + computerId + identifierSalt (>= 16 chars) to derive one
  userId?: string; computerId?: string; identifierSalt?: string;
  credential?: AzureCredential; apiVersion?: string; keepAliveMs?: number; readyTimeoutMs?: number;
  fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; env?: Record<string, string | undefined>;
  remote?: Pick<RemoteComputerOptions, 'pollIntervalMs' | 'sse' | 'capabilities' | 'requestTimeoutMs'>;
}
persistAroundSession(store: StateBlobStore, options?: { onError?(error, phase) }): SessionPersistence   // StateBlobStore { get(key); put(key, data) }
```

`RemoteComputer` extras beyond `Computer`: `resource` (backend handles: distro, sandbox id, session ref; never secrets), `serverStatus`, `resume()`, `reset({ confirm })`.
`start()` starts the host and the embedded browser; `stop({ suspend: true })` keeps a sandbox's memory and skips the server stop.
Per-action failures never throw (`act`, `semantic`, `fillSecret`); other methods throw `BotdeskError` with the server's code.

## 6. Security notes

- Secrets: wrapped in `Secret` on arrival, never logged, returned, persisted or exported; the client sends them only over https or loopback, once, without redirects.
- The token never appears on a command line (WSL uses `WSLENV`), in logs, or in `exec` environments; comparison is constant-time.
- `exec` and files are confined to `/workspace` as the unprivileged `bot` user; the browser's default policy blocks private addresses (the sandbox egress policy adds a network layer).
- The WSL distro has no Windows drive mounts and no interop; only `botdesk-*` distros are ever created, terminated or unregistered.
- Sandbox: group identity lifecycle `None`; Entra-restricted port; optional app token; egress denies private ranges and IMDS.
- State import never half-applies a bundle and never follows links; exports contain no secrets.
- Chromium's password manager stores nothing (checked live: zero rows in `Login Data` after a sign-in).

## 7. Tests

| Command | What |
| --- | --- |
| `npx vitest run src/computer-server src/computer-core/src/remote src/computer-core/src/provisioners` | Unit and integration: protocol, routes (Fastify `inject`), auth, exec and file confinement, state bundle, supervisor, desktop driver, `RemoteComputer` against the real server on an ephemeral port with headless Chromium and the demo site, provisioners with fakes (WSL runner, sandbox SDK, session pool), sandbox and session transports against the real server |
| `npm run typecheck -w @botdesk/computer-server` | Typecheck (the computer-server and its tests; computer-core has its own) |
| `npm run build:computer` | Builds `dist/computer-server/main.mjs` |
| `npm run test:wsl -w @botdesk/computer-server` | Opt-in live validation in the dedicated distro (builds and deploys the bundle first) |

## 8. Known gaps

- (unvalidated) The ACA session provisioner: written against the documentation, tested with fakes and against the real server routes; the pool is off, so nothing was allocated.
- (unvalidated) The hub's own use of the sandbox data-plane role, and the optional Blob and data-disk volumes (the managed identity as the port caller is verified, section 4.2).
- The ACA session pool may or may not forward the `identifier` query parameter to the container; the server ignores unknown query parameters either way.
- LibreOffice is optional (`INSTALL_LIBREOFFICE=1`) and was not installed or exercised.
