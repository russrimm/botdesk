import { describe, expect, it, vi } from 'vitest';
import { SpeechPlayback, type AudioPlayer } from './speechPlayback';

function setup(play: () => Promise<void> = async () => {}) {
  const requests: string[] = [];
  const revoked: string[] = [];
  let pauses = 0;
  const controller = new SpeechPlayback({
    load: async (id) => { requests.push(id); return new Blob(['fake-mp3'], { type: 'audio/mpeg' }); },
    createUrl: () => 'blob:voice',
    revokeUrl: (url) => revoked.push(url),
    audio: () => ({ play, pause: () => { pauses++; }, onended: null, onerror: null } satisfies AudioPlayer),
  }, true);
  return { controller, requests, revoked, pauses: () => pauses };
}

describe('chat speech playback', () => {
  it.each([true, false])('finishes a continuous turn only after its matching reply (speech=%s)', async (auto) => {
    const player: AudioPlayer = { play: async () => {}, pause: () => {}, onended: null, onerror: null };
    const controller = new SpeechPlayback({
      load: async () => new Blob(['reply']), createUrl: () => 'blob:reply', revokeUrl: () => {}, audio: () => player,
    }, auto);
    const finished = vi.fn();
    controller.expectReply('question', controller.beginTurn(), finished);
    await controller.observe([{ id: 'other', authorKind: 'bot', replyToId: 'other-question' }]);
    expect(finished).not.toHaveBeenCalled();
    await controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
    if (auto) {
      expect(finished).not.toHaveBeenCalled();
      if (player.onended) Reflect.apply(player.onended, player, [new Event('ended')]);
    }
    expect(finished).toHaveBeenCalledExactlyOnceWith(true);
    await controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
    expect(finished).toHaveBeenCalledOnce();
    controller.close();
  });

  it.each(['stop', 'error', 'replay'] as const)('cancels continuous turn completion on %s', async (action) => {
    const player: AudioPlayer = { play: async () => {}, pause: () => {}, onended: null, onerror: null };
    const controller = new SpeechPlayback({
      load: async () => new Blob(['reply']), createUrl: () => 'blob:reply', revokeUrl: () => {}, audio: () => player,
    }, true);
    const finished = vi.fn();
    controller.expectReply('question', controller.beginTurn(), finished);
    await controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
    const lateEnd = player.onended;
    if (action === 'stop') controller.stop();
    if (action === 'error') player.onerror?.(new Event('error'));
    if (action === 'replay') await controller.play('old');
    if (lateEnd) Reflect.apply(lateEnd, player, [new Event('ended')]);
    expect(finished).toHaveBeenCalledExactlyOnceWith(false);
    controller.close();
  });

  it('completes text-only turns without synthesizing when speech is unavailable', async () => {
    const { controller, requests } = setup();
    const finished = vi.fn();
    controller.expectReply('question', controller.beginTurn(), finished, false);
    await controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
    expect(requests).toEqual([]);
    expect(finished).toHaveBeenCalledExactlyOnceWith(true);
    controller.close();
  });

  it('ends a continuous session when playback is blocked', async () => {
    const { controller } = setup(async () => { throw new DOMException('Blocked', 'NotAllowedError'); });
    const finished = vi.fn();
    controller.expectReply('question', controller.beginTurn(), finished);
    await controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
    expect(finished).toHaveBeenCalledExactlyOnceWith(false);
    expect(controller.getSnapshot().status).toBe('error');
    controller.close();
  });

  it('bounds a missing reply and never resumes after a late arrival', async () => {
    vi.useFakeTimers();
    try {
      const { controller, requests } = setup();
      const finished = vi.fn();
      controller.expectReply('question', controller.beginTurn(), finished);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(finished).toHaveBeenCalledExactlyOnceWith(false);
      expect(controller.getSnapshot().error).toMatch(/did not finish/);
      await controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
      expect(requests).toEqual([]);
      controller.close();
    } finally { vi.useRealTimers(); }
  });

  it('invalidates pending synthesis before capture, so its late audio cannot feed back', async () => {
    let finish: ((blob: Blob) => void) | undefined;
    const audio = vi.fn(() => ({ play: async () => {}, pause: () => {}, onended: null, onerror: null }));
    const controller = new SpeechPlayback({
      load: () => new Promise<Blob>((resolve) => { finish = resolve; }),
      createUrl: () => 'blob:reply', revokeUrl: () => {}, audio,
    }, true);
    const pending = controller.play('old');
    const cancelCapture = vi.fn();
    const release = controller.beginCapture(cancelCapture);
    finish?.(new Blob(['late']));
    await pending;
    expect(audio).not.toHaveBeenCalled();
    expect(cancelCapture).not.toHaveBeenCalled();
    release();
    controller.close();
    expect(cancelCapture).not.toHaveBeenCalled();
  });

  it('cancels capture synchronously before even creating a new audio player', async () => {
    const order: string[] = [];
    const controller = new SpeechPlayback({
      load: async () => new Blob(['reply']),
      createUrl: () => 'blob:reply', revokeUrl: () => {},
      audio: () => { order.push('audio'); return { play: async () => {}, pause: () => {}, onended: null, onerror: null }; },
    }, true);
    controller.beginCapture(() => order.push('cancel capture'));
    await controller.play('reply');
    expect(order).toEqual(['cancel capture', 'audio']);
    controller.close();
  });

  it('only autoplays the expected new bot reply, once, and reuses audio for manual replay', async () => {
    const { controller, requests, revoked } = setup();
    const reply = { id: 'reply', authorKind: 'bot' as const, replyToId: 'question' };
    controller.observe([reply]);
    expect(requests).toEqual([]);
    const turn = controller.beginTurn();
    controller.expectReply('question', turn);
    controller.observe([{ ...reply, replyToId: 'old-question' }]);
    expect(requests).toEqual([]);
    await controller.observe([reply]);
    expect(controller.getSnapshot().status).toBe('playing');
    controller.observe([reply]);
    await controller.play('reply');
    expect(requests).toEqual(['reply']);
    controller.close();
    expect(revoked).toEqual(['blob:voice']);
  });

  it('muting cancels expected replies and stops active playback', async () => {
    const { controller, requests, pauses } = setup();
    const turn = controller.beginTurn();
    controller.expectReply('question', turn);
    controller.setAuto(false);
    controller.observe([{ id: 'reply', authorKind: 'bot', replyToId: 'question' }]);
    expect(requests).toEqual([]);
    await controller.play('reply');
    controller.stop();
    expect(pauses()).toBeGreaterThan(0);
    expect(controller.getSnapshot().status).toBe('idle');
    controller.close();
  });

  it('does not play stale audio after a new turn or navigation', async () => {
    let resolve: ((blob: Blob) => void) | undefined;
    let created = 0;
    const controller = new SpeechPlayback({
      load: () => new Promise<Blob>((done) => { resolve = done; }),
      createUrl: () => { created++; return 'blob:stale'; },
      revokeUrl: () => {},
      audio: () => { throw new Error('must not play stale audio'); },
    }, true);
    const pending = controller.play('old');
    controller.beginTurn();
    resolve?.(new Blob(['old']));
    await pending;
    expect(created).toBe(0);
    expect(controller.getSnapshot().status).toBe('idle');
    controller.close();
  });

  it('shows a manual-play recovery for autoplay rejection and keeps the reply selected', async () => {
    const { controller } = setup(async () => { throw new DOMException('Gesture required', 'NotAllowedError'); });
    await controller.play('reply');
    expect(controller.getSnapshot()).toMatchObject({ status: 'error', messageId: 'reply' });
    expect(controller.getSnapshot().error).toMatch(/play|playback/i);
    controller.close();
  });

  it('keeps late send completions from arming autoplay after mute or a newer turn', async () => {
    const { controller, requests } = setup();
    const old = controller.beginTurn();
    controller.beginTurn();
    controller.expectReply('old-question', old);
    controller.observe([{ id: 'old-reply', authorKind: 'bot', replyToId: 'old-question' }]);
    expect(requests).toEqual([]);
    controller.close();
  });
});
