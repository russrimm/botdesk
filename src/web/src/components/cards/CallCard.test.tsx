// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PhoneCall, PhoneCallQuestion, PhoneTranscriptEntry } from '@botdesk/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { applyServerEvent } from '../../store/reducers';
import { callLine, message, phoneCall, scout } from '../../../test/fixtures';
import { byId, renderApp, type FakeHandlers } from '../../../test/helpers';
import { PartView } from '../chat/parts';
import { CallCard } from './CallCard';

const HANGUP = 'POST /api/calls/:callId/hangup' as const;
const ANSWER = 'POST /api/calls/:callId/answer' as const;
const LOAD = 'GET /api/calls/:callId' as const;

const question = (extra: Partial<PhoneCallQuestion> = {}): PhoneCallQuestion => ({
  id: 'qst_1',
  text: 'Cedar Dental can move you to Friday at 4:30 PM, but there is a $25 fee. Go ahead?',
  askedAt: new Date(Date.now() - 10_000).toISOString(),
  expiresAt: new Date(Date.now() + 80_000).toISOString(),
  status: 'pending',
  ...extra,
});

function setup(call: PhoneCall = phoneCall(), lines: PhoneTranscriptEntry[] = [], handlers: FakeHandlers = {}) {
  return renderApp(<CallCard callId={call.id} />, { state: { bots: byId([scout]), calls: byId([call]), callTranscripts: { [call.id]: lines } }, handlers });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const card = (): HTMLElement => screen.getByRole('group', { name: /phone call to \+15555550123/i });

afterEach(() => {
  vi.useRealTimers();
});

describe('CallCard: where the call is', () => {
  it('shows the number in full, the purpose and a Hang up button while the call is dialing', () => {
    setup(phoneCall({ state: 'dialing', answeredAt: undefined, createdAt: new Date(Date.now() - 12_000).toISOString() }));
    const group = card();
    expect(within(group).getByText('+15555550123')).toBeTruthy();
    expect(within(group).getByText('Move Thursday’s appointment to Friday afternoon')).toBeTruthy();
    expect(within(group).getByText('Dialing')).toBeTruthy();
    expect(within(group).getByText(/^Waiting 0:1\d$/)).toBeTruthy();
    expect(within(group).getByRole('button', { name: 'Hang up' })).toBeTruthy();
  });

  it.each([
    ['queued', 'Queued'],
    ['ringing', 'Ringing'],
    ['connected', 'Connected'],
    ['on_hold', 'On hold'],
  ] as const)('labels a %s call and keeps Hang up within reach', (state, label) => {
    setup(phoneCall({ state }));
    expect(within(card()).getByRole('status').textContent).toBe(label);
    expect(within(card()).getByRole('button', { name: 'Hang up' })).toBeTruthy();
  });

  it('marks a demo call with a Demo badge, and only a demo call', () => {
    const { unmount } = setup(phoneCall({ demo: true }));
    expect(within(screen.getByRole('group', { name: 'Demo phone call to +15555550123' })).getByText('Demo')).toBeTruthy();
    unmount();
    setup();
    expect(screen.queryByText('Demo')).toBeNull();
  });

  it('counts the elapsed time up every second while the call is live', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-05T18:00:05.000Z'));
    setup(phoneCall({ answeredAt: '2026-12-05T18:00:00.000Z', estimatedCostUsd: 0.0106 }));
    expect(screen.getByText('Elapsed 0:05')).toBeTruthy();
    expect(screen.getByText('Estimated cost so far $0.01')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('Elapsed 0:08')).toBeTruthy();
  });

  it('says when background work placed the call', () => {
    setup(phoneCall({ background: true }));
    expect(screen.getByText(/Placed by background work, to a number you allowed in Settings/)).toBeTruthy();
  });
});

describe('CallCard: the live transcript', () => {
  it('is a polite live log with a label for every speaker, and new lines append', () => {
    const view = setup(phoneCall(), [callLine(1, 'system', 'The call connected.'), callLine(2, 'assistant', 'Hello, this is an AI assistant.'), callLine(3, 'other', 'Cedar Dental, how can I help?')]);
    const log = screen.getByRole('log', { name: 'Call transcript' });
    expect(log.getAttribute('aria-live')).toBe('polite');
    expect(within(log).getByText('System')).toBeTruthy();
    expect(within(log).getByText('Assistant')).toBeTruthy();
    expect(within(log).getByText('Other party')).toBeTruthy();

    act(() => view.store.setState((s) => applyServerEvent(s, { type: 'call.transcript', callId: 'call_1', entry: callLine(4, 'owner', 'Yes, go ahead.') })));
    expect(within(log).getByText('You')).toBeTruthy();
    expect(within(log).getByText('Yes, go ahead.')).toBeTruthy();
    // The same line again (an event after a fetch) is not shown twice.
    act(() => view.store.setState((s) => applyServerEvent(s, { type: 'call.transcript', callId: 'call_1', entry: callLine(4, 'owner', 'Yes, go ahead.') })));
    expect(within(log).getAllByText('Yes, go ahead.')).toHaveLength(1);
    expect(log.querySelectorAll('p')).toHaveLength(4);
  });

  it('shows what the other party said as plain text, never as markup', () => {
    setup(phoneCall(), [callLine(1, 'other', '<img src=x onerror="alert(1)"> **loud** [link](https://evil.example)')]);
    const log = screen.getByRole('log', { name: 'Call transcript' });
    expect(log.querySelector('img, a, strong')).toBeNull();
    expect(log.textContent).toContain('<img src=x onerror="alert(1)"> **loud** [link](https://evil.example)');
  });

  it('stays at the bottom as lines arrive, until the reader scrolls up, and Latest brings them back', () => {
    const view = setup(phoneCall(), [callLine(1, 'assistant', 'Hello.')]);
    const log = screen.getByRole('log', { name: 'Call transcript' });
    let scrollTop = 0;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 600 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => (scrollTop = v) });
    const say = (seq: number): void => act(() => view.store.setState((s) => applyServerEvent(s, { type: 'call.transcript', callId: 'call_1', entry: callLine(seq, 'other', `line ${seq}`) })));

    say(2);
    expect(scrollTop).toBe(600);

    scrollTop = 100;
    fireEvent.scroll(log);
    say(3);
    expect(scrollTop).toBe(100);
    fireEvent.click(screen.getByRole('button', { name: 'Latest' }));
    expect(scrollTop).toBe(600);
    scrollTop = 400;
    fireEvent.scroll(log);
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull();
  });

  it('follows a live call to its newest line, but lets a finished call be read from the top', () => {
    const lines = [callLine(1, 'assistant', 'Hello.'), callLine(2, 'other', 'Hi.')];
    const assigned: number[] = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => 0, set: (value: number) => void assigned.push(value) });
    try {
      const live = setup(phoneCall(), lines);
      expect(assigned).toContain(500);
      live.unmount();
      assigned.length = 0;
      setup(phoneCall({ state: 'ended', endReason: 'completed' }), lines);
      expect(assigned).toEqual([]);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollTop');
    }
  });

  it('explains an empty transcript, live or not', () => {
    const { unmount } = setup(phoneCall({ state: 'ringing' }));
    expect(screen.getByText(/Nothing has been said yet/)).toBeTruthy();
    unmount();
    setup(phoneCall({ state: 'ended', endReason: 'no_answer', durationSeconds: 0 }));
    expect(screen.getByText('No transcript was saved for this call.')).toBeTruthy();
  });
});

describe('CallCard: Hang up', () => {
  it('is disabled while the request is in flight, posts once, and the card shows the call ended', async () => {
    const user = userEvent.setup();
    const hangup = deferred<{ call: PhoneCall }>();
    const view = setup(phoneCall(), [], { [HANGUP]: () => hangup.promise });
    await user.click(screen.getByRole('button', { name: 'Hang up' }));
    const busy = screen.getByRole('button', { name: 'Hang up' }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    await user.click(busy);
    expect(view.callsTo(HANGUP)).toHaveLength(1);
    expect(view.callsTo(HANGUP)[0]?.params).toEqual({ callId: 'call_1' });

    hangup.resolve({ call: phoneCall({ state: 'ended', endReason: 'owner_hung_up', durationSeconds: 42 }) });
    expect(await screen.findByText(/You hung up\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hang up' })).toBeNull();
  });

  it('shows the error where the button is and lets the user try again', async () => {
    const user = userEvent.setup();
    setup(phoneCall(), [], { [HANGUP]: () => Promise.reject(new ApiError(409, 'conflict', 'This call has already ended.')) });
    await user.click(screen.getByRole('button', { name: 'Hang up' }));
    expect((await screen.findByRole('alert')).textContent).toBe('This call has already ended.');
    expect((screen.getByRole('button', { name: 'Hang up' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('CallCard: the question for the owner', () => {
  it('shows the question with the time left, and sends the answer for that question', async () => {
    const user = userEvent.setup();
    const asked = question();
    const answered = phoneCall({ question: { ...asked, status: 'answered' } });
    const view = setup(phoneCall({ question: asked }), [], { [ANSWER]: () => ({ call: answered }) });
    const form = screen.getByRole('form', { name: 'Your Bot needs an answer' });
    expect(within(form).getByText('Your Bot needs an answer')).toBeTruthy();
    expect(within(form).getByText(asked.text)).toBeTruthy();
    expect(within(form).getByText(/^Time left to answer: 1:(19|20|21)$/)).toBeTruthy();

    const send = within(form).getByRole('button', { name: 'Send answer' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await user.type(within(form).getByRole('textbox', { name: 'Your answer' }), 'Yes, take it.');
    expect(send.disabled).toBe(false);
    await user.click(send);

    expect(view.callsTo(ANSWER)).toHaveLength(1);
    expect(view.callsTo(ANSWER)[0]?.params).toEqual({ callId: 'call_1' });
    expect(view.callsTo(ANSWER)[0]?.body).toEqual({ questionId: 'qst_1', answer: 'Yes, take it.' });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Your Bot needs an answer' })).toBeNull());
    expect(screen.getByText('You answered.')).toBeTruthy();
  });

  it('keeps the answer and shows the error when sending fails', async () => {
    const user = userEvent.setup();
    setup(phoneCall({ question: question() }), [], { [ANSWER]: () => Promise.reject(new ApiError(409, 'conflict', 'That question is no longer waiting for an answer.')) });
    const box = screen.getByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    await user.type(box, 'Yes');
    await user.click(screen.getByRole('button', { name: 'Send answer' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That question is no longer waiting for an answer.');
    expect(box.value).toBe('Yes');
  });

  it('counts the time left down, then shows the expired state without a box', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-05T18:00:00.000Z'));
    setup(phoneCall({ question: question({ expiresAt: '2026-12-05T18:00:03.000Z' }) }));
    expect(screen.getByText('Time left to answer: 0:03')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('Time left to answer: 0:02')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('This question expired.')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull();
  });

  it('shows a question the hub already closed as expired, and keeps the question text', () => {
    setup(phoneCall({ question: question({ status: 'expired' }) }));
    expect(screen.getByText('This question expired.')).toBeTruthy();
    expect(screen.getByText(/Your Bot asked: “Cedar Dental can move you/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows the question as plain text', () => {
    setup(phoneCall({ question: question({ text: 'Pay <b>$500</b> now? [yes](https://evil.example)' }) }));
    const form = screen.getByRole('form', { name: 'Your Bot needs an answer' });
    expect(form.querySelector('b, a')).toBeNull();
    expect(within(form).getByText('Pay <b>$500</b> now? [yes](https://evil.example)')).toBeTruthy();
  });
});

describe('CallCard: after the call', () => {
  it('shows the outcome, the end reason, the final duration and cost, and the summary as plain text', () => {
    const summary = '<img src=x onerror="alert(1)"> Booked **Friday** at 4:30 PM. [details](https://evil.example)';
    setup(
      phoneCall({ state: 'ended', endReason: 'other_party_hung_up', outcome: 'achieved', summary, durationSeconds: 222, estimatedCostUsd: 0.45, endedAt: '2026-12-05T18:03:42.000Z' }),
      [callLine(1, 'assistant', 'Hello.')],
    );
    const group = card();
    expect(within(group).getByRole('status').textContent).toBe('Ended');
    expect(within(group).getByText('The call ended.')).toBeTruthy();
    expect(within(group).getByText(/The other party hung up\./)).toBeTruthy();
    expect(within(group).getByText('Goal reached')).toBeTruthy();
    expect(within(group).getByText('Lasted 3:42')).toBeTruthy();
    expect(within(group).getByText('Estimated cost $0.45')).toBeTruthy();
    expect(within(group).getByText('Summary from the assistant')).toBeTruthy();
    expect(within(group).getByText(summary).children).toHaveLength(0);
    expect(group.querySelector('img, a')).toBeNull();
    expect(within(group).queryByRole('button', { name: 'Hang up' })).toBeNull();
    expect(within(group).getByRole('log', { name: 'Call transcript' })).toBeTruthy();
  });

  it('says plainly that a call failed and why', () => {
    setup(phoneCall({ state: 'failed', endReason: 'carrier_error', outcome: 'unknown', answeredAt: undefined, estimatedCostUsd: 0 }));
    const group = card();
    expect(within(group).getByRole('status').textContent).toBe('Failed');
    expect(within(group).getByText('The call failed.')).toBeTruthy();
    expect(within(group).getByText(/The phone carrier had a problem\./)).toBeTruthy();
    expect(within(group).getByText('Outcome unknown')).toBeTruthy();
    expect(within(group).queryByRole('button', { name: 'Hang up' })).toBeNull();
  });
});

describe('CallCard: loading and repeats', () => {
  it('loads a call it does not have, with its transcript, and asks only once', async () => {
    const view = renderApp(<CallCard callId="call_1" />, {
      handlers: { [LOAD]: { call: phoneCall(), transcript: [callLine(1, 'assistant', 'Hello there.'), callLine(2, 'other', 'Hi!')] } },
    });
    expect(screen.getByRole('status', { name: 'Loading phone call' })).toBeTruthy();
    expect(await screen.findByRole('group', { name: /Phone call to/ })).toBeTruthy();
    expect(screen.getByText('Hello there.')).toBeTruthy();
    expect(screen.getByText('Hi!')).toBeTruthy();
    expect(view.callsTo(LOAD)).toHaveLength(1);
    expect(view.callsTo(LOAD)[0]?.params).toEqual({ callId: 'call_1' });
  });

  it('fetches the lines it missed when it only knows the call from an event', async () => {
    const view = renderApp(<CallCard callId="call_1" />, {
      state: { calls: byId([phoneCall()]), callTranscripts: { call_1: [callLine(5, 'other', 'Fifth line')] } },
      handlers: { [LOAD]: { call: phoneCall(), transcript: [callLine(1, 'assistant', 'First line'), callLine(5, 'other', 'Fifth line')] } },
    });
    expect(await screen.findByText('First line')).toBeTruthy();
    expect(screen.getAllByText('Fifth line')).toHaveLength(1);
    expect(view.callsTo(LOAD)).toHaveLength(1);
  });

  it('is what a call part in a message shows', () => {
    const part = { type: 'call' as const, callId: 'call_1' };
    renderApp(<PartView part={part} message={message('m1', [part])} own={false} />, { state: { bots: byId([scout]), calls: byId([phoneCall()]), callTranscripts: { call_1: [] } } });
    expect(card()).toBeTruthy();
    expect(within(card()).getByRole('button', { name: 'Hang up' })).toBeTruthy();
  });

  it('says so when a call cannot be loaded', async () => {
    renderApp(<CallCard callId="call_9" />, { handlers: { [LOAD]: () => Promise.reject(new ApiError(404, 'not_found', 'Call not found.')) } });
    expect(await screen.findByText('Call details aren’t available')).toBeTruthy();
    expect(screen.getByText(/keeps a call record for 30 days/)).toBeTruthy();
  });

  it('keeps only the newest message about a call interactive, so an answer box and Hang up are never doubled', () => {
    const call = phoneCall({ question: question() });
    const parts = [{ type: 'call' as const, callId: call.id }];
    const first = message('m_first', parts, { createdAt: '2026-12-05T18:00:00.000Z' });
    const second = message('m_second', parts, { createdAt: '2026-12-05T18:00:30.000Z' });
    const state = {
      bots: byId([scout]),
      calls: byId([call]),
      callTranscripts: { call_1: [] },
      messages: byId([first, second]),
      convByConversationId: { conv_scout: 'bot:bot_scout' as const },
      conversations: { 'bot:bot_scout': { ids: ['m_first', 'm_second'], status: 'ready' as const, loadingMore: false } },
    };
    const older = renderApp(<CallCard callId="call_1" messageId="m_first" />, { state });
    expect(screen.getByText(/The live view of this call is in the latest message about it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hang up' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Your Bot needs an answer' })).toBeNull();
    older.unmount();
    renderApp(<CallCard callId="call_1" messageId="m_second" />, { state });
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy();
    expect(screen.getByRole('form', { name: 'Your Bot needs an answer' })).toBeTruthy();
  });
});
