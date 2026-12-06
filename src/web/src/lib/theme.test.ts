// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { writeStorage } from './storage';
import { applyTheme } from './theme';

const initScript = readFileSync(resolve(import.meta.dirname, '..', '..', 'public', 'theme-init.js'), 'utf8');

const METAS =
  '<meta name="theme-color" content="#F4EFE6" media="(prefers-color-scheme: light)">' +
  '<meta name="theme-color" content="#14120E" media="(prefers-color-scheme: dark)">';

const metas = (): HTMLMetaElement[] => Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
const snapshot = (): { content: string | null; media: string | null }[] => metas().map((m) => ({ content: m.getAttribute('content'), media: m.getAttribute('media') }));

beforeEach(() => {
  document.head.innerHTML = METAS;
  document.documentElement.removeAttribute('data-theme');
  localStorage.clear();
});

describe('applyTheme', () => {
  it('keeps the light/dark theme-color pair intact for the system theme (first call too)', () => {
    applyTheme('system');
    expect(document.documentElement.getAttribute('data-theme')).toBe('system');
    expect(snapshot()).toEqual([
      { content: '#F4EFE6', media: '(prefers-color-scheme: light)' },
      { content: '#14120E', media: '(prefers-color-scheme: dark)' },
    ]);
  });

  it('forces one color for explicit themes and restores the pair when going back to system', () => {
    applyTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(snapshot()).toEqual([
      { content: '#14120E', media: null },
      { content: '#14120E', media: null },
    ]);
    applyTheme('light');
    expect(snapshot().map((s) => s.content)).toEqual(['#F4EFE6', '#F4EFE6']);
    applyTheme('system');
    expect(snapshot()).toEqual([
      { content: '#F4EFE6', media: '(prefers-color-scheme: light)' },
      { content: '#14120E', media: '(prefers-color-scheme: dark)' },
    ]);
  });
});

describe('theme-init.js (runs before first paint)', () => {
  const run = (): void => {
    new Function(initScript)();
  };

  it('applies a saved explicit theme using the exact format the app writes', () => {
    writeStorage('botdesk.theme', 'dark');
    run();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    writeStorage('botdesk.theme', 'light');
    run();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('leaves the system theme alone for "system", unknown values, or unreadable storage', () => {
    writeStorage('botdesk.theme', 'system');
    run();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    localStorage.setItem('botdesk.theme', '{not json');
    expect(run).not.toThrow();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    localStorage.setItem('botdesk.theme', '"purple"');
    run();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
});
