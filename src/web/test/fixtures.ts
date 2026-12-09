import type {
  Approval,
  AppNotification,
  BackendsResponse,
  Bot,
  Draft,
  Group,
  Message,
  MessagePart,
  Routine,
  ScreenState,
  SecureFormRequest,
  Takeover,
  User,
  UserSettings,
  VaultItemMeta,
} from '@botdesk/shared';
import { DEFAULT_NETWORK_POLICY } from '@botdesk/shared';

const NOW = '2026-12-05T18:00:00.000Z';

export const user: User = { id: 'user_1', externalId: 'dev-user', name: 'Alex Rivera', email: 'alex@example.com', createdAt: NOW };

export const settings: UserSettings = {
  timezone: 'America/Chicago',
  autoReview: true,
  localExecution: 'ask',
  notifications: true,
  defaultBackend: 'mock',
  networkPolicy: { ...DEFAULT_NETWORK_POLICY },
  facts: { name: 'Alex Rivera' },
};

/** A hub that runs a local browser, the demo computer and Cloud browser, and needs settings for the rest. */
export const backends: BackendsResponse = {
  default: 'local-chromium',
  backends: [
    { kind: 'local-chromium', available: true },
    { kind: 'local-linux-desktop', available: false, reason: 'It needs a Windows host with WSL2.' },
    { kind: 'aca-sandbox', available: false, missing: ['SANDBOX_IMAGE', 'SANDBOX_GROUP'] },
    { kind: 'aca-session', available: false, missing: ['SESSION_POOL_ENDPOINT'] },
    { kind: 'foundry-browser', available: true },
    { kind: 'w365-agents', available: false, missing: ['W365_POOL_ID', 'W365_SESSION_API', 'W365_TOKEN_SCOPE'] },
    { kind: 'mock', available: true },
  ],
};

export const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id,
  userId: user.id,
  name,
  avatar: { shape: 'circle', color: '#0E7C72' },
  isPrimary: false,
  pinned: false,
  hidden: false,
  notifications: true,
  draftsFirst: true,
  enabledSkillIds: [],
  status: 'idle',
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

export const scout = bot('bot_scout', 'Scout', { isPrimary: true, label: 'Research' });
export const ledger = bot('bot_ledger', 'Ledger Pro', { label: 'Finance' });

export const group = (extra: Partial<Group> = {}): Group => ({
  id: 'grp_1',
  userId: user.id,
  name: 'Ops crew',
  botIds: [scout.id, ledger.id],
  conversationId: 'conv_group_1',
  createdAt: NOW,
  ...extra,
});

export const text = (value: string): MessagePart => ({ type: 'text', text: value });

export const message = (id: string, parts: MessagePart[], extra: Partial<Message> = {}): Message => ({
  id,
  conversationId: 'conv_scout',
  authorKind: 'bot',
  authorId: scout.id,
  parts,
  origin: 'bot',
  reactions: [],
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

export const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: 'appr_1',
  userId: user.id,
  botId: scout.id,
  conversationId: 'conv_scout',
  runId: 'run_1',
  kind: 'action',
  action: { tool: 'computer', summary: 'Place the order for the chair', target: 'https://shop.example.com/checkout' },
  warnings: ['irreversible', 'shares_data'],
  offerAlways: true,
  status: 'pending',
  background: false,
  createdAt: NOW,
  ...extra,
});

export const form = (extra: Partial<SecureFormRequest> = {}): SecureFormRequest => ({
  id: 'form_1',
  userId: user.id,
  botId: scout.id,
  conversationId: 'conv_scout',
  runId: 'run_1',
  site: 'shop.example.com',
  title: 'Sign in to Example Shop',
  fields: [
    { name: 'username', label: 'Email', type: 'email', required: true },
    { name: 'password', label: 'Password', type: 'password', required: true },
    { name: 'otp', label: 'One-time code', type: 'otp' },
  ],
  offerSave: true,
  saveAs: 'login',
  status: 'pending',
  createdAt: NOW,
  expiresAt: '2099-01-01T00:00:00.000Z',
  ...extra,
});

export const takeover = (extra: Partial<Takeover> = {}): Takeover => ({
  id: 'take_1',
  userId: user.id,
  botId: scout.id,
  conversationId: 'conv_scout',
  screenId: 'scr_scout',
  kind: 'captcha',
  reason: 'Solve the CAPTCHA, then click I’m done.',
  status: 'requested',
  background: false,
  createdAt: NOW,
  ...extra,
});

export const draft = (extra: Partial<Draft> = {}): Draft => ({
  id: 'draft_1',
  userId: user.id,
  botId: scout.id,
  kind: 'email',
  to: ['sales@example.com'],
  cc: [],
  subject: 'Bulk pricing',
  body: 'Hello there',
  attachments: [],
  status: 'pending',
  origin: 'chat',
  createdAt: NOW,
  ...extra,
});

export const screen = (extra: Partial<ScreenState> = {}): ScreenState => ({
  id: 'scr_scout',
  computerId: 'comp_1',
  botId: scout.id,
  label: 'Scout’s screen',
  width: 800,
  height: 500,
  url: 'https://shop.example.com',
  title: 'Shop',
  controller: 'idle',
  ...extra,
});

export const vaultLogin = (extra: Partial<VaultItemMeta> = {}): VaultItemMeta => ({
  id: 'vault_1',
  userId: user.id,
  type: 'login',
  nickname: 'Example Shop',
  login: { site: 'shop.example.com', username: 'alex@example.com', hasPassword: true, hasTotp: true, allowedDomains: ['example.com'] },
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

export const routine = (extra: Partial<Routine> = {}): Routine => ({
  id: 'rt_1',
  userId: user.id,
  botId: scout.id,
  name: 'Price watch',
  instruction: 'Check the price',
  skillIds: [],
  triggers: [{ type: 'schedule', everyMinutes: 60, timezone: 'America/Chicago' }],
  paused: false,
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

export const notification = (extra: Partial<AppNotification> = {}): AppNotification => ({
  id: 'ntf_1',
  userId: user.id,
  kind: 'done',
  title: 'Done',
  body: 'All set',
  read: false,
  createdAt: NOW,
  ...extra,
});
