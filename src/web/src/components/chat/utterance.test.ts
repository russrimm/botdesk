import { afterEach, describe, expect, it, vi } from 'vitest';
import { silenceDuration, Utterance, type SpeechRecognitionLike, type SpeechResultEvent } from './utterance';

class Recognition implements SpeechRecognitionLike {
  lang = '';
  continuous = true;
  interimResults = true;
  start = vi.fn();
  stop = vi.fn();
  onresult: SpeechRecognitionLike['onresult'] = null;
  onerror: SpeechRecognitionLike['onerror'] = null;
  onend: SpeechRecognitionLike['onend'] = null;
  onspeechstart: SpeechRecognitionLike['onspeechstart'] = null;
  onspeechend: SpeechRecognitionLike['onspeechend'] = null;
}

function result(rec: Recognition, values: [string, boolean][], resultIndex = 0): void {
  rec.onresult?.({
    resultIndex,
    results: values.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })),
  } satisfies SpeechResultEvent);
}

function setup(ms = 750) {
  vi.useFakeTimers();
  const rec = new Recognition();
  const update = vi.fn();
  const done = vi.fn();
  const session = new Utterance(rec, ms, update, done);
  return { rec, update, done, session };
}

afterEach(() => vi.useRealTimers());

describe('hands-free utterance finalization', () => {
  it.each([500, 1000])('waits %sms from activity, requests finalization, then sends exactly once', (ms) => {
    const { rec, done } = setup(ms);
    vi.advanceTimersByTime(5000);
    expect(rec.stop).not.toHaveBeenCalled();
    result(rec, [['Hello', true]]);
    vi.advanceTimersByTime(ms - 1);
    expect(rec.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(rec.stop).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    const end = rec.onend;
    end?.();
    vi.advanceTimersByTime(0);
    expect(done).toHaveBeenCalledExactlyOnceWith('Hello', undefined);
    end?.();
    vi.runAllTimers();
    expect(done).toHaveBeenCalledOnce();
  });

  it('keeps listening while recognition progresses and resets inactivity on speech events', () => {
    const { rec, done } = setup(500);
    rec.onspeechstart?.();
    result(rec, [['Find', false]]);
    vi.advanceTimersByTime(499);
    result(rec, [['Find a', false]]);
    vi.advanceTimersByTime(499);
    rec.onspeechstart?.();
    vi.advanceTimersByTime(499);
    expect(rec.stop).not.toHaveBeenCalled();
    rec.onspeechend?.();
    vi.advanceTimersByTime(499);
    result(rec, [['Find a chair', true]]);
    vi.advanceTimersByTime(499);
    expect(rec.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(rec.stop).toHaveBeenCalledOnce();
    rec.onend?.();
    vi.advanceTimersByTime(0);
    expect(done).toHaveBeenCalledWith('Find a chair', undefined);
  });

  it.each([500, 1000])('finalizes after %sms of result inactivity when speechend never arrives', (ms) => {
    const { rec, done } = setup(ms);
    rec.onspeechstart?.();
    result(rec, [['Hello there', true]]);
    vi.advanceTimersByTime(ms - 1);
    expect(rec.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(rec.stop).toHaveBeenCalledOnce();
    rec.onend?.();
    vi.advanceTimersByTime(0);
    expect(done).toHaveBeenCalledExactlyOnceWith('Hello there', undefined);
  });

  it('waits for the final version after stop instead of sending an earlier final plus an interim tail', () => {
    const { rec, done, update } = setup(500);
    result(rec, [['Find a chair', true], ['under', false]]);
    vi.advanceTimersByTime(500);
    expect(done).not.toHaveBeenCalled();
    result(rec, [['Find a chair', true], ['under $100', true]], 1);
    expect(update).toHaveBeenLastCalledWith('Find a chair under $100', '');
    rec.onend?.();
    vi.advanceTimersByTime(499);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(done).toHaveBeenCalledWith('Find a chair under $100', undefined);
  });

  it('handles a natural service end without prematurely sending or rearming recognition', () => {
    const { rec, done } = setup(1000);
    result(rec, [['Hello', true]]);
    vi.advanceTimersByTime(200);
    rec.onend?.();
    vi.advanceTimersByTime(799);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(done).toHaveBeenCalledWith('Hello', undefined);
    expect(rec.start).not.toHaveBeenCalled();
    expect(rec.stop).not.toHaveBeenCalled();
  });

  it.each(['tail', ''])('never submits a final prefix while any unresolved interim remains (%s)', (tail) => {
    const { rec, done } = setup();
    result(rec, [['Prefix', true], [tail, false]]);
    rec.onend?.();
    vi.advanceTimersByTime(750);
    expect(done).toHaveBeenCalledWith(null, 'incomplete-result');
  });

  it('reports missing finalization without sending the provisional draft', () => {
    const { rec, done } = setup(500);
    result(rec, [['Keep this', false]]);
    vi.advanceTimersByTime(3500);
    expect(done).toHaveBeenCalledWith(null, 'finalization-timeout');
  });

  it('invalidates timers and saved service callbacks on cancellation', () => {
    const { rec, done, session, update } = setup();
    result(rec, [['Hello', true]]);
    const lateResult = rec.onresult;
    const lateEnd = rec.onend;
    session.detach();
    lateResult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'stale' }], { isFinal: true })] });
    lateEnd?.();
    vi.runAllTimers();
    expect(update).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    expect(rec.stop).not.toHaveBeenCalled();
  });

  it('does not send blank results or recognition failures', () => {
    const blank = setup();
    result(blank.rec, [[' ', true]]);
    blank.rec.onend?.();
    expect(blank.done).toHaveBeenCalledWith(null, undefined);
    const failed = setup();
    result(failed.rec, [['Hello', true]]);
    failed.rec.onerror?.({ error: 'network' });
    vi.runAllTimers();
    expect(failed.done).toHaveBeenCalledExactlyOnceWith(null, 'network');
  });

  it('clamps saved settings to the supported bounds and rejects invalid storage values', () => {
    expect([silenceDuration(1), silenceDuration(500), silenceDuration(1000), silenceDuration(2000)]).toEqual([500, 500, 1000, 1000]);
    expect([NaN, Infinity, '500', null, {}].map(silenceDuration)).toEqual([750, 750, 750, 750, 750]);
  });
});
