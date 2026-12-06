import { describe, expect, it } from 'vitest';
import { isModifierKey, normalizeKey, normalizeKeys, parseKeyChord } from './keys';

describe('normalizeKey', () => {
  it.each([
    ['CTRL', 'Control'],
    ['control', 'Control'],
    ['CMD', 'Meta'],
    ['command', 'Meta'],
    ['META', 'Meta'],
    ['ALT', 'Alt'],
    ['Shift', 'Shift'],
    ['ENTER', 'Enter'],
    ['return', 'Enter'],
    ['ESC', 'Escape'],
    ['Escape', 'Escape'],
    ['SPACE', ' '],
    [' ', ' '],
    ['BACKSPACE', 'Backspace'],
    ['DELETE', 'Delete'],
    ['TAB', 'Tab'],
    ['PAGEUP', 'PageUp'],
    ['page_down', 'PageDown'],
    ['ARROWLEFT', 'ArrowLeft'],
    ['arrow-right', 'ArrowRight'],
    ['Arrow Up', 'ArrowUp'],
    ['DOWN', 'ArrowDown'],
    ['f5', 'F5'],
    ['F12', 'F12'],
    ['a', 'a'],
    ['A', 'A'],
    ['-', '-'],
    ['_', '_'],
    ['+', '+'],
    ['KeyA', 'KeyA'],
    ['Digit1', 'Digit1'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeKey(input)).toBe(expected);
  });
});

describe('normalizeKeys', () => {
  it('lowercases a lone letter under Ctrl/Alt/Meta so Ctrl+A is not Ctrl+Shift+A', () => {
    expect(normalizeKeys(['CTRL', 'A'])).toEqual(['Control', 'a']);
    expect(normalizeKeys(['CMD', 'C'])).toEqual(['Meta', 'c']);
  });

  it('keeps case when Shift is part of the chord or no command modifier is held', () => {
    expect(normalizeKeys(['CTRL', 'SHIFT', 'P'])).toEqual(['Control', 'Shift', 'P']);
    expect(normalizeKeys(['SHIFT', 'A'])).toEqual(['Shift', 'A']);
    expect(normalizeKeys(['A'])).toEqual(['A']);
  });

  it('keeps modifier order as given (callers release in reverse)', () => {
    expect(normalizeKeys(['ALT', 'CTRL', 'DELETE'])).toEqual(['Alt', 'Control', 'Delete']);
  });
});

describe('parseKeyChord', () => {
  it.each([
    ['Enter', ['Enter']],
    ['Control+A', ['Control', 'A']],
    ['Control+Shift+P', ['Control', 'Shift', 'P']],
    ['Control++', ['Control', '+']],
    ['+', ['+']],
    ['  Alt+Tab ', ['Alt', 'Tab']],
  ])('%j', (chord, expected) => {
    expect(parseKeyChord(chord)).toEqual(expected);
  });
});

describe('isModifierKey', () => {
  it('recognizes modifiers', () => {
    expect(['Control', 'Alt', 'Shift', 'Meta'].every(isModifierKey)).toBe(true);
    expect(isModifierKey('a')).toBe(false);
  });
});
