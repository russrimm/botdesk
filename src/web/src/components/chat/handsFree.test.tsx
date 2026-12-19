// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scout } from '../../../test/fixtures';
import { renderApp } from '../../../test/helpers';
import { botKey } from '../../store/state';
import { Composer } from './Composer';
import { SpeechPlayback } from './speechPlayback';
import type { SpeechRecognitionLike } from './utterance';
import type { SendMessageRequest } from '@botdesk/shared';

const KEY = botKey(scout.id);
let instances: Recognition[];
class Recognition implements SpeechRecognitionLike {
  lang = '';
  continuous = false;
  interimResults = false;
  start = vi.fn();
  stop = vi.fn();
  onresult: SpeechRecognitionLike['onresult'] = null;
  onerror: SpeechRecognitionLike['onerror'] = null;
  onend: SpeechRecognitionLike['onend'] = null;
  onspeechstart: SpeechRecognitionLike['onspeechstart'] = null;
  onspeechend: SpeechRecognitionLike['onspeechend'] = null;
  constructor() { instances.push(this); }
}

function setup(playback?: SpeechPlayback, onSendAndWait?: (request: SendMessageRequest, finished: (success: boolean) => void) => Promise<boolean>) {
  const onSend = vi.fn();
  const onCancelReply = vi.fn();
  const view = renderApp(<Composer
    convKey={KEY} placeholder="Message Scout" mentionOptions={[]} replyTo={null}
    onCancelReply={onCancelReply} onSend={onSend} playback={playback} onSendAndWait={onSendAndWait}
  />);
  return { ...view, onSend, onCancelReply, box: screen.getByRole('textbox') as HTMLTextAreaElement };
}

function enable(ms = 750): void {
  fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
  fireEvent.change(screen.getByRole('slider', { name: 'Auto-send silence duration' }), { target: { value: String(ms) } });
}

function start(): Recognition {
  fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
  const rec = instances.at(-1);
  if (!rec) throw new Error('Recognition did not start');
  return rec;
}

function result(rec: Recognition, text: string, isFinal = true): void {
  act(() => rec.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] }));
}

async function end(rec: Recognition, ms = 750): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    rec.onend?.();
    await vi.advanceTimersByTimeAsync(0);
  });
}

function playbackController() {
  const pause = vi.fn();
  const audio = vi.fn(() => ({ play: vi.fn(async () => {}), pause, onended: null, onerror: null }));
  const playback = new SpeechPlayback({
    load: async () => new Blob(['fake-mp3']), audio, createUrl: () => 'blob:reply', revokeUrl: () => {},
  }, true);
  return { playback, pause, audio };
}

beforeEach(() => {
  vi.useFakeTimers();
  instances = [];
  vi.stubGlobal('SpeechRecognition', Recognition);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('hands-free composer', () => {
  it('waits for POST acknowledgement even when the reply finishes first', async () => {
    let acknowledge: ((success: boolean) => void) | undefined;
    const sendAndWait = vi.fn((_request: SendMessageRequest, done: (success: boolean) => void) => {
      done(true);
      return new Promise<boolean>((resolve) => { acknowledge = resolve; });
    });
    setup(undefined, sendAndWait);
    enable();
    const rec = start();
    result(rec, 'Hello');
    await end(rec);
    expect(instances).toHaveLength(1);
    await act(async () => { acknowledge?.(true); await vi.advanceTimersByTimeAsync(0); });
    expect(instances).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Stop hands-free' }));
  });

  it.each(['stop', 'edit', 'disable', 'hidden', 'unmount', 'error'] as const)('does not reopen capture after %s while waiting for a reply', async (action) => {
    let finish: ((success: boolean) => void) | undefined;
    const sendAndWait = vi.fn(async (_request: SendMessageRequest, done: (success: boolean) => void) => {
      finish = done;
      return true;
    });
    const { box, unmount } = setup(undefined, sendAndWait);
    enable();
    const rec = start();
    result(rec, 'My first turn');
    await end(rec);
    expect(sendAndWait).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(1);
    if (action === 'stop') fireEvent.click(screen.getByRole('button', { name: 'Stop hands-free' }));
    if (action === 'edit') fireEvent.change(box, { target: { value: 'Keep this draft' } });
    if (action === 'disable') fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    if (action === 'hidden') {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
    }
    if (action === 'unmount') unmount();
    await act(async () => { finish?.(action !== 'error'); await vi.advanceTimersByTimeAsync(1000); });
    expect(instances).toHaveLength(1);
    if (action === 'edit') expect(box.value).toBe('Keep this draft');
    if (action !== 'unmount') expect(screen.queryByRole('button', { name: 'Stop hands-free' })).toBeNull();
  });

  it('is opt-in, persists settings, and never opens the microphone just by enabling it', () => {
    setup();
    expect((screen.getByRole('checkbox', { name: 'Hands-free auto-send' }) as HTMLInputElement).checked).toBe(false);
    enable(1000);
    expect(instances).toHaveLength(0);
    expect(localStorage.getItem('botdesk.handsFree')).toBe('true');
    expect(localStorage.getItem('botdesk.silenceMs')).toBe('1000');
    expect(screen.getByRole('slider').getAttribute('min')).toBe('500');
    expect(screen.getByRole('slider').getAttribute('max')).toBe('1000');
  });

  it.each([500, 1000])('sends once at %sms with finalized text, clears on success, and requires another mic action', async (ms) => {
    const { onSend, box } = setup();
    enable(ms);
    const rec = start();
    result(rec, 'Hello there');
    await act(async () => { await vi.advanceTimersByTimeAsync(ms - 1); });
    expect(onSend).not.toHaveBeenCalled();
    const lateEnd = rec.onend;
    await end(rec, 1);
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ text: 'Hello there', attachments: undefined, replyToId: undefined });
    expect(box.value).toBe('');
    act(() => lateEnd?.());
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(onSend).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeTruthy();
  });

  it('does not auto-send any preexisting typed draft', () => {
    const { onSend, box } = setup();
    fireEvent.change(box, { target: { value: 'Keep my typed draft' } });
    enable();
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    expect(instances).toHaveLength(0);
    expect(box.value).toBe('Keep my typed draft');
    expect(screen.getByRole('alert').textContent).toMatch(/typed draft/);
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([500, 1000])('auto-sends finalized speech after %sms without a speechend event or Send click', async (ms) => {
    const { onSend, box } = setup();
    enable(ms);
    const rec = start();
    rec.stop.mockImplementation(() => {
      result(rec, 'Book a table tonight');
      rec.onend?.();
    });
    act(() => rec.onspeechstart?.());
    result(rec, 'Book a table', false);
    await act(async () => { await vi.advanceTimersByTimeAsync(ms - 1); });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(rec.stop).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ text: 'Book a table tonight', attachments: undefined, replyToId: undefined });
    expect(box.value).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onSend).toHaveBeenCalledOnce();
  });

  it('never sends a provisional tail and keeps it for manual review', async () => {
    const { onSend, box } = setup();
    enable();
    const rec = start();
    result(rec, 'still incomplete', false);
    await end(rec);
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe('still incomplete');
    expect(screen.getByRole('alert').textContent).toMatch(/did not finalize/);
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'disable', 'duration', 'edit', 'unmount', 'hidden'] as const)('cancels autosend and invalidates saved callbacks on %s', async (action) => {
    const { onSend, box, unmount } = setup();
    enable();
    const rec = start();
    result(rec, 'Keep the draft');
    const lateResult = rec.onresult;
    const lateEnd = rec.onend;
    if (action === 'stop') fireEvent.click(screen.getByRole('button', { name: 'Stop dictation' }));
    if (action === 'disable') fireEvent.click(screen.getByRole('checkbox', { name: 'Hands-free auto-send' }));
    if (action === 'duration') fireEvent.change(screen.getByRole('slider'), { target: { value: '500' } });
    if (action === 'edit') fireEvent.change(box, { target: { value: 'Edited draft' } });
    if (action === 'unmount') unmount();
    if (action === 'hidden') {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
    }
    act(() => {
      lateResult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'Stale speech' }], { isFinal: true })] });
      lateEnd?.();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onSend).not.toHaveBeenCalled();
    expect(rec.stop).toHaveBeenCalledOnce();
    if (action !== 'unmount') expect(box.value).toBe(action === 'edit' ? 'Edited draft' : 'Keep the draft');
  });

  it.each(['network', 'not-allowed', 'service-not-allowed'])('retains the recognized draft and reports %s accurately', async (error) => {
    const { onSend, box } = setup();
    enable();
    const rec = start();
    result(rec, 'My recognized words', false);
    act(() => rec.onerror?.({ error }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(box.value).toBe('My recognized words');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain(error);
    if (error === 'network') expect(screen.getByRole('alert').textContent).not.toMatch(/permission|privacy/i);
  });

  it.each(['rejected', 'false'] as const)('retains a draft on %s send failure and prevents a duplicate while pending', async (kind) => {
    const { onSend, box } = setup();
    let finish: (() => void) | undefined;
    onSend.mockImplementation(() => new Promise<boolean>((resolve, reject) => {
      finish = () => kind === 'false' ? resolve(false) : reject(new Error('Send failed'));
    }));
    enable();
    const rec = start();
    result(rec, 'Retain on failure');
    await end(rec);
    expect(box.value).toBe('Retain on failure');
    expect((screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledOnce();
    await act(async () => { finish?.(); });
    expect(box.value).toBe('Retain on failure');
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('manual Send is an escape that cancels the scheduled automatic submission', async () => {
    const { onSend } = setup();
    enable();
    const rec = start();
    result(rec, 'Send this now');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await end(rec);
    expect(onSend).toHaveBeenCalledOnce();
    expect(rec.stop).toHaveBeenCalledOnce();
  });

  it('cancels when a starter or another store action replaces the draft', async () => {
    const { store, box, onSend } = setup();
    enable();
    const rec = start();
    result(rec, 'Recognized words');
    act(() => store.setState((s) => ({ ...s, ui: { ...s.ui, composer: { ...s.ui.composer, [KEY]: 'Selected starter' } } })));
    await end(rec);
    expect(box.value).toBe('Selected starter');
    expect(onSend).not.toHaveBeenCalled();
    expect(rec.stop).toHaveBeenCalledOnce();
  });

  it('stops Dragon audio before capture and cancels capture before a manual reply can play', async () => {
    const { playback, pause, audio } = playbackController();
    const { onSend, box } = setup(playback);
    await act(async () => { await playback.play('old-reply'); });
    enable();
    const rec = start();
    expect(pause).toHaveBeenCalledOnce();
    result(rec, 'My words');
    const lateResult = rec.onresult;
    await act(async () => { await playback.play('new-reply'); });
    expect(rec.stop).toHaveBeenCalledOnce();
    expect(audio).toHaveBeenCalledTimes(2);
    act(() => lateResult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'Dragon speaking' }], { isFinal: true })] }));
    await end(rec);
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe('My words');
    playback.close();
  });

  it('mute cancels capture and never silently rearms it', async () => {
    const { playback } = playbackController();
    const { onSend } = setup(playback);
    enable();
    const rec = start();
    result(rec, 'Keep this');
    act(() => playback.setAuto(false));
    await end(rec);
    expect(rec.stop).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    playback.close();
  });
});
