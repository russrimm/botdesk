# @botdesk/computer-core

Computer back-ends for BotDesk. This package ships the in-process browser computer
(`LocalChromiumComputer`, a Playwright persistent Chromium), the security utilities every back-end shares
(domain binding, network policy, secret fill rules), readable-Markdown extraction, and a `FakeComputer`
for other packages' tests.

```ts
import { LocalChromiumComputer, NetworkPolicyEnforcer, registrableDomain, isDomainAllowed, extractMarkdown } from '@botdesk/computer-core';
import { FakeComputer } from '@botdesk/computer-core/testing';
```

Importing the package is cheap: Playwright is loaded when the browser starts, and jsdom/Readability/Turndown on the
first `extractMarkdown` call.

## `LocalChromiumComputer`

```ts
const computer = new LocalChromiumComputer({
  id: 'computer_1',
  dataDir: '/path/to/data',          // profile/ (Chromium profile) and workspace/ (files, downloads/)
  // optional: headless (true), viewport (1280x800), networkPolicy (DEFAULT_NETWORK_POLICY), launchArgs,
  //           allowPrivateHosts, dialogPolicy ('accept'), maxScreens (20), channel
});
await computer.start();                                   // idempotent; relaunches after a crash
const screen = await computer.openScreen({ botId, url }); // one Page (plus popup tabs) per screen
```

Implements the whole `Computer` contract: `capabilities` are pixel, semantic, files and multi-screen (push frame
streaming, forward-input take-over, persistent state; no shell, no desktop apps, no server-side secrets).

| Area | Behavior |
|---|---|
| Screens | `scr_...` ids, fixed viewport per screen, `listScreens`, `closeScreen` (idempotent), `pageInfo`. Popups (`window.open`, `target=_blank`) become tabs of the screen and take over as the active tab; the tab closing, or the `back` button on a fresh popup tab, returns to the previous tab. Pixel actions, screenshots, snapshots and live frames always address the active tab. |
| Events | `screen-opened`, `screen-closed`, `navigated` (active tab; url first, title once known), `download` (saved to `workspace/downloads/<name>`, event `path` is workspace-relative), `dialog` (alerts, confirms, prompts and `beforeunload` are handled automatically and reported; `dialogPolicy: 'dismiss'` cancels `confirm`/`prompt`), `state` (starting, running, stopped, error). |
| Pixel mode | `screenshot` (png or jpeg+quality; `Frame` has width/height/seq/ts) and `act` with every `ComputerAction`. Key names are normalized (`CTRL`/`CONTROL`, `CMD`/`META`, `ENTER`, `ESC`, `ARROWLEFT`, `SPACE`, ...); modifiers go down in order and up in reverse. After a mutating action the page settles (no navigation in flight, DOMContentLoaded, a short quiet period; at most 1.5 s). Failures never throw: `{ ok: false, failedIndex, error }`. Coordinates outside the screen are an error, not a silent click. |
| `describeAt(x, y)` | Tag, role, accessible name, truncated text, input type, link target, form action/method, `isSubmit`, `isPassword`, `isFileInput`, origin and URL of the document that owns the element. Same-origin iframes are drilled into; for cross-origin iframes only the iframe element is reported. It never reads field values. |
| Semantic mode | `snapshot` = `page.ariaSnapshot({ mode: 'ai' })` (public Playwright API, verified on 1.65.1). Interactive nodes carry `[ref=eN]` (`[ref=f1eN]` inside iframes); refs stay stable while the element lives and resolve with `page.locator('aria-ref=eN')`. A ref from before a navigation fails with "take a new snapshot" instead of hitting another element. `semantic()` implements every `SemanticAction`; `extract()` runs `extractMarkdown` on `page.content()`. |
| Live view | `subscribeFrames` uses CDP `Page.startScreencast` (JPEG), acknowledges every frame, throttles per subscriber (`fps`, default 5, with a trailing frame so a viewer never sticks on a stale image), delivers one frame immediately, follows the active tab, and stops the screencast when the last subscriber leaves. `isStreaming(screenId)` reports it. |
| Take-over | `setController(screenId, 'agent' \| 'human' \| 'idle')` (default `idle`), `getController`. While `human`: `act`, `semantic` and `fillSecret` return `screen_controlled_by_human` (a running batch stops before its next action), and `handleInput` is honored. Otherwise `handleInput` is ignored. Input is applied in order even when callers do not await it. |
| Files | `readFile`/`writeFile`/`listFiles` are confined to `${dataDir}/workspace`. Paths are workspace-relative; absolute paths only when they resolve inside. `..`, absolute escapes and symlink/junction escapes are rejected (`forbidden`). 50 MB per file. |
| State | `exportState()` is `context.storageState()` (cookies + localStorage) as JSON bytes. `importState()` replaces the cookie jar and applies the storage (`context.setStorageState`); localStorage of origins that the running browser has never seen survives from the persistent profile. |
| Network | `setNetworkPolicy` swaps the enforcer live (see below). |

`FakeComputer` offers `isStreaming` and `getController` too, so tests can use either computer.

### Tests with a real browser

`npx vitest run src/computer-core tests/demo-site` starts real headless Chromium against the demo site
(`@botdesk/demo-site`). Each test gets its own data directory under `src/computer-core/.tmp/` (gitignored; override
with `BOTDESK_TEST_TMP`) and always closes the browser.

## Security model

1. **Domain-bound secret fill.** `fillSecret` locates the target element (the `ref`, or the focused element drilled
   through iframes and shadow roots) and the frame that owns it. It judges that frame's own document URL, not just the
   top page: `isDomainAllowed(frameUrl, allowedDomains)` compares registrable domains (eTLD+1 via `tldts`). Frames
   without a web URL (`about:blank`, `srcdoc`, `data:`) are judged by their inherited origin; opaque origins are
   refused. Failure: `{ ok: false, reason: 'domain_mismatch', origin }`.
2. **Password fills need `input[type=password]`** (`not_password_field`), a focused editable element or a ref
   (`no_focused_input`, `target_not_found`). A last check right before typing confirms the element is still attached to
   the same document and, for blind typing, still focused.
3. **The value never leaves the adapter.** It is `reveal()`ed inline in the call that types it. Playwright errors are
   discarded (their text can echo arguments), results/events/logs carry no value, and the secret fill refuses to run
   while Playwright could log call arguments (`DEBUG=pw:api`, `pw:protocol`, `*`, or `PWDEBUG`).
4. **Snapshots redact secrets.** Playwright's aria snapshot prints text-box values, including passwords; every value
   line is checked and replaced with `[redacted]` for password inputs and for fields this adapter filled with a
   non-username secret. `extract` strips password `value` attributes; `describeAt` never reads values.
5. **Network policy** (`NetworkPolicyEnforcer`, also the hub's `web_fetch` SSRF guard): modes `allow-all`,
   `allow-except` and `allowlist-only`; with `blockPrivateRanges` it blocks RFC1918, CGNAT, loopback, link-local,
   multicast/reserved, IPv6 equivalents (including IPv4-mapped/NAT64/6to4), `localhost`, `*.internal`/`*.local`/..., single-label names, cloud metadata
   (169.254.169.254, `metadata.google.internal`, Azure 168.63.129.16, fd00:ec2::254), and hostnames that RESOLVE to
   any private address (answers are cached for 30 s; lookup failures block). `allowPrivateHosts` exempts hosts (tests).
   Non-web schemes (`file:`, `chrome:`, `view-source:`, ...) are blocked; `about:`, `data:`, `blob:` are allowed.
   In the browser it is installed with `context.route('**/*')` (`blockedbyclient`), `routeWebSocket`, and a CDP hook
   that checks **every redirect hop** (Playwright's route handler does not see redirect hops). Callers that follow
   redirects themselves must call `check()` for each hop.
6. **Registrable domains treat shared-hosting suffixes as public suffixes** (`alice.github.io` is its own domain), so
   tenants of a shared domain never satisfy each other's bindings. A bare public suffix matches nothing.

### Known gaps (read before relying on the network policy)

- Full Chromium (headed mode, `channel: 'chromium'`) puts cross-site iframes in their own process; the redirect hook
  attaches after such a frame commits, so redirect hops of requests that the iframe's document fires in its first
  milliseconds (for example an `<img>` in its initial HTML) are not checked. The first hop always is. The default
  headless shell has no out-of-process iframes.
- Service workers and dedicated workers are only checked on the first hop of their requests. WebRTC is limited with
  `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`; other non-HTTP protocols are not covered.
- DNS rebinding is narrowed (resolve-and-check, short cache) but not eliminated: the browser resolves again.
  Hosted back-ends must enforce egress rules at the network layer too (invariant 7 in `docs/ARCHITECTURE.md`).
- Pixel mode cannot hide what the page shows: a "show password" toggle or a site that echoes a credential in its URL
  (a login form submitted with GET) is visible in screenshots and in `url` fields. Auto Review should treat
  `describeAt(...).formMethod !== 'post'` on credential forms as suspicious.
- Headed mode (`headless: false`) is unvalidated here, and Chromium's own password manager is not disabled.
- Workspace links could in theory be swapped between the escape check and the read (there is no `O_NOFOLLOW` on
  Windows). This back-end has no shell and downloads are plain files, so nothing inside the computer can create links.
