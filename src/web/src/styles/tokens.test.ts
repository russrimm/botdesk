import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (name: string): string => readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');
const tokensCss = read('tokens.css');

type Tokens = Record<string, string>;

function declarations(block: string): Tokens {
  const out: Tokens = {};
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[match[1] as string] = (match[2] as string).trim();
  return out;
}

/** The body of the first rule whose selector line starts with `selector`, with nested braces balanced. */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`Selector not found: ${selector}`);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`Unbalanced braces after ${selector}`);
}

const light = declarations(ruleBody(tokensCss, ':root {'));
const darkOverrides = declarations(ruleBody(tokensCss, ":root[data-theme='dark']"));
const systemBlock = ruleBody(tokensCss, '@media (prefers-color-scheme: dark)');
const systemOverrides = declarations(ruleBody(systemBlock, ":root[data-theme='system']"));

const themes: Record<string, Tokens> = {
  light,
  dark: { ...light, ...darkOverrides },
  'system (dark)': { ...light, ...systemOverrides },
};

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

const channel = (v: number): number => {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const SURFACES = ['--paper', '--paper-2', '--surface', '--surface-2', '--surface-3'];

/** [foreground, background, minimum ratio, what it is]. 4.5 = WCAG AA body text, 3 = large text / UI components. */
const PAIRS: [string, string, number, string][] = [
  ...SURFACES.flatMap((bg): [string, string, number, string][] => [
    ['--ink', bg, 4.5, 'primary text'],
    ['--ink-2', bg, 4.5, 'secondary text'],
    ['--ink-3', bg, 4.5, 'tertiary text and placeholders'],
    ['--accent', bg, 4.5, 'links and accent text'],
    ['--danger', bg, 4.5, 'error text'],
  ]),
  ['--accent-ink', '--accent', 4.5, 'primary button label'],
  ['--accent-ink', '--accent-hover', 4.5, 'primary button label (hover)'],
  ['--accent-soft-ink', '--accent-soft', 4.5, 'accent chip'],
  ['--danger-ink', '--danger', 4.5, 'danger button label'],
  ['--danger-soft-ink', '--danger-soft', 4.5, 'danger chip'],
  ['--warn-soft-ink', '--warn-soft', 4.5, 'warning chip'],
  ['--ok-soft-ink', '--ok-soft', 4.5, 'success chip'],
  ['--info-soft-ink', '--info-soft', 4.5, 'info chip'],
  ['--human-ink', '--human', 4.5, 'needs-you badge'],
  ['--human-soft-ink', '--human-soft', 4.5, 'needs-you chip'],
  ['--ink', '--accent-soft', 4.5, 'text on accent tint'],
  ['--ink', '--human-soft', 4.5, 'text on needs-you tint'],
  ['--control-line', '--surface', 3, 'input, switch and composer borders (non-text contrast)'],
  ['--control-line', '--surface-2', 3, 'control borders on a raised surface'],
  ['--control-line', '--surface-3', 3, 'control borders on a sunken surface'],
  ['--control-line', '--paper', 3, 'control borders on the page background'],
  ['--accent', '--surface', 3, 'focus ring'],
  ['--human', '--surface', 3, 'needs-you accent'],
];

describe('design tokens', () => {
  it('defines every token the pairs refer to, in every theme', () => {
    for (const [name, tokens] of Object.entries(themes)) {
      for (const [fg, bg] of PAIRS) {
        expect(tokens[fg], `${name}: ${fg}`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(tokens[bg], `${name}: ${bg}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  it('keeps the dark overrides identical for [data-theme=dark] and the system dark media query', () => {
    expect(systemOverrides).toEqual(darkOverrides);
  });

  for (const [name, tokens] of Object.entries(themes)) {
    it(`${name} theme: every text and control pair meets WCAG AA (4.5:1 text, 3:1 non-text)`, () => {
      const failures = PAIRS.flatMap(([fg, bg, min, label]) => {
        const ratio = contrast(tokens[fg] as string, tokens[bg] as string);
        return ratio >= min ? [] : [`${fg} ${tokens[fg]} on ${bg} ${tokens[bg]} (${label}) = ${ratio.toFixed(2)}, needs ${min}`];
      });
      expect(failures).toEqual([]);
    });
  }
});

describe('motion and layout safety nets', () => {
  const css = ['tokens.css', 'base.css', 'ui.css', 'shell.css', 'chat.css', 'computer.css', 'pages.css'].map(read).join('\n');

  it('honors prefers-reduced-motion by turning animations and transitions off', () => {
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(block).toMatch(/animation-duration:\s*0(\.0*1)?ms/);
    expect(block).toMatch(/transition-duration:\s*0(\.0*1)?ms/);
  });

  it('has visible keyboard focus styles', () => {
    expect(css).toMatch(/:focus-visible/);
  });

  it('respects safe-area insets for installed phone use', () => {
    expect(tokensCss).toContain('env(safe-area-inset-bottom');
    expect(css).toMatch(/var\(--safe-bottom\)/);
  });
});
