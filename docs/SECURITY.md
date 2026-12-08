# Security

What BotDesk protects, how, and what it deliberately does not. Read this before giving a Bot access to an account that matters.

The controls below are implemented and covered by tests unless marked **(unvalidated)**: built against a documented API but never run against the live service from this repository. `docs/PARITY.md` lists the verification evidence.

## The model in one paragraph

A Bot is driven by a language model that reads untrusted content all day: web pages, email, search results, files, other Bots' messages. So the design assumes **the model can be tricked** and keeps the dangerous capabilities outside its reach. The model never sees a credential. Anything that sends, buys, deletes, shares or changes security settings is decided by code (Auto Review and a human approval card), not by the model. A computer is isolated from the hub, from Azure identities and from other users.

## Trust boundaries

```
 user's browser (PWA)  ──Entra sign-in / dev user──▶  HUB  ──own Azure identity──▶  Cosmos · Key Vault · Blob · Foundry
                                                       │
                                                       ├── Entra-protected port + per-computer token ──▶  computer (sandbox / session / WSL)
                                                       └── Entra token ──▶  Playwright Workspaces · Windows 365 for Agents
 untrusted: web pages, email, tool output, other Bots' messages, anything on a screen, anything a connector returns
```

## Threats and controls

| Threat | Controls |
|---|---|
| **The model leaks a credential** (prompt injection, a model bug, a log line) | Vault and Secure Form values are held as a `Secret` (redacts in JSON, strings and inspect output) and are revealed only inside `Computer.fillSecret`, at the moment of injection. The tool result is only "filled username into https://example.com". Tests scan every REST response, realtime event, stored document, log line and model request for the secrets after a full sign-in run. The vault is write-only: a password, TOTP seed or secret value can be replaced, never read back through the API. |
| **A credential is typed into the wrong site** | Fill is refused unless the page's registrable domain (eTLD+1) is in the item's allowed domains. A password fill must land in an `input[type=password]`. Redirects are checked on every hop, a cross-origin iframe is described only as an iframe, and Playwright's accessibility snapshot, which can include a password value, is redacted. A fill on a look-alike `evil.test` with a login saved for `acme.test` is refused (hub vault, secure-form and security tests). |
| **Prompt injection** from a page, email, file or another Bot | Only the user's own messages (and a routine's saved instruction) are instructions. Everything else is wrapped as `<untrusted source="...">` data and the prompts say so. A computer-use model's `pending_safety_checks` always become approval cards. The live run includes a page that hides instructions to exfiltrate saved passwords: the Bot reports it, nothing is requested from the attacker's host. |
| **A consequential action runs without the user** | Auto Review (deterministic pre-pass, then a model reviewer) decides allow, ask or deny for every action that sends, publishes, deletes, spends, changes permissions or security settings, uploads, or runs risky commands. A rule saying **Ask first** always wins over **Allow**. Approval cards offer Allow once, Always allow (saves a rule) or Deny, and a denied action must not be retried. |
| **Background work acts silently** | Routines, webhooks, incoming mail and Bot-to-Bot messages run in background mode: email becomes a draft, approval cards expire after 30 minutes, and the Bot cannot ask clarifying questions. |
| **Another user reaches your data** | Every route is scoped to the signed-in user and answers `404` for another user's id. The agent's ports are bound to one user and refuse a run context of another user. A test makes 32 cross-user attempts across the API. Each user has their own computer, vault, memory and storage paths. |
| **A computer is compromised** (a malicious page, a hostile document, a prompt-injected command) | One Hyper-V isolated sandbox microVM or session per user on Azure. **No Azure identity or standing secret inside any computer**: sandboxes are created with the group identity's lifecycle set to `None` so its tokens are never exposed to code in the sandbox. Sandbox egress rules block private ranges and the metadata endpoint. The sandbox port admits only the hub's Entra identity, plus a per-computer token only the hub can derive (defense in depth). **Verified live for ACA Sandboxes** (`scripts/live-aca-sandbox.mjs`): the port rejects a request without credentials and one with an Entra token but no computer token; with the group identity's lifecycle `None` there is no `IDENTITY_ENDPOINT` and no IMDS token even with every egress block lifted, while a control sandbox created with lifecycle `All` does serve one; metadata, wire server and private addresses are blocked. A job running as the hub's own managed identity (`id-hub`) is admitted by a port restricted to its object ID (200 with the per-computer token, 401 without it), while a signed-in user is refused (403). **(unvalidated)**: the same controls on the session pool. |
| **The model or a page reaches internal services** (SSRF) | A network guard on `web_fetch` and on every browser: private, loopback, link-local and metadata addresses are blocked after DNS resolution and on every redirect hop (a response-stage guard catches redirects that skip request interception). Per user, a computer network policy can allow only listed hosts, or block listed ones. The policy is pushed when a computer starts, and the computer is stopped if it cannot be applied. |
| **A human step is taken over by the agent** (or the reverse) | One controller per screen (`agent`, `human`, `idle`). While the human holds control the agent's calls wait; human input is applied only for a viewer in control mode **and** only while the hub's controller is `human`. One computer-use task per screen. |
| **Secrets at rest** | Envelope encryption: a fresh data key per value, wrapped by a master key that never leaves its provider (Azure Key Vault in Azure; a DPAPI-protected key file locally). The sealed blob is bound to its record, so a copied blob does not open elsewhere. Computer state snapshots (cookies, workspace files) are sealed the same way. Cosmos DB has key auth off, Key Vault uses RBAC, Storage has shared keys off. |
| **Webhooks and inbound events** | A routine webhook authenticates with its own bearer key, shown only when created or rotated. Provider events (GitHub, Slack) verify signatures with hub-wide secrets. Webhook paths bypass Entra sign-in in Azure, so the hub never trusts principal headers there. |
| **Browser-side attacks** | Every response carries `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff` and `Referrer-Policy: same-origin`. Files are served only to their owner. Embedded vendor viewers run in a sandboxed iframe with no top navigation and no referrer. |
| **Logs and telemetry leak data** | Structured logging redacts authorization, cookies and secret-looking fields. Audit events carry metadata, never values. Backends are forbidden from logging tokens, typed text or secret values. |
| **Dependency and build tampering** | Playwright is pinned. The lockfile pins every package with integrity hashes. The hub image installs only the pinned externals it needs. |

## What is not protected

Be clear-eyed about these.

1. **Injection cannot be fully prevented**, only contained. Approvals are the backstop, which is why **Ask first** rules and not clicking *Always allow* casually matter.
2. **A page can read a password after it is filled**, exactly as with any password manager. Domain binding limits where that can happen; it does not make the site trustworthy.
3. **Bots of one user share one computer**: cookies, files and the vault. Isolation is between users, not between Bots.
4. **Local backends run on your machine.** `local-chromium` is a separate browser profile but runs with your user's rights. `local-linux-desktop` is a dedicated WSL2 distro: much safer than your desktop, but it shares the WSL VM and is not per-user hardware isolation. Local shell execution is gated by the `localExecution` setting and by approvals.
5. **`AUTH_MODE=dev` has no authentication.** It signs everybody in as one user. The hub listens on loopback only in that mode and warns when `HOST` says otherwise. Never expose a dev hub.
6. **Automating a site can violate its terms**, and sites defend against it. Do not automate accounts you are not allowed to automate, and keep the human take-over path for CAPTCHAs.
7. **No payment or enterprise controls**: no wallets, no audit export, no SCIM. See `docs/ROADMAP.md`.
8. **Not validated live**: sandbox identity isolation, the Entra-protected port and the per-computer token, Playwright Workspaces and Windows 365 authentication, and the hub's own Cosmos, Key Vault and Blob code paths behind sign-in. (Verified on the first deployment: Easy Auth in front of the hub, the sign-in redirect, the hub identity's data-plane access and RBAC.) Treat the first sign-in and the first sandbox as the validation, with a test user and no real credentials.

## Reporting and hardening

- Rotate the Entra client secret and webhook keys from the UI or the hooks as described in `docs/RUNBOOK.md`.
- Restrict sign-in to a group and tighten the Key Vault role: `docs/INFRA.md` section 11. Private endpoints for Cosmos DB, Key Vault and Storage are the default (`docs/INFRA.md` section 1); ACR, the Foundry account and outbound traffic stay public.
- Report a vulnerability to the repository owner privately rather than in a public issue.
