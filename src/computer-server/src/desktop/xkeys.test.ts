import { describe, expect, it } from 'vitest';
import { domKeyToX, toXChord, toXKey } from './xkeys';

describe('X key names', () => {
  it('maps Playwright-style names to keysyms', () => {
    expect(['Control', 'Shift', 'Alt', 'Meta', 'Enter', 'Escape', 'Backspace', 'ArrowLeft', 'PageDown', ' '].map(toXKey)).toEqual([
      'ctrl',
      'shift',
      'alt',
      'super',
      'Return',
      'Escape',
      'BackSpace',
      'Left',
      'Next',
      'space',
    ]);
  });

  it('spells punctuation as keysym names and passes letters, digits and function keys through', () => {
    expect(['+', '-', '/', '@', '_', '~', 'a', 'Z', '7', 'F5'].map(toXKey)).toEqual(['plus', 'minus', 'slash', 'at', 'underscore', 'asciitilde', 'a', 'Z', '7', 'F5']);
  });

  it('builds chords with aliases, lowercases single capitals under a command modifier and splits "Ctrl+Shift+P"', () => {
    expect(toXChord(['CTRL', 'A'])).toBe('ctrl+a');
    expect(toXChord(['CTRL', 'SHIFT', 'T'])).toBe('ctrl+shift+T');
    expect(toXChord(['Ctrl+Shift+P'])).toBe('ctrl+shift+P');
    expect(toXChord(['ENTER'])).toBe('Return');
    expect(toXChord(['alt', 'F4'])).toBe('alt+F4');
    expect(toXChord(['Control', '+'])).toBe('ctrl+plus');
  });

  it('maps DOM key values of human input', () => {
    expect(domKeyToX('ArrowDown')).toBe('Down');
    expect(domKeyToX('Control')).toBe('ctrl');
    expect(domKeyToX('A')).toBe('A');
    expect(domKeyToX(' ')).toBe('space');
  });
});
