import { describe, expect, it } from 'vitest';
import type { RecordedStep } from '@botdesk/agent';
import type { HumanInputEvent, TargetDescription } from '@botdesk/shared';
import { click, press, typed } from './testing';
import {
  REDACTED,
  TraceBuilder,
  isTextField,
  sanitizeUrl,
  toRecordedTarget,
  type KeyMoment,
} from './trace';

const ORIGIN = 'https://app.example.com';
const page = (extra: Partial<TargetDescription>): TargetDescription => ({
  origin: ORIGIN,
  url: `${ORIGIN}/login?next=%2Fhome&token=abc123`,
  ...extra,
});

const TARGETS: Record<string, TargetDescription> = {
  '100,100': page({ tag: 'input', type: 'text', name: 'Username' }),
  '100,150': page({ tag: 'input', type: 'password', name: 'Password', isPassword: true }),
  '100,200': page({
    tag: 'button',
    type: 'submit',
    name: 'Sign in',
    isSubmit: true,
    formAction: `${ORIGIN}/session?csrf=zzz`,
  }),
  '100,250': page({ tag: 'input', type: 'text', name: 'Verification code' }),
  '100,300': page({ tag: 'input', type: 'text', name: 'Search' }),
  '200,150': page({ tag: 'button', name: 'Show password' }),
  '300,300': page({ tag: 'a', role: 'link', name: 'Pricing', href: `${ORIGIN}/pricing?utm=1#top` }),
  '400,400': page({ tag: 'div', role: 'textbox', name: 'Notes' }),
};

interface Harness {
  builder: TraceBuilder;
  moments: KeyMoment[];
  clock: { now: number };
  describeCalls: string[];
}

function harness(
  options: {
    targets?: Record<string, TargetDescription | null>;
    delay?: (x: number, y: number) => number;
    maxSteps?: number;
    maxQueue?: number;
    describeTimeoutMs?: number;
  } = {},
): Harness {
  const targets = options.targets ?? TARGETS;
  const moments: KeyMoment[] = [];
  const clock = { now: 1_000_000 };
  const describeCalls: string[] = [];
  const builder = new TraceBuilder({
    describe: async (x, y) => {
      describeCalls.push(`${x},${y}`);
      const wait = options.delay?.(x, y) ?? 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      return targets[`${x},${y}`] ?? null;
    },
    now: () => clock.now,
    onKeyMoment: (m) => moments.push(m),
    ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
    ...(options.maxQueue ? { maxQueue: options.maxQueue } : {}),
    describeTimeoutMs: options.describeTimeoutMs ?? 500,
  });
  builder.setStartUrl(`${ORIGIN}/login`);
  return { builder, moments, clock, describeCalls };
}

const feed = (h: Harness, ...events: (HumanInputEvent | HumanInputEvent[])[]): void => {
  for (const event of events.flat()) h.builder.push(event);
};

const kinds = (steps: RecordedStep[]): string[] => steps.map((s) => s.kind);

describe('clicks', () => {
  it('records a click (button down and up) with what was under the pointer, using the description from the moment of the press', async () => {
    const h = harness({ delay: () => 20 });
    feed(h, click(300, 300));
    const { steps } = await h.builder.finish();
    expect(steps).toEqual([
      {
        kind: 'click',
        target: {
          origin: ORIGIN,
          url: `${ORIGIN}/login`,
          tag: 'a',
          role: 'link',
          name: 'Pricing',
          href: `${ORIGIN}/pricing`,
        },
      },
    ]);
    expect(h.describeCalls).toEqual(['300,300']); // described once, at the press
  });

  it('records a touch tap (a single click event) the same way', async () => {
    const h = harness();
    feed(h, { type: 'mouse', action: 'click', x: 300, y: 300, button: 'left' });
    expect((await h.builder.finish()).steps).toHaveLength(1);
  });

  it('merges two quick clicks in the same place into a double click, but not slow or distant ones', async () => {
    const h = harness();
    feed(h, click(300, 300), click(301, 300));
    h.clock.now += 100;
    expect(kinds((await h.builder.finish()).steps)).toEqual(['double_click']);

    const slow = harness();
    feed(slow, click(300, 300));
    await slow.builder.idle();
    slow.clock.now += 2000;
    feed(slow, click(300, 300), { type: 'mouse', action: 'dblclick', x: 100, y: 100 });
    expect(kinds((await slow.builder.finish()).steps)).toEqual(['click', 'click', 'double_click']);
  });

  it('notes a drag, a right click and a middle click instead of pretending they were clicks', async () => {
    const h = harness();
    feed(
      h,
      { type: 'mouse', action: 'down', x: 300, y: 300, button: 'left' },
      { type: 'mouse', action: 'up', x: 500, y: 400, button: 'left' },
      { type: 'mouse', action: 'contextmenu', x: 300, y: 300, button: 'right' },
      { type: 'mouse', action: 'down', x: 300, y: 300, button: 'middle' },
      { type: 'mouse', action: 'up', x: 300, y: 300, button: 'middle' },
    );
    const { steps } = await h.builder.finish();
    expect(steps).toEqual([
      { kind: 'note', text: 'Drag the "Pricing" element to another place on the page.' },
      { kind: 'note', text: 'Right-click the "Pricing" control.' },
      { kind: 'note', text: 'Middle-click the "Pricing" control.' },
    ]);
  });

  it('keeps scrolling to one step per direction and ignores pointer moves', async () => {
    const h = harness();
    feed(
      h,
      { type: 'mouse', action: 'move', x: 5, y: 5 },
      { type: 'mouse', action: 'wheel', x: 5, y: 5, deltaX: 0, deltaY: 120 },
      { type: 'mouse', action: 'wheel', x: 5, y: 5, deltaX: 0, deltaY: 40 },
      { type: 'mouse', action: 'wheel', x: 5, y: 5, deltaX: 0, deltaY: -40 },
      { type: 'mouse', action: 'wheel', x: 5, y: 5, deltaX: 90, deltaY: 10 },
    );
    expect((await h.builder.finish()).steps).toEqual([
      { kind: 'scroll', direction: 'down' },
      { kind: 'scroll', direction: 'up' },
      { kind: 'scroll', direction: 'right' },
    ]);
  });
});

describe('typing into fields it can identify', () => {
  it('records the text typed after clicking a text field, merged into one step, with Backspace applied', async () => {
    const h = harness();
    feed(
      h,
      click(100, 300),
      typed('best desks'),
      press('Backspace'),
      press('Backspace'),
      typed('ks'),
      press('Enter'),
    );
    const { steps, stats } = await h.builder.finish();
    expect(steps.map((s) => (s.kind === 'type' ? s.text : s.kind))).toEqual([
      'click',
      'best desks',
      'key',
    ]);
    expect(steps[2]).toMatchObject({ kind: 'key', key: 'Enter', target: { name: 'Search' } });
    expect(stats).toMatchObject({ passwordChars: 0, unknownChars: 0, sensitiveChars: 0 });
  });

  it('treats a multi-character commit (paste, IME) like typing, and caps very long text', async () => {
    const h = harness();
    feed(h, click(100, 300), { type: 'text', text: 'x'.repeat(2000) });
    const { steps } = await h.builder.finish();
    const text = steps.find((s) => s.kind === 'type');
    expect(text?.kind === 'type' && text.text.length).toBe(500);
  });

  it('understands clients that send printable keys as key events', async () => {
    const h = harness();
    feed(h, click(100, 300), [
      { type: 'key', action: 'press', key: 'h' },
      { type: 'key', action: 'press', key: 'i' },
      { type: 'key', action: 'up', key: 'i' },
    ]);
    const { steps } = await h.builder.finish();
    expect(steps.at(-1)).toMatchObject({ kind: 'type', text: 'hi' });
  });

  it('records keyboard shortcuts and special keys, and ignores bare modifiers and cursor movement', async () => {
    const h = harness();
    feed(
      h,
      click(100, 300),
      press('Shift'),
      press('ArrowLeft'),
      press('Escape'),
      press('a', ['Control']),
      press('Tab', ['Shift']),
      press('F5'),
    );
    const { steps } = await h.builder.finish();
    expect(steps.slice(1)).toEqual([
      { kind: 'key', key: 'Escape', target: expect.objectContaining({ name: 'Search' }) },
      { kind: 'key', key: 'Control+a', target: expect.objectContaining({ name: 'Search' }) },
      { kind: 'key', key: 'Shift+Tab', target: expect.objectContaining({ name: 'Search' }) },
      { kind: 'key', key: 'F5' },
    ]);
  });

  it('knows contenteditable and ARIA text boxes are text fields, and buttons and checkboxes are not', () => {
    expect(isTextField({ origin: ORIGIN, url: ORIGIN, tag: 'div', role: 'textbox' })).toBe(true);
    expect(isTextField({ origin: ORIGIN, url: ORIGIN, tag: 'textarea' })).toBe(true);
    expect(isTextField({ origin: ORIGIN, url: ORIGIN, tag: 'input', type: 'email' })).toBe(true);
    expect(isTextField({ origin: ORIGIN, url: ORIGIN, tag: 'input', type: 'checkbox' })).toBe(
      false,
    );
    expect(isTextField({ origin: ORIGIN, url: ORIGIN, tag: 'button', type: 'submit' })).toBe(false);
  });
});

describe('secrets are never recorded', () => {
  const PASSWORD = 'Tr0ub4dor&3-horse-staple';

  it('drops everything typed into a password field and records only that a password was entered', async () => {
    const h = harness();
    feed(
      h,
      click(100, 100),
      typed('ada@example.com'),
      click(100, 150),
      typed(PASSWORD),
      press('Enter'),
    );
    const { steps, stats } = await h.builder.finish();
    expect(steps).toEqual([
      expect.objectContaining({
        kind: 'click',
        target: expect.objectContaining({ name: 'Username' }),
      }),
      {
        kind: 'type',
        target: expect.objectContaining({ name: 'Username' }),
        text: 'ada@example.com',
      },
      expect.objectContaining({
        kind: 'click',
        target: expect.objectContaining({ isPassword: true }),
      }),
      {
        kind: 'type',
        target: expect.objectContaining({ isPassword: true, name: 'Password' }),
        text: '',
      },
      expect.objectContaining({ kind: 'key', key: 'Enter' }),
    ]);
    expect(stats.passwordChars).toBe(PASSWORD.length);
    const json = JSON.stringify(steps);
    for (const fragment of [PASSWORD, 'Tr0ub', 'horse', 'staple', '&3-'])
      expect(json).not.toContain(fragment);
  });

  it('drops text typed when the focused field is unknown: right after Tab, after Enter, or with no click at all', async () => {
    const h = harness();
    feed(
      h,
      click(100, 100),
      typed('ada'),
      press('Tab'),
      typed(PASSWORD),
      press('Enter'),
      typed('another secret'),
      click(300, 300),
      typed('more'),
    );
    const { steps, stats } = await h.builder.finish();
    expect(kinds(steps)).toEqual(['click', 'type', 'key', 'note', 'key', 'note', 'click', 'note']);
    expect(
      steps
        .filter((s) => s.kind === 'note')
        .every((s) => s.kind === 'note' && /could not be identified|not recorded/.test(s.text)),
    ).toBe(true);
    expect(stats.unknownChars).toBe(PASSWORD.length + 'another secret'.length + 'more'.length);
    expect(JSON.stringify(steps)).not.toMatch(/Tr0ub|horse|another secret|more/);
  });

  it('drops typing when the computer cannot describe elements (no DOM), and records clicks without targets', async () => {
    const h = harness({ targets: {} });
    feed(h, click(100, 100), typed('ada@example.com'), click(100, 150), typed(PASSWORD));
    const { steps, stats } = await h.builder.finish();
    expect(kinds(steps)).toEqual(['click', 'note', 'click', 'note']);
    expect(steps[0]).toEqual({ kind: 'click' });
    expect(stats.unknownChars).toBe('ada@example.com'.length + PASSWORD.length);
    expect(JSON.stringify(steps)).not.toContain('ada@example.com');
  });

  it('replaces text typed into code, card and ID fields by a placeholder', async () => {
    const h = harness();
    feed(h, click(100, 250), typed('483920'));
    const { steps, stats } = await h.builder.finish();
    expect(steps.at(-1)).toEqual({
      kind: 'type',
      target: expect.objectContaining({ name: 'Verification code' }),
      text: REDACTED,
    });
    expect(stats.sensitiveChars).toBe(6);
    expect(JSON.stringify(steps)).not.toContain('483920');
  });

  it('replaces credential-looking text typed into an ordinary field', async () => {
    const h = harness();
    feed(h, click(100, 300), typed('ghp_0123456789abcdefghijklmnopqrstuvwxyz1234'));
    expect((await h.builder.finish()).steps.at(-1)).toMatchObject({ kind: 'type', text: REDACTED });

    const card = harness();
    feed(card, click(100, 300), typed('4111 1111 1111 1111'));
    expect((await card.builder.finish()).steps.at(-1)).toMatchObject({
      kind: 'type',
      text: REDACTED,
    });
  });

  it('removes query strings, fragments and token-like path parts from every address it keeps', async () => {
    const h = harness();
    h.builder.navigated(`${ORIGIN}/reset/${'a1B2c3D4'.repeat(5)}?token=abc#frag`);
    const { steps } = await h.builder.finish();
    expect(steps).toEqual([{ kind: 'navigate', url: `${ORIGIN}/reset/:token` }]);
    expect(sanitizeUrl('https://user:pw@host.example/path?q=1#x')).toBe(
      'https://host.example/path',
    );
    expect(sanitizeUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeUrl('about:blank')).toBeUndefined();
    expect(sanitizeUrl(undefined)).toBeUndefined();
    expect(toRecordedTarget(null)).toBeUndefined();
    expect(
      toRecordedTarget(page({ name: 'api key sk-abcdefghijklmnopqrstuvwxyz0123' }))?.name,
    ).toBeUndefined();
  });
});

describe('key moments (for the key frames)', () => {
  it('reports clicks and Enter, flags password focus and "show password" toggles as unsafe to photograph', async () => {
    const h = harness();
    feed(
      h,
      click(100, 100),
      click(100, 150),
      typed('secret value'),
      press('Enter'),
      click(200, 150),
      click(300, 300),
    );
    await h.builder.finish();
    expect(h.moments.map((m) => [m.kind, m.sensitive])).toEqual([
      ['click', false],
      ['click', true], // clicked into the password field
      ['enter', true], // Enter while the password field had focus
      ['click', true], // "Show password"
      ['click', false],
    ]);
    expect(h.moments.map((m) => m.stepIndex)).toEqual([0, 1, 3, 4, 5]);
  });
});

describe('navigation', () => {
  it('does not add a step for the page change a click or Enter caused, but does for a separate one', async () => {
    const h = harness();
    feed(h, click(100, 200));
    await h.builder.idle();
    h.clock.now += 500;
    h.builder.navigated(`${ORIGIN}/home?welcome=1`);
    await h.builder.idle();
    h.clock.now += 60_000;
    h.builder.navigated('https://docs.example.com/guide#intro');
    const { steps } = await h.builder.finish();
    expect(steps).toEqual([
      expect.objectContaining({ kind: 'click' }),
      { kind: 'navigate', url: 'https://docs.example.com/guide' },
    ]);
  });

  it('ignores the navigation to the page it started on and repeated navigations to the same address', async () => {
    const h = harness();
    h.builder.navigated(`${ORIGIN}/login?x=1`);
    h.builder.navigated('https://other.example.com/');
    h.builder.navigated('https://other.example.com/?again');
    expect((await h.builder.finish()).steps).toEqual([
      { kind: 'navigate', url: 'https://other.example.com/' },
    ]);
  });

  it('forgets what had focus when the page changes', async () => {
    const h = harness();
    feed(h, click(100, 300));
    await h.builder.idle();
    h.clock.now += 60_000;
    h.builder.navigated('https://other.example.com/');
    feed(h, typed('typed on a page we know nothing about'));
    const { steps } = await h.builder.finish();
    expect(steps.at(-1)).toMatchObject({ kind: 'note' });
  });
});

describe('robustness', () => {
  it('processes events strictly in order even when descriptions arrive in a different order', async () => {
    const h = harness({ delay: (x) => (x === 100 ? 60 : 0) });
    feed(h, click(100, 300), typed('abc'), click(300, 300));
    const { steps } = await h.builder.finish();
    expect(steps.map((s) => (s.kind === 'type' ? `type:${s.text}` : s.kind))).toEqual([
      'click',
      'type:abc',
      'click',
    ]);
  });

  it('treats a description that takes too long, or fails, as unknown', async () => {
    const slow = harness({ delay: () => 200, describeTimeoutMs: 20 });
    feed(slow, click(100, 100), typed('abc'));
    const result = await slow.builder.finish();
    expect(result.steps[0]).toEqual({ kind: 'click' });
    expect(result.stats.unknownChars).toBe(3);

    const failing = new TraceBuilder({ describe: () => Promise.reject(new Error('page closed')) });
    for (const event of [...click(1, 1), ...typed('x')]) failing.push(event);
    expect(kinds((await failing.finish()).steps)).toEqual(['click', 'note']);
  });

  it('stops adding steps after the limit and says so', async () => {
    const h = harness({ maxSteps: 5 });
    for (let i = 0; i < 20; i += 1)
      feed(h, click(300, 300), {
        type: 'mouse',
        action: 'wheel',
        x: 0,
        y: 0,
        deltaX: 0,
        deltaY: i % 2 === 0 ? 10 : -10,
      });
    const { steps, stats } = await h.builder.finish();
    expect(stats.truncated).toBe(true);
    expect(steps).toHaveLength(6);
    expect(steps.at(-1)).toMatchObject({
      kind: 'note',
      text: expect.stringContaining('longer than this skill can hold'),
    });
  });

  it('drops events when the queue is full and counts the characters as unrecorded', async () => {
    const h = harness({ maxQueue: 3, delay: () => 30 });
    feed(h, click(100, 100), typed('abcdef'));
    const { stats } = await h.builder.finish();
    expect(stats.droppedEvents).toBeGreaterThan(0);
    expect(stats.unknownChars).toBeGreaterThan(0);
  });

  it('survives malformed events', async () => {
    const h = harness();
    h.builder.push({ type: 'text', text: '' });
    h.builder.push({ type: 'mouse', action: 'down', x: Number.NaN, y: 3 });
    h.builder.push({ type: 'mouse', action: 'up', x: 3, y: 3 });
    h.builder.push({ type: 'key', action: 'press', key: '' });
    expect(Array.isArray((await h.builder.finish()).steps)).toBe(true);
  });
});
