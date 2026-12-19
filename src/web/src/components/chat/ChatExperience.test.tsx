// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { message, scout, text } from '../../../test/fixtures';
import { byId, renderApp } from '../../../test/helpers';
import { ConversationView } from './ConversationView';
import { applyServerEvent, mergePage } from '../../store/reducers';
import type { SpeechRecognitionLike } from './utterance';
import type { AudioPlayer } from './speechPlayback';
import { ServicesProvider } from '../../store/context';
import { ToastProvider } from '../../ui/feedback';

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

function speechBrowser(players?: AudioPlayer[]) {
  const synthesized: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    if (input.endsWith('/live/capabilities')) return Response.json({ enabled: true, model: 'gpt-live-1.1', voice: 'marin', preview: true, maxDurationMs: 300_000, personas: [{ id: 'assistant', name: 'Assistant', tagline: 'Friendly' }] });
    if (input.endsWith('/voice-sessions')) return Response.json([]);
    if (input.endsWith('/speech')) {
      synthesized.push(input);
      return new Response(new Blob(['mp3']), { headers: { 'content-type': 'audio/mpeg' } });
    }
    return Response.json({
      fast: true, speech: true, deployment: 'gpt-5.4-mini', voice: 'en-US-Tiana:DragonHDFlashLatestNeural',
    });
  });
  vi.stubGlobal('Audio', class {
    onended: AudioPlayer['onended'] = null;
    onerror: AudioPlayer['onerror'] = null;
    play = async () => {};
    pause = () => {};
    constructor() { players?.push(this); }
  });
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL() { return 'blob:reply'; }
    static override revokeObjectURL() {}
  });
  return synthesized;
}

describe('chat experience modes', () => {
  it('native voice stops dictation, preserves the typed draft, and releases the mic on mode change', async () => {
    const instances = recognitionBrowser();
    vi.stubGlobal('fetch', async (input: string) => {
      if (input.endsWith('/live/capabilities')) return Response.json({ enabled: true, model: 'gpt-live-1.1', voice: 'marin', preview: true, maxDurationMs: 300_000, personas: [{ id: 'assistant', name: 'Assistant', tagline: 'Friendly' }] });
      if (input.endsWith('/voice-sessions')) return Response.json([]);
      return Response.json({ fast: true, speech: false, deployment: 'mini', voice: 'dragon' });
    });
    const capture = vi.fn(() => new Promise<MediaStream>(() => {}));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: capture } });
    const view = renderApp(<></>, {
      state: { connection: 'open', bots: byId([scout]), conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } } },
    });
    view.unmount();
    render(<StrictMode><ServicesProvider services={view.services}><ToastProvider>
      <ConversationView kind="bot" id={scout.id} />
    </ToastProvider></ServicesProvider></StrictMode>);
    fireEvent.click(await screen.findByRole('button', { name: 'Voice call' }));
    const start = await screen.findByRole('button', { name: 'Call Assistant' });
    fireEvent.change(screen.getByRole('textbox', { name: `Message ${scout.name}` }), { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    fireEvent.click(start);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(instances[0]?.stop).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Dictate' }).hasAttribute('disabled')).toBe(true);
    expect(view.store.getState().ui.composer[`bot:${scout.id}`]).toBe('Keep this draft');
    fireEvent.change(screen.getByRole('combobox', { name: 'Chat mode' }), { target: { value: 'agent' } });
    expect(screen.getByRole('button', { name: 'Voice call' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dictate' }).hasAttribute('disabled')).toBe(false);
  });
  it('keeps Computer agent dictation one-shot because its replies do not carry a turn correlation', async () => {
    speechBrowser();
    const instances = recognitionBrowser();
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: { connection: 'open', bots: byId([scout]), conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } } },
      handlers: { 'POST /api/bots/:botId/messages': { message: sent } },
    });
    fireEvent.change(await screen.findByRole('combobox', { name: 'Chat mode' }), { target: { value: 'agent' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    await finishUtterance(instances[0]!);
    await act(async () => { view.store.setState((s) => applyServerEvent(s, {
      type: 'message.created', message: message('agent-reply', [text('Done')]),
    })); });
    expect(screen.queryByRole('button', { name: 'Stop hands-free' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeTruthy();
    expect(instances).toHaveLength(1);
  });

  it.each(['mode', 'mute', 'replay', 'native'] as const)('cancels a queued next-turn restart on %s', async (action) => {
    const players: AudioPlayer[] = [];
    speechBrowser(players);
    const instances = recognitionBrowser();
    const capture = vi.fn(() => new Promise<MediaStream>(() => {}));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: capture } });
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: { connection: 'open', bots: byId([scout]), conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } } },
      handlers: { 'POST /api/bots/:botId/messages': { message: sent } },
    });
    await screen.findByRole('combobox', { name: 'Chat mode' });
    if (action === 'native') fireEvent.click(await screen.findByRole('button', { name: 'Voice call' }));
    if (action === 'native') await screen.findByRole('button', { name: 'Call Assistant' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    await finishUtterance(instances[0]!);
    await act(async () => { view.store.setState((s) => applyServerEvent(s, {
      type: 'message.created', message: message('reply', [text('Hello back')], { replyToId: 'sent' }),
    })); });
    await waitFor(() => expect(players).toHaveLength(1));
    vi.useFakeTimers();
    act(() => {
      const player = players[0];
      if (player?.onended) Reflect.apply(player.onended, player, [new Event('ended')]);
    });
    act(() => {
      if (action === 'mode') fireEvent.change(screen.getByRole('combobox', { name: 'Chat mode' }), { target: { value: 'agent' } });
      if (action === 'mute') fireEvent.click(screen.getByRole('checkbox', { name: 'Speak fast replies' }));
      if (action === 'replay') fireEvent.click(screen.getByRole('button', { name: 'Play reply' }));
      if (action === 'native') fireEvent.click(screen.getByRole('button', { name: 'Call Assistant' }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(instances).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Stop hands-free' })).toBeNull();
    if (action === 'native') {
      expect(capture).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Cancel call' })).toBeTruthy();
    }
    vi.useRealTimers();
  });

  it.each([true, false])('listens for a second turn after the matching reply completes (speech=%s)', async (speech) => {
    const players: AudioPlayer[] = [];
    speechBrowser(players);
    const instances = recognitionBrowser();
    let count = 0;
    const sent = message('sent', [text('Hello')], { authorKind: 'user' });
    const view = renderApp(<ConversationView kind="bot" id={scout.id} />, {
      state: { connection: 'open', bots: byId([scout]), conversations: { [`bot:${scout.id}`]: { ids: [], status: 'ready', loadingMore: false } } },
      handlers: { 'POST /api/bots/:botId/messages': () => ({ message: { ...sent, id: `sent-${++count}` } }) },
    });
    await screen.findByRole('combobox', { name: 'Chat mode' });
    if (!speech) fireEvent.click(screen.getByRole('checkbox', { name: 'Speak fast replies' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    await finishUtterance(instances[0]!);
    expect(instances).toHaveLength(1);
    await act(async () => { view.store.setState((s) => mergePage(s, `bot:${scout.id}`, [
      message('reply-1', [text('Hello back')], { replyToId: 'sent-1' }),
    ], { mode: 'latest' })); });
    expect(instances).toHaveLength(1);
    expect(players).toHaveLength(0);
    await act(async () => { view.store.setState((s) => applyServerEvent(s, {
      type: 'message.created', message: message('reply-1', [text('Hello back')], { replyToId: 'sent-1' }),
    })); });
    if (speech) {
      await waitFor(() => expect(players).toHaveLength(1));
      expect(instances).toHaveLength(1);
      act(() => { const player = players[0]; if (player?.onended) Reflect.apply(player.onended, player, [new Event('ended')]); });
    }
    await waitFor(() => expect(instances).toHaveLength(2));
    await finishUtterance(instances[1]!);
    expect(view.callsTo('POST /api/bots/:botId/messages')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Stop hands-free' }));
    await act(async () => { view.store.setState((s) => applyServerEvent(s, {
      type: 'message.created', message: message('reply-2', [text('Goodbye')], { replyToId: 'sent-2' }),
    })); });
    await act(async () => { const player = players[1]; if (player?.onended) Reflect.apply(player.onended, player, [new Event('ended')]); });
    expect(instances).toHaveLength(2);
  });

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
