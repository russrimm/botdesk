import type {
  AppNotification,
  Approval,
  BackendsResponse,
  Bot,
  ComputerRecord,
  Connector,
  Draft,
  Group,
  HealthResponse,
  Id,
  MailAddress,
  MailMessage,
  Message,
  PhoneCall,
  PhoneConfig,
  PhoneTranscriptEntry,
  Recording,
  Routine,
  RoutineRun,
  ScreenState,
  SecureFormRequest,
  SendMessageRequest,
  Suggestion,
  Takeover,
  User,
  UserSettings,
} from '@botdesk/shared';
import type { SocketStatus } from '../api/socket';

export type ConvKey = `bot:${string}` | `group:${string}`;
export const botKey = (id: Id): ConvKey => `bot:${id}`;
export const groupKey = (id: Id): ConvKey => `group:${id}`;

export function parseConvKey(key: ConvKey): { kind: 'bot' | 'group'; id: Id } {
  const index = key.indexOf(':');
  return { kind: key.slice(0, index) as 'bot' | 'group', id: key.slice(index + 1) };
}

export interface ConversationState {
  /** Message ids in chronological order. */
  ids: Id[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  error?: string;
  /** Cursor for the next (older) page. Undefined when there is nothing older. */
  nextCursor?: string;
  loadingMore: boolean;
  conversationId?: Id;
}

export interface PendingSend {
  state: 'sending' | 'failed';
  error?: string;
  request: SendMessageRequest;
  key: ConvKey;
}

export interface Announcement {
  id: number;
  text: string;
  politeness: 'polite' | 'assertive';
}

export type PanelTab = 'computer' | 'inbox';
export type ThemePref = 'system' | 'light' | 'dark';

export interface UiState {
  theme: ThemePref;
  /** The conversation the user is looking at right now (null when hidden or elsewhere). */
  viewing: ConvKey | null;
  focusScreenId: Id | null;
  panelTab: PanelTab;
  /** Desktop right panel open? */
  panelOpen: boolean;
  /** Mobile sheet currently open. */
  sheet: PanelTab | null;
  paletteOpen: boolean;
  newBotOpen: boolean;
  /** Bot whose settings dialog is open. */
  botSettingsId: Id | null;
  /** Title of the page being shown (the document title adds the unread badge). */
  pageTitle: string | null;
  /** Hash path of the last conversation (used by the mobile Chat tab). */
  lastConversation: string | null;
  announcements: Announcement[];
  announceSeq: number;
  composer: Record<string, string>;
  replyTo: Record<string, Id | null>;
}

export interface AppState {
  session: 'loading' | 'ready' | 'unauthorized' | 'error';
  sessionError?: string;
  connection: SocketStatus;
  me: { user: User; settings: UserSettings; mail: MailAddress | null } | null;
  health: HealthResponse | null;
  /** Which computer backends the hub can run (null until loaded or when the hub predates the endpoint). */
  backends: BackendsResponse | null;
  bots: Record<Id, Bot>;
  groups: Record<Id, Group>;
  conversations: Record<string, ConversationState>;
  messages: Record<Id, Message>;
  /** Recent socket-created messages, distinct from fetched history, for tab-local playback intent. */
  liveMessageIds: Id[];
  /** Optimistic sends keyed by their local message id. */
  pending: Record<Id, PendingSend>;
  convByConversationId: Record<Id, ConvKey>;
  lastRead: Record<string, string>;
  unread: Record<string, number>;
  approvals: Record<Id, Approval>;
  secureForms: Record<Id, SecureFormRequest>;
  takeovers: Record<Id, Takeover>;
  drafts: Record<Id, Draft>;
  suggestions: Record<Id, Suggestion>;
  routines: Record<Id, Routine>;
  /** Newest first, per routine id. */
  runs: Record<Id, RoutineRun[]>;
  notifications: Record<Id, AppNotification>;
  connectors: Record<Id, Connector>;
  recordings: Record<Id, Recording>;
  /** Phone calls the app has seen (events, or fetched when a call card needed one). */
  calls: Record<Id, PhoneCall>;
  /** Transcript lines per call, ordered by `seq`. Events append; a fetch merges the lines that came before. */
  callTranscripts: Record<Id, PhoneTranscriptEntry[]>;
  /** What this hub can do about phone calls (null until the Settings card asked). */
  phoneConfig: PhoneConfig | null;
  /** Newest first. */
  mailInbox: MailMessage[];
  computer: ComputerRecord | null;
  screens: Record<Id, ScreenState>;
  /** Bumped by realtime events so pages that fetch their own data can reload. */
  versions: { vault: number; rules: number; memory: number; mail: number };
  ui: UiState;
}

export function createInitialState(overrides: { lastRead?: Record<string, string>; ui?: Partial<UiState> } = {}): AppState {
  return {
    session: 'loading',
    connection: 'closed',
    me: null,
    health: null,
    backends: null,
    bots: {},
    groups: {},
    conversations: {},
    messages: {},
    liveMessageIds: [],
    pending: {},
    convByConversationId: {},
    lastRead: overrides.lastRead ?? {},
    unread: {},
    approvals: {},
    secureForms: {},
    takeovers: {},
    drafts: {},
    suggestions: {},
    routines: {},
    runs: {},
    notifications: {},
    connectors: {},
    recordings: {},
    calls: {},
    callTranscripts: {},
    phoneConfig: null,
    mailInbox: [],
    computer: null,
    screens: {},
    versions: { vault: 0, rules: 0, memory: 0, mail: 0 },
    ui: {
      theme: 'system',
      viewing: null,
      focusScreenId: null,
      panelTab: 'computer',
      panelOpen: true,
      sheet: null,
      paletteOpen: false,
      newBotOpen: false,
      botSettingsId: null,
      pageTitle: null,
      lastConversation: null,
      announcements: [],
      announceSeq: 0,
      composer: {},
      replyTo: {},
      ...overrides.ui,
    },
  };
}
