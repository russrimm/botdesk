# @botdesk/agent

The bot runtime: a **planner loop** on the Azure OpenAI / Foundry **Responses API**, a **computer-use (CUA) loop**
behind the `use_computer` tool, the planner's **tools**, **Auto Review**, memory/skills logic, prompt-injection hygiene,
and the **ports** the hub implements. It depends only on `@botdesk/shared` (plus `openai`, `@azure/identity`, `zod`).
It never touches the database, the HTTP server, the vault or the network directly: everything goes through ports.

```ts
import { BotRuntime, FoundryResponsesClient, ScriptedModel, type AgentPorts } from '@botdesk/agent';

const model = new FoundryResponsesClient({
  endpoint: 'https://cog-jsiqy33thzkaa.cognitiveservices.azure.com/',
  deployment: 'gpt-6-luna', // planner + computer use
}); // Entra auth via DefaultAzureCredential; no API keys
const runtime = new BotRuntime({ model, ports /* AgentPorts */, config: { memory: { worklog: true } } });

const result = await runtime.run({
  ctx,                       // RunContext: runId, userId, botId, conversationId, trigger, background, signal, logger
  bot,                       // the Bot record (id, name, label, job, draftsFirst, enabledSkillIds)
  instruction: userText,     // the human's own words (or the routine's saved instruction)
  trigger: { source: 'email:alice@x.com', text: emailBody }, // optional outside content (always wrapped as untrusted)
  history,                   // earlier turns, oldest first: { author: 'user' | 'bot' | 'other', text, source? }
  onEvent: (e) => hub.publish(e),
});
```

`MODEL_MODE=scripted` in the hub: pass a `ScriptedModel` instead of `FoundryResponsesClient` (see
[Model layer](#model-layer)).

## What the runtime does for you

* **One bot message per run.** The runtime builds the reply as ordered `MessagePart`s (text, tool steps, `computer`
  cards with thumbnail URLs, `approval` / `secure_form` / `takeover` / `draft` cards) and keeps it current with
  `MessagingPort.post` once, then `update` (coalesced, serialized). The hub does not need to build messages from events.
* **Events** (`RuntimeEvent`) are for live status only: `run.started`, `status`, `text`, `tool.started/finished`,
  `computer.started/progress/finished`, `approval.requested/resolved`, `takeover.requested/resolved`,
  `secure_form.requested/resolved`, `run.finished`. `run.finished` carries the `RunResult`.
* **`RunResult`**: `status` (`completed | stopped | needs_input | budget_exhausted | error`), final `text`,
  `messageId`, `parts`, `steps`, `toolCalls`, token `usage`, `denied` (actions the human or Auto Review refused: the
  bot must not retry them until the next user message), `error` (short and safe).
* **Stop now**: abort `ctx.signal`. The model call, approval/take-over/secure-form waits and the computer-use loop all
  end promptly with status `stopped`; the screen lease is released.
* **Budgets**: planner `maxSteps` (40) / `maxDurationMs` (15 min); computer-use `maxSteps` (40) / `maxDurationMs`
  (10 min) / `maxActionsPerBatch` (20). Time a human spends on an approval, take-over or secure form is **not charged**.
* **Background mode** (`ctx.background === true`: routines, inbound email/webhooks, bot-to-bot, system): `email_send`
  always becomes a **draft**, approval cards are requested with `background: true` (the hub expires them after
  `LIMITS.autoReview.backgroundApprovalTtlMs`, 30 min; as a safety net the runtime itself gives up one minute later
  and treats the card as `expired`, i.e. denied), and the prompt tells the bot nobody is watching. A bot with
  `draftsFirst: true` also drafts in the foreground.

## Ports (what the hub implements)

All methods take the `RunContext` first and must honor `ctx.signal`. Throw `BotdeskError` for expected failures
(`not_found`, `forbidden`, `policy_denied`, `limit_exceeded`, `conflict`, `computer_unavailable`...): the runtime shows
the **message** (never a stack) to the model. **No port may return a password, TOTP seed or secret value.**

| Port | Purpose |
|---|---|
| `ComputerPort` | `describe(ctx)` the user's computer (capabilities, runs-locally) **without starting it**; `acquireScreen(ctx, {kind?: 'browser'\|'desktop', url?, waitMs?})` an exclusive `ScreenLease {screenId, computer, release()}`. One computer-use task per screen: reject with `conflict` if busy; `computer_unavailable` when there is no desktop. The runtime acquires lazily on first use of each kind (`desktop` only when `use_computer` is asked for it and `capabilities.desktopApps`), uses the active kind for every tool, and releases all leases in a `finally` (release must be idempotent). |
| `VaultPort` | `list` metadata (`VaultItemMeta`, never values). `fillLogin(ctx, lease, {site?, itemId?, field: 'username'\|'password'\|'totp', ref?, submit?})` resolves the item for the page's domain, builds a `Secret`, calls `lease.computer.fillSecret` with `allowedDomains`, returns the adapter's `SecretFillResult` unchanged. `fillContact`. Throw `not_found` when nothing matches. |
| `SecureFormPort` | `request(ctx, spec)` -> `{formId, outcome}` (outcome = `submitted{fields}` \| `cancelled` \| `expired`, names only). `fill(ctx, lease, {formId, field, ref?, submit?})` types a submitted value via `fillSecret`. |
| `TakeoverPort` | `request(ctx, {screenId, kind, reason})` -> `{takeoverId, outcome}`; resolves `done{note?}` after the human clicked "I'm done" (the hub already gave the screen back to the agent), or `cancelled` / `expired`. While the human holds control the agent is paused. |
| `ApprovalPort` | `request(ctx, {kind, action, warnings, matchedRuleId?, offerAlways, background, screenId?, reason?})` -> `{approvalId, outcome}`; `outcome.decision` is `allow_once` \| `always_allow` (hub saves an Allow rule) \| `deny` \| `expired` (treated as deny). `kind` is `action`, `terminal` (shell), `safety_check` (model-raised) or `rule` (an Ask-first rule matched). |
| `RulesPort` / `SettingsPort` | `list` the user's Ask-first/Allow rules; `get` fresh `UserSettings` (`autoReview`, `timezone`, `localExecution`, `networkPolicy`, `facts`). Read per review, so mid-run changes apply. |
| `MemoryPort` | `list` (bot + user scope), `add`, `remove`. |
| `SkillsPort` | `list` all skills (the runtime filters by `bot.enabledSkillIds`, non-draft), `save` a bot-authored skill (`draft` true after outside content or in background). |
| `RoutinesPort` *(optional)* | `list` / `create` / `update` (enforce `LIMITS.routines`; the tool pre-validates with friendly messages). |
| `MailPort` *(optional)* | `getAddress`, `claimAddress` (enforce `LIMITS.mail`), `search`, `read`, `createDraft({... origin})`, `send` (only called in a foreground run of a bot with `draftsFirst: false`, after Auto Review). |
| `ConnectorsPort` *(optional)* | `listTools` (JSON Schema, `readOnly`/`destructive` annotations) and `call`. Exposed as `mcp__<connector>__<tool>`. |
| `MessagingPort` | `post`/`update` the run message, `sendToBot`, `postToGroup`, `notify`, `listPeers`. |
| `ArtifactsPort` | `saveImage(ctx, {data, mime, width, height, purpose: 'thumbnail'\|'screenshot', screenId})` -> `{url}`. The agent has no image library: downscale/re-encode thumbnails here if you want them smaller. |
| `WebPort` *(optional)* | `fetchReadable(ctx, url, {maxChars})`, `search?` (omit when no provider: `web_search` disappears). **The hub owns SSRF protection** (scheme, private ranges, redirects, size/time); the runtime's checks are an early guard. |

Optional ports hide their tools when absent. Computer tools are offered according to
`ComputerDescriptor.capabilities` (`pixel` -> `use_computer`; `semantic` -> `browser_*`; `files` -> file tools;
`shell` -> `shell`, hidden on a local backend when `localExecution` is `never`).

### What the runtime expects from `Computer`

* `screenshot(screenId, {format})` returns the frame in the pixel space actions use (PNG by default).
* `act` executes actions in order, waits for the page to settle, stops at the first failure and reports
  `{ok, failedIndex, error, url, title}`.
* **`describeAt(screenId, x, y)` strongly recommended** (DOM-backed backends): it is how the runtime recognizes submit
  buttons, file inputs, links to new origins and destructive labels before a click. Without it (pixel-only backends)
  clicks cannot be classified; only model `pending_safety_checks` and keyboard heuristics (Enter in a form, address-bar
  navigation, typed credential-looking text) are reviewed.
* `fillSecret` must enforce domain binding and the password-field check; the runtime never sees the value.
* `snapshot` / `semantic` / `extract` are optional and enable `browser_*` / `get_page_text`. Adapters should already mask
  password inputs; the runtime additionally masks secret-labelled input values in snapshots and extracts.

## Auto Review

`AutoReview.review(request)` returns `{decision: 'allow'|'ask'|'deny', warnings, matchedRuleIds, matchedAskRuleIds, reason, offerAlways, source}`.

1. **Hard denies** (deterministic, cannot be overridden, apply even when `autoReview` is off): reading vault values or
   credential stores (`~/.ssh`, `.aws/credentials`, browser `Login Data`, vault files, `/api/vault`...), private-network /
   metadata / non-http(s) navigation (unless `networkPolicy.blockPrivateRanges === false`; metadata endpoints are always
   refused), credential-looking content in outgoing text (email, messages, URLs, commands, typed text), catastrophic
   commands, clicking "show password"-style controls. Network policy `allowlist-only` / `allow-except` is enforced too.
2. **Allowed without a model**: read-only tools and plain public navigation.
3. **Always ask** unless a matching Allow rule covers it: sending email/messages, deleting, publishing, payments,
   permission/security-settings changes, file uploads to origins the user did not name, remote-code commands.
4. **Model reviewer (JSON)** for everything else. It sees **only the user's own messages** as authoritative
   instructions, the rules (Ask first wins; `LIMITS.autoReview`: 20 + 20 rules, 1000 chars each), and the action
   wrapped as untrusted data. Code (not the prompt) enforces: Ask-first beats Allow, unknown rule ids are ignored,
   always-ask categories need a matching Allow rule, suspected injection / irreversible / payment / security actions are
   never auto-allowed without one, a failing reviewer means **ask**.
5. `UserSettings.autoReview === false` skips steps 3-4 (hard denies stay); `localExecution: 'ask'` forces a `terminal`
   approval for every command on a local backend.

`validateRuleInput(existingRules, input)` and `selectRules(rules)` expose the limits so the hub can enforce them on write.

## Prompt-injection hygiene

Only the human's messages are instructions. Every tool result that carries outside content (web, search, email, files,
shell, connectors, other bots, page text, the computer-use report) is wrapped by `wrapUntrusted(source, text)`
(`<untrusted source="...">...</untrusted>`; any `<untrusted` / `</untrusted` inside the content is escaped so a page cannot
close the wrapper). Instruction-like text adds a warning outside the wrapper and raises
`prompt_injection_suspected` on later approval cards. Memory and skills refuse credential-looking or injection-shaped
text; skills written after reading outside content are saved as drafts.

## Model layer

* `ModelClient.create(request, {signal, label})` mirrors the Responses API 1:1 (snake_case items: `function_call`,
  `computer_call` with batched `actions` and `pending_safety_checks`, `computer_call_output`,
  `previous_response_id`, `instructions`, `max_output_tokens`). Labels: `planner`, `cua`, `review`, `summarize`.
* `FoundryResponsesClient`: `{endpoint}openai/v1/responses` through the `openai` SDK with an async Entra bearer token
  (cached until 5 minutes before expiry). `instructions` and `tools` are resent on every request (they are not inherited
  through `previous_response_id`). Computer-use requests carry exactly **one** image.
* `ScriptedModel`: deterministic offline double. Queue canned responses (`reply.text`, `reply.call`, `reply.computer`,
  `reply.json`), per label or a default queue, or a function of the request. It records every request and **enforces the
  protocol** (known `previous_response_id`, every `function_call`/`computer_call` answered once, one image per
  computer-tool request). `model.contains(needle)` scans request JSON and decoded image bytes.
* `generateJson({model, schema, name, instructions, input})`: structured output with zod validation, one retry, and a
  `json_schema` -> `json_object` -> text fallback on HTTP 400.

## Tools

`use_computer`, `browser_navigate|snapshot|click|type|press_key|select|hover|wait_for|back|tabs|extract`, `web_search`,
`web_fetch`, `read_file`, `write_file`, `list_files`, `shell`, `vault_list`, `vault_fill`, `vault_fill_contact`,
`secure_form`, `secure_fill`, `request_takeover`, `email_search|read|draft|send|claim_address`,
`mcp__<connector>__<tool>`, `remember`, `forget`, `skill_save`, `skill_load`, `routine_create|update|list`,
`message_bot`, `group_post`, `notify`, `ask_user`. The computer-use model additionally gets `get_page_text`.

## Teach by demonstration

`draftSkillFromRecording(trace)` turns recorded steps (with `describeAt` target info) into a draft skill
(`source: 'taught'`, `draft: true`) with the standard sections: when to use, inputs/access, steps, validation, what to
return, what requires approval. Sign-in becomes `vault_fill` instructions; passwords and credential-looking text are never
copied.

### Hub wiring notes

* **Inbound email / webhook / watched page / bot message**: pass the outside content as `RunInput.trigger`
  (`{source: 'email:alice@x.com' | 'bot:Ada' | 'webhook:...', text}`) with the matching `ctx.trigger` and
  `background: true`; put the routine's saved instruction (the human's words) in `RunInput.instruction`. Outside content
  is never an instruction, for the planner or for Auto Review.
* **`needs_input`** means the bot asked a question and posted it as its last text: notify the user. **`denied`** lists
  refused actions; persist it if routines should remember denials across runs (the runtime only remembers within a run).
* **Always allow**: when `ApprovalPort` resolves `always_allow`, save an Allow rule (`Rule.source = 'always_allow'`);
  `offerAlways` is false for payments, irreversible actions, security-settings changes, suspected injection and
  Ask-first matches.
* **Rule limits**: call `validateRuleInput(existing, input)` when creating rules (`LIMITS.autoReview`).
* **Cheap model calls** (Auto Review, work log) default to `reasoning.effort: 'low'`; a deployment that rejects the
  parameter is retried without it. Override per role with `config.models` / `config.review.reasoningEffort`.

## Tests and the live smoke script

```
npm run typecheck -w @botdesk/agent
npx eslint src/agent
npx vitest run src/agent            # offline: ScriptedModel + FakeComputer (src/agent/test)
npx tsx src/agent/scripts/live-smoke.ts   # ~6 tiny real Foundry calls; not part of `npm test`
```

## Unvalidated / known gaps

* Multiple `computer_call` items in one response are treated as an error (the API allows one screenshot per request).
* Responses are stored by the service (needed for `previous_response_id`); screenshots are part of that history.
* `truncation: 'auto'` and `detail: 'original'` on screenshots follow the Learn samples; see the live smoke result.
* Without `describeAt`, clicks are not classified (see above).
