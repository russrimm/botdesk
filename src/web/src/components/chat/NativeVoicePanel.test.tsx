// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NativeVoiceController } from './nativeVoice';
import { NativeVoicePanel, captionLines } from './NativeVoicePanel';

afterEach(cleanup);
describe('native voice disclosure and saved captions', () => {
  it('joins word-level fragments into one line per speaker turn', () => {
    const f = (id: string, speaker: 'user' | 'assistant', delta: string, start: number) => ({ id, speaker, delta, start_ms: start, end_ms: start + 10 });
    expect(captionLines([
      f('1', 'assistant', ' I', 10), f('2', 'assistant', ' can', 20), f('3', 'assistant', ' speak', 30), f('4', 'assistant', '.', 40),
      f('5', 'user', ' Okay', 50), f('6', 'user', ' thanks', 60),
    ]).map((l) => [l.speaker, l.text])).toEqual([['assistant', 'I can speak.'], ['user', 'Okay thanks']]);
  });
  it('starts collapsed on a small screen and opens with one tap', () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: false, media: query })) as typeof window.matchMedia;
    try {
      const controller = new NativeVoiceController('bot');
      render(<NativeVoicePanel controller={controller} capabilities={{
        enabled: true, model: 'gpt-live-1.1', voice: 'marin', preview: true, maxDurationMs: 300_000,
        personas: [{ id: 'assistant', name: 'Assistant', tagline: 'Friendly' }],
      }} beforeStart={() => {}} />);
      expect(screen.queryByRole('button', { name: /Call Assistant/ })).toBeNull();
      expect(screen.queryByText(/billable/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Place a voice call/ }));
      expect(screen.getByRole('button', { name: /Call Assistant/ })).toBeDefined();
      expect(screen.getByText(/billable/)).toBeDefined();
      controller.close();
    } finally {
      window.matchMedia = original;
    }
  });
  it('shows explicit Start and preview disclosure without starting microphone', () => {
    const controller = new NativeVoiceController('bot');
    const calls: string[] = [];
    render(<NativeVoicePanel controller={controller} capabilities={{
      enabled: true, model: 'gpt-live-1.1', voice: 'marin', preview: true, maxDurationMs: 300_000,
      personas: [{ id: 'comedian', name: 'Comedian', tagline: 'Clean, quick jokes' }, { id: 'brainstorm', name: 'Brainstorm partner', tagline: 'Builds on ideas' }],
    }} beforeStart={(persona) => calls.push(persona)} />);
    expect(screen.queryByText(/gpt-live|preview/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start voice' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Call Comedian/ }));
    expect(calls).toEqual(['comedian']);
    expect(screen.getByRole('button', { name: /Call Brainstorm partner/ })).toBeDefined();
    expect(controller.getSnapshot().status).toBe('idle');
    controller.close();
  });
});
