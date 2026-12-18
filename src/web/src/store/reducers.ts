import type {
  AppNotification,
  Approval,
  Bot,
  ComputerSnapshot,
  Connector,
  Draft,
  Group,
  Id,
  MailMessage,
  Message,
  PhoneCall,
  PhoneTranscriptEntry,
  Recording,
  Routine,
  RoutineRun,
  ScreenState,
  SecureFormRequest,
  ServerEvent,
  Suggestion,
  Takeover,
} from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { isCallLive } from '../lib/phone';
import {
  botKey,
  groupKey,
  parseConvKey,
  type AppState,
  type ConversationState,
  type ConvKey,
  type PendingSend,
} from './state';

export const indexById = <T extends { id: Id }>(items: readonly T[]): Record<Id, T> => {
  const out: Record<Id, T> = {};
  for (const item of items) out[item.id] = item;
  return out;
};

const upsertById = <T extends { id: Id }>(record: Record<Id, T>, item: T): Record<Id, T> => ({
  ...record,
  [item.id]: item,
});

const omit = <T,>(record: Record<string, T>, key: string): Record<string, T> => {
  const { [key]: _removed, ...rest } = record;
  return rest;
};

export const emptyConversation = (): ConversationState => ({ ids: [], status: 'idle', loadingMore: false });

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0);

function sortedIds(ids: Id[], messages: Record<Id, Message>): Id[] {
  return [...ids].sort((a, b) => time(messages[a]?.createdAt) - time(messages[b]?.createdAt) || (a < b ? -1 : a > b ? 1 : 0));
}

// -- announcements ----------------------------------------------------------

export function announce(state: AppState, text: string, politeness: 'polite' | 'assertive' = 'polite'): AppState {
  const id = state.ui.announceSeq + 1;
  return {
    ...state,
    ui: {
      ...state.ui,
      announceSeq: id,
      announcements: [...state.ui.announcements.slice(-4), { id, text, politeness }],
    },
  };
}

/** One short sentence describing a message, for screen reader announcements and notifications. */
export function messageSummary(message: Message): string {
  for (const part of message.parts) {
    switch (part.type) {
      case 'text':
        return part.text.length > 140 ? `${part.text.slice(0, 139)}…` : part.text;
      case 'approval':
        return 'Needs your approval.';
      case 'secure_form':
        return 'Needs details from you.';
      case 'takeover':
        return 'Needs you to take over the computer.';
      case 'draft':
        return 'Saved a draft for you.';
      case 'attachment':
        return `Sent ${part.name}.`;
      case 'computer':
        return part.summary ?? 'Working on the computer.';
      case 'tool':
        return part.summary;
      case 'suggestion':
        return 'Has a suggestion.';
      case 'call':
        return 'Placed a phone call.';
      case 'voice_memo':
        return 'Sent a voice memo.';
    }
  }
  return 'New message.';
}

// -- conversations ----------------------------------------------------------

function resolveKey(state: AppState, message: Message): ConvKey | undefined {
  const known = state.convByConversationId[message.conversationId];
  if (known) return known;
  if (message.authorKind === 'bot' && state.bots[message.authorId]) return botKey(message.authorId);
  return undefined;
}

function newestCreatedAt(state: AppState, key: ConvKey): string {
  const ids = state.conversations[key]?.ids ?? [];
  let newest = '';
  for (const id of ids) {
    const at = state.messages[id]?.createdAt ?? '';
    if (at > newest) newest = at;
  }
  return newest || new Date().toISOString();
}

export function markRead(state: AppState, key: ConvKey): AppState {
  if ((state.unread[key] ?? 0) === 0 && state.lastRead[key] !== undefined) return state;
  return {
    ...state,
    unread: { ...state.unread, [key]: 0 },
    lastRead: { ...state.lastRead, [key]: newestCreatedAt(state, key) },
  };
}

function countUnread(state: AppState, key: ConvKey): number {
  const since = state.lastRead[key];
  if (since === undefined) return 0;
  let count = 0;
  for (const id of state.conversations[key]?.ids ?? []) {
    const m = state.messages[id];
    if (m && m.authorKind !== 'user' && m.createdAt > since) count += 1;
  }
  return count;
}

/** Attach an already-known message to a conversation (keeps ids sorted, learns the conversation id mapping). */
function attach(state: AppState, key: ConvKey, message: Message): AppState {
  const conv = state.conversations[key] ?? emptyConversation();
  const ids = conv.ids.includes(message.id) ? conv.ids : sortedIds([...conv.ids, message.id], state.messages);
  return {
    ...state,
    convByConversationId:
      state.convByConversationId[message.conversationId] === key
        ? state.convByConversationId
        : { ...state.convByConversationId, [message.conversationId]: key },
    conversations: { ...state.conversations, [key]: { ...conv, ids, conversationId: message.conversationId } },
  };
}

export function upsertMessage(state: AppState, message: Message, opts: { live?: boolean } = {}): AppState {
  const existed = state.messages[message.id] !== undefined;
  let next: AppState = {
    ...state,
    messages: { ...state.messages, [message.id]: message },
    liveMessageIds: opts.live
      ? [...state.liveMessageIds.filter((id) => id !== message.id).slice(-31), message.id]
      : state.liveMessageIds,
  };
  const key = resolveKey(next, message);
  if (!key) return next;
  next = attach(next, key, message);
  if (opts.live && !existed && message.authorKind !== 'user') {
    if (next.ui.viewing === key) {
      next = markRead(next, key);
    } else {
      next = { ...next, unread: { ...next.unread, [key]: (next.unread[key] ?? 0) + 1 } };
      const { kind, id } = parseConvKey(key);
      const who = kind === 'bot' ? (next.bots[id]?.name ?? 'Your Bot') : (next.groups[id]?.name ?? 'A group');
      next = announce(next, `${who}: ${messageSummary(message)}`);
    }
  }
  return next;
}

/** Merge a fetched page. `older` pages move the cursor back; `latest` pages leave an existing cursor alone. */
export function mergePage(
  state: AppState,
  key: ConvKey,
  items: Message[],
  page: { nextCursor?: string; mode: 'latest' | 'older' },
): AppState {
  const conv = state.conversations[key] ?? emptyConversation();
  const messages = { ...state.messages, ...indexById(items) };
  const conversationId = items[0]?.conversationId ?? conv.conversationId;
  const convByConversationId = conversationId
    ? { ...state.convByConversationId, [conversationId]: key }
    : state.convByConversationId;
  const ids = sortedIds(Array.from(new Set([...conv.ids, ...items.map((m) => m.id)])), messages);
  const firstLoad = conv.status !== 'ready';
  let next: AppState = {
    ...state,
    messages,
    convByConversationId,
    conversations: {
      ...state.conversations,
      [key]: {
        ...conv,
        ids,
        conversationId,
        status: 'ready',
        error: undefined,
        loadingMore: false,
        nextCursor: page.mode === 'older' || firstLoad ? page.nextCursor : conv.nextCursor,
      },
    },
  };
  // Messages that arrived by event before the conversation was mapped.
  if (conversationId) {
    for (const m of Object.values(messages)) {
      if (m.conversationId === conversationId && !ids.includes(m.id)) next = attach(next, key, m);
    }
  }
  if (next.lastRead[key] === undefined && page.mode === 'latest') {
    // First visit on this device: history counts as read.
    next = { ...next, lastRead: { ...next.lastRead, [key]: newestCreatedAt(next, key) } };
  }
  return { ...next, unread: { ...next.unread, [key]: next.ui.viewing === key ? 0 : countUnread(next, key) } };
}

export function setConversation(state: AppState, key: ConvKey, patch: Partial<ConversationState>): AppState {
  const conv = state.conversations[key] ?? emptyConversation();
  return { ...state, conversations: { ...state.conversations, [key]: { ...conv, ...patch } } };
}

// -- optimistic sends -------------------------------------------------------

export function addPending(state: AppState, localMessage: Message, pending: PendingSend): AppState {
  const withMessage: AppState = { ...state, messages: { ...state.messages, [localMessage.id]: localMessage } };
  const attached = attach({ ...withMessage, pending: { ...state.pending, [localMessage.id]: pending } }, pending.key, localMessage);
  const conv = attached.conversations[pending.key];
  // The local message may carry a placeholder conversation id; undo what `attach` just learned from it.
  return {
    ...attached,
    convByConversationId:
      state.convByConversationId[localMessage.conversationId] === undefined
        ? (omit(attached.convByConversationId, localMessage.conversationId) as AppState['convByConversationId'])
        : attached.convByConversationId,
    conversations: conv
      ? { ...attached.conversations, [pending.key]: { ...conv, conversationId: state.conversations[pending.key]?.conversationId } }
      : attached.conversations,
  };
}

function removeLocal(state: AppState, localId: Id): AppState {
  const pending = state.pending[localId];
  const conv = pending ? state.conversations[pending.key] : undefined;
  return {
    ...state,
    messages: omit(state.messages, localId),
    pending: omit(state.pending, localId),
    conversations:
      pending && conv
        ? { ...state.conversations, [pending.key]: { ...conv, ids: conv.ids.filter((id) => id !== localId) } }
        : state.conversations,
  };
}

export function resolvePending(state: AppState, localId: Id, message: Message): AppState {
  const key = state.pending[localId]?.key;
  const cleaned = removeLocal(state, localId);
  const next = { ...cleaned, messages: { ...cleaned.messages, [message.id]: message } };
  return key ? attach(next, key, message) : upsertMessage(next, message);
}

export function failPending(state: AppState, localId: Id, error: string): AppState {
  const pending = state.pending[localId];
  if (!pending) return state;
  return { ...state, pending: { ...state.pending, [localId]: { ...pending, state: 'failed', error } } };
}

export const discardPending = removeLocal;

// -- entity setters ---------------------------------------------------------

export function setGroups(state: AppState, groups: Group[]): AppState {
  const map = { ...state.convByConversationId };
  for (const g of groups) map[g.conversationId] = groupKey(g.id);
  return { ...state, groups: indexById(groups), convByConversationId: map };
}

export function upsertGroup(state: AppState, group: Group): AppState {
  return {
    ...state,
    groups: upsertById(state.groups, group),
    convByConversationId: { ...state.convByConversationId, [group.conversationId]: groupKey(group.id) },
  };
}

export function removeGroup(state: AppState, groupId: Id): AppState {
  const key = groupKey(groupId);
  return {
    ...state,
    groups: omit(state.groups, groupId),
    conversations: omit(state.conversations, key),
    unread: omit(state.unread, key),
  };
}

export function upsertBot(state: AppState, bot: Bot): AppState {
  return { ...state, bots: upsertById(state.bots, bot) };
}

export function removeBot(state: AppState, botId: Id): AppState {
  const key = botKey(botId);
  return {
    ...state,
    bots: omit(state.bots, botId),
    conversations: omit(state.conversations, key),
    unread: omit(state.unread, key),
  };
}

export function setComputer(state: AppState, snapshot: ComputerSnapshot): AppState {
  const screens = indexById(snapshot.screens);
  const focus = state.ui.focusScreenId;
  return {
    ...state,
    computer: snapshot.computer,
    screens,
    ui: focus && !screens[focus] ? { ...state.ui, focusScreenId: null } : state.ui,
  };
}

export function upsertScreen(state: AppState, screen: ScreenState): AppState {
  return { ...state, screens: upsertById(state.screens, screen) };
}

export function upsertApproval(state: AppState, approval: Approval): AppState {
  const before = state.approvals[approval.id];
  let next: AppState = { ...state, approvals: upsertById(state.approvals, approval) };
  if (approval.status === 'pending' && before?.status !== 'pending') {
    const who = next.bots[approval.botId]?.name ?? 'Your Bot';
    next = announce(next, `${who} needs approval: ${approval.action.summary}`, 'assertive');
  }
  return next;
}

export function upsertForm(state: AppState, form: SecureFormRequest): AppState {
  const before = state.secureForms[form.id];
  let next: AppState = { ...state, secureForms: upsertById(state.secureForms, form) };
  if (form.status === 'pending' && !before) {
    next = announce(next, `${next.bots[form.botId]?.name ?? 'Your Bot'} needs details for ${form.site}.`, 'assertive');
  }
  return next;
}

export function upsertTakeover(state: AppState, takeover: Takeover): AppState {
  const before = state.takeovers[takeover.id];
  let next: AppState = { ...state, takeovers: upsertById(state.takeovers, takeover) };
  if (takeover.status === 'requested' && before?.status !== 'requested') {
    next = announce(next, `${next.bots[takeover.botId]?.name ?? 'Your Bot'} needs you to take over: ${takeover.reason}`, 'assertive');
  }
  return next;
}

export const upsertDraft = (state: AppState, draft: Draft): AppState => ({ ...state, drafts: upsertById(state.drafts, draft) });
export const upsertSuggestion = (state: AppState, s: Suggestion): AppState => ({ ...state, suggestions: upsertById(state.suggestions, s) });
export const upsertRoutine = (state: AppState, r: Routine): AppState => ({ ...state, routines: upsertById(state.routines, r) });
export const upsertNotification = (state: AppState, n: AppNotification): AppState => ({ ...state, notifications: upsertById(state.notifications, n) });
export const upsertConnector = (state: AppState, c: Connector): AppState => ({ ...state, connectors: upsertById(state.connectors, c) });
export const upsertRecording = (state: AppState, r: Recording): AppState => ({ ...state, recordings: upsertById(state.recordings, r) });

export function removeRoutine(state: AppState, routineId: Id): AppState {
  return { ...state, routines: omit(state.routines, routineId), runs: omit(state.runs, routineId) };
}

export function upsertRun(state: AppState, run: RoutineRun): AppState {
  const others = (state.runs[run.routineId] ?? []).filter((r) => r.id !== run.id);
  const runs = [run, ...others].sort((a, b) => time(b.startedAt) - time(a.startedAt)).slice(0, LIMITS.routines.runRecordsKept);
  return { ...state, runs: { ...state.runs, [run.routineId]: runs } };
}

// -- phone calls ------------------------------------------------------------

/** Merge transcript lines by `seq`: a line already there is ignored, order follows `seq`, the newest lines are kept. */
export function mergeTranscript(current: PhoneTranscriptEntry[], incoming: readonly PhoneTranscriptEntry[]): PhoneTranscriptEntry[] {
  const known = new Set(current.map((line) => line.seq));
  const fresh: PhoneTranscriptEntry[] = [];
  for (const line of incoming) {
    if (!Number.isInteger(line.seq) || known.has(line.seq)) continue;
    known.add(line.seq);
    fresh.push(line);
  }
  if (fresh.length === 0) return current;
  return [...current, ...fresh].sort((a, b) => a.seq - b.seq).slice(-LIMITS.phone.maxTranscriptEntries);
}

/** What a fetched call may replace: never a call that events already ended, nor a question the owner already closed. */
export function newerCall(stored: PhoneCall | undefined, fetched: PhoneCall): PhoneCall {
  if (!stored) return fetched;
  if (!isCallLive(stored) && isCallLive(fetched)) return stored;
  const closed = stored.question !== undefined && stored.question.status !== 'pending';
  return closed && stored.question?.id === fetched.question?.id && fetched.question?.status === 'pending' ? stored : fetched;
}

/** Every state change of a call arrives as a full snapshot. A question that needs the owner is announced once. */
export function upsertCall(state: AppState, call: PhoneCall): AppState {
  const before = state.calls[call.id];
  let next: AppState = { ...state, calls: upsertById(state.calls, call) };
  const waiting = before?.question?.status === 'pending' && before.question.id === call.question?.id;
  if (call.question?.status === 'pending' && !waiting) {
    next = announce(next, `${next.bots[call.botId]?.name ?? 'Your Bot'} needs an answer to carry on with the phone call.`, 'assertive');
  }
  return next;
}

export function appendCallLine(state: AppState, callId: Id, entry: PhoneTranscriptEntry): AppState {
  const current = state.callTranscripts[callId];
  const merged = mergeTranscript(current ?? [], [entry]);
  return merged === current ? state : { ...state, callTranscripts: { ...state.callTranscripts, [callId]: merged } };
}

/** A call snapshot from a response: it never takes a call back to an older state than the events already reported. */
export function setCallSnapshot(state: AppState, call: PhoneCall): AppState {
  const stored = state.calls[call.id];
  const kept = newerCall(stored, call);
  return kept === stored ? state : upsertCall(state, kept);
}

/** The result of `GET /api/calls/:id`: the call, and the lines that were said before this app connected. */
export function setFetchedCall(state: AppState, call: PhoneCall, transcript: readonly PhoneTranscriptEntry[]): AppState {
  const next = setCallSnapshot(state, call);
  return { ...next, callTranscripts: { ...next.callTranscripts, [call.id]: mergeTranscript(next.callTranscripts[call.id] ?? [], transcript) } };
}

export function addMail(state: AppState, message: MailMessage): AppState {
  return {
    ...state,
    mailInbox: [message, ...state.mailInbox.filter((m) => m.id !== message.id)],
    versions: { ...state.versions, mail: state.versions.mail + 1 },
  };
}

const bump = (state: AppState, key: keyof AppState['versions']): AppState => ({
  ...state,
  versions: { ...state.versions, [key]: state.versions[key] + 1 },
});

/** Pure reducer for the realtime protocol: every `ServerEvent` maps to a state transition. */
export function applyServerEvent(state: AppState, event: ServerEvent): AppState {
  switch (event.type) {
    case 'hello':
      return state;
    case 'message.created':
      return upsertMessage(state, event.message, { live: true });
    case 'message.updated':
      return upsertMessage(state, event.message);
    case 'bot.updated':
      return upsertBot(state, event.bot);
    case 'bot.deleted':
      return removeBot(state, event.botId);
    case 'computer.state':
      return setComputer(state, { computer: event.computer, screens: event.screens });
    case 'screen.updated':
      return upsertScreen(state, event.screen);
    case 'screen.closed': {
      const focus = state.ui.focusScreenId === event.screenId;
      return {
        ...state,
        screens: omit(state.screens, event.screenId),
        ui: focus ? { ...state.ui, focusScreenId: null } : state.ui,
      };
    }
    case 'approval.updated':
      return upsertApproval(state, event.approval);
    case 'secureform.updated':
      return upsertForm(state, event.form);
    case 'takeover.updated':
      return upsertTakeover(state, event.takeover);
    case 'routine.updated':
      return upsertRoutine(state, event.routine);
    case 'routine.deleted':
      return removeRoutine(state, event.routineId);
    case 'routine.run.updated':
      return upsertRun(state, event.run);
    case 'draft.updated':
      return upsertDraft(state, event.draft);
    case 'suggestion.updated':
      return upsertSuggestion(state, event.suggestion);
    case 'notification.created':
      return upsertNotification(state, event.notification);
    case 'connector.updated':
      return upsertConnector(state, event.connector);
    case 'connector.deleted':
      return { ...state, connectors: omit(state.connectors, event.connectorId) };
    case 'mail.received':
      return addMail(state, event.message);
    case 'recording.updated':
      return upsertRecording(state, event.recording);
    case 'call.updated':
      return upsertCall(state, event.call);
    case 'call.transcript':
      return appendCallLine(state, event.callId, event.entry);
    case 'vault.changed':
      return bump(state, 'vault');
    case 'rules.changed':
      return bump(state, 'rules');
    case 'memory.changed':
      return bump(state, 'memory');
  }
}
