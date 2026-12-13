import type {
  Approval,
  Draft,
  MailAddress,
  MailMessage,
  MemoryEntry,
  MessagePart,
  PhoneCallState,
  Routine,
  RoutineInput,
  Rule,
  ScreenKind,
  SecretFillResult,
  Skill,
  UserSettings,
  VaultItemMeta,
} from '@botdesk/shared';
import { BotdeskError, LIMITS, Secret, defaultPhoneSettings, estimateCallCostUsd, newId, normalizePhoneNumber } from '@botdesk/shared';
import type {
  AcquireScreenOptions,
  AgentPorts,
  ApprovalRequest,
  ApprovalResolution,
  ArtifactImage,
  BotPeer,
  ComputerDescriptor,
  ConnectorCallRequest,
  ConnectorCallResult,
  ConnectorToolSpec,
  GroupPeer,
  MailSearchQuery,
  OutgoingMail,
  PhoneCallBrief,
  PhoneCallPlan,
  RunContext,
  RunLogger,
  RunTrigger,
  ScreenLease,
  SecureFormFillRequest,
  SecureFormOutcome,
  SecureFormSpec,
  SecureFormTicket,
  TakeoverOutcome,
  TakeoverSpec,
  TakeoverTicket,
  VaultContactFillRequest,
  VaultLoginFillRequest,
  WebPage,
  WebSearchResult,
} from '../src/index';
import type { BotProfile } from '../src/index';
import { FakeComputer, registrable } from './fake-computer';
import type { FakeComputerOptions } from './fake-computer';
import { demoOptions } from './world';

/** Obviously fake secrets. Tests assert none of these ever reaches a model request, event, message, log or artifact. */
export const SECRETS = {
  password: 'hunter2-FAKE-PASSWORD-9f31',
  totpSeed: 'JBSWY3DPEHPK3PXP-FAKE-SEED',
  totpCode: '482913',
  secureFormPassword: 'Sf-FAKE-secure-pass-77',
  secureFormCode: '135790',
} as const;

export const USER_ID = 'user_1';
export const BOT_ID = 'bot_1';
export const LOGIN_USERNAME = 'alex.fake@example.com';

export const botProfile = (over: Partial<BotProfile> = {}): BotProfile => ({
  id: BOT_ID,
  name: 'Ada',
  label: 'Assistant',
  job: 'Handle the household accounts.',
  draftsFirst: false,
  enabledSkillIds: [],
  ...over,
});

const now = '2026-01-01T00:00:00.000Z';

// --- computer ---------------------------------------------------------------
export class FakeComputerPort {
  readonly leases: { screenId: string; kind: ScreenKind; released: boolean }[] = [];
  /** Every `acquireScreen` call, in order. */
  readonly acquired: { kind: ScreenKind; url?: string }[] = [];
  acquireCalls = 0;
  descriptor: ComputerDescriptor | null;
  readonly #held = new Set<ScreenKind>();

  constructor(
    readonly computer: FakeComputer,
    options: { executesLocally?: boolean; descriptor?: ComputerDescriptor | null } = {},
  ) {
    this.descriptor =
      options.descriptor !== undefined
        ? options.descriptor
        : {
            backend: computer.backend,
            capabilities: computer.capabilities,
            executesLocally: options.executesLocally ?? false,
          };
  }

  /** Whether the browser screen is leased (tests set it to simulate a busy screen). */
  get held(): boolean {
    return this.#held.has('browser');
  }

  set held(value: boolean) {
    if (value) this.#held.add('browser');
    else this.#held.delete('browser');
  }

  get anyHeld(): boolean {
    return this.#held.size > 0;
  }

  describe(): Promise<ComputerDescriptor | null> {
    return Promise.resolve(this.descriptor);
  }

  acquireScreen(_ctx: RunContext, options?: AcquireScreenOptions): Promise<ScreenLease> {
    this.acquireCalls += 1;
    const kind: ScreenKind = options?.kind ?? 'browser';
    this.acquired.push({ kind, ...(options?.url ? { url: options.url } : {}) });
    if (this.#held.has(kind))
      return Promise.reject(new BotdeskError('conflict', 'screen busy', 409));
    this.#held.add(kind);
    const screenId = kind === 'desktop' ? 'screen_desktop' : this.computer.screenId;
    const record = { screenId, kind, released: false };
    this.leases.push(record);
    return Promise.resolve({
      screenId,
      computer: this.computer,
      release: () => {
        this.#held.delete(kind);
        record.released = true;
      },
    });
  }
}

// --- vault, secure forms, take-over --------------------------------------------
export class FakeVault {
  readonly items: VaultItemMeta[] = [
    {
      id: 'vault_login1',
      userId: USER_ID,
      type: 'login',
      nickname: 'Example',
      hints: 'Use for the main account.',
      login: {
        site: 'https://app.example.com',
        username: LOGIN_USERNAME,
        hasPassword: true,
        hasTotp: true,
        allowedDomains: ['example.com'],
      },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'vault_contact1',
      userId: USER_ID,
      type: 'contact',
      nickname: 'Home',
      contact: { fullName: 'Alex Fake', email: 'alex@fake.test', city: 'Springfield' },
      createdAt: now,
      updatedAt: now,
    },
  ];
  readonly fillCalls: { field: string; site?: string; itemId?: string; screenId: string }[] = [];

  list(): Promise<VaultItemMeta[]> {
    return Promise.resolve(structuredClone(this.items));
  }

  /** What the real hub does: pick the item, build a `Secret`, hand it to `Computer.fillSecret`. */
  async fillLogin(
    _ctx: RunContext,
    lease: ScreenLease,
    req: VaultLoginFillRequest,
  ): Promise<SecretFillResult> {
    this.fillCalls.push({
      field: req.field,
      screenId: lease.screenId,
      ...(req.site ? { site: req.site } : {}),
      ...(req.itemId ? { itemId: req.itemId } : {}),
    });
    const page = await lease.computer.pageInfo(lease.screenId);
    const host = new URL(page.url).hostname;
    const logins = this.items.filter((i) => i.login);
    const item = req.itemId
      ? logins.find((i) => i.id === req.itemId)
      : req.site
        ? logins.find(
            (i) =>
              i.login &&
              new URL(i.login.site).hostname ===
                new URL(req.site?.includes('://') ? req.site : `https://${req.site}`).hostname,
          )
        : logins.find((i) => i.login?.allowedDomains.some((d) => registrable(host) === d));
    if (!item?.login) throw new BotdeskError('not_found', 'No saved login matches this site.', 404);
    const value =
      req.field === 'username'
        ? LOGIN_USERNAME
        : req.field === 'password'
          ? SECRETS.password
          : SECRETS.totpCode;
    return lease.computer.fillSecret(lease.screenId, {
      value: new Secret(value),
      kind: req.field,
      allowedDomains: item.login.allowedDomains,
      ...(req.ref ? { ref: req.ref } : {}),
      ...(req.submit ? { submit: true } : {}),
    });
  }

  async fillContact(
    _ctx: RunContext,
    lease: ScreenLease,
    req: VaultContactFillRequest,
  ): Promise<SecretFillResult> {
    const item = this.items.find((i) => i.contact && (!req.itemId || i.id === req.itemId));
    const value = item?.contact?.[req.field];
    if (!value) throw new BotdeskError('not_found', 'No such contact detail.', 404);
    const page = await lease.computer.pageInfo(lease.screenId);
    return lease.computer.fillSecret(lease.screenId, {
      value: new Secret(value),
      kind: 'text',
      allowedDomains: [registrable(new URL(page.url).hostname)],
      ...(req.ref ? { ref: req.ref } : {}),
    });
  }
}

export class FakeSecureForm {
  readonly requests: SecureFormSpec[] = [];
  readonly #forms = new Map<
    string,
    { spec: SecureFormSpec; values?: Record<string, string>; resolve(o: SecureFormOutcome): void }
  >();
  /** When set, every form is submitted immediately with these values. */
  autoSubmit: Record<string, string> | undefined;

  request(_ctx: RunContext, spec: SecureFormSpec): Promise<SecureFormTicket> {
    this.requests.push(structuredClone(spec));
    const formId = newId('form');
    let resolve!: (o: SecureFormOutcome) => void;
    const outcome = new Promise<SecureFormOutcome>((r) => {
      resolve = r;
    });
    this.#forms.set(formId, { spec, resolve });
    if (this.autoSubmit) this.submit(formId, this.autoSubmit);
    return Promise.resolve({ formId, outcome });
  }

  submit(formId: string, values: Record<string, string>): void {
    const form = this.#forms.get(formId);
    if (!form) throw new Error(`no form ${formId}`);
    form.values = values;
    form.resolve({ status: 'submitted', fields: Object.keys(values) });
  }

  cancel(formId: string): void {
    this.#forms.get(formId)?.resolve({ status: 'cancelled' });
  }

  get lastFormId(): string {
    return [...this.#forms.keys()].at(-1) ?? '';
  }

  async fill(
    _ctx: RunContext,
    lease: ScreenLease,
    req: SecureFormFillRequest,
  ): Promise<SecretFillResult> {
    const form = this.#forms.get(req.formId);
    const value = form?.values?.[req.field];
    if (!form || value === undefined)
      throw new BotdeskError('not_found', 'no such form or field', 404);
    const field = form.spec.fields.find((f) => f.name === req.field);
    return lease.computer.fillSecret(lease.screenId, {
      value: new Secret(value),
      kind: field?.type === 'password' ? 'password' : field?.type === 'otp' ? 'totp' : 'text',
      allowedDomains: [registrable(form.spec.site)],
      ...(req.ref ? { ref: req.ref } : {}),
      ...(req.submit ? { submit: true } : {}),
    });
  }
}

export class FakeTakeover {
  readonly requests: (TakeoverSpec & { id: string })[] = [];
  readonly #pending = new Map<string, (o: TakeoverOutcome) => void>();
  /** Resolve immediately as done with this note (and run `during` to simulate what the human did). */
  auto: { note?: string; during?: () => void } | undefined;

  constructor(private readonly computer: FakeComputer) {}

  request(_ctx: RunContext, spec: TakeoverSpec): Promise<TakeoverTicket> {
    const takeoverId = newId('take');
    this.requests.push({ ...spec, id: takeoverId });
    this.computer.setController(spec.screenId, 'human');
    let resolve!: (o: TakeoverOutcome) => void;
    const outcome = new Promise<TakeoverOutcome>((r) => {
      resolve = (o) => {
        this.computer.setController(spec.screenId, 'agent');
        r(o);
      };
    });
    this.#pending.set(takeoverId, resolve);
    if (this.auto) {
      const auto = this.auto;
      setTimeout(() => {
        auto.during?.();
        this.finish(takeoverId, { status: 'done', ...(auto.note ? { note: auto.note } : {}) });
      }, 0);
    }
    return Promise.resolve({ takeoverId, outcome });
  }

  finish(takeoverId: string, outcome: TakeoverOutcome): void {
    this.#pending.get(takeoverId)?.(outcome);
  }

  get lastId(): string {
    return this.requests.at(-1)?.id ?? '';
  }
}

// --- approvals, rules, settings ----------------------------------------------
type Decider =
  | ApprovalResolution
  | 'manual'
  | ((req: ApprovalRequest) => ApprovalResolution | Promise<ApprovalResolution>);

export class FakeApproval {
  readonly requests: { id: string; request: ApprovalRequest }[] = [];
  /** How requests are decided. `manual` leaves them pending until `resolve`. Default: deny. */
  decide: Decider = 'deny';
  readonly #pending = new Map<string, (d: ApprovalResolution) => void>();

  request(
    _ctx: RunContext,
    request: ApprovalRequest,
  ): Promise<{ approvalId: string; outcome: Promise<{ decision: ApprovalResolution }> }> {
    const approvalId = newId('appr');
    this.requests.push({ id: approvalId, request: structuredClone(request) });
    const outcome = new Promise<{ decision: ApprovalResolution }>((resolve) => {
      this.#pending.set(approvalId, (decision) => resolve({ decision }));
    });
    const decider = this.decide;
    // Decide on a later macrotask, like a human answering after the card appeared.
    if (decider !== 'manual') {
      setTimeout(() => {
        void Promise.resolve(typeof decider === 'function' ? decider(request) : decider).then((d) =>
          this.resolve(approvalId, d),
        );
      }, 0);
    }
    return Promise.resolve({ approvalId, outcome });
  }

  resolve(id: string, decision: ApprovalResolution): void {
    this.#pending.get(id)?.(decision);
  }

  get last(): ApprovalRequest | undefined {
    return this.requests.at(-1)?.request;
  }
}

export const defaultSettings = (over: Partial<UserSettings> = {}): UserSettings => ({
  timezone: 'America/Chicago',
  autoReview: true,
  localExecution: 'ask',
  notifications: true,
  defaultBackend: 'mock',
  networkPolicy: { mode: 'allow-all', hosts: [], blockPrivateRanges: true },
  facts: { name: 'Alex' },
  phone: defaultPhoneSettings(),
  ...over,
});

export const rule = (id: string, effect: Rule['effect'], text: string, createdAt = now): Rule => ({
  id,
  userId: USER_ID,
  text,
  effect,
  source: 'user',
  createdAt,
});

// --- memory, skills, routines ------------------------------------------------
export class FakeMemory {
  entries: MemoryEntry[] = [];
  list(): Promise<MemoryEntry[]> {
    return Promise.resolve(structuredClone(this.entries));
  }
  add(
    _ctx: RunContext,
    entry: { scope: 'bot' | 'user'; kind: MemoryEntry['kind']; text: string },
  ): Promise<MemoryEntry> {
    const e: MemoryEntry = {
      id: newId('mem'),
      userId: USER_ID,
      scope: entry.scope,
      ...(entry.scope === 'bot' ? { botId: BOT_ID } : {}),
      kind: entry.kind,
      text: entry.text,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.entries.length)).toISOString(),
      source: 'bot',
    };
    this.entries.push(e);
    return Promise.resolve(e);
  }
  remove(_ctx: RunContext, id: string): Promise<boolean> {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    return Promise.resolve(this.entries.length < before);
  }
}

export class FakeSkills {
  skills: Skill[] = [];
  list(): Promise<Skill[]> {
    return Promise.resolve(structuredClone(this.skills));
  }
  save(
    _ctx: RunContext,
    input: { name: string; description: string; instructions: string; draft: boolean },
  ): Promise<Skill> {
    const skill: Skill = {
      id: newId('skill'),
      userId: USER_ID,
      source: 'bot',
      createdAt: now,
      updatedAt: now,
      ...input,
    };
    this.skills.push(skill);
    return Promise.resolve(skill);
  }
}

export class FakeRoutines {
  routines: Routine[] = [];
  list(): Promise<Routine[]> {
    return Promise.resolve(structuredClone(this.routines));
  }
  create(_ctx: RunContext, input: RoutineInput): Promise<Routine> {
    const r: Routine = {
      id: newId('rtn'),
      userId: USER_ID,
      botId: input.botId,
      name: input.name,
      instruction: input.instruction,
      skillIds: input.skillIds ?? [],
      triggers: input.triggers,
      paused: false,
      createdAt: now,
      updatedAt: now,
    };
    this.routines.push(r);
    return Promise.resolve(r);
  }
  update(
    _ctx: RunContext,
    id: string,
    patch: Partial<RoutineInput> & { paused?: boolean },
  ): Promise<Routine> {
    const r = this.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new BotdeskError('not_found', 'no such routine', 404));
    Object.assign(r, patch);
    return Promise.resolve(r);
  }
}

// --- mail -------------------------------------------------------------------
export class FakeMail {
  address: MailAddress | null = {
    userId: USER_ID,
    address: 'ada@mail.botdesk.local',
    claimedAt: now,
  };
  inbox: MailMessage[] = [];
  drafts: (Draft & { to: string[] })[] = [];
  sent: OutgoingMail[] = [];
  getAddress(): Promise<MailAddress | null> {
    return Promise.resolve(this.address);
  }
  claimAddress(_ctx: RunContext, name: string): Promise<MailAddress> {
    this.address = { userId: USER_ID, address: `${name}@mail.botdesk.local`, claimedAt: now };
    return Promise.resolve(this.address);
  }
  search(_ctx: RunContext, _q: MailSearchQuery): Promise<MailMessage[]> {
    return Promise.resolve(structuredClone(this.inbox));
  }
  read(_ctx: RunContext, id: string): Promise<MailMessage | null> {
    return Promise.resolve(structuredClone(this.inbox.find((m) => m.id === id) ?? null));
  }
  createDraft(_ctx: RunContext, mail: OutgoingMail & { origin: Draft['origin'] }): Promise<Draft> {
    const d: Draft = {
      id: newId('draft'),
      userId: USER_ID,
      botId: BOT_ID,
      kind: 'email',
      to: mail.to,
      cc: mail.cc ?? [],
      subject: mail.subject,
      body: mail.body,
      attachments: [],
      status: 'pending',
      origin: mail.origin,
      createdAt: now,
    };
    this.drafts.push(d);
    return Promise.resolve(d);
  }
  send(_ctx: RunContext, mail: OutgoingMail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return Promise.resolve({ messageId: newId('msg') });
  }
}

export const inboundMail = (over: Partial<MailMessage> = {}): MailMessage => ({
  id: 'mail_1',
  userId: USER_ID,
  direction: 'in',
  from: 'billing@example.com',
  to: ['ada@mail.botdesk.local'],
  cc: [],
  subject: 'Your verification code',
  text: 'Your code is 777111.',
  authentication: { passed: true },
  attachments: [],
  receivedAt: now,
  ...over,
});

// --- phone calls ----------------------------------------------------------------------
export class FakePhone {
  readonly planned: PhoneCallBrief[] = [];
  readonly placed: { plan: PhoneCallPlan; approvalId: string | undefined }[] = [];
  /** Whether the owner already allowed calls to the number from background work. */
  standingAllowed = false;
  /** The next `plan` or `place` fails like the hub refusing it. */
  refuse: { plan?: BotdeskError; place?: BotdeskError } = {};

  plan(_ctx: RunContext, brief: PhoneCallBrief): Promise<PhoneCallPlan> {
    this.planned.push(structuredClone(brief));
    if (this.refuse.plan) return Promise.reject(this.refuse.plan);
    const number = normalizePhoneNumber(brief.number);
    if (!number) return Promise.reject(new BotdeskError('policy_denied', 'That is not a valid phone number.', 422));
    const maxMinutes = Math.min(brief.maxMinutes ?? LIMITS.phone.defaultMaxMinutes, LIMITS.phone.defaultMaxMinutes);
    return Promise.resolve({
      number,
      purpose: brief.purpose,
      ...(brief.askFor ? { askFor: brief.askFor } : {}),
      facts: brief.facts,
      authorized: brief.authorized,
      maxMinutes,
      estimatedMaxCostUsd: estimateCallCostUsd(maxMinutes * 60, LIMITS.phone.rates),
      disclosure: 'Hello, this is an AI assistant calling on behalf of Alex. This call is being transcribed.',
      standingAllowed: this.standingAllowed,
      fingerprint: `fingerprint_${this.planned.length}`,
    });
  }

  place(_ctx: RunContext, plan: PhoneCallPlan, evidence: { approvalId?: string }): Promise<{ callId: string; state: PhoneCallState }> {
    this.placed.push({ plan: structuredClone(plan), approvalId: evidence.approvalId });
    if (this.refuse.place) return Promise.reject(this.refuse.place);
    return Promise.resolve({ callId: `call_${this.placed.length}`, state: 'dialing' });
  }
}

// --- connectors, messaging, artifacts, web ----------------------------------------
export class FakeConnectors {
  tools: ConnectorToolSpec[] = [];
  calls: ConnectorCallRequest[] = [];
  result: ConnectorCallResult = { text: 'ok', isError: false };
  listTools(): Promise<ConnectorToolSpec[]> {
    return Promise.resolve(structuredClone(this.tools));
  }
  call(_ctx: RunContext, req: ConnectorCallRequest): Promise<ConnectorCallResult> {
    this.calls.push(structuredClone(req));
    return Promise.resolve(this.result);
  }
}

export class FakeMessaging {
  readonly messages = new Map<string, MessagePart[]>();
  readonly postCalls: MessagePart[][] = [];
  readonly updateCalls: { id: string; parts: MessagePart[] }[] = [];
  readonly botMessages: { bot: string; text: string }[] = [];
  readonly groupPosts: { group: string; text: string }[] = [];
  readonly notifications: { title: string; body: string }[] = [];
  peers: { bots: BotPeer[]; groups: GroupPeer[] } = {
    bots: [{ id: 'bot_2', name: 'Grace', job: 'Research' }],
    groups: [],
  };

  post(_ctx: RunContext, parts: MessagePart[]): Promise<{ messageId: string }> {
    const id = newId('msg');
    this.messages.set(id, structuredClone(parts));
    this.postCalls.push(structuredClone(parts));
    return Promise.resolve({ messageId: id });
  }
  update(_ctx: RunContext, messageId: string, parts: MessagePart[]): Promise<void> {
    this.messages.set(messageId, structuredClone(parts));
    this.updateCalls.push({ id: messageId, parts: structuredClone(parts) });
    return Promise.resolve();
  }
  sendToBot(
    _ctx: RunContext,
    req: { bot: string; text: string },
  ): Promise<{ messageId: string; botId: string; botName: string }> {
    this.botMessages.push(req);
    return Promise.resolve({ messageId: newId('msg'), botId: 'bot_2', botName: req.bot });
  }
  postToGroup(
    _ctx: RunContext,
    req: { group: string; text: string },
  ): Promise<{ messageId: string; groupId: string }> {
    this.groupPosts.push(req);
    return Promise.resolve({ messageId: newId('msg'), groupId: 'group_1' });
  }
  notify(_ctx: RunContext, n: { title: string; body: string }): Promise<void> {
    this.notifications.push(n);
    return Promise.resolve();
  }
  listPeers(): Promise<{ bots: BotPeer[]; groups: GroupPeer[] }> {
    return Promise.resolve(this.peers);
  }
  /** The single run message as the user would see it. */
  get message(): MessagePart[] {
    return [...this.messages.values()].at(-1) ?? [];
  }
}

export class FakeArtifacts {
  readonly images: (ArtifactImage & { url: string })[] = [];
  saveImage(_ctx: RunContext, image: ArtifactImage): Promise<{ url: string }> {
    const url = `https://files.test/thumb-${this.images.length + 1}.${image.mime === 'image/png' ? 'png' : 'jpg'}`;
    this.images.push({ ...image, data: Uint8Array.from(image.data), url });
    return Promise.resolve({ url });
  }
}

export class FakeWeb {
  pages = new Map<string, WebPage>();
  results: WebSearchResult[] = [];
  fetched: string[] = [];
  searched: string[] = [];
  fetchReadable(_ctx: RunContext, url: string): Promise<WebPage> {
    this.fetched.push(url);
    const page = this.pages.get(url);
    if (!page) return Promise.reject(new BotdeskError('not_found', `no fixture for ${url}`, 404));
    return Promise.resolve(structuredClone(page));
  }
  search(_ctx: RunContext, query: string): Promise<WebSearchResult[]> {
    this.searched.push(query);
    return Promise.resolve(structuredClone(this.results));
  }
}

// --- the whole world -----------------------------------------------------------
export interface World {
  computer: FakeComputer;
  computerPort: FakeComputerPort;
  vault: FakeVault;
  secureForm: FakeSecureForm;
  takeover: FakeTakeover;
  approval: FakeApproval;
  rules: Rule[];
  settings: UserSettings;
  memory: FakeMemory;
  skills: FakeSkills;
  routines: FakeRoutines;
  mail: FakeMail;
  connectors: FakeConnectors;
  messaging: FakeMessaging;
  artifacts: FakeArtifacts;
  web: FakeWeb;
  phone: FakePhone;
  ports: AgentPorts;
}

export interface WorldOptions {
  computer?: Partial<FakeComputerOptions>;
  executesLocally?: boolean;
  settings?: Partial<UserSettings>;
  /** Leave out optional ports to test that their tools disappear. */
  without?: ('web' | 'mail' | 'connectors' | 'routines')[];
  /** Give the Bot the phone port (and turn phone calls on for the user, unless `settings` says otherwise). */
  phone?: boolean;
}

export function createWorld(options: WorldOptions = {}): World {
  const computer = new FakeComputer(demoOptions(options.computer));
  const computerPort = new FakeComputerPort(computer, { executesLocally: options.executesLocally });
  const vault = new FakeVault();
  const secureForm = new FakeSecureForm();
  const takeover = new FakeTakeover(computer);
  const approval = new FakeApproval();
  const rules: Rule[] = [];
  const settings = defaultSettings({
    ...(options.phone ? { phone: { ...defaultPhoneSettings(), enabled: true } } : {}),
    ...options.settings,
  });
  const memory = new FakeMemory();
  const skills = new FakeSkills();
  const routines = new FakeRoutines();
  const mail = new FakeMail();
  const connectors = new FakeConnectors();
  const messaging = new FakeMessaging();
  const artifacts = new FakeArtifacts();
  const web = new FakeWeb();
  const phone = new FakePhone();
  const without = new Set(options.without ?? []);
  const ports: AgentPorts = {
    computer: computerPort,
    vault,
    secureForm,
    takeover,
    approval,
    rules: { list: () => Promise.resolve(structuredClone(rules)) },
    settings: { get: () => Promise.resolve(structuredClone(settings)) },
    memory,
    skills,
    messaging,
    artifacts,
    ...(without.has('web') ? {} : { web }),
    ...(without.has('mail') ? {} : { mail }),
    ...(without.has('connectors') ? {} : { connectors }),
    ...(without.has('routines') ? {} : { routines }),
    ...(options.phone ? { phone } : {}),
  };
  return {
    computer,
    computerPort,
    vault,
    secureForm,
    takeover,
    approval,
    rules,
    settings,
    memory,
    skills,
    routines,
    mail,
    connectors,
    messaging,
    artifacts,
    web,
    phone,
    ports,
  };
}

// --- run context ---------------------------------------------------------------
export interface TestContext {
  ctx: RunContext;
  abort: AbortController;
  /** Every log line (JSON) the runtime wrote. */
  logs: string[];
}

export function makeCtx(
  over: { trigger?: RunTrigger; background?: boolean; runId?: string } = {},
): TestContext {
  const abort = new AbortController();
  const logs: string[] = [];
  const write = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    logs.push(JSON.stringify({ level, message, fields }));
  };
  const logger: RunLogger = {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  };
  const trigger = over.trigger ?? 'user';
  return {
    abort,
    logs,
    ctx: {
      runId: over.runId ?? 'run_1',
      userId: USER_ID,
      botId: BOT_ID,
      conversationId: 'conv_1',
      trigger,
      background: over.background ?? trigger !== 'user',
      signal: abort.signal,
      logger,
    },
  };
}

export type { Approval };
