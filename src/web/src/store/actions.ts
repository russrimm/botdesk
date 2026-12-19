import type {
  ApprovalDecision,
  BackendKind,
  Bot,
  CreateBotRequest,
  CustomConnectorInput,
  Id,
  Message,
  MessagePart,
  NetworkPolicy,
  PhoneConfig,
  Recording,
  RoutineInput,
  SendMessageRequest,
  UpdateBotRequest,
  UserSettings,
} from '@botdesk/shared';
import { ApiError, friendlyError, type ApiFn } from '../api/client';
import { localId } from '../lib/cx';
import { isCallLive } from '../lib/phone';
import {
  addPending,
  discardPending,
  failPending,
  indexById,
  markRead,
  mergePage,
  removeBot,
  removeGroup,
  removeRoutine,
  resolvePending,
  setCallSnapshot,
  setComputer,
  setConversation,
  setFetchedCall,
  setGroups,
  upsertApproval,
  upsertBot,
  upsertConnector,
  upsertDraft,
  upsertForm,
  upsertGroup,
  upsertMessage,
  upsertNotification,
  upsertRecording,
  upsertRoutine,
  upsertRun,
  upsertScreen,
  upsertSuggestion,
  upsertTakeover,
  announce,
} from './reducers';
import type { Store } from './store';
import { botKey, parseConvKey, type AppState, type ConvKey, type PanelTab, type UiState } from './state';

export interface ActionDeps {
  store: Store<AppState>;
  api: ApiFn;
}

const PAGE_SIZE = '40';

export function createActions({ store, api }: ActionDeps) {
  const update = (fn: (s: AppState) => AppState): void => store.setState(fn);
  const get = (): AppState => store.getState();

  const settle = async <T,>(promise: Promise<T>, fallback: T): Promise<T> => {
    try {
      return await promise;
    } catch {
      return fallback;
    }
  };

  async function loadLists(): Promise<void> {
    const [bots, groups, computer, backends, approvals, takeovers, drafts, suggestions, routines, notifications, connectors] =
      await Promise.all([
        settle(api('GET /api/bots'), { bots: [] }),
        settle(api('GET /api/groups'), { groups: [] }),
        settle(api('GET /api/computer'), null),
        settle(api('GET /api/computer/backends'), null),
        settle(api('GET /api/approvals'), { approvals: [] }),
        settle(api('GET /api/takeovers'), { takeovers: [] }),
        settle(api('GET /api/drafts'), { drafts: [] }),
        settle(api('GET /api/suggestions'), { suggestions: [] }),
        settle(api('GET /api/routines'), { routines: [] }),
        settle(api('GET /api/notifications'), { notifications: [] }),
        settle(api('GET /api/connectors'), { connectors: [] }),
      ]);
    update((s) => {
      let next: AppState = {
        ...s,
        // A failed reload keeps the last known list.
        backends: backends ?? s.backends,
        bots: indexById(bots.bots),
        approvals: { ...s.approvals, ...indexById(approvals.approvals) },
        takeovers: { ...s.takeovers, ...indexById(takeovers.takeovers) },
        drafts: { ...s.drafts, ...indexById(drafts.drafts) },
        suggestions: { ...s.suggestions, ...indexById(suggestions.suggestions) },
        routines: indexById(routines.routines),
        notifications: indexById(notifications.notifications),
        connectors: indexById(connectors.connectors),
      };
      next = setGroups(next, groups.groups);
      return computer ? setComputer(next, computer) : next;
    });
  }

  async function loadConversation(key: ConvKey, opts: { older?: boolean } = {}): Promise<void> {
    const { kind, id } = parseConvKey(key);
    const conv = get().conversations[key];
    if (opts.older) {
      if (!conv?.nextCursor || conv.loadingMore) return;
      update((s) => setConversation(s, key, { loadingMore: true }));
    } else {
      if (conv?.status === 'loading') return;
      update((s) => setConversation(s, key, { status: conv?.status === 'ready' ? 'ready' : 'loading', error: undefined }));
    }
    const query = { limit: PAGE_SIZE, before: opts.older ? conv?.nextCursor : undefined };
    try {
      const page =
        kind === 'bot'
          ? await api('GET /api/bots/:botId/messages', { params: { botId: id }, query })
          : await api('GET /api/groups/:groupId/messages', { params: { groupId: id }, query });
      update((s) => mergePage(s, key, page.items, { nextCursor: page.nextCursor, mode: opts.older ? 'older' : 'latest' }));
    } catch (error) {
      update((s) =>
        setConversation(s, key, {
          status: opts.older || s.conversations[key]?.ids.length ? 'ready' : 'error',
          loadingMore: false,
          error: friendlyError(error),
        }),
      );
    }
  }

  async function loadAllConversations(): Promise<void> {
    const { bots, groups } = get();
    const keys: ConvKey[] = [...Object.keys(bots).map((id) => botKey(id)), ...Object.keys(groups).map((id) => `group:${id}` as ConvKey)];
    await Promise.all(keys.map((key) => loadConversation(key)));
  }

  async function bootstrap(): Promise<void> {
    update((s) => ({ ...s, session: 'loading', sessionError: undefined }));
    try {
      const [me, health] = await Promise.all([api('GET /api/me'), settle(api('GET /api/health'), null)]);
      update((s) => ({ ...s, me, health }));
    } catch (error) {
      update((s) => ({
        ...s,
        session: error instanceof ApiError && error.status === 401 ? 'unauthorized' : 'error',
        sessionError: friendlyError(error),
      }));
      return;
    }
    await loadLists();
    update((s) => ({ ...s, session: 'ready' }));
    await loadAllConversations();
  }

  /** After a socket reconnect: refresh lists, the newest page of every loaded conversation and the calls still going. */
  async function resync(): Promise<void> {
    await loadLists();
    await loadAllConversations();
    await Promise.all(
      Object.values(get().calls)
        .filter(isCallLive)
        .map((call) => settle(loadCall(call.id), undefined)),
    );
  }

  /** Learn which conversation belongs to a Bot whose first messages arrived by event. */
  async function resolveUnmapped(): Promise<void> {
    const { bots, conversations } = get();
    await Promise.all(
      Object.keys(bots)
        .filter((id) => !conversations[botKey(id)]?.conversationId)
        .map((id) => loadConversation(botKey(id))),
    );
  }

  // -- messaging --------------------------------------------------------------

  async function postMessage(key: ConvKey, request: SendMessageRequest): Promise<Message> {
    const { kind, id } = parseConvKey(key);
    const res =
      kind === 'bot'
        ? await api('POST /api/bots/:botId/messages', { params: { botId: id }, body: request })
        : await api('POST /api/groups/:groupId/messages', { params: { groupId: id }, body: request });
    return res.message;
  }

  async function sendMessage(key: ConvKey, request: SendMessageRequest, retryOf?: Id): Promise<Message | undefined> {
    const id = retryOf ?? localId('local');
    const now = new Date().toISOString();
    if (retryOf) {
      update((s) => {
        const p = s.pending[retryOf];
        return p ? { ...s, pending: { ...s.pending, [retryOf]: { ...p, state: 'sending', error: undefined } } } : s;
      });
    } else {
      const parts: MessagePart[] = [];
      if (request.text) parts.push({ type: 'text', text: request.text });
      for (const a of request.attachments ?? []) {
        parts.push({
          type: 'attachment',
          name: a.name,
          mime: a.mime,
          url: `data:${a.mime};base64,${a.dataBase64}`,
          size: Math.floor((a.dataBase64.length * 3) / 4),
        });
      }
      const optimistic: Message = {
        id,
        conversationId: get().conversations[key]?.conversationId ?? `pending:${key}`,
        authorKind: 'user',
        authorId: get().me?.user.id ?? 'me',
        parts,
        origin: 'user',
        replyToId: request.replyToId,
        reactions: [],
        createdAt: now,
        updatedAt: now,
      };
      update((s) => addPending(s, optimistic, { state: 'sending', request, key }));
    }
    try {
      const message = await postMessage(key, request);
      update((s) => resolvePending(s, id, message));
      return message;
    } catch (error) {
      update((s) => failPending(s, id, friendlyError(error)));
    }
  }

  async function retrySend(localMessageId: Id): Promise<void> {
    const pending = get().pending[localMessageId];
    if (pending) await sendMessage(pending.key, pending.request, localMessageId);
  }

  async function react(messageId: Id, emoji: string): Promise<void> {
    const before = get().messages[messageId];
    if (!before) return;
    const me = get().me?.user.id ?? 'me';
    const has = before.reactions.some((r) => r.emoji === emoji && r.by === me);
    const optimistic: Message = {
      ...before,
      reactions: has
        ? before.reactions.filter((r) => !(r.emoji === emoji && r.by === me))
        : [...before.reactions, { emoji, by: me }],
    };
    update((s) => upsertMessage(s, optimistic));
    try {
      const res = await api('POST /api/messages/:messageId/reactions', { params: { messageId }, body: { emoji } });
      update((s) => upsertMessage(s, res.message));
    } catch (error) {
      update((s) => upsertMessage(s, before));
      throw error;
    }
  }

  async function stopBot(botId: Id): Promise<void> {
    await api('POST /api/bots/:botId/stop', { params: { botId } });
  }

  // -- bots & groups ----------------------------------------------------------

  async function createBot(body: CreateBotRequest): Promise<Bot> {
    const { bot } = await api('POST /api/bots', { body });
    update((s) => upsertBot(s, bot));
    return bot;
  }

  /** Optimistic: roster tweaks (pin, hide, section) show immediately and roll back on failure. */
  async function updateBot(botId: Id, patch: UpdateBotRequest): Promise<Bot> {
    const before = get().bots[botId];
    if (before) {
      const { avatar, ...rest } = patch;
      update((s) => upsertBot(s, { ...before, ...rest, section: 'section' in patch ? (patch.section ?? undefined) : before.section, avatar: avatar ? { ...before.avatar, ...avatar } : before.avatar } as Bot));
    }
    try {
      const { bot } = await api('PATCH /api/bots/:botId', { params: { botId }, body: patch });
      update((s) => upsertBot(s, bot));
      return bot;
    } catch (error) {
      if (before) update((s) => upsertBot(s, before));
      throw error;
    }
  }

  async function deleteBot(botId: Id): Promise<void> {
    await api('DELETE /api/bots/:botId', { params: { botId } });
    update((s) => removeBot(s, botId));
  }

  async function makePrimary(botId: Id): Promise<void> {
    const { bot } = await api('POST /api/bots/:botId/make-primary', { params: { botId } });
    update((s) => {
      const bots = Object.fromEntries(Object.entries(s.bots).map(([id, b]) => [id, { ...b, isPrimary: false }]));
      return upsertBot({ ...s, bots }, bot);
    });
  }

  async function duplicateBot(botId: Id): Promise<Bot> {
    const { bot } = await api('POST /api/bots/:botId/duplicate', { params: { botId } });
    update((s) => upsertBot(s, bot));
    return bot;
  }

  async function createGroup(name: string, botIds: Id[]): Promise<void> {
    const { group } = await api('POST /api/groups', { body: { name, botIds } });
    update((s) => upsertGroup(s, group));
  }

  async function updateGroup(groupId: Id, patch: { name?: string; botIds?: Id[] }): Promise<void> {
    const { group } = await api('PATCH /api/groups/:groupId', { params: { groupId }, body: patch });
    update((s) => upsertGroup(s, group));
  }

  async function deleteGroup(groupId: Id): Promise<void> {
    await api('DELETE /api/groups/:groupId', { params: { groupId } });
    update((s) => removeGroup(s, groupId));
  }

  // -- approvals, forms, take-over ---------------------------------------------

  async function decideApproval(approvalId: Id, decision: ApprovalDecision): Promise<void> {
    const { approval } = await api('POST /api/approvals/:approvalId/decision', { params: { approvalId }, body: { decision } });
    update((s) => upsertApproval(s, approval));
  }

  async function loadSecureForm(formId: Id): Promise<void> {
    const { form } = await api('GET /api/secure-forms/:formId', { params: { formId } });
    update((s) => upsertForm(s, form));
  }

  async function loadApprovals(): Promise<void> {
    const { approvals } = await api('GET /api/approvals');
    update((s) => ({ ...s, approvals: { ...s.approvals, ...indexById(approvals) } }));
  }

  async function submitSecureForm(formId: Id, values: Record<string, string>, saveToVault: boolean): Promise<void> {
    const { form } = await api('POST /api/secure-forms/:formId/submit', {
      params: { formId },
      body: { values, saveToVault: saveToVault || undefined },
    });
    update((s) => upsertForm(s, form));
  }

  async function cancelSecureForm(formId: Id): Promise<void> {
    const { form } = await api('POST /api/secure-forms/:formId/cancel', { params: { formId } });
    update((s) => upsertForm(s, form));
  }

  function focusScreen(screenId: Id | null, tab: PanelTab = 'computer'): void {
    update((s) => ({ ...s, ui: { ...s.ui, focusScreenId: screenId, panelTab: tab, panelOpen: true, sheet: s.ui.sheet ? tab : s.ui.sheet } }));
  }

  async function acceptTakeover(takeoverId: Id): Promise<void> {
    const { takeover } = await api('POST /api/takeovers/:takeoverId/accept', { params: { takeoverId } });
    update((s) => upsertTakeover(s, takeover));
    focusScreen(takeover.screenId);
  }

  async function doneTakeover(takeoverId: Id, note?: string): Promise<void> {
    const { takeover } = await api('POST /api/takeovers/:takeoverId/done', { params: { takeoverId }, body: { note: note || undefined } });
    update((s) => upsertTakeover(s, takeover));
  }

  async function cancelTakeover(takeoverId: Id): Promise<void> {
    const { takeover } = await api('POST /api/takeovers/:takeoverId/cancel', { params: { takeoverId } });
    update((s) => upsertTakeover(s, takeover));
  }

  async function takeControl(screenId: Id): Promise<void> {
    const { screen } = await api('POST /api/screens/:screenId/take-control', { params: { screenId } });
    update((s) => upsertScreen(s, screen));
  }

  async function releaseControl(screenId: Id): Promise<void> {
    const { screen } = await api('POST /api/screens/:screenId/release-control', { params: { screenId } });
    update((s) => upsertScreen(s, screen));
  }

  // -- computer ---------------------------------------------------------------

  async function computerCall(call: Promise<{ computer: NonNullable<AppState['computer']>; screens: AppState['screens'][string][] }>): Promise<void> {
    const snapshot = await call;
    update((s) => setComputer(s, snapshot));
  }

  const startComputer = (): Promise<void> => computerCall(api('POST /api/computer/start'));
  const stopComputer = (suspend: boolean): Promise<void> => computerCall(api('POST /api/computer/stop', { body: { suspend } }));
  const recoverComputer = (): Promise<void> => computerCall(api('POST /api/computer/recover'));
  const resetComputer = (): Promise<void> => computerCall(api('POST /api/computer/reset'));
  /** The hub also saves the backend as the user's default, so the saved settings follow. */
  const setBackend = async (backend: BackendKind): Promise<void> => {
    await computerCall(api('PUT /api/computer/backend', { body: { backend } }));
    update((s) => (s.me ? { ...s, me: { ...s.me, settings: { ...s.me.settings, defaultBackend: backend } } } : s));
  };

  async function setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    const { networkPolicy } = await api('PUT /api/computer/network-policy', { body: policy });
    update((s) => ({
      ...s,
      computer: s.computer ? { ...s.computer, networkPolicy } : s.computer,
      me: s.me ? { ...s.me, settings: { ...s.me.settings, networkPolicy } } : s.me,
    }));
  }

  async function updateSettings(patch: Partial<UserSettings>): Promise<void> {
    const before = get().me;
    if (before) update((s) => (s.me ? { ...s, me: { ...s.me, settings: { ...s.me.settings, ...patch } } } : s));
    try {
      const { settings } = await api('PATCH /api/settings', { body: patch });
      update((s) => (s.me ? { ...s, me: { ...s.me, settings } } : s));
    } catch (error) {
      if (before) update((s) => ({ ...s, me: before }));
      throw error;
    }
  }

  // -- drafts & suggestions -----------------------------------------------------

  async function saveDraft(draftId: Id, patch: { to?: string[]; cc?: string[]; subject?: string; body?: string }): Promise<void> {
    const { draft } = await api('PATCH /api/drafts/:draftId', { params: { draftId }, body: patch });
    update((s) => upsertDraft(s, draft));
  }

  async function sendDraft(draftId: Id): Promise<void> {
    const { draft } = await api('POST /api/drafts/:draftId/send', { params: { draftId } });
    update((s) => upsertDraft(s, draft));
  }

  async function discardDraft(draftId: Id): Promise<void> {
    const { draft } = await api('POST /api/drafts/:draftId/discard', { params: { draftId } });
    update((s) => upsertDraft(s, draft));
  }

  async function acceptSuggestion(suggestionId: Id): Promise<void> {
    const { suggestion } = await api('POST /api/suggestions/:suggestionId/accept', { params: { suggestionId } });
    update((s) => upsertSuggestion(s, suggestion));
  }

  async function dismissSuggestion(suggestionId: Id): Promise<void> {
    const { suggestion } = await api('POST /api/suggestions/:suggestionId/dismiss', { params: { suggestionId } });
    update((s) => upsertSuggestion(s, suggestion));
  }

  // -- routines ---------------------------------------------------------------

  async function saveRoutine(routineId: Id | null, input: RoutineInput): Promise<void> {
    const { routine } = routineId
      ? await api('PATCH /api/routines/:routineId', { params: { routineId }, body: input })
      : await api('POST /api/routines', { body: input });
    update((s) => upsertRoutine(s, routine));
  }

  async function deleteRoutine(routineId: Id): Promise<void> {
    await api('DELETE /api/routines/:routineId', { params: { routineId } });
    update((s) => removeRoutine(s, routineId));
  }

  async function setRoutinePaused(routineId: Id, paused: boolean): Promise<void> {
    const { routine } = paused
      ? await api('POST /api/routines/:routineId/pause', { params: { routineId } })
      : await api('POST /api/routines/:routineId/resume', { params: { routineId } });
    update((s) => upsertRoutine(s, routine));
  }

  async function testRoutine(routineId: Id): Promise<void> {
    const { run } = await api('POST /api/routines/:routineId/test', { params: { routineId } });
    update((s) => upsertRun(s, run));
  }

  async function loadRuns(routineId: Id): Promise<void> {
    const { runs } = await api('GET /api/routines/:routineId/runs', { params: { routineId } });
    update((s) => runs.reduce((acc, run) => upsertRun(acc, run), s));
  }

  // -- teach by demonstration ---------------------------------------------------

  async function startTeaching(botId: Id, description: string): Promise<Recording> {
    const { recording, screen } = await api('POST /api/bots/:botId/teach/start', { params: { botId }, body: { description } });
    update((s) => upsertScreen(upsertRecording(s, recording), screen));
    return recording;
  }

  async function stopTeaching(recordingId: Id): Promise<void> {
    const { recording } = await api('POST /api/teach/:recordingId/stop', { params: { recordingId } });
    update((s) => upsertRecording(s, recording));
  }

  // -- connectors ---------------------------------------------------------------

  async function installConnector(catalogId: string): Promise<void> {
    const { connector } = await api('POST /api/connectors/install', { body: { catalogId } });
    update((s) => upsertConnector(s, connector));
  }

  async function createConnector(input: CustomConnectorInput): Promise<void> {
    const { connector } = await api('POST /api/connectors', { body: input });
    update((s) => upsertConnector(s, connector));
  }

  async function removeConnector(connectorId: Id): Promise<void> {
    await api('DELETE /api/connectors/:connectorId', { params: { connectorId } });
    update((s) => {
      const { [connectorId]: _gone, ...rest } = s.connectors;
      return { ...s, connectors: rest };
    });
  }

  async function addConnectorAccount(connectorId: Id, label: string): Promise<void> {
    const { connector } = await api('POST /api/connectors/:connectorId/accounts', { params: { connectorId }, body: { label } });
    update((s) => upsertConnector(s, connector));
  }

  async function refreshConnector(connectorId: Id): Promise<void> {
    const { connector } = await api('POST /api/connectors/:connectorId/refresh', { params: { connectorId } });
    update((s) => upsertConnector(s, connector));
  }

  // -- phone calls --------------------------------------------------------------

  /** The call and the transcript so far (a call card that finds neither in the store asks for both). */
  async function loadCall(callId: Id): Promise<void> {
    const { call, transcript } = await api('GET /api/calls/:callId', { params: { callId } });
    update((s) => setFetchedCall(s, call, transcript));
  }

  async function hangUpCall(callId: Id): Promise<void> {
    const { call } = await api('POST /api/calls/:callId/hangup', { params: { callId } });
    update((s) => setCallSnapshot(s, call));
  }

  async function answerCall(callId: Id, questionId: Id, answer: string): Promise<void> {
    const { call } = await api('POST /api/calls/:callId/answer', { params: { callId }, body: { questionId, answer } });
    update((s) => setCallSnapshot(s, call));
  }

  async function loadPhoneConfig(): Promise<PhoneConfig> {
    const phoneConfig = await api('GET /api/phone/config');
    update((s) => ({ ...s, phoneConfig }));
    return phoneConfig;
  }

  /** Dev only: plays a scripted call on the Bot (the hub picks one when none is named). Resolves to the Bot that got it. */
  async function startDemoCall(botId?: Id): Promise<Id> {
    const started = await api('POST /api/dev/phone/demo', { body: botId ? { botId } : {} });
    return started.botId;
  }

  // -- notifications ----------------------------------------------------------

  async function markNotificationRead(notificationId: Id): Promise<void> {
    const before = get().notifications[notificationId];
    if (!before || before.read) return;
    update((s) => upsertNotification(s, { ...before, read: true }));
    try {
      await api('POST /api/notifications/:notificationId/read', { params: { notificationId } });
    } catch (error) {
      update((s) => upsertNotification(s, before));
      throw error;
    }
  }

  async function markAllNotificationsRead(): Promise<void> {
    const unread = Object.values(get().notifications).filter((n) => !n.read);
    await Promise.all(unread.map((n) => markNotificationRead(n.id)));
  }

  // -- ui ---------------------------------------------------------------------

  function setUi(patch: Partial<UiState>): void {
    update((s) => ({ ...s, ui: { ...s.ui, ...patch } }));
  }

  function setMe(me: NonNullable<AppState['me']>): void {
    update((s) => ({ ...s, me }));
  }

  function setViewing(key: ConvKey | null): void {
    update((s) => {
      const next = { ...s, ui: { ...s.ui, viewing: key } };
      return key ? markRead(next, key) : next;
    });
  }

  function setComposerText(key: string, text: string): void {
    update((s) => ({ ...s, ui: { ...s.ui, composer: { ...s.ui.composer, [key]: text } } }));
  }

  function setReplyTo(key: string, messageId: Id | null): void {
    update((s) => ({ ...s, ui: { ...s.ui, replyTo: { ...s.ui.replyTo, [key]: messageId } } }));
  }

  return {
    bootstrap,
    resync,
    resolveUnmapped,
    loadLists,
    loadConversation,
    sendMessage,
    retrySend,
    discardFailed: (id: Id) => update((s) => discardPending(s, id)),
    react,
    stopBot,
    createBot,
    updateBot,
    deleteBot,
    makePrimary,
    duplicateBot,
    createGroup,
    updateGroup,
    deleteGroup,
    decideApproval,
    loadApprovals,
    loadSecureForm,
    submitSecureForm,
    cancelSecureForm,
    focusScreen,
    acceptTakeover,
    doneTakeover,
    cancelTakeover,
    takeControl,
    releaseControl,
    startComputer,
    stopComputer,
    recoverComputer,
    resetComputer,
    setBackend,
    setNetworkPolicy,
    updateSettings,
    saveDraft,
    sendDraft,
    discardDraft,
    acceptSuggestion,
    dismissSuggestion,
    saveRoutine,
    deleteRoutine,
    setRoutinePaused,
    testRoutine,
    loadRuns,
    startTeaching,
    stopTeaching,
    installConnector,
    createConnector,
    removeConnector,
    addConnectorAccount,
    refreshConnector,
    loadCall,
    hangUpCall,
    answerCall,
    loadPhoneConfig,
    startDemoCall,
    markNotificationRead,
    markAllNotificationsRead,
    setUi,
    setMe,
    setViewing,
    setComposerText,
    setReplyTo,
    announce: (text: string, politeness: 'polite' | 'assertive' = 'polite') => update((s) => announce(s, text, politeness)),
  };
}

export type Actions = ReturnType<typeof createActions>;
