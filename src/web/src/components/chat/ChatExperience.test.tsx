// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { message, scout, text } from '../../../test/fixtures';
import { byId, renderApp } from '../../../test/helpers';
import { ConversationView } from './ConversationView';
import { applyServerEvent, mergePage } from '../../store/reducers';
import type { SpeechRecognitionLike } from './utterance';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function recognitionBrowser(): SpeechRecognitionLike[] {
  const instances: SpeechRecognitionLike[] = [];
  vi.stubGlobal('SpeechRecognition', class implements SpeechRecognitionLike {
    lang = '';
    continuous = false;
    interimResults = false;
    start = vi.fn();
    stop = vi.fn();
    onresult: SpeechRecognitionLike['onresult'] = null;
    onerror: SpeechRecognitionLike['onerror'] = null;
    onend: SpeechRecognitionLike['onend'] = null;
    constructor() { instances.push(this); }
  });
  return instances;
}

async function finishUtterance(rec: SpeechRecognitionLike): Promise<void> {
  vi.useFakeTimers();
  await act(async () => {
    rec.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'Hello' }], { isFinal: true })] });
    await vi.advanceTimersByTimeAsync(750);
    rec.onend?.();
    await vi.advanceTimersByTimeAsync(0);
  });
  vi.useRealTimers();
}

function speechBrowser() {
  const synthesized: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    if (input.endsWith('/speech')) {
      synthesized.push(input);
      return new Response(new Blob(['mp3']), { headers: { 'content-type': 'audio/mpeg' } });
    }
    return Response.json({
      fast: true, speech: true, deployment: 'gpt-5.4-mini', voice: 'en-US-Tiana:DragonHDFlashLatestNeural',
    });
  });
  vi.stubGlobal('Audio', class {
    onended = null;
    onerror = null;
    play = async () => {};
    pause = () => {};
  });
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL() { return 'blob:reply'; }
    static override revokeObjectURL() {}
  });
  return synthesized;
}

describe('chat experience modes', () => {
  it('auto-sends through Fast chat and retains the speech reply lifecycle after capture ends', async () => {
    const synthesized = speechBrowser();
    const instances = recognitionBrowser();
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const reply = message('reply', [text('Hello back')], { replyToId: sent.id });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        connection: 'open', bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
      handlers: { 'POST /api/bots/:botId/messages': { message: sent } },
    });
    await screen.findByRole('combobox', { name: 'Chat mode' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    const rec = instances[0];
    if (!rec) throw new Error('Recognition did not start');
    await finishUtterance(rec);
    expect(view.callsTo('POST /api/bots/:botId/messages')).toHaveLength(1);
    expect(view.callsTo('POST /api/bots/:botId/messages')[0]?.body).toMatchObject({ text: 'Hello', chatMode: 'fast' });
    expect(rec.stop).toHaveBeenCalledOnce();
    await act(async () => { view.store.setState((s) => applyServerEvent(s, { type: 'message.created', message: reply })); });
    await waitFor(() => expect(synthesized).toEqual(['/api/messages/reply/speech']));
    expect(instances).toHaveLength(1);
  });

  it('keeps the auto-send draft when the real action records a failed POST', async () => {
    speechBrowser();
    const instances = recognitionBrowser();
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
    });
    await screen.findByRole('combobox', { name: 'Chat mode' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    const rec = instances[0];
    if (!rec) throw new Error('Recognition did not start');
    await finishUtterance(rec);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Hello');
    expect(Object.values(view.store.getState().pending)[0]?.state).toBe('failed');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getAllByRole('alert').some((alert) => /draft is retained/i.test(alert.textContent ?? ''))).toBe(true);
  });

  it('cancels a hands-free capture on mode changes without sending its draft', async () => {
    speechBrowser();
    const instances = recognitionBrowser();
    const user = userEvent.setup();
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
    });
    const mode = await screen.findByRole('combobox', { name: 'Chat mode' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    const rec = instances[0];
    if (!rec) throw new Error('Recognition did not start');
    act(() => rec.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'Keep this' }], { isFinal: true })] }));
    await user.selectOptions(mode, 'agent');
    expect(rec.stop).toHaveBeenCalledOnce();
    expect(view.callsTo('POST /api/bots/:botId/messages')).toHaveLength(0);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep this');
  });

  it('retains the draft and attached file when switching from Computer agent to Fast chat', async () => {
    speechBrowser();
    const user = userEvent.setup();
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
    });
    const mode = await screen.findByRole('combobox', { name: 'Chat mode' });
    await user.selectOptions(mode, 'agent');
    const box = screen.getByRole('textbox', { name: 'Message Scout' });
    await user.type(box, 'Keep this draft');
    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    await screen.findByRole('list', { name: 'Attachments' });
    await user.selectOptions(mode, 'fast');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(view.callsTo('POST /api/bots/:botId/messages')).toHaveLength(0);
    expect((box as HTMLTextAreaElement).value).toBe('Keep this draft');
    expect(screen.getByRole('list', { name: 'Attachments' }).textContent).toContain('notes.txt');
    expect(screen.getByText('Switch to Computer agent to send these attachments.')).toBeTruthy();
  });

  it('does not autoplay fetched history, but speaks a newly delivered live reply', async () => {
    const synthesized = speechBrowser();
    const user = userEvent.setup();
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const reply = message('reply', [text('Hello back')], { replyToId: sent.id });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        connection: 'open', bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
      handlers: { 'POST /api/bots/:botId/messages': { message: sent } },
    });
    await screen.findByRole('combobox', { name: 'Chat mode' });
    await user.type(screen.getByRole('textbox', { name: 'Message Scout' }), 'Hello{Enter}');
    await act(async () => { view.store.setState((s) => mergePage(s, `bot:${scout.id}`, [reply], { mode: 'latest' })); });
    expect(synthesized).toEqual([]);
    await act(async () => { view.store.setState((s) => applyServerEvent(s, { type: 'message.created', message: reply })); });
    await waitFor(() => expect(synthesized).toEqual(['/api/messages/reply/speech']));
  });

  it('invalidates pending autoplay on disconnect, including a late POST completion', async () => {
    const synthesized = speechBrowser();
    const user = userEvent.setup();
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const reply = message('reply', [text('Hello back')], { replyToId: sent.id });
    let finish: ((value: { message: typeof sent }) => void) | undefined;
    const posted = new Promise<{ message: typeof sent }>((resolve) => { finish = resolve; });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        connection: 'open', bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
      handlers: { 'POST /api/bots/:botId/messages': () => posted },
    });
    await screen.findByRole('combobox', { name: 'Chat mode' });
    await user.type(screen.getByRole('textbox', { name: 'Message Scout' }), 'Hello{Enter}');
    await act(async () => {
      view.store.setState((s) => ({ ...s, connection: 'closed' }));
      view.store.setState((s) => ({ ...s, connection: 'open' }));
      view.store.setState((s) => mergePage(s, `bot:${scout.id}`, [reply], { mode: 'latest' }));
      finish?.({ message: sent });
      await posted;
    });
    expect(synthesized).toEqual([]);
  });

  it('retries through the speech lifecycle using the failed send mode, not the current selection', async () => {
    const synthesized = speechBrowser();
    const user = userEvent.setup();
    const failed = message('local_failed', [text('Hello')], { authorKind: 'user' });
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const reply = message('reply', [text('Hello back')], { replyToId: sent.id });
    const original = { text: 'Hello', chatMode: 'fast' };
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        connection: 'open', bots: byId([scout]), messages: byId([failed]),
        conversations: { [`bot:${scout.id}`]: { ids: [failed.id], status: 'ready', loadingMore: false } },
        pending: { [failed.id]: { state: 'failed', request: original, key: `bot:${scout.id}` } },
      },
      handlers: { 'POST /api/bots/:botId/messages': { message: sent } },
    });
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Chat mode' }), 'agent');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => { view.store.setState((s) => applyServerEvent(s, { type: 'message.created', message: reply })); });
    await waitFor(() => expect(synthesized).toEqual(['/api/messages/reply/speech']));
    expect(view.callsTo('POST /api/bots/:botId/messages')[0]?.body).toMatchObject({ chatMode: 'fast' });
    expect(view.store.getState().pending[failed.id]).toBeUndefined();
  });

  it('sends fast chat explicitly and lets the user retain the computer-agent path', async () => {
    vi.stubGlobal('fetch', async () => Response.json({
      fast: true, speech: true, deployment: 'gpt-5.4-mini', voice: 'en-US-Tiana:DragonHDFlashLatestNeural',
    }));
    const user = userEvent.setup();
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: {
        bots: byId([scout]),
        conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } },
      },
      handlers: { 'POST /api/bots/:botId/messages': { message: sent } },
    });
    const mode = await screen.findByRole('combobox', { name: 'Chat mode' });
    expect((mode as HTMLSelectElement).value).toBe('fast');
    expect(screen.getByText(/AI-generated.*Tiana/)).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: 'Message Scout' }), 'Hello{Enter}');
    await waitFor(() => expect(view.callsTo('POST /api/bots/:botId/messages')).toHaveLength(1));
    expect(view.callsTo('POST /api/bots/:botId/messages')[0]?.body).toMatchObject({ text: 'Hello', chatMode: 'fast' });
    await user.selectOptions(mode, 'agent');
    await user.type(screen.getByRole('textbox', { name: 'Message Scout' }), 'Use the computer{Enter}');
    await waitFor(() => expect(view.callsTo('POST /api/bots/:botId/messages')).toHaveLength(2));
    expect(view.callsTo('POST /api/bots/:botId/messages')[1]?.body).toMatchObject({ chatMode: 'agent' });
  });
});
