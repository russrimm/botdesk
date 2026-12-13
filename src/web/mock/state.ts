import type {
  AppNotification,
  Approval,
  AuditEvent,
  Bot,
  CatalogEntry,
  ComputerRecord,
  Connector,
  Draft,
  Group,
  Id,
  MailAddress,
  MailMessage,
  MemoryEntry,
  Message,
  MessagePart,
  PhoneCall,
  PhoneTranscriptEntry,
  Recording,
  Routine,
  RoutineRun,
  Rule,
  ScreenState,
  SecureFormRequest,
  ServerEvent,
  Skill,
  Suggestion,
  Takeover,
  User,
  UserSettings,
  VaultItemMeta,
} from '@botdesk/shared';
import { DEFAULT_NETWORK_POLICY, defaultPhoneSettings, newId } from '@botdesk/shared';

export const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
export const fromNow = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();

export interface StoredFile {
  mime: string;
  data: Buffer;
  name: string;
}

type Listener = (event: ServerEvent) => void;

/** In-memory hub state shared by the REST handlers, the realtime scripts and the screen simulators. */
export class MockHub {
  user: User = {
    id: 'user_dev',
    externalId: 'dev-user',
    name: 'Alex Rivera',
    email: 'alex@example.com',
    createdAt: ago(60 * 24 * 30),
  };
  settings: UserSettings = {
    timezone: 'America/Chicago',
    autoReview: true,
    localExecution: 'ask',
    notifications: true,
    defaultBackend: 'mock',
    networkPolicy: { ...DEFAULT_NETWORK_POLICY },
    facts: { name: 'Alex Rivera' },
    phone: defaultPhoneSettings(),
  };
  mail: MailAddress | null = { userId: 'user_dev', address: 'alex@mail.botdesk.local', claimedAt: ago(60 * 24 * 9) };

  bots = new Map<Id, Bot>();
  conversationOfBot = new Map<Id, Id>();
  groups = new Map<Id, Group>();
  messages: Message[] = [];
  approvals = new Map<Id, Approval>();
  forms = new Map<Id, SecureFormRequest>();
  takeovers = new Map<Id, Takeover>();
  drafts = new Map<Id, Draft>();
  suggestions = new Map<Id, Suggestion>();
  routines = new Map<Id, Routine>();
  runs = new Map<Id, RoutineRun[]>();
  webhookKeys = new Set<Id>();
  skills = new Map<Id, Skill>();
  vault = new Map<Id, VaultItemMeta>();
  /** Write-only vault values. Never serialized into any response. */
  secrets = new Map<Id, Record<string, string>>();
  /** Secure-form values held in memory only until used (never returned). */
  formValues = new Map<Id, Record<string, string>>();
  rules = new Map<Id, Rule>();
  connectors = new Map<Id, Connector>();
  catalog: CatalogEntry[] = [];
  mailMessages: MailMessage[] = [];
  notifications = new Map<Id, AppNotification>();
  auditLog: AuditEvent[] = [];
  memory = new Map<Id, MemoryEntry>();
  recordings = new Map<Id, Recording>();
  calls = new Map<Id, PhoneCall>();
  callTranscripts = new Map<Id, PhoneTranscriptEntry[]>();
  computer!: ComputerRecord;
  screens = new Map<Id, ScreenState>();
  files = new Map<string, StoredFile>();
  vapidPublicKey: string | null = process.env['MOCK_VAPID_PUBLIC_KEY'] ?? null;

  private listeners = new Set<Listener>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private counters = new Map<string, number>();

  constructor() {
    seed(this);
  }

  // -- plumbing ---------------------------------------------------------------

  next(prefix: string): Id {
    const n = (this.counters.get(prefix) ?? 100) + 1;
    this.counters.set(prefix, n);
    return `${prefix}_${n}`;
  }

  id(prefix: string): Id {
    return newId(prefix);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ServerEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  after(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.listeners.clear();
  }

  record(kind: string, detail: Record<string, unknown>, botId?: Id): void {
    this.auditLog.unshift({ id: this.next('aud'), userId: this.user.id, botId, ts: new Date().toISOString(), kind, detail });
    if (this.auditLog.length > 300) this.auditLog.length = 300;
  }

  notify(n: Pick<AppNotification, 'kind' | 'title' | 'body'> & { botId?: Id }): AppNotification {
    const notification: AppNotification = {
      id: this.next('ntf'),
      userId: this.user.id,
      read: false,
      createdAt: new Date().toISOString(),
      ...n,
    };
    this.notifications.set(notification.id, notification);
    this.emit({ type: 'notification.created', notification });
    return notification;
  }

  // -- bots & messages ----------------------------------------------------------

  conversationId(botId: Id): Id {
    let id = this.conversationOfBot.get(botId);
    if (!id) {
      id = `conv_${botId.replace(/^bot_/, '')}`;
      this.conversationOfBot.set(botId, id);
    }
    return id;
  }

  setBot(bot: Bot, emit = true): Bot {
    const next = { ...bot, updatedAt: new Date().toISOString() };
    this.bots.set(next.id, next);
    if (emit) this.emit({ type: 'bot.updated', bot: next });
    return next;
  }

  setStatus(botId: Id, status: Bot['status']): void {
    const bot = this.bots.get(botId);
    if (bot && bot.status !== status) this.setBot({ ...bot, status });
  }

  addMessage(input: {
    conversationId: Id;
    authorKind: Message['authorKind'];
    authorId: Id;
    parts: MessagePart[];
    origin?: Message['origin'];
    replyToId?: Id;
    createdAt?: string;
  }, emit = true): Message {
    const at = input.createdAt ?? new Date().toISOString();
    const message: Message = {
      id: this.next('msg'),
      conversationId: input.conversationId,
      authorKind: input.authorKind,
      authorId: input.authorId,
      parts: input.parts,
      origin: input.origin ?? (input.authorKind === 'user' ? 'user' : input.authorKind === 'system' ? 'system' : 'bot'),
      replyToId: input.replyToId,
      reactions: [],
      createdAt: at,
      updatedAt: at,
    };
    this.messages.push(message);
    if (emit) this.emit({ type: 'message.created', message });
    return message;
  }

  updateMessage(id: Id, patch: (m: Message) => Message): Message | undefined {
    const index = this.messages.findIndex((m) => m.id === id);
    const current = this.messages[index];
    if (index < 0 || !current) return undefined;
    const next = { ...patch(current), updatedAt: new Date().toISOString() };
    this.messages[index] = next;
    this.emit({ type: 'message.updated', message: next });
    return next;
  }

  messagesIn(conversationId: Id): Message[] {
    return this.messages
      .filter((m) => m.conversationId === conversationId)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  setApproval(approval: Approval): Approval {
    this.approvals.set(approval.id, approval);
    this.emit({ type: 'approval.updated', approval });
    return approval;
  }

  setForm(form: SecureFormRequest): SecureFormRequest {
    this.forms.set(form.id, form);
    this.emit({ type: 'secureform.updated', form });
    return form;
  }

  setTakeover(takeover: Takeover): Takeover {
    this.takeovers.set(takeover.id, takeover);
    this.emit({ type: 'takeover.updated', takeover });
    return takeover;
  }

  setDraft(draft: Draft): Draft {
    this.drafts.set(draft.id, draft);
    this.emit({ type: 'draft.updated', draft });
    return draft;
  }

  setScreen(screen: ScreenState): ScreenState {
    this.screens.set(screen.id, screen);
    this.emit({ type: 'screen.updated', screen });
    return screen;
  }

  setRoutine(routine: Routine): Routine {
    this.routines.set(routine.id, routine);
    this.emit({ type: 'routine.updated', routine });
    return routine;
  }

  setRun(run: RoutineRun): RoutineRun {
    const list = (this.runs.get(run.routineId) ?? []).filter((r) => r.id !== run.id);
    this.runs.set(run.routineId, [run, ...list].slice(0, 20));
    this.emit({ type: 'routine.run.updated', run });
    return run;
  }

  setConnector(connector: Connector): Connector {
    this.connectors.set(connector.id, connector);
    this.emit({ type: 'connector.updated', connector });
    return connector;
  }

  setRecording(recording: Recording): Recording {
    this.recordings.set(recording.id, recording);
    this.emit({ type: 'recording.updated', recording });
    return recording;
  }

  setCall(call: PhoneCall): PhoneCall {
    this.calls.set(call.id, call);
    this.emit({ type: 'call.updated', call });
    return call;
  }

  /** One more line of a call's transcript (`seq` starts at 1). */
  say(callId: Id, speaker: PhoneTranscriptEntry['speaker'], text: string): PhoneTranscriptEntry {
    const lines = this.callTranscripts.get(callId) ?? [];
    const entry: PhoneTranscriptEntry = { seq: lines.length + 1, at: new Date().toISOString(), speaker, text };
    this.callTranscripts.set(callId, [...lines, entry]);
    this.emit({ type: 'call.transcript', callId, entry });
    return entry;
  }

  snapshot(): { computer: ComputerRecord; screens: ScreenState[] } {
    return { computer: this.computer, screens: Array.from(this.screens.values()) };
  }

  publishComputer(): void {
    const { computer, screens } = this.snapshot();
    this.emit({ type: 'computer.state', computer, screens });
  }
}

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

function seed(hub: MockHub): void {
  const userId = hub.user.id;
  const mk = (id: Id, name: string, rest: Partial<Bot>): Bot => ({
    id,
    userId,
    name,
    avatar: { shape: 'circle', color: '#0E7C72' },
    isPrimary: false,
    pinned: false,
    hidden: false,
    notifications: true,
    draftsFirst: true,
    enabledSkillIds: [],
    status: 'idle',
    createdAt: ago(60 * 24 * 20),
    updatedAt: ago(30),
    ...rest,
  });

  for (const bot of [
    mk('bot_scout', 'Scout', {
      label: 'Research & errands',
      job: 'Research, price checks and web errands',
      isPrimary: true,
      pinned: true,
      avatar: { shape: 'circle', color: '#0E7C72' },
      enabledSkillIds: ['skill_prices'],
      updatedAt: ago(2),
    }),
    mk('bot_ledger', 'Ledger', {
      label: 'Finance admin',
      job: 'Invoices, receipts and statements',
      section: 'Work',
      avatar: { shape: 'hex', color: '#6B4FBB' },
      updatedAt: ago(40),
    }),
    mk('bot_ember', 'Ember', {
      label: 'Inbox & scheduling',
      job: 'Triage the shared inbox and keep the calendar tidy',
      section: 'Work',
      avatar: { shape: 'diamond', color: '#B4492B' },
      updatedAt: ago(90),
    }),
    mk('bot_archive', 'Archive', {
      label: 'Old projects',
      hidden: true,
      avatar: { shape: 'star', color: '#4A5568' },
      updatedAt: ago(60 * 24 * 6),
    }),
  ]) {
    hub.bots.set(bot.id, bot);
    hub.conversationId(bot.id);
  }

  hub.groups.set('grp_ops', {
    id: 'grp_ops',
    userId,
    name: 'Ops crew',
    botIds: ['bot_scout', 'bot_ledger'],
    conversationId: 'conv_group_ops',
    createdAt: ago(60 * 24 * 5),
  });

  // -- computer -----------------------------------------------------------
  hub.computer = {
    id: 'comp_1',
    userId,
    backend: 'mock',
    state: 'running',
    startedAt: ago(125),
    lastActiveAt: ago(1),
    detail: 'Demo computer (simulated)',
    networkPolicy: { ...DEFAULT_NETWORK_POLICY },
    resource: { sandbox: 'mock-1' },
    capabilities: { pixel: true, semantic: true, shell: true, files: true, desktopApps: false, takeover: 'forward-input', state: 'suspendable' },
  };
  const screen = (id: Id, botId: Id, label: string, url: string, title: string): ScreenState => ({
    id,
    computerId: 'comp_1',
    botId,
    label,
    width: 800,
    height: 500,
    url,
    title,
    controller: 'idle',
  });
  for (const s of [
    screen('scr_scout', 'bot_scout', 'Scout’s screen', 'https://shop.example.com/aeron-chair', 'Aeron Chair | Example Shop'),
    screen('scr_ledger', 'bot_ledger', 'Ledger’s screen', 'https://bank.example.com/statements', 'Statements | Example Bank'),
    screen('scr_ember', 'bot_ember', 'Ember’s screen', 'https://mail.example.com/inbox', 'Inbox | Example Mail'),
  ]) {
    hub.screens.set(s.id, s);
  }

  // -- rules --------------------------------------------------------------
  for (const r of [
    ['rule_1', 'send an email or message on my behalf', 'ask', 'user', 600],
    ['rule_2', 'read, search or summarize public web pages', 'allow', 'user', 500],
    ['rule_3', 'delete or overwrite a file', 'ask', 'user', 400],
    ['rule_4', 'click buttons on shop.example.com product pages', 'allow', 'always_allow', 120],
  ] as const) {
    hub.rules.set(r[0], { id: r[0], userId, text: r[1], effect: r[2], source: r[3], createdAt: ago(r[4]) });
  }

  // -- vault (meta only; values live in hub.secrets) --------------------------
  hub.vault.set('vault_1', {
    id: 'vault_1',
    userId,
    type: 'login',
    nickname: 'Example Shop',
    hints: 'Use for work purchases.',
    login: { site: 'shop.example.com', username: 'alex@example.com', hasPassword: true, hasTotp: true, allowedDomains: ['example.com'] },
    createdAt: ago(60 * 24 * 8),
    updatedAt: ago(60 * 24 * 2),
  });
  hub.secrets.set('vault_1', { password: 'demo-not-a-real-password', totp: 'JBSWY3DPEHPK3PXP' });
  hub.vault.set('vault_2', {
    id: 'vault_2',
    userId,
    type: 'contact',
    nickname: 'Home address',
    hints: 'Ship personal orders here.',
    contact: { fullName: 'Alex Rivera', email: 'alex@example.com', phone: '+1 555 0100', address1: '12 Elm Street', city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' },
    createdAt: ago(60 * 24 * 7),
    updatedAt: ago(60 * 24 * 7),
  });
  hub.vault.set('vault_3', {
    id: 'vault_3',
    userId,
    type: 'secret',
    nickname: 'Package registry',
    secret: { name: 'REGISTRY_TOKEN', description: 'Read-only token for the internal package registry' },
    createdAt: ago(60 * 24 * 4),
    updatedAt: ago(60 * 24 * 4),
  });
  hub.secrets.set('vault_3', { value: 'demo-token-value' });

  // -- skills ---------------------------------------------------------------
  hub.skills.set('skill_prices', {
    id: 'skill_prices',
    userId,
    name: 'Compare prices',
    description: 'Use when asked to find the best price for a product across retailers.',
    instructions:
      '## When to use\nThe user asks for the best price or availability of a product.\n\n## Steps\n1. Search at least three retailers.\n2. Compare the final price including shipping.\n3. Return a short table with links.\n\n## Needs approval\nAnything that places an order.',
    source: 'user',
    draft: false,
    createdAt: ago(60 * 24 * 10),
    updatedAt: ago(60 * 24 * 3),
  });
  hub.skills.set('skill_digest', {
    id: 'skill_digest',
    userId,
    name: 'Weekly invoice digest',
    description: 'Use on Mondays to summarize new invoices and flag anything over $1,000.',
    instructions: '## Steps\n1. Open the billing inbox.\n2. List invoices from the last 7 days.\n3. Flag invoices over $1,000.',
    source: 'bot',
    draft: false,
    createdAt: ago(60 * 24 * 6),
    updatedAt: ago(60 * 24 * 6),
  });
  hub.skills.set('skill_expense', {
    id: 'skill_expense',
    userId,
    name: 'Submit an expense report',
    description: 'Use when the user wants to file an expense report from receipts.',
    instructions: '## Steps\n1. Open the expense portal.\n2. Click "New report".\n3. Attach each receipt and fill in the amount.\n4. Review before submitting.',
    source: 'taught',
    draft: true,
    createdAt: ago(55),
    updatedAt: ago(55),
  });
  hub.skills.set('skill_release_notes', {
    id: 'skill_release_notes',
    userId,
    name: 'release-notes',
    description: 'Write release notes from merged pull requests, grouped by area, in plain language.',
    instructions: '# Release notes\n\nList what changed and why it matters. Leave out internal refactors.',
    source: 'catalog',
    draft: true,
    origin: { repository: 'github/awesome-copilot', folder: 'skills/release-notes', commit: '3f9c1d7a5b2e4c6081a9d0e7f4b3a2c1d5e6f708', license: 'MIT', importedAt: ago(30) },
    createdAt: ago(30),
    updatedAt: ago(30),
  });

  // -- approvals, forms, takeovers, drafts, suggestions ------------------------
  hub.approvals.set('appr_1', {
    id: 'appr_1',
    userId,
    botId: 'bot_scout',
    conversationId: 'conv_scout',
    runId: 'run_scout_1',
    kind: 'action',
    action: {
      tool: 'computer',
      summary: 'Place the order for the Aeron Chair ($1,245.00) on shop.example.com',
      args: { button: 'Place order', total: '$1,245.00' },
      target: 'https://shop.example.com/checkout',
    },
    warnings: ['irreversible', 'shares_data'],
    offerAlways: true,
    status: 'pending',
    background: false,
    createdAt: ago(4),
  });
  hub.approvals.set('appr_2', {
    id: 'appr_2',
    userId,
    botId: 'bot_ledger',
    conversationId: 'conv_ledger',
    runId: 'run_ledger_1',
    kind: 'rule',
    action: {
      tool: 'email_send',
      summary: 'Email the weekly invoice digest to finance@example.com',
      args: { to: 'finance@example.com', subject: 'Weekly invoice digest' },
      target: 'finance@example.com',
    },
    warnings: ['send_message'],
    matchedRuleId: 'rule_1',
    offerAlways: false,
    status: 'pending',
    background: true,
    createdAt: ago(5),
    expiresAt: fromNow(25),
  });
  hub.approvals.set('appr_3', {
    id: 'appr_3',
    userId,
    botId: 'bot_scout',
    conversationId: 'conv_scout',
    runId: 'run_scout_0',
    kind: 'action',
    action: { tool: 'computer', summary: 'Open the checkout page on shop.example.com', target: 'https://shop.example.com/checkout' },
    warnings: [],
    offerAlways: true,
    status: 'allowed',
    decision: 'allow_once',
    background: false,
    createdAt: ago(60 * 20),
    decidedAt: ago(60 * 20 - 1),
  });
  hub.approvals.set('appr_4', {
    id: 'appr_4',
    userId,
    botId: 'bot_ledger',
    conversationId: 'conv_ledger',
    runId: 'run_ledger_0',
    kind: 'action',
    action: { tool: 'email_send', summary: 'Reply to the vendor about invoice 4471', target: 'vendor@example.org' },
    warnings: ['send_message'],
    offerAlways: true,
    status: 'expired',
    background: true,
    createdAt: ago(60 * 26),
    expiresAt: ago(60 * 26 - 30),
  });
  hub.approvals.set('appr_5', {
    id: 'appr_5',
    userId,
    botId: 'bot_ember',
    conversationId: 'conv_ember',
    runId: 'run_ember_1',
    kind: 'safety_check',
    action: {
      tool: 'computer',
      summary: 'Follow the link in an email that asks to “verify your account”',
      target: 'https://verify-account.example.net/login',
    },
    warnings: ['prompt_injection_suspected', 'security_settings'],
    offerAlways: false,
    status: 'pending',
    background: false,
    createdAt: ago(12),
  });

  hub.forms.set('form_1', {
    id: 'form_1',
    userId,
    botId: 'bot_scout',
    conversationId: 'conv_scout',
    runId: 'run_scout_1',
    screenId: 'scr_scout',
    site: 'shop.example.com',
    title: 'Sign in to Example Shop',
    description: 'Scout needs your sign-in to continue checkout.',
    fields: [
      { name: 'username', label: 'Email', type: 'email', required: true, placeholder: 'you@example.com' },
      { name: 'password', label: 'Password', type: 'password', required: true },
      { name: 'otp', label: 'One-time code', type: 'otp', placeholder: '6 digits' },
    ],
    offerSave: true,
    saveAs: 'login',
    status: 'pending',
    createdAt: ago(9),
    expiresAt: fromNow(21),
  });
  hub.forms.set('form_2', {
    id: 'form_2',
    userId,
    botId: 'bot_ledger',
    conversationId: 'conv_ledger',
    runId: 'run_ledger_0',
    site: 'bank.example.com',
    title: 'Bank statement access code',
    fields: [{ name: 'code', label: 'Access code', type: 'secret', required: true }],
    offerSave: false,
    status: 'submitted',
    createdAt: ago(60 * 22),
    expiresAt: ago(60 * 22 - 30),
  });

  hub.takeovers.set('take_1', {
    id: 'take_1',
    userId,
    botId: 'bot_scout',
    conversationId: 'conv_scout',
    screenId: 'scr_scout',
    runId: 'run_scout_1',
    kind: 'captcha',
    reason: 'The store is asking for a CAPTCHA. Solve it, then click “I’m done”.',
    status: 'requested',
    background: false,
    createdAt: ago(7),
  });
  hub.takeovers.set('take_2', {
    id: 'take_2',
    userId,
    botId: 'bot_ledger',
    conversationId: 'conv_ledger',
    screenId: 'scr_ledger',
    kind: 'sso',
    reason: 'Complete the single sign-on prompt for the bank.',
    status: 'done',
    background: false,
    createdAt: ago(60 * 22),
    acceptedAt: ago(60 * 22 - 1),
    doneAt: ago(60 * 22 - 3),
    note: 'Signed in.',
  });

  hub.drafts.set('draft_1', {
    id: 'draft_1',
    userId,
    botId: 'bot_scout',
    kind: 'email',
    to: ['sales@officechairs.example'],
    cc: [],
    subject: 'Bulk pricing for 6 Aeron chairs',
    body: 'Hi team,\n\nWe’re looking at six Aeron chairs (size B, graphite). Could you share bulk pricing and the lead time?\n\nThanks,\nAlex',
    attachments: [],
    status: 'pending',
    origin: 'chat',
    createdAt: ago(8),
  });
  hub.drafts.set('draft_2', {
    id: 'draft_2',
    userId,
    botId: 'bot_ledger',
    kind: 'email',
    to: ['finance@example.com'],
    cc: ['controller@example.com'],
    subject: 'Weekly invoice digest',
    body: '4 new invoices this week. One is over $1,000: Acme Hosting, $1,480 (due Dec 12).',
    attachments: [{ name: 'digest.csv', mime: 'text/csv', size: 812, url: '/files/file_csv_1' }],
    status: 'pending',
    origin: 'routine',
    createdAt: ago(6),
  });
  hub.drafts.set('draft_3', {
    id: 'draft_3',
    userId,
    botId: 'bot_ember',
    kind: 'email',
    to: ['jamie@example.org'],
    cc: [],
    subject: 'Re: Thursday sync',
    body: 'Thursday at 2 PM works. See you then.',
    attachments: [],
    status: 'sent',
    origin: 'incoming',
    createdAt: ago(60 * 5),
  });

  hub.suggestions.set('sug_1', {
    id: 'sug_1',
    userId,
    botId: 'bot_scout',
    kind: 'routine',
    title: 'Check the Aeron price every Monday',
    description: 'I noticed you asked about this chair twice. I can check the price each Monday morning and tell you if it drops.',
    payload: { name: 'Monday chair price check', everyMinutes: 10080 },
    status: 'pending',
    createdAt: ago(3),
  });

  // -- routines -------------------------------------------------------------
  const routine = (r: Partial<Routine> & Pick<Routine, 'id' | 'botId' | 'name' | 'instruction' | 'triggers'>): Routine => ({
    userId,
    skillIds: [],
    paused: false,
    createdAt: ago(60 * 24 * 12),
    updatedAt: ago(60 * 24 * 2),
    ...r,
  });
  hub.routines.set('rt_1', routine({
    id: 'rt_1',
    botId: 'bot_ledger',
    name: 'Weekly invoice digest',
    instruction: 'Summarize new invoices from the last 7 days and save the digest as a draft email to finance.',
    skillIds: ['skill_digest'],
    triggers: [{ type: 'schedule', cron: '0 9 * * 1', timezone: 'America/Chicago' }],
    lastRunAt: ago(60 * 24 * 4),
    nextRunAt: fromNow(60 * 24 * 3),
  }));
  hub.routines.set('rt_2', routine({
    id: 'rt_2',
    botId: 'bot_scout',
    name: 'Chair price watch',
    instruction: 'Open the product page and tell me if the price drops below $1,100.',
    triggers: [
      { type: 'watch', target: { kind: 'web', url: 'https://shop.example.com/aeron-chair', selector: '.price' }, intervalMinutes: 60, change: 'a price drop' },
      { type: 'webhook', filter: 'price-alert' },
    ],
    lastRunAt: ago(35),
    nextRunAt: fromNow(25),
  }));
  hub.routines.set('rt_3', routine({
    id: 'rt_3',
    botId: 'bot_ember',
    name: 'File receipts',
    instruction: 'When a receipt arrives, save it to the receipts folder and note the vendor and total.',
    triggers: [{ type: 'email', alias: 'receipts', senders: ['billing@example.com'], includeUnauthenticated: false }],
    paused: true,
    lastRunAt: ago(60 * 24 * 3),
  }));
  hub.webhookKeys.add('rt_2');
  const run = (r: Pick<RoutineRun, 'id' | 'routineId' | 'botId' | 'trigger' | 'status'> & Partial<RoutineRun>): RoutineRun => ({
    startedAt: ago(60),
    test: false,
    ...r,
  });
  hub.runs.set('rt_1', [
    run({ id: 'run_a1', routineId: 'rt_1', botId: 'bot_ledger', trigger: 'Schedule', status: 'needs_approval', startedAt: ago(5), summary: 'Waiting for approval to email the digest.' }),
    run({ id: 'run_a2', routineId: 'rt_1', botId: 'bot_ledger', trigger: 'Schedule', status: 'succeeded', startedAt: ago(60 * 24 * 4), finishedAt: ago(60 * 24 * 4 - 3), summary: 'Digest drafted: 4 invoices, 1 over $1,000.' }),
    run({ id: 'run_a3', routineId: 'rt_1', botId: 'bot_ledger', trigger: 'Test', status: 'failed', test: true, startedAt: ago(60 * 24 * 11), finishedAt: ago(60 * 24 * 11 - 2), error: 'Could not sign in to the billing portal.' }),
  ]);
  hub.runs.set('rt_2', [
    run({ id: 'run_b1', routineId: 'rt_2', botId: 'bot_scout', trigger: 'Watch', status: 'succeeded', startedAt: ago(35), finishedAt: ago(34), summary: 'Price unchanged at $1,245.' }),
    run({ id: 'run_b2', routineId: 'rt_2', botId: 'bot_scout', trigger: 'Watch', status: 'skipped', startedAt: ago(95), finishedAt: ago(95), summary: 'No change since the last check.' }),
  ]);
  hub.runs.set('rt_3', []);

  // -- connectors -----------------------------------------------------------
  hub.catalog = [
    ['github', 'GitHub', 'Read issues, pull requests and code.', 'oauth', 'Developer'],
    ['slack', 'Slack', 'Read channels and post messages with approval.', 'oauth', 'Communication'],
    ['linear', 'Linear', 'Search and update issues.', 'oauth', 'Developer'],
    ['notion', 'Notion', 'Search pages and databases.', 'oauth', 'Knowledge'],
    ['sentry', 'Sentry', 'Look up errors and releases.', 'headers', 'Developer'],
    ['learn-docs', 'Microsoft Learn', 'Search official Microsoft documentation.', 'none', 'Knowledge'],
    ['fetch', 'Web fetch', 'Fetch a page and return readable text.', 'none', 'Utilities'],
    ['calendar', 'Calendar', 'Check availability and create events.', 'oauth', 'Productivity'],
  ].map(([id, name, description, authType, category]) => ({
    id: id as string,
    name: name as string,
    description: description as string,
    kind: 'mcp-remote' as const,
    url: `https://mcp.example.com/${id}`,
    authType: authType as CatalogEntry['authType'],
    category: category as string,
  }));
  hub.connectors.set('conn_1', {
    id: 'conn_1',
    userId,
    name: 'GitHub',
    kind: 'catalog',
    catalogId: 'github',
    url: 'https://mcp.example.com/github',
    authType: 'oauth',
    status: 'connected',
    tools: [
      { name: 'search_issues', description: 'Search issues and pull requests' },
      { name: 'get_file', description: 'Read a file from a repository' },
      { name: 'list_prs', description: 'List open pull requests' },
    ],
    accounts: [{ id: 'acct_1', label: 'Work' }],
    createdAt: ago(60 * 24 * 9),
  });
  hub.connectors.set('conn_2', {
    id: 'conn_2',
    userId,
    name: 'Internal wiki',
    kind: 'mcp-remote',
    url: 'https://wiki.internal.example/mcp',
    headerNames: ['Authorization'],
    authType: 'headers',
    status: 'needs_auth',
    tools: [],
    accounts: [],
    createdAt: ago(60 * 24 * 2),
  });
  hub.connectors.set('conn_3', {
    id: 'conn_3',
    userId,
    name: 'Local files',
    kind: 'mcp-command',
    command: { command: 'npx', args: ['-y', 'example-files-server', '--root', 'C:/work'] },
    authType: 'none',
    status: 'error',
    error: 'The command exited with code 1.',
    tools: [],
    accounts: [],
    createdAt: ago(60 * 24),
  });

  // -- mail -------------------------------------------------------------------
  const inbound = (m: Partial<MailMessage> & Pick<MailMessage, 'id' | 'from' | 'subject' | 'text' | 'receivedAt'>): MailMessage => ({
    userId,
    direction: 'in',
    to: ['alex@mail.botdesk.local'],
    cc: [],
    authentication: { passed: true },
    attachments: [],
    ...m,
  });
  hub.mailMessages = [
    inbound({ id: 'mail_1', from: 'billing@acmehosting.example', alias: 'receipts', subject: 'Your December receipt', text: 'Thanks for your payment of $1,480.00.\nInvoice 8841 is attached.', receivedAt: ago(20), attachments: [{ name: 'invoice-8841.pdf', mime: 'application/pdf', size: 48211, url: '/files/file_pdf_1' }] }),
    inbound({ id: 'mail_2', from: 'jamie@example.org', subject: 'Thursday sync?', text: 'Can we move our sync to 2 PM on Thursday?', receivedAt: ago(95) }),
    inbound({ id: 'mail_3', from: 'security@bank-alerts.example.net', subject: 'Action required: verify your account', text: 'Click the link below within 24 hours to avoid suspension.', receivedAt: ago(130), authentication: { passed: false, details: 'SPF failed for bank-alerts.example.net' } }),
    inbound({ id: 'mail_4', from: 'noreply@calendar.example', subject: 'Invitation: Quarterly planning', text: 'You have been invited to Quarterly planning on Dec 15.', receivedAt: ago(60 * 7) }),
  ];

  // -- notifications ----------------------------------------------------------
  for (const [id, kind, title, body, botId, minutes, read] of [
    ['ntf_1', 'needs_approval', 'Scout needs approval', 'Place the order for the Aeron Chair ($1,245.00).', 'bot_scout', 4, false],
    ['ntf_2', 'needs_takeover', 'Scout needs you to take over', 'Solve the CAPTCHA, then click I’m done.', 'bot_scout', 7, false],
    ['ntf_3', 'secure_form', 'Scout needs your sign-in', 'Enter your details for shop.example.com. They are never shown to your Bot.', 'bot_scout', 9, false],
    ['ntf_4', 'done', 'Ledger finished the digest', 'Digest drafted: 4 invoices, 1 over $1,000.', 'bot_ledger', 60 * 24 * 4, true],
    ['ntf_5', 'suggestion', 'Scout has a suggestion', 'Check the Aeron price every Monday.', 'bot_scout', 3, false],
    ['ntf_6', 'error', 'Routine failed', '“Weekly invoice digest” could not sign in to the billing portal.', 'bot_ledger', 60 * 24 * 11, true],
  ] as const) {
    hub.notifications.set(id, { id, userId, botId, kind, title, body, read, createdAt: ago(minutes) });
  }

  // -- memory -----------------------------------------------------------------
  let m = 0;
  for (const [botId, kind, text, source, scope] of [
    ['bot_scout', 'preference', 'Prefers graphite finish and size B for office chairs.', 'bot', 'bot'],
    ['bot_scout', 'rule', 'Never place an order without asking first.', 'user', 'bot'],
    ['bot_scout', 'fact', 'Office address is 12 Elm Street, Austin TX.', 'bot', 'bot'],
    ['bot_scout', 'worklog', 'Compared Aeron prices at three retailers; lowest was $1,245 incl. shipping.', 'bot', 'bot'],
    ['bot_ledger', 'fact', 'Invoices over $1,000 need controller approval.', 'user', 'bot'],
    ['bot_ledger', 'worklog', 'Drafted the weekly invoice digest.', 'bot', 'bot'],
    ['bot_ember', 'preference', 'Keep replies short and friendly.', 'user', 'bot'],
    [undefined, 'fact', 'Time zone is US Central.', 'user', 'user'],
  ] as const) {
    m += 1;
    hub.memory.set(`mem_${m}`, { id: `mem_${m}`, userId, scope, botId, kind, text, source, createdAt: ago(60 * 24 * (10 - m)) });
  }

  // -- audit ------------------------------------------------------------------
  const events: [string, Record<string, unknown>, Id | undefined, number][] = [
    ['computer.started', { backend: 'mock' }, undefined, 125],
    ['approval.requested', { tool: 'computer', warnings: ['irreversible'] }, 'bot_scout', 4],
    ['secure_form.requested', { site: 'shop.example.com', fields: 3 }, 'bot_scout', 9],
    ['takeover.requested', { kind: 'captcha' }, 'bot_scout', 7],
    ['vault.fill', { site: 'shop.example.com', field: 'username' }, 'bot_scout', 11],
    ['tool.call', { tool: 'web_search', query: 'aeron chair price' }, 'bot_scout', 14],
    ['routine.run', { routine: 'Chair price watch', status: 'succeeded' }, 'bot_scout', 35],
    ['rule.created', { effect: 'allow', source: 'always_allow' }, undefined, 120],
    ['vault.created', { type: 'login', site: 'shop.example.com' }, undefined, 60 * 24 * 8],
    ['approval.decided', { decision: 'allow_once' }, 'bot_scout', 60 * 20],
  ];
  for (const [kind, detail, botId, minutes] of events) {
    hub.auditLog.push({ id: hub.next('aud'), userId, botId, ts: ago(minutes), kind, detail });
  }

  seedMessages(hub);
}

function seedMessages(hub: MockHub): void {
  const user = hub.user.id;
  const add = (conversationId: Id, who: 'user' | Id, parts: MessagePart[], minutes: number, extra: { origin?: Message['origin']; replyToId?: Id } = {}): Message =>
    hub.addMessage(
      {
        conversationId,
        authorKind: who === 'user' ? 'user' : 'bot',
        authorId: who === 'user' ? user : who,
        parts,
        createdAt: ago(minutes),
        ...extra,
      },
      false,
    );
  const text = (t: string): MessagePart => ({ type: 'text', text: t });

  // Scout: every part type.
  const first = add('conv_scout', 'user', [text('Can you find the best price for the Herman Miller Aeron chair? Don’t buy anything yet.')], 60 * 21);
  add('conv_scout', 'bot_scout', [
    text('On it. I’ll check **three retailers** and compare the final price, including shipping.'),
    { type: 'tool', toolName: 'web_search', summary: 'Searched “Herman Miller Aeron chair price”', status: 'ok', detail: '8 results from 5 sites' },
    { type: 'tool', toolName: 'web_fetch', summary: 'Read shop.example.com/aeron-chair', status: 'ok', detail: 'Price: $1,245.00, free shipping, 12-year warranty' },
    { type: 'tool', toolName: 'web_fetch', summary: 'Read officechairs.example/aeron', status: 'error', detail: 'The page took too long to load (timeout after 15s).' },
    { type: 'computer', screenId: 'scr_scout', runId: 'run_scout_0', summary: 'Compared prices and added the chair to the cart', status: 'done', frames: ['/files/thumb_scout_1', '/files/thumb_scout_2', '/files/thumb_scout_3'] },
  ], 60 * 21 - 6, { replyToId: first.id });
  add('conv_scout', 'bot_scout', [
    text('Here’s what I found:\n\n1. **Example Shop**: $1,245.00, free shipping\n2. **OfficeChairs**: $1,289.00, +$49 shipping\n3. **DeskDepot**: $1,310.00, free shipping\n\nThe cheapest total is Example Shop. I saved the table as a file. See the [product page](https://shop.example.com/aeron-chair) or run `compare --sort price` yourself.\n\n> Prices checked today at 9:40 AM.'),
    { type: 'attachment', name: 'chair-prices.csv', mime: 'text/csv', url: '/files/file_csv_1', size: 812 },
  ], 60 * 21 - 8);
  add('conv_scout', 'user', [
    text('Great. Here’s the photo of the model I want.'),
    { type: 'attachment', name: 'aeron-graphite.png', mime: 'image/png', url: '/files/thumb_scout_2', size: 48211 },
  ], 60 * 20);
  const approvalMessage = add('conv_scout', 'bot_scout', [
    text('Thanks. The checkout is ready, but placing an order needs your OK.'),
    { type: 'approval', approvalId: 'appr_1' },
  ], 4);
  approvalMessage.reactions.push({ emoji: '👀', by: user });
  add('conv_scout', 'bot_scout', [
    text('Checkout asked me to sign in. I’ll never see your password.'),
    { type: 'secure_form', formId: 'form_1' },
  ], 9);
  add('conv_scout', 'bot_scout', [
    text('There’s also a CAPTCHA I can’t solve.'),
    { type: 'takeover', takeoverId: 'take_1' },
    { type: 'computer', screenId: 'scr_scout', runId: 'run_scout_1', summary: 'Stopped at the CAPTCHA on the checkout page', status: 'blocked', frames: ['/files/thumb_scout_3'] },
  ], 7);
  add('conv_scout', 'bot_scout', [
    text('While waiting, I drafted a note to the supplier asking about bulk pricing.'),
    { type: 'draft', draftId: 'draft_1' },
  ], 8);
  add('conv_scout', 'bot_scout', [
    text('A quick voice summary, in case you’re on the go:'),
    { type: 'voice_memo', url: '/files/voice_1', transcript: 'Example Shop is cheapest at twelve forty-five with free shipping. I’m waiting on your approval to place the order.' },
  ], 5);
  add('conv_scout', 'bot_scout', [
    text('One more idea:'),
    { type: 'suggestion', suggestionId: 'sug_1' },
  ], 3);

  // Ledger
  add('conv_ledger', 'user', [text('Please send finance the weekly digest.')], 60 * 24 * 4 + 5);
  add('conv_ledger', 'bot_ledger', [text('Done. I drafted it and asked for your OK before sending.')], 60 * 24 * 4, { origin: 'routine' });
  add('conv_ledger', 'bot_ledger', [
    text('The weekly digest is ready to send.'),
    { type: 'approval', approvalId: 'appr_2' },
    { type: 'draft', draftId: 'draft_2' },
  ], 5, { origin: 'routine' });
  add('conv_ledger', 'bot_ledger', [{ type: 'secure_form', formId: 'form_2' }, { type: 'takeover', takeoverId: 'take_2' }], 60 * 22);

  // Ember
  add('conv_ember', 'bot_ember', [text('Morning! You have **3 new emails**. Jamie asked to move Thursday’s sync to 2 PM.')], 60 * 5 + 20, { origin: 'email' });
  add('conv_ember', 'user', [text('2 PM is fine, reply please.')], 60 * 5 + 10);
  add('conv_ember', 'bot_ember', [text('Sent. I also flagged a suspicious “verify your account” email.'), { type: 'draft', draftId: 'draft_3' }, { type: 'approval', approvalId: 'appr_5' }], 12);

  // Group
  add('conv_group_ops', 'user', [text('@Scout @Ledger can one of you reconcile the chair order with the budget?')], 60 * 3);
  add('conv_group_ops', 'bot_ledger', [text('I’ll take the budget side. Scout, send me the final price when you have it.')], 60 * 3 - 1);
  add('conv_group_ops', 'bot_scout', [text('Final price is $1,245.00 with free shipping. Sending the table now.'), { type: 'attachment', name: 'chair-prices.csv', mime: 'text/csv', url: '/files/file_csv_1', size: 812 }], 60 * 3 - 2);

  // Short system notice in Ember's chat
  hub.addMessage({ conversationId: 'conv_ember', authorKind: 'system', authorId: 'system', parts: [text('Ember’s mailbox is connected: alex@mail.botdesk.local')], createdAt: ago(60 * 24 * 9) }, false);
}
