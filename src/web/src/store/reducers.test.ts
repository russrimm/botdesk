import { describe, expect, it } from 'vitest';
import type { Approval, Message, RoutineRun, ServerEvent } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { approval, callLine, form, group, ledger, message, notification, phoneCall, routine, scout, screen, takeover, text, user } from '../../test/fixtures';
import { byId, stateWith } from '../../test/state';
import {
  addMail,
  addPending,
  applyServerEvent,
  discardPending,
  failPending,
  markRead,
  mergePage,
  resolvePending,
  setFetchedCall,
  upsertMessage,
} from './reducers';
import { botKey, groupKey, type AppState } from './state';

const base = (): AppState => stateWith({ bots: byId([scout, ledger]) });
const created = (m: Message): ServerEvent => ({ type: 'message.created', message: m });

describe('message events', () => {
  it('appends bot messages in time order and counts unread when the conversation is not open', () => {
    const early = message('m1', [text('first')], { createdAt: '2026-12-05T10:00:00.000Z' });
    const late = message('m2', [text('second')], { createdAt: '2026-12-05T11:00:00.000Z' });
    let state = applyServerEvent(base(), created(late));
    state = applyServerEvent(state, created(early));
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual(['m1', 'm2']);
    expect(state.unread[botKey(scout.id)]).toBe(2);
    expect(state.convByConversationId['conv_scout']).toBe(botKey(scout.id));
    expect(state.ui.announcements.map((a) => a.text)).toContain('Scout: second');
  });

  it('does not count unread for the conversation being viewed and marks it read', () => {
    const viewing = { ...base(), ui: { ...base().ui, viewing: botKey(scout.id) } };
    const state = applyServerEvent(viewing, created(message('m1', [text('hi')])));
    expect(state.unread[botKey(scout.id)] ?? 0).toBe(0);
    expect(state.lastRead[botKey(scout.id)]).toBe('2026-12-05T18:00:00.000Z');
  });

  it('never counts the user’s own messages as unread', () => {
    const own = message('m1', [text('mine')], { authorKind: 'user', authorId: user.id });
    const state = applyServerEvent(base(), created(own));
    expect(state.unread[botKey(scout.id)] ?? 0).toBe(0);
  });

  it('attaches an earlier user message once the conversation id is learned from a bot message', () => {
    const own = message('u1', [text('hello')], { authorKind: 'user', authorId: user.id, createdAt: '2026-12-05T09:00:00.000Z' });
    let state = applyServerEvent(base(), created(own));
    expect(state.conversations[botKey(scout.id)]).toBeUndefined();
    state = applyServerEvent(state, created(message('b1', [text('reply')], { createdAt: '2026-12-05T09:01:00.000Z' })));
    state = mergePage(state, botKey(scout.id), [], { mode: 'latest' });
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual(['u1', 'b1']);
  });

  it('is idempotent for duplicate events and updates in place', () => {
    const m = message('m1', [text('v1')]);
    let state = applyServerEvent(base(), created(m));
    state = applyServerEvent(state, created(m));
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual(['m1']);
    expect(state.unread[botKey(scout.id)]).toBe(1);
    state = applyServerEvent(state, { type: 'message.updated', message: { ...m, parts: [text('v2')] } });
    expect(state.messages['m1']?.parts).toEqual([text('v2')]);
    expect(state.unread[botKey(scout.id)]).toBe(1);
  });

  it('routes group conversation messages to the group, not a bot', () => {
    const grp = group();
    const start = { ...base(), groups: byId([grp]), convByConversationId: { [grp.conversationId]: groupKey(grp.id) } };
    const state = applyServerEvent(start, created(message('g1', [text('hey')], { conversationId: grp.conversationId })));
    expect(state.conversations[groupKey(grp.id)]?.ids).toEqual(['g1']);
    expect(state.conversations[botKey(scout.id)]).toBeUndefined();
  });
});

describe('paging and read state', () => {
  it('treats history as read on the first load, then counts newer bot messages as unread', () => {
    const history = [message('m1', [text('old')], { createdAt: '2026-12-05T10:00:00.000Z' })];
    let state = mergePage(base(), botKey(scout.id), history, { mode: 'latest', nextCursor: '5' });
    expect(state.unread[botKey(scout.id)]).toBe(0);
    expect(state.conversations[botKey(scout.id)]).toMatchObject({ status: 'ready', nextCursor: '5' });
    state = applyServerEvent(state, created(message('m2', [text('new')], { createdAt: '2026-12-05T12:00:00.000Z' })));
    expect(state.unread[botKey(scout.id)]).toBe(1);
    state = markRead(state, botKey(scout.id));
    expect(state.unread[botKey(scout.id)]).toBe(0);
  });

  it('merges older pages in order and moves the cursor back', () => {
    let state = mergePage(base(), botKey(scout.id), [message('m3', [text('c')], { createdAt: '2026-12-05T12:00:00.000Z' })], { mode: 'latest', nextCursor: '2' });
    state = mergePage(state, botKey(scout.id), [message('m1', [text('a')], { createdAt: '2026-12-05T10:00:00.000Z' }), message('m2', [text('b')], { createdAt: '2026-12-05T11:00:00.000Z' })], { mode: 'older', nextCursor: undefined });
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual(['m1', 'm2', 'm3']);
    expect(state.conversations[botKey(scout.id)]?.nextCursor).toBeUndefined();
  });

  it('keeps an optimistic send until the server message replaces it', () => {
    const local = message('local_1', [text('hello')], { conversationId: 'pending:bot', authorKind: 'user', authorId: user.id });
    let state = addPending(base(), local, { state: 'sending', request: { text: 'hello' }, key: botKey(scout.id) });
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual(['local_1']);
    expect(state.convByConversationId['pending:bot']).toBeUndefined();
    expect(state.conversations[botKey(scout.id)]?.conversationId).toBeUndefined();
    const real = message('m9', [text('hello')], { authorKind: 'user', authorId: user.id });
    state = resolvePending(state, 'local_1', real);
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual(['m9']);
    expect(state.pending['local_1']).toBeUndefined();
    expect(state.messages['local_1']).toBeUndefined();
  });

  it('marks failed sends and lets the user discard them', () => {
    const local = message('local_2', [text('x')], { conversationId: 'pending:bot', authorKind: 'user', authorId: user.id });
    let state = addPending(base(), local, { state: 'sending', request: { text: 'x' }, key: botKey(scout.id) });
    state = failPending(state, 'local_2', 'offline');
    expect(state.pending['local_2']).toMatchObject({ state: 'failed', error: 'offline' });
    state = discardPending(state, 'local_2');
    expect(state.conversations[botKey(scout.id)]?.ids).toEqual([]);
  });

  it('upsertMessage without live does not touch unread', () => {
    expect(upsertMessage(base(), message('m1', [text('x')])).unread[botKey(scout.id)] ?? 0).toBe(0);
  });
});

describe('entity events', () => {
  it('announces new pending approvals assertively, and only once', () => {
    const a: Approval = approval();
    let state = applyServerEvent(base(), { type: 'approval.updated', approval: a });
    expect(state.approvals['appr_1']).toBeDefined();
    expect(state.ui.announcements.at(-1)).toMatchObject({ politeness: 'assertive' });
    expect(state.ui.announcements.at(-1)?.text).toContain('Scout needs approval');
    const count = state.ui.announcements.length;
    state = applyServerEvent(state, { type: 'approval.updated', approval: { ...a, status: 'allowed', decision: 'allow_once' } });
    expect(state.ui.announcements.length).toBe(count);
    expect(state.approvals['appr_1']?.status).toBe('allowed');
  });

  it('stores secure forms and take-overs and announces requests', () => {
    let state = applyServerEvent(base(), { type: 'secureform.updated', form: form() });
    state = applyServerEvent(state, { type: 'takeover.updated', takeover: takeover() });
    expect(state.secureForms['form_1']?.status).toBe('pending');
    expect(state.takeovers['take_1']?.status).toBe('requested');
    expect(state.ui.announcements.map((a) => a.text).join(' ')).toMatch(/needs details for shop.example.com/);
    expect(state.ui.announcements.map((a) => a.text).join(' ')).toMatch(/take over/);
  });

  it('computer.state replaces screens; screen events update and remove them', () => {
    const computer = { id: 'comp_1', userId: user.id, backend: 'mock' as const, state: 'running' as const, networkPolicy: { mode: 'allow-all' as const, hosts: [], blockPrivateRanges: true } };
    let state = applyServerEvent(base(), { type: 'computer.state', computer, screens: [screen()] });
    expect(Object.keys(state.screens)).toEqual(['scr_scout']);
    state = applyServerEvent(state, { type: 'screen.updated', screen: screen({ controller: 'human' }) });
    expect(state.screens['scr_scout']?.controller).toBe('human');
    state = { ...state, ui: { ...state.ui, focusScreenId: 'scr_scout' } };
    state = applyServerEvent(state, { type: 'screen.closed', screenId: 'scr_scout' });
    expect(state.screens['scr_scout']).toBeUndefined();
    expect(state.ui.focusScreenId).toBeNull();
  });

  it('bot.updated / bot.deleted maintain the roster and drop the conversation', () => {
    let state = applyServerEvent(base(), { type: 'bot.updated', bot: { ...scout, pinned: true } });
    expect(state.bots[scout.id]?.pinned).toBe(true);
    state = applyServerEvent(state, created(message('m1', [text('x')])));
    state = applyServerEvent(state, { type: 'bot.deleted', botId: scout.id });
    expect(state.bots[scout.id]).toBeUndefined();
    expect(state.conversations[botKey(scout.id)]).toBeUndefined();
  });

  it('keeps routine runs newest first and capped', () => {
    const cap = LIMITS.routines.runRecordsKept;
    let state = applyServerEvent(base(), { type: 'routine.updated', routine: routine() });
    for (let i = 0; i < cap + 5; i++) {
      const run: RoutineRun = { id: `run_${i}`, routineId: 'rt_1', botId: scout.id, trigger: 'Schedule', status: 'succeeded', startedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), test: false };
      state = applyServerEvent(state, { type: 'routine.run.updated', run });
    }
    const runs = state.runs['rt_1'] ?? [];
    expect(runs.length).toBe(cap);
    expect(runs[0]?.id).toBe(`run_${cap + 4}`);
    state = applyServerEvent(state, { type: 'routine.deleted', routineId: 'rt_1' });
    expect(state.routines['rt_1']).toBeUndefined();
    expect(state.runs['rt_1']).toBeUndefined();
  });

  it('bumps version counters so pages reload, and prepends received mail', () => {
    let state = applyServerEvent(base(), { type: 'vault.changed' });
    state = applyServerEvent(state, { type: 'rules.changed' });
    state = applyServerEvent(state, { type: 'memory.changed' });
    expect(state.versions).toEqual({ vault: 1, rules: 1, memory: 1, mail: 0 });
    const mail = { id: 'mail_1', userId: user.id, direction: 'in' as const, from: 'a@b.c', to: [], cc: [], subject: 's', text: 't', authentication: { passed: true }, attachments: [], receivedAt: '2026-12-05T00:00:00.000Z' };
    state = addMail(state, mail);
    state = applyServerEvent(state, { type: 'mail.received', message: { ...mail, id: 'mail_2' } });
    expect(state.mailInbox.map((m) => m.id)).toEqual(['mail_2', 'mail_1']);
    expect(state.versions.mail).toBe(2);
  });

  it('stores notifications and ignores hello', () => {
    let state = applyServerEvent(base(), { type: 'hello', userId: user.id, serverTime: 'now', devMode: true });
    expect(state).toEqual(base());
    state = applyServerEvent(state, { type: 'notification.created', notification: notification() });
    expect(state.notifications['ntf_1']?.read).toBe(false);
  });
});

describe('phone call events', () => {
  const asking = phoneCall({ question: { id: 'qst_1', text: 'Take the 4:30 slot?', askedAt: '2026-12-05T18:00:00.000Z', expiresAt: '2026-12-05T18:01:30.000Z', status: 'pending' } });
  const line = (seq: number, said: string): ServerEvent => ({ type: 'call.transcript', callId: 'call_1', entry: callLine(seq, 'other', said) });

  it('stores every call snapshot and announces a question that needs the owner only once', () => {
    let state = applyServerEvent(base(), { type: 'call.updated', call: phoneCall() });
    expect(state.calls['call_1']?.state).toBe('connected');
    expect(state.ui.announcements).toHaveLength(0);
    state = applyServerEvent(state, { type: 'call.updated', call: asking });
    expect(state.ui.announcements.at(-1)).toEqual({ id: 1, politeness: 'assertive', text: 'Scout needs an answer to carry on with the phone call.' });
    state = applyServerEvent(state, { type: 'call.updated', call: { ...asking, estimatedCostUsd: 0.2 } });
    expect(state.calls['call_1']?.estimatedCostUsd).toBe(0.2);
    expect(state.ui.announcements).toHaveLength(1);
  });

  it('appends transcript lines in order and ignores a line whose seq was already applied', () => {
    let state = applyServerEvent(base(), line(2, 'second'));
    state = applyServerEvent(state, line(1, 'first'));
    expect(state.callTranscripts['call_1']?.map((l) => l.text)).toEqual(['first', 'second']);
    const before = state;
    expect(applyServerEvent(state, line(2, 'second, again'))).toBe(before);
  });

  it('keeps only the newest lines of a very long call', () => {
    let state = base();
    for (let seq = 1; seq <= LIMITS.phone.maxTranscriptEntries + 5; seq++) state = applyServerEvent(state, line(seq, `line ${seq}`));
    const lines = state.callTranscripts['call_1'] ?? [];
    expect(lines).toHaveLength(LIMITS.phone.maxTranscriptEntries);
    expect(lines[0]?.seq).toBe(6);
  });

  it('announces a message that only carries a phone call', () => {
    const state = applyServerEvent(base(), created(message('m1', [{ type: 'call', callId: 'call_1' }])));
    expect(state.ui.announcements.at(-1)?.text).toBe('Scout: Placed a phone call.');
  });

  it('merges a fetched call without taking an ended call back to live or reopening a closed question', () => {
    const ended = phoneCall({ state: 'ended', endReason: 'completed' });
    let state = applyServerEvent(applyServerEvent(base(), line(3, 'third')), { type: 'call.updated', call: ended });
    state = setFetchedCall(state, phoneCall({ state: 'connected' }), [callLine(1, 'assistant', 'first'), callLine(3, 'other', 'third')]);
    expect(state.calls['call_1']?.state).toBe('ended');
    expect(state.callTranscripts['call_1']?.map((l) => l.seq)).toEqual([1, 3]);

    const answered = phoneCall({ question: { ...(asking.question as NonNullable<typeof asking.question>), status: 'answered' } });
    state = setFetchedCall(applyServerEvent(base(), { type: 'call.updated', call: answered }), asking, []);
    expect(state.calls['call_1']?.question?.status).toBe('answered');
  });
});
