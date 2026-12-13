import type {
  ApiEndpoints,
  Approval,
  BackendKind,
  BackendStatus,
  Bot,
  CsvImportResult,
  Endpoint,
  Group,
  Id,
  Message,
  MessagePart,
  Paged,
  PhoneConfig,
  PhoneSettings,
  ReqOf,
  ResOf,
  Routine,
  RoutineInput,
  RoutineTrigger,
  Skill,
  VaultItemInput,
  VaultItemMeta,
  VaultItemPatch,
} from '@botdesk/shared';
import { BotdeskError, LIMITS, normalizePhoneNumber } from '@botdesk/shared';
import { DEMO_NUMBER, DENTIST, phoneConfig } from './calls';
import type { Scenarios } from './scenarios';
import type { ScreenHub } from './screens';
import { skillImportHandlers } from './skillImport';
import { fromNow, type MockHub } from './state';

export interface HandlerContext<K extends Endpoint> {
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  body: ReqOf<K>;
}

export type Handler<K extends Endpoint> = (ctx: HandlerContext<K>) => ResOf<K> | Promise<ResOf<K>>;

/** One handler per `ApiEndpoints` key: the compiler fails this file if the contract grows and the mock does not. */
export type Handlers = { [K in Endpoint]: Handler<K> };

const bad = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);
const limit = (message: string): BotdeskError => new BotdeskError('limit_exceeded', message, 422);

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new BotdeskError('not_found', `${what} not found.`, 404);
  return value;
}

const p = (params: Record<string, string>, name: string): string => params[name] ?? '';

function page(all: Message[], query: Record<string, string | undefined>): Paged<Message> {
  const size = Math.min(100, Math.max(1, Number(query['limit']) || 30));
  const end = query['before'] === undefined ? all.length : Number(query['before']);
  if (!Number.isInteger(end) || end < 0 || end > all.length) throw bad('That page cursor isn’t valid.');
  const start = Math.max(0, end - size);
  return { items: all.slice(start, end).reverse(), nextCursor: start > 0 ? String(start) : undefined };
}

const registrable = (site: string): string => {
  const host = site.replace(/^https?:\/\//, '').split('/')[0] ?? site;
  return host.split('.').slice(-2).join('.');
};

/** What the mock hub can run: the demo computer and a local browser. The rest "need settings", like a hub without them. */
const MOCK_BACKENDS: BackendStatus[] = [
  { kind: 'local-chromium', available: true },
  { kind: 'local-linux-desktop', available: false, reason: 'It needs a Windows host with WSL2.' },
  {
    kind: 'aca-sandbox',
    available: false,
    missing: ['SANDBOX_IMAGE', 'SANDBOX_IDENTITY_ID', 'SANDBOX_GROUP', 'SANDBOX_REGION', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID', 'AZURE_RESOURCE_GROUP'],
  },
  { kind: 'aca-session', available: false, missing: ['SESSION_POOL_ENDPOINT'] },
  { kind: 'foundry-browser', available: false, missing: ['PLAYWRIGHT_WORKSPACE_ID', 'PLAYWRIGHT_REGION'] },
  { kind: 'w365-agents', available: false, missing: ['W365_POOL_ID', 'W365_SESSION_API', 'W365_TOKEN_SCOPE'] },
  { kind: 'mock', available: true },
];

/** Like the hub: a backend that cannot run here is refused, never saved. */
function assertUsable(backend: BackendKind): void {
  const status = MOCK_BACKENDS.find((b) => b.kind === backend);
  if (status?.available === false) {
    const why = status.missing ? `is not configured: set ${status.missing.join(', ')}.` : `cannot run here. ${status.reason ?? ''}`.trim();
    throw new BotdeskError('computer_unavailable', `The ${backend} backend ${why}`, 503);
  }
}

/** Like the hub: settings it cannot honor are refused before they are saved. */
function assertPhoneSettings(next: PhoneSettings, config: PhoneConfig): void {
  const { limits } = config;
  if (next.enabled && !config.available) throw new BotdeskError('conflict', 'Phone calls are not available on this hub, so they cannot be turned on.', 409);
  const unknown = next.allowedCountries.filter((code) => !config.allowedCountries.some((c) => c.code === code));
  if (unknown.length > 0) throw bad(`This hub does not allow calls to ${unknown.map((code) => `+${code}`).join(', ')}.`);
  if (next.allowedCountries.length === 0) throw bad('Allow at least one country.');
  if (!Number.isInteger(next.maxMinutesPerCall) || next.maxMinutesPerCall < 1 || next.maxMinutesPerCall > limits.maxMinutesPerCall) {
    throw bad(`Calls can last 1 to ${limits.maxMinutesPerCall} minutes on this hub.`);
  }
  if (!Number.isInteger(next.maxCallsPerDay) || next.maxCallsPerDay < 1 || next.maxCallsPerDay > limits.maxCallsPerDay) {
    throw bad(`Calls per day can be 1 to ${limits.maxCallsPerDay} on this hub.`);
  }
  if (!(next.dailySpendCapUsd > 0) || next.dailySpendCapUsd > limits.dailySpendCapUsd) {
    throw bad(`The daily spend cap can be at most $${limits.dailySpendCapUsd.toFixed(2)} on this hub.`);
  }
  if (next.backgroundNumbers.some((n) => normalizePhoneNumber(n) !== n)) throw bad('Background numbers must be valid numbers in the international format.');
  if (next.backgroundNumbers.length > LIMITS.phone.maxBackgroundNumbers) throw limit(`You can list up to ${LIMITS.phone.maxBackgroundNumbers} numbers.`);
}

function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv.charAt(i);
    if (quoted) {
      if (ch === '"' && csv.charAt(i + 1) === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csv.charAt(i + 1) === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

function validateTriggers(triggers: RoutineTrigger[]): void {
  if (!Array.isArray(triggers) || triggers.length === 0) throw bad('Add at least one trigger.');
  if (triggers.length > LIMITS.routines.triggersPerRoutine) throw limit(`A routine can have at most ${LIMITS.routines.triggersPerRoutine} triggers.`);
  let watched = 0;
  for (const t of triggers) {
    if (t.type === 'schedule') {
      if (!t.cron && !t.everyMinutes) throw bad('A schedule needs a cron expression or an interval.');
      if (t.everyMinutes !== undefined && t.everyMinutes < LIMITS.routines.minScheduleMinutes) {
        throw bad(`Schedules can’t run more often than every ${LIMITS.routines.minScheduleMinutes} minutes.`);
      }
    } else if (t.type === 'watch') {
      watched += 1;
      const min = t.target.kind === 'web' ? LIMITS.routines.watchWebMinIntervalMinutes : LIMITS.routines.watchAppIntervalMinutes;
      if (t.intervalMinutes < min) throw bad(`${t.target.kind === 'web' ? 'Web pages' : 'Apps'} can be checked at most every ${min} minutes.`);
    } else if (t.type === 'email' && (t.senders?.length ?? 0) > LIMITS.routines.emailSendersPerTrigger) {
      throw limit(`An email trigger can list at most ${LIMITS.routines.emailSendersPerTrigger} senders.`);
    }
  }
  if (watched > LIMITS.routines.watchedTargetsPerRoutine) throw limit(`A routine can watch at most ${LIMITS.routines.watchedTargetsPerRoutine} targets.`);
}

function nextRun(triggers: RoutineTrigger[], paused: boolean): string | undefined {
  if (paused) return undefined;
  const minutes: number[] = [];
  for (const t of triggers) {
    if (t.type === 'schedule') minutes.push(t.everyMinutes ?? 60 * 24);
    if (t.type === 'watch') minutes.push(t.intervalMinutes);
  }
  return minutes.length ? fromNow(Math.min(...minutes)) : undefined;
}

export function createHandlers(hub: MockHub, scenarios: Scenarios, screens: ScreenHub, publicUrl: () => string): Handlers {
  const userId = hub.user.id;

  const respondInConversation = (botIds: Id[], conversationId: Id, text: string): void => {
    for (const botId of botIds) scenarios.onUserMessage(botId, conversationId, text);
  };

  async function storeMessage(
    conversationId: Id,
    body: ReqOf<'POST /api/bots/:botId/messages'>,
  ): Promise<Message> {
    const text = (body.text ?? '').trim();
    const attachments = body.attachments ?? [];
    if (!text && attachments.length === 0) throw bad('Write a message or attach a file.');
    if (attachments.length > LIMITS.mail.maxAttachments) throw limit(`You can attach up to ${LIMITS.mail.maxAttachments} files.`);
    const parts: MessagePart[] = [];
    if (text) parts.push({ type: 'text', text });
    for (const a of attachments) {
      const data = Buffer.from(a.dataBase64, 'base64');
      if (data.length > LIMITS.mail.maxAttachmentBytes) throw limit(`${a.name} is larger than 10 MB.`);
      const id = hub.next('file');
      hub.files.set(id, { mime: a.mime || 'application/octet-stream', data, name: a.name });
      parts.push({ type: 'attachment', name: a.name, mime: a.mime, url: `/files/${id}`, size: data.length });
    }
    return hub.addMessage({ conversationId, authorKind: 'user', authorId: userId, parts, replyToId: body.replyToId });
  }

  const handlers: Handlers = {
    // -- platform -------------------------------------------------------------
    'GET /api/health': () => ({
      status: 'ok',
      version: '0.1.0-mock',
      devMode: true,
      backend: hub.computer.backend,
      model: { configured: false, mode: 'scripted' },
    }),
    'GET /api/me': () => ({ user: hub.user, settings: hub.settings, mail: hub.mail }),
    'PATCH /api/settings': ({ body }) => {
      if (body.defaultBackend && body.defaultBackend !== hub.settings.defaultBackend) assertUsable(body.defaultBackend);
      if (body.phone) assertPhoneSettings(body.phone, phoneConfig(hub));
      const callsWereOn = hub.settings.phone.enabled;
      hub.settings = { ...hub.settings, ...body };
      hub.record('settings.updated', { keys: Object.keys(body) });
      if (callsWereOn && !hub.settings.phone.enabled) scenarios.calls.turnOff();
      return { settings: hub.settings };
    },

    // -- bots & memory ----------------------------------------------------------
    'GET /api/bots': () => ({ bots: Array.from(hub.bots.values()) }),
    'POST /api/bots': ({ body }) => {
      const name = (body.name ?? '').trim();
      if (!name) throw bad('Give your Bot a name.');
      if (name.length > 40) throw bad('Bot names can be up to 40 characters.');
      if ([...hub.bots.values()].some((b) => b.name.toLowerCase() === name.toLowerCase())) throw new BotdeskError('conflict', 'You already have a Bot with that name.', 409);
      const id = hub.next('bot');
      const now = new Date().toISOString();
      const bot: Bot = {
        id,
        userId,
        name,
        label: body.label,
        job: body.job,
        avatar: { shape: 'circle', color: '#1F6FB2', ...body.avatar },
        isPrimary: hub.bots.size === 0,
        pinned: false,
        hidden: false,
        notifications: true,
        draftsFirst: true,
        enabledSkillIds: [],
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      hub.conversationId(id);
      hub.setBot(bot);
      hub.screens.set(`scr_${id}`, { id: `scr_${id}`, computerId: hub.computer.id, botId: id, label: `${name}’s screen`, width: 800, height: 500, url: 'https://shop.example.com/aeron-chair', title: 'New tab', controller: 'idle' });
      hub.publishComputer();
      hub.record('bot.created', { name }, id);
      return { bot };
    },
    'PATCH /api/bots/:botId': ({ params, body }) => {
      const bot = need(hub.bots.get(p(params, 'botId')), 'Bot');
      const { avatar, section, ...rest } = body;
      const next: Bot = { ...bot, ...rest, avatar: avatar ? { ...bot.avatar, ...avatar } : bot.avatar };
      if (section === null) delete next.section;
      else if (section !== undefined) next.section = section;
      if (rest.name !== undefined && !rest.name.trim()) throw bad('Give your Bot a name.');
      return { bot: hub.setBot(next) };
    },
    'DELETE /api/bots/:botId': ({ params }) => {
      const id = p(params, 'botId');
      const bot = need(hub.bots.get(id), 'Bot');
      hub.bots.delete(id);
      hub.messages = hub.messages.filter((m) => m.conversationId !== hub.conversationId(id));
      for (const s of Array.from(hub.screens.values())) {
        if (s.botId === id) {
          hub.screens.delete(s.id);
          hub.emit({ type: 'screen.closed', screenId: s.id });
        }
      }
      hub.emit({ type: 'bot.deleted', botId: id });
      hub.record('bot.deleted', { name: bot.name });
      return { ok: true };
    },
    'POST /api/bots/:botId/make-primary': ({ params }) => {
      const id = p(params, 'botId');
      const bot = need(hub.bots.get(id), 'Bot');
      for (const other of hub.bots.values()) if (other.isPrimary && other.id !== id) hub.setBot({ ...other, isPrimary: false });
      return { bot: hub.setBot({ ...bot, isPrimary: true }) };
    },
    'POST /api/bots/:botId/duplicate': ({ params }) => {
      const source = need(hub.bots.get(p(params, 'botId')), 'Bot');
      const id = hub.next('bot');
      hub.conversationId(id);
      const copy = hub.setBot({ ...source, id, name: `${source.name} copy`, isPrimary: false, pinned: false, status: 'idle', createdAt: new Date().toISOString() });
      return { bot: copy };
    },
    'GET /api/bots/:botId/memory': ({ params }) => {
      const id = p(params, 'botId');
      need(hub.bots.get(id), 'Bot');
      return { entries: Array.from(hub.memory.values()).filter((m) => m.scope === 'user' || m.botId === id) };
    },
    'POST /api/bots/:botId/memory': ({ params, body }) => {
      const botId = p(params, 'botId');
      need(hub.bots.get(botId), 'Bot');
      const text = (body.text ?? '').trim();
      if (!text) throw bad('Write what the Bot should remember.');
      const entry = { id: hub.next('mem'), userId, scope: 'bot' as const, botId, kind: body.kind, text, createdAt: new Date().toISOString(), source: 'user' as const };
      hub.memory.set(entry.id, entry);
      hub.emit({ type: 'memory.changed', botId });
      return { entry };
    },
    'DELETE /api/memory/:entryId': ({ params }) => {
      const entry = need(hub.memory.get(p(params, 'entryId')), 'Memory entry');
      hub.memory.delete(entry.id);
      hub.emit({ type: 'memory.changed', botId: entry.botId });
      return { ok: true };
    },

    // -- conversations ----------------------------------------------------------
    'GET /api/bots/:botId/messages': ({ params, query }) => {
      const id = p(params, 'botId');
      need(hub.bots.get(id), 'Bot');
      return page(hub.messagesIn(hub.conversationId(id)), query);
    },
    'POST /api/bots/:botId/messages': async ({ params, body }) => {
      const id = p(params, 'botId');
      need(hub.bots.get(id), 'Bot');
      const conversationId = hub.conversationId(id);
      const message = await storeMessage(conversationId, body);
      respondInConversation([id], conversationId, body.text ?? '');
      return { message };
    },
    'POST /api/bots/:botId/stop': ({ params }) => {
      const id = p(params, 'botId');
      need(hub.bots.get(id), 'Bot');
      scenarios.stop(id);
      return { ok: true };
    },
    'POST /api/messages/:messageId/reactions': ({ params, body }) => {
      const existing = need(hub.messages.find((m) => m.id === p(params, 'messageId')), 'Message');
      const has = existing.reactions.some((r) => r.emoji === body.emoji && r.by === userId);
      const next = hub.updateMessage(existing.id, (m) => ({
        ...m,
        reactions: has ? m.reactions.filter((r) => !(r.emoji === body.emoji && r.by === userId)) : [...m.reactions, { emoji: body.emoji, by: userId }],
      }));
      return { message: need(next, 'Message') };
    },

    // -- groups -----------------------------------------------------------------
    'GET /api/groups': () => ({ groups: Array.from(hub.groups.values()) }),
    'POST /api/groups': ({ body }) => {
      const name = (body.name ?? '').trim();
      if (!name) throw bad('Give the group a name.');
      if (!body.botIds?.length) throw bad('Add at least one Bot.');
      for (const id of body.botIds) need(hub.bots.get(id), 'Bot');
      const id = hub.next('grp');
      const group: Group = { id, userId, name, botIds: body.botIds, conversationId: `conv_group_${id}`, createdAt: new Date().toISOString() };
      hub.groups.set(id, group);
      return { group };
    },
    'PATCH /api/groups/:groupId': ({ params, body }) => {
      const group = need(hub.groups.get(p(params, 'groupId')), 'Group');
      const next: Group = { ...group, name: body.name?.trim() || group.name, botIds: body.botIds ?? group.botIds };
      hub.groups.set(next.id, next);
      return { group: next };
    },
    'DELETE /api/groups/:groupId': ({ params }) => {
      const group = need(hub.groups.get(p(params, 'groupId')), 'Group');
      hub.groups.delete(group.id);
      hub.messages = hub.messages.filter((m) => m.conversationId !== group.conversationId);
      return { ok: true };
    },
    'GET /api/groups/:groupId/messages': ({ params, query }) => {
      const group = need(hub.groups.get(p(params, 'groupId')), 'Group');
      return page(hub.messagesIn(group.conversationId), query);
    },
    'POST /api/groups/:groupId/messages': async ({ params, body }) => {
      const group = need(hub.groups.get(p(params, 'groupId')), 'Group');
      const message = await storeMessage(group.conversationId, body);
      const text = body.text ?? '';
      const members = group.botIds.map((id) => hub.bots.get(id)).filter((b): b is Bot => b !== undefined);
      const handles = Array.from(text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_.-]+)/g), (m) => (m[1] ?? '').toLowerCase());
      const targets = handles.includes('everyone')
        ? members
        : members.filter((b) => handles.includes(b.name.replace(/\s+/g, '').toLowerCase()));
      const chosen = targets.length ? targets : members.slice(0, 1);
      respondInConversation(chosen.map((b) => b.id), group.conversationId, text);
      return { message };
    },

    // -- approvals & rules --------------------------------------------------------
    'GET /api/approvals': ({ query }) => ({
      approvals: Array.from(hub.approvals.values()).filter((a) => !query['status'] || a.status === query['status']),
    }),
    'POST /api/approvals/:approvalId/decision': ({ params, body }) => {
      const approval = need(hub.approvals.get(p(params, 'approvalId')), 'Approval');
      if (approval.status !== 'pending') throw new BotdeskError('conflict', 'This approval was already decided or has expired.', 409);
      if (approval.expiresAt && Date.parse(approval.expiresAt) < Date.now()) {
        hub.setApproval({ ...approval, status: 'expired' });
        throw new BotdeskError('conflict', 'This approval has expired.', 409);
      }
      if (body.decision === 'always_allow') {
        if (!approval.offerAlways) throw bad('“Always allow” isn’t available for this action.');
        const allows = Array.from(hub.rules.values()).filter((r) => r.effect === 'allow').length;
        if (allows >= LIMITS.autoReview.maxAllowRules) throw limit(`You can have up to ${LIMITS.autoReview.maxAllowRules} Allow rules.`);
        const rule = { id: hub.next('rule'), userId, text: approval.action.summary.slice(0, LIMITS.autoReview.maxRuleChars), effect: 'allow' as const, source: 'always_allow' as const, createdAt: new Date().toISOString() };
        hub.rules.set(rule.id, rule);
        hub.emit({ type: 'rules.changed' });
      }
      const next: Approval = { ...approval, status: body.decision === 'deny' ? 'denied' : 'allowed', decision: body.decision, decidedAt: new Date().toISOString() };
      hub.setApproval(next);
      hub.record('approval.decided', { decision: body.decision, tool: approval.action.tool }, approval.botId);
      scenarios.onApprovalDecided(next);
      return { approval: next };
    },
    'GET /api/rules': () => ({ rules: Array.from(hub.rules.values()) }),
    'POST /api/rules': ({ body }) => {
      const text = (body.text ?? '').trim();
      if (!text) throw bad('Describe the action this rule is about.');
      if (text.length > LIMITS.autoReview.maxRuleChars) throw bad(`Rules can be up to ${LIMITS.autoReview.maxRuleChars} characters.`);
      if (body.effect !== 'ask' && body.effect !== 'allow') throw bad('Choose Ask first or Allow automatically.');
      const count = Array.from(hub.rules.values()).filter((r) => r.effect === body.effect).length;
      const max = body.effect === 'ask' ? LIMITS.autoReview.maxAskRules : LIMITS.autoReview.maxAllowRules;
      if (count >= max) throw limit(`You can have up to ${max} ${body.effect === 'ask' ? 'Ask first' : 'Allow automatically'} rules.`);
      const rule = { id: hub.next('rule'), userId, text, effect: body.effect, source: 'user' as const, createdAt: new Date().toISOString() };
      hub.rules.set(rule.id, rule);
      hub.emit({ type: 'rules.changed' });
      return { rule };
    },
    'PATCH /api/rules/:ruleId': ({ params, body }) => {
      const rule = need(hub.rules.get(p(params, 'ruleId')), 'Rule');
      const text = body.text === undefined ? rule.text : body.text.trim();
      if (!text) throw bad('Describe the action this rule is about.');
      if (text.length > LIMITS.autoReview.maxRuleChars) throw bad(`Rules can be up to ${LIMITS.autoReview.maxRuleChars} characters.`);
      const next = { ...rule, text, effect: body.effect ?? rule.effect };
      hub.rules.set(next.id, next);
      hub.emit({ type: 'rules.changed' });
      return { rule: next };
    },
    'DELETE /api/rules/:ruleId': ({ params }) => {
      need(hub.rules.get(p(params, 'ruleId')), 'Rule');
      hub.rules.delete(p(params, 'ruleId'));
      hub.emit({ type: 'rules.changed' });
      return { ok: true };
    },

    // -- secure forms -------------------------------------------------------------
    'GET /api/secure-forms/:formId': ({ params }) => ({ form: need(hub.forms.get(p(params, 'formId')), 'Form') }),
    'POST /api/secure-forms/:formId/submit': ({ params, body }) => {
      const form = need(hub.forms.get(p(params, 'formId')), 'Form');
      if (form.status !== 'pending') throw new BotdeskError('conflict', 'This form was already handled.', 409);
      if (Date.parse(form.expiresAt) < Date.now()) {
        hub.setForm({ ...form, status: 'expired' });
        throw new BotdeskError('conflict', 'This form has expired.', 409);
      }
      for (const field of form.fields) {
        if (field.required && !(body.values?.[field.name] ?? '').trim()) throw bad(`${field.label} is required.`);
      }
      hub.formValues.set(form.id, { ...body.values });
      if (body.saveToVault && form.offerSave && form.saveAs === 'login') {
        const id = hub.next('vault');
        const username = body.values['username'] ?? '';
        hub.vault.set(id, {
          id,
          userId,
          type: 'login',
          nickname: form.site,
          login: { site: form.site, username, hasPassword: Boolean(body.values['password']), hasTotp: false, allowedDomains: [registrable(form.site)] },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        hub.secrets.set(id, { password: body.values['password'] ?? '' });
        hub.emit({ type: 'vault.changed' });
      }
      const next = hub.setForm({ ...form, status: 'submitted' });
      // The mock "fills" the page and forgets the values right away.
      hub.after(500, () => hub.formValues.delete(form.id));
      hub.record('secure_form.submitted', { site: form.site, fields: form.fields.map((f) => f.name) }, form.botId);
      scenarios.onFormResolved(next);
      return { form: next };
    },
    'POST /api/secure-forms/:formId/cancel': ({ params }) => {
      const form = need(hub.forms.get(p(params, 'formId')), 'Form');
      if (form.status !== 'pending') throw new BotdeskError('conflict', 'This form was already handled.', 409);
      const next = hub.setForm({ ...form, status: 'cancelled' });
      scenarios.onFormResolved(next);
      return { form: next };
    },

    // -- take-over ----------------------------------------------------------------
    'GET /api/takeovers': ({ query }) => ({
      takeovers: Array.from(hub.takeovers.values()).filter((t) => !query['status'] || t.status === query['status']),
    }),
    'POST /api/takeovers/:takeoverId/accept': ({ params }) => {
      const takeover = need(hub.takeovers.get(p(params, 'takeoverId')), 'Take-over');
      if (takeover.status !== 'requested') throw new BotdeskError('conflict', 'This request was already handled.', 409);
      screens.setController(takeover.screenId, 'human');
      return { takeover: hub.setTakeover({ ...takeover, status: 'active', acceptedAt: new Date().toISOString() }) };
    },
    'POST /api/takeovers/:takeoverId/done': ({ params, body }) => {
      const takeover = need(hub.takeovers.get(p(params, 'takeoverId')), 'Take-over');
      if (takeover.status !== 'active' && takeover.status !== 'requested') throw new BotdeskError('conflict', 'This request was already handled.', 409);
      screens.setController(takeover.screenId, 'idle');
      const next = hub.setTakeover({ ...takeover, status: 'done', doneAt: new Date().toISOString(), note: body?.note });
      scenarios.onTakeoverFinished(next);
      return { takeover: next };
    },
    'POST /api/takeovers/:takeoverId/cancel': ({ params }) => {
      const takeover = need(hub.takeovers.get(p(params, 'takeoverId')), 'Take-over');
      screens.setController(takeover.screenId, 'idle');
      const next = hub.setTakeover({ ...takeover, status: 'cancelled' });
      scenarios.onTakeoverFinished(next);
      return { takeover: next };
    },
    'POST /api/screens/:screenId/take-control': ({ params }) => {
      need(hub.screens.get(p(params, 'screenId')), 'Screen');
      if (hub.computer.state !== 'running') throw new BotdeskError('computer_unavailable', 'The computer isn’t running.', 409);
      screens.setController(p(params, 'screenId'), 'human');
      return { screen: need(hub.screens.get(p(params, 'screenId')), 'Screen') };
    },
    'POST /api/screens/:screenId/release-control': ({ params }) => {
      need(hub.screens.get(p(params, 'screenId')), 'Screen');
      screens.setController(p(params, 'screenId'), 'idle');
      return { screen: need(hub.screens.get(p(params, 'screenId')), 'Screen') };
    },

    // -- computer -------------------------------------------------------------------
    'GET /api/computer': () => hub.snapshot(),
    'GET /api/computer/backends': () => ({ default: 'mock', backends: MOCK_BACKENDS }),
    'POST /api/computer/start': () => {
      if (hub.computer.state === 'running' || hub.computer.state === 'starting') return hub.snapshot();
      hub.computer = { ...hub.computer, state: 'starting', detail: 'Starting…' };
      hub.publishComputer();
      hub.after(1500, () => {
        hub.computer = { ...hub.computer, state: 'running', startedAt: new Date().toISOString(), detail: 'Demo computer (simulated)' };
        hub.publishComputer();
      });
      hub.record('computer.start', {});
      return hub.snapshot();
    },
    'POST /api/computer/stop': ({ body }) => {
      hub.computer = { ...hub.computer, state: body?.suspend ? 'suspended' : 'stopped', detail: body?.suspend ? 'Suspended. State is kept.' : 'Stopped.' };
      for (const s of hub.screens.values()) screens.setController(s.id, 'idle');
      hub.publishComputer();
      hub.record('computer.stop', { suspend: Boolean(body?.suspend) });
      return hub.snapshot();
    },
    'POST /api/computer/recover': () => {
      hub.computer = { ...hub.computer, state: 'starting', detail: 'Recovering from the last saved copy…' };
      hub.publishComputer();
      hub.after(2000, () => {
        hub.computer = { ...hub.computer, state: 'running', startedAt: new Date().toISOString(), detail: 'Recovered.' };
        hub.publishComputer();
      });
      hub.record('computer.recover', {});
      return hub.snapshot();
    },
    'POST /api/computer/reset': () => {
      hub.computer = { ...hub.computer, state: 'starting', detail: 'Resetting…' };
      hub.publishComputer();
      hub.after(2500, () => {
        hub.computer = { ...hub.computer, state: 'running', startedAt: new Date().toISOString(), detail: 'Fresh computer.' };
        hub.publishComputer();
      });
      hub.record('computer.reset', {});
      return hub.snapshot();
    },
    'PUT /api/computer/network-policy': ({ body }) => {
      if (!['allow-all', 'allow-except', 'allowlist-only'].includes(body.mode)) throw bad('Choose a valid network mode.');
      if (body.mode !== 'allow-all' && body.hosts.length === 0) throw bad('Add at least one host for this mode.');
      hub.computer = { ...hub.computer, networkPolicy: body };
      hub.settings = { ...hub.settings, networkPolicy: body };
      hub.publishComputer();
      hub.record('network.policy', { mode: body.mode, hosts: body.hosts.length });
      return { networkPolicy: body };
    },
    'PUT /api/computer/backend': ({ body }) => {
      assertUsable(body.backend);
      hub.computer = { ...hub.computer, backend: body.backend, state: 'starting', detail: 'Switching backend…' };
      hub.settings = { ...hub.settings, defaultBackend: body.backend };
      hub.publishComputer();
      hub.after(1500, () => {
        hub.computer = { ...hub.computer, state: 'running', startedAt: new Date().toISOString(), detail: 'Ready.' };
        hub.publishComputer();
      });
      return hub.snapshot();
    },

    // -- vault ------------------------------------------------------------------------
    'GET /api/vault': () => ({ items: Array.from(hub.vault.values()) }),
    'POST /api/vault': ({ body }) => ({ item: createVaultItem(hub, body) }),
    'PATCH /api/vault/:itemId': ({ params, body }) => ({ item: patchVaultItem(hub, p(params, 'itemId'), body) }),
    'DELETE /api/vault/:itemId': ({ params }) => {
      need(hub.vault.get(p(params, 'itemId')), 'Vault item');
      hub.vault.delete(p(params, 'itemId'));
      hub.secrets.delete(p(params, 'itemId'));
      hub.emit({ type: 'vault.changed' });
      hub.record('vault.deleted', {});
      return { ok: true };
    },
    'POST /api/vault/import-csv': ({ body }) => {
      if (Buffer.byteLength(body.csv ?? '') > LIMITS.vault.csvMaxBytes) throw limit('That file is larger than 5 MB.');
      const rows = parseCsv(body.csv ?? '');
      const header = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
      const col = (...names: string[]): number => header.findIndex((h) => names.includes(h));
      const [iName, iUrl, iUser, iPass] = [col('name', 'title'), col('url', 'site', 'website'), col('username', 'login', 'email'), col('password')];
      if (iUrl < 0 || iUser < 0 || iPass < 0) throw bad('The CSV needs url, username and password columns.');
      const result: CsvImportResult = { imported: 0, skipped: 0, errors: [] };
      rows.forEach((row, index) => {
        const [site, username, password] = [row[iUrl]?.trim(), row[iUser]?.trim(), row[iPass] ?? ''];
        if (!site || !username || !password) {
          result.skipped += 1;
          result.errors.push({ row: index + 2, error: !site ? 'Missing url' : !username ? 'Missing username' : 'Missing password' });
          return;
        }
        createVaultItem(hub, { type: 'login', site: site.replace(/^https?:\/\//, ''), username, password, nickname: iName >= 0 ? row[iName]?.trim() || undefined : undefined }, false);
        result.imported += 1;
      });
      hub.emit({ type: 'vault.changed' });
      hub.record('vault.import', { imported: result.imported, skipped: result.skipped, source: body.source ?? 'csv' });
      return result;
    },

    // -- skills -----------------------------------------------------------------------
    'GET /api/skills': () => ({ skills: Array.from(hub.skills.values()) }),
    'POST /api/skills': ({ body }) => {
      if (!body.name?.trim() || !body.description?.trim()) throw bad('A skill needs a name and a description.');
      const now = new Date().toISOString();
      const skill: Skill = { id: hub.next('skill'), userId, name: body.name.trim(), description: body.description.trim(), instructions: body.instructions ?? '', source: 'user', draft: false, createdAt: now, updatedAt: now };
      hub.skills.set(skill.id, skill);
      return { skill };
    },
    'PATCH /api/skills/:skillId': ({ params, body }) => {
      const skill = need(hub.skills.get(p(params, 'skillId')), 'Skill');
      if (body.description !== undefined && !body.description.trim()) throw bad('A skill needs a description.');
      const next: Skill = { ...skill, ...body, updatedAt: new Date().toISOString() };
      hub.skills.set(next.id, next);
      return { skill: next };
    },
    'DELETE /api/skills/:skillId': ({ params }) => {
      need(hub.skills.get(p(params, 'skillId')), 'Skill');
      hub.skills.delete(p(params, 'skillId'));
      return { ok: true };
    },
    ...skillImportHandlers(hub, userId),

    // -- routines ---------------------------------------------------------------------
    'GET /api/routines': ({ query }) => ({
      routines: Array.from(hub.routines.values()).filter((r) => !query['botId'] || r.botId === query['botId']),
    }),
    'POST /api/routines': ({ body }) => {
      const routine = buildRoutine(hub, undefined, body);
      return { routine: hub.setRoutine(routine) };
    },
    'PATCH /api/routines/:routineId': ({ params, body }) => {
      const existing = need(hub.routines.get(p(params, 'routineId')), 'Routine');
      return { routine: hub.setRoutine(buildRoutine(hub, existing, body)) };
    },
    'DELETE /api/routines/:routineId': ({ params }) => {
      const id = p(params, 'routineId');
      need(hub.routines.get(id), 'Routine');
      hub.routines.delete(id);
      hub.runs.delete(id);
      hub.emit({ type: 'routine.deleted', routineId: id });
      return { ok: true };
    },
    'POST /api/routines/:routineId/pause': ({ params }) => {
      const routine = need(hub.routines.get(p(params, 'routineId')), 'Routine');
      return { routine: hub.setRoutine({ ...routine, paused: true, nextRunAt: undefined, updatedAt: new Date().toISOString() }) };
    },
    'POST /api/routines/:routineId/resume': ({ params }) => {
      const routine = need(hub.routines.get(p(params, 'routineId')), 'Routine');
      return { routine: hub.setRoutine({ ...routine, paused: false, nextRunAt: nextRun(routine.triggers, false), updatedAt: new Date().toISOString() }) };
    },
    'POST /api/routines/:routineId/test': ({ params }) => {
      const routine = need(hub.routines.get(p(params, 'routineId')), 'Routine');
      const run = hub.setRun({ id: hub.next('run'), routineId: routine.id, botId: routine.botId, trigger: 'Test', status: 'running', startedAt: new Date().toISOString(), test: true });
      hub.after(2200, () => {
        hub.setRun({ ...run, status: 'succeeded', finishedAt: new Date().toISOString(), summary: 'Test run finished. Nothing needed your approval.' });
        hub.setRoutine({ ...routine, lastRunAt: new Date().toISOString() });
      });
      return { run };
    },
    'GET /api/routines/:routineId/runs': ({ params }) => {
      need(hub.routines.get(p(params, 'routineId')), 'Routine');
      return { runs: hub.runs.get(p(params, 'routineId')) ?? [] };
    },
    'GET /api/routines/:routineId/webhook': ({ params }) => {
      const id = p(params, 'routineId');
      need(hub.routines.get(id), 'Routine');
      return { url: `${publicUrl()}/hooks/${id}`, hasKey: hub.webhookKeys.has(id) };
    },
    'POST /api/routines/:routineId/webhook/rotate': ({ params }) => {
      const id = p(params, 'routineId');
      need(hub.routines.get(id), 'Routine');
      hub.webhookKeys.add(id);
      const key = `bdk_${Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`;
      return { url: `${publicUrl()}/hooks/${id}`, key };
    },
    'GET /api/suggestions': () => ({ suggestions: Array.from(hub.suggestions.values()) }),
    'POST /api/suggestions/:suggestionId/accept': ({ params }) => {
      const suggestion = need(hub.suggestions.get(p(params, 'suggestionId')), 'Suggestion');
      if (suggestion.status !== 'pending') throw new BotdeskError('conflict', 'This suggestion was already handled.', 409);
      if (suggestion.kind === 'routine') {
        const minutes = Number(suggestion.payload['everyMinutes']) || 1440;
        hub.setRoutine(buildRoutine(hub, undefined, {
          botId: suggestion.botId,
          name: String(suggestion.payload['name'] ?? suggestion.title),
          instruction: suggestion.description,
          triggers: [{ type: 'schedule', everyMinutes: minutes, timezone: hub.settings.timezone }],
        }));
      }
      const next = { ...suggestion, status: 'accepted' as const };
      hub.suggestions.set(next.id, next);
      hub.emit({ type: 'suggestion.updated', suggestion: next });
      return { suggestion: next };
    },
    'POST /api/suggestions/:suggestionId/dismiss': ({ params }) => {
      const suggestion = need(hub.suggestions.get(p(params, 'suggestionId')), 'Suggestion');
      const next = { ...suggestion, status: 'dismissed' as const };
      hub.suggestions.set(next.id, next);
      hub.emit({ type: 'suggestion.updated', suggestion: next });
      return { suggestion: next };
    },

    // -- teach by demonstration -------------------------------------------------------
    'POST /api/bots/:botId/teach/start': ({ params, body }) => {
      const botId = p(params, 'botId');
      need(hub.bots.get(botId), 'Bot');
      const screen = Array.from(hub.screens.values()).find((s) => s.botId === botId);
      if (!screen) throw new BotdeskError('computer_unavailable', 'This Bot has no screen yet.', 409);
      if (!body.description?.trim()) throw bad('Describe the task you’re about to show.');
      if (hub.computer.state !== 'running') throw new BotdeskError('computer_unavailable', 'The computer isn’t running.', 409);
      screens.setController(screen.id, 'human');
      const recording = hub.setRecording({ id: hub.next('rec'), userId, botId, screenId: screen.id, description: body.description.trim(), status: 'recording', startedAt: new Date().toISOString(), maxMs: LIMITS.teach.maxRecordingMs });
      return { recording, screen: need(hub.screens.get(screen.id), 'Screen') };
    },
    'POST /api/teach/:recordingId/stop': ({ params }) => {
      const recording = need(hub.recordings.get(p(params, 'recordingId')), 'Recording');
      screens.setController(recording.screenId, 'idle');
      const processing = hub.setRecording({ ...recording, status: 'processing' });
      hub.after(2000, () => {
        const now = new Date().toISOString();
        const skill: Skill = {
          id: hub.next('skill'),
          userId,
          name: recording.description.slice(0, 60),
          description: `Use when asked to: ${recording.description}`,
          instructions: '## Steps\n1. Open the site.\n2. Repeat the steps you demonstrated.\n3. Check the result and report back.\n\n## Needs approval\nAnything that sends, pays or deletes.',
          source: 'taught',
          draft: true,
          createdAt: now,
          updatedAt: now,
        };
        hub.skills.set(skill.id, skill);
        hub.setRecording({ ...processing, status: 'ready', skillId: skill.id });
      });
      return { recording: processing };
    },

    // -- connectors -------------------------------------------------------------------
    'GET /api/connectors/catalog': () => ({ entries: hub.catalog }),
    'GET /api/connectors': () => ({ connectors: Array.from(hub.connectors.values()) }),
    'POST /api/connectors/install': ({ body }) => {
      const entry = need(hub.catalog.find((c) => c.id === body.catalogId), 'Connector');
      if ([...hub.connectors.values()].some((c) => c.catalogId === entry.id)) throw new BotdeskError('conflict', `${entry.name} is already added.`, 409);
      const connected = entry.authType === 'none';
      const connector = hub.setConnector({
        id: hub.next('conn'),
        userId,
        name: entry.name,
        kind: 'catalog',
        catalogId: entry.id,
        url: entry.url,
        authType: entry.authType,
        status: connected ? 'connected' : 'needs_auth',
        tools: connected ? [{ name: 'search', description: `Search ${entry.name}` }, { name: 'read', description: `Read an item from ${entry.name}` }] : [],
        accounts: [],
        createdAt: new Date().toISOString(),
      });
      return { connector };
    },
    'POST /api/connectors': ({ body }) => {
      const name = (body.name ?? '').trim();
      if (!name) throw bad('Give the connector a name.');
      if (body.kind === 'mcp-remote') {
        if (!body.url || !/^https:\/\//i.test(body.url)) throw bad('Remote connectors must use an HTTPS URL.');
      } else if (!body.command?.command?.trim()) {
        throw bad('Enter the command to run.');
      }
      const headerNames = Object.keys(body.headers ?? {});
      const authType = body.oauth ? 'oauth' : headerNames.length ? 'headers' : 'none';
      const connector = hub.setConnector({
        id: hub.next('conn'),
        userId,
        name,
        kind: body.kind,
        url: body.url,
        headerNames: headerNames.length ? headerNames : undefined,
        command: body.command,
        authType,
        status: authType === 'oauth' ? 'needs_auth' : 'connected',
        tools: authType === 'oauth' ? [] : [{ name: 'list', description: 'List items' }],
        accounts: [],
        createdAt: new Date().toISOString(),
      });
      return { connector };
    },
    'DELETE /api/connectors/:connectorId': ({ params }) => {
      const id = p(params, 'connectorId');
      need(hub.connectors.get(id), 'Connector');
      hub.connectors.delete(id);
      hub.emit({ type: 'connector.deleted', connectorId: id });
      return { ok: true };
    },
    'POST /api/connectors/:connectorId/auth/start': ({ params }) => {
      const id = p(params, 'connectorId');
      need(hub.connectors.get(id), 'Connector');
      return { authUrl: `${publicUrl()}/api/connectors/oauth/callback?code=demo&state=${encodeURIComponent(id)}` };
    },
    'POST /api/connectors/:connectorId/accounts': ({ params, body }) => {
      const connector = need(hub.connectors.get(p(params, 'connectorId')), 'Connector');
      const label = (body.label ?? '').trim();
      if (!label) throw bad('Give the account a label, like “Work”.');
      return { connector: hub.setConnector({ ...connector, accounts: [...connector.accounts, { id: hub.next('acct'), label }] }) };
    },
    'POST /api/connectors/:connectorId/refresh': ({ params }) => {
      const connector = need(hub.connectors.get(p(params, 'connectorId')), 'Connector');
      const next = connector.status === 'needs_auth' ? connector : { ...connector, status: 'connected' as const, error: undefined, tools: connector.tools.length ? connector.tools : [{ name: 'list', description: 'List items' }] };
      return { connector: hub.setConnector(next) };
    },

    // -- mail & drafts ----------------------------------------------------------------
    'GET /api/mail/address': () => ({ address: hub.mail }),
    'POST /api/mail/address': ({ body }) => {
      const name = (body.name ?? '').trim().toLowerCase();
      if (hub.mail) throw new BotdeskError('conflict', 'You already claimed an address.', 409);
      if (!name || name.length > LIMITS.mail.maxNameLength) throw bad(`Names must be 1 to ${LIMITS.mail.maxNameLength} characters.`);
      if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name)) throw bad('Use letters, numbers, dots, dashes or underscores. Start and end with a letter or number.');
      if ((LIMITS.mail.reservedNames as readonly string[]).includes(name)) throw bad(`“${name}” is reserved. Pick another name.`);
      if (['alex', 'sam', 'jordan'].includes(name)) throw new BotdeskError('conflict', 'That name is taken.', 409);
      hub.mail = { userId, address: `${name}@mail.botdesk.local`, claimedAt: new Date().toISOString() };
      return { address: hub.mail };
    },
    'GET /api/mail/messages': ({ query }) => ({
      messages: [...hub.mailMessages].sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt)).slice(0, Math.min(100, Number(query['limit']) || 50)),
    }),
    'POST /api/dev/mail/inbound': ({ body }) => {
      if (!body.from || !body.subject) throw bad('From and subject are required.');
      const message = {
        id: hub.next('mail'),
        userId,
        direction: 'in' as const,
        from: body.from,
        to: [body.to ?? hub.mail?.address ?? 'unclaimed@mail.botdesk.local'],
        cc: [],
        subject: body.subject,
        text: body.text,
        authentication: { passed: body.authenticated !== false, details: body.authenticated === false ? 'Marked unauthenticated by the sender of this test message' : undefined },
        attachments: [],
        receivedAt: new Date().toISOString(),
      };
      hub.mailMessages.unshift(message);
      hub.emit({ type: 'mail.received', message });
      return { message };
    },
    'GET /api/drafts': ({ query }) => ({
      drafts: Array.from(hub.drafts.values()).filter((d) => !query['status'] || d.status === query['status']),
    }),
    'PATCH /api/drafts/:draftId': ({ params, body }) => {
      const draft = need(hub.drafts.get(p(params, 'draftId')), 'Draft');
      if (draft.status !== 'pending') throw new BotdeskError('conflict', 'This draft is no longer editable.', 409);
      if (body.to && body.to.length > LIMITS.mail.maxRecipients) throw limit(`A message can have up to ${LIMITS.mail.maxRecipients} recipients.`);
      return { draft: hub.setDraft({ ...draft, ...body }) };
    },
    'POST /api/drafts/:draftId/send': ({ params }) => {
      const draft = need(hub.drafts.get(p(params, 'draftId')), 'Draft');
      if (draft.status !== 'pending') throw new BotdeskError('conflict', 'This draft was already sent or discarded.', 409);
      if (draft.to.length === 0) throw bad('Add at least one recipient.');
      hub.record('draft.sent', { to: draft.to.length, subject: draft.subject }, draft.botId);
      return { draft: hub.setDraft({ ...draft, status: 'sent' }) };
    },
    'POST /api/drafts/:draftId/discard': ({ params }) => {
      const draft = need(hub.drafts.get(p(params, 'draftId')), 'Draft');
      if (draft.status !== 'pending') throw new BotdeskError('conflict', 'This draft was already sent or discarded.', 409);
      return { draft: hub.setDraft({ ...draft, status: 'discarded' }) };
    },

    // -- notifications & push ---------------------------------------------------------
    'GET /api/notifications': () => ({
      notifications: Array.from(hub.notifications.values()).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    }),
    'POST /api/notifications/:notificationId/read': ({ params }) => {
      const n = need(hub.notifications.get(p(params, 'notificationId')), 'Notification');
      hub.notifications.set(n.id, { ...n, read: true });
      return { ok: true };
    },
    'GET /api/push/vapid-key': () => ({ publicKey: hub.vapidPublicKey }),
    'POST /api/push/subscribe': ({ body }) => {
      if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) throw bad('That push subscription is incomplete.');
      return { ok: true };
    },

    // -- phone calls ------------------------------------------------------------------
    'GET /api/phone/config': () => phoneConfig(hub),
    'GET /api/calls': ({ query }) => ({
      calls: Array.from(hub.calls.values())
        .filter((c) => !query['botId'] || c.botId === query['botId'])
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, Math.min(200, Number(query['limit']) || 50)),
    }),
    'GET /api/calls/:callId': ({ params }) => {
      const call = need(hub.calls.get(p(params, 'callId')), 'Call');
      return { call, transcript: hub.callTranscripts.get(call.id) ?? [] };
    },
    'POST /api/calls/:callId/hangup': ({ params }) => ({ call: scenarios.calls.hangUp(p(params, 'callId')) }),
    'POST /api/calls/:callId/answer': ({ params, body }) => ({ call: scenarios.calls.answer(p(params, 'callId'), body?.questionId ?? '', body?.answer ?? '') }),
    'POST /api/dev/phone/demo': ({ body }) => {
      const botId = body?.botId ?? Array.from(hub.bots.values()).find((b) => b.isPrimary)?.id ?? 'bot_scout';
      need(hub.bots.get(botId), 'Bot');
      scenarios.calls.place({ ...DENTIST, number: DEMO_NUMBER, botId, demo: true });
      return { ok: true, botId };
    },

    // -- audit ------------------------------------------------------------------------
    'GET /api/audit': ({ query }) => ({
      events: hub.auditLog
        .filter((e) => !query['botId'] || e.botId === query['botId'])
        .slice(0, Math.min(200, Number(query['limit']) || 50)),
    }),
  };
  return handlers;
}

// -- helpers -------------------------------------------------------------------------

function createVaultItem(hub: MockHub, input: VaultItemInput, emit = true): VaultItemMeta {
  const now = new Date().toISOString();
  const id = hub.next('vault');
  let meta: VaultItemMeta;
  if (input.type === 'login') {
    if (!input.site?.trim() || !input.username?.trim() || !input.password) throw bad('A login needs a site, a username and a password.');
    meta = {
      id,
      userId: hub.user.id,
      type: 'login',
      nickname: input.nickname,
      hints: input.hints,
      login: { site: input.site.trim(), username: input.username.trim(), hasPassword: true, hasTotp: Boolean(input.totpSecret), allowedDomains: input.allowedDomains?.length ? input.allowedDomains : [registrable(input.site.trim())] },
      createdAt: now,
      updatedAt: now,
    };
    hub.secrets.set(id, { password: input.password, ...(input.totpSecret ? { totp: input.totpSecret } : {}) });
  } else if (input.type === 'contact') {
    meta = { id, userId: hub.user.id, type: 'contact', nickname: input.nickname, hints: input.hints, contact: input.contact, createdAt: now, updatedAt: now };
  } else {
    if (!input.name?.trim() || !input.value) throw bad('A secret needs a name and a value.');
    meta = { id, userId: hub.user.id, type: 'secret', nickname: input.nickname, secret: { name: input.name.trim(), description: input.description }, createdAt: now, updatedAt: now };
    hub.secrets.set(id, { value: input.value });
  }
  hub.vault.set(id, meta);
  if (emit) {
    hub.emit({ type: 'vault.changed' });
    hub.record('vault.created', { type: meta.type });
  }
  return meta;
}

function patchVaultItem(hub: MockHub, id: Id, patch: VaultItemPatch): VaultItemMeta {
  const item = need(hub.vault.get(id), 'Vault item');
  const next: VaultItemMeta = { ...item, updatedAt: new Date().toISOString() };
  if (patch.nickname !== undefined) next.nickname = patch.nickname;
  if (patch.hints !== undefined) next.hints = patch.hints;
  const secrets = { ...(hub.secrets.get(id) ?? {}) };
  if (item.type === 'login' && item.login) {
    next.login = { ...item.login };
    if (patch.site !== undefined) next.login.site = patch.site;
    if (patch.username !== undefined) next.login.username = patch.username;
    if (patch.allowedDomains !== undefined) next.login.allowedDomains = patch.allowedDomains;
    if (patch.password) {
      secrets['password'] = patch.password;
      next.login.hasPassword = true;
    }
    if (patch.totpSecret) {
      secrets['totp'] = patch.totpSecret;
      next.login.hasTotp = true;
    }
  }
  if (item.type === 'contact' && patch.contact) next.contact = { ...item.contact, ...patch.contact };
  if (item.type === 'secret' && item.secret) {
    next.secret = { ...item.secret, description: patch.description ?? item.secret.description };
    if (patch.secretValue) secrets['value'] = patch.secretValue;
  }
  hub.secrets.set(id, secrets);
  hub.vault.set(id, next);
  hub.emit({ type: 'vault.changed' });
  hub.record('vault.updated', { type: item.type });
  return next;
}

function buildRoutine(hub: MockHub, existing: Routine | undefined, input: Partial<RoutineInput>): Routine {
  const merged = { ...existing, ...input } as Partial<Routine> & Partial<RoutineInput>;
  const name = (merged.name ?? '').trim();
  const instruction = (merged.instruction ?? '').trim();
  if (!name) throw bad('Give the routine a name.');
  if (!instruction) throw bad('Tell the Bot what to do on each run.');
  need(merged.botId ? hub.bots.get(merged.botId) : undefined, 'Bot');
  validateTriggers(merged.triggers ?? []);
  const perBot = Array.from(hub.routines.values()).filter((r) => r.botId === merged.botId && r.id !== existing?.id).length;
  if (perBot >= LIMITS.routines.perBot) throw limit(`A Bot can have up to ${LIMITS.routines.perBot} routines.`);
  const now = new Date().toISOString();
  const paused = existing?.paused ?? false;
  return {
    id: existing?.id ?? hub.next('rt'),
    userId: hub.user.id,
    botId: merged.botId as Id,
    name,
    instruction,
    skillIds: merged.skillIds ?? existing?.skillIds ?? [],
    triggers: merged.triggers as RoutineTrigger[],
    paused,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastRunAt: existing?.lastRunAt,
    nextRunAt: nextRun(merged.triggers ?? [], paused),
  };
}

export type { ApiEndpoints };
