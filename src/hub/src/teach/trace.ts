/**
 * Turns the raw input of a human demonstration into `RecordedStep`s for `draftSkillFromRecording`.
 *
 * Secrets never enter the trace. The builder only keeps typed text when it KNOWS which field is focused (a click whose
 * target `describeAt` described) and that field is an ordinary text field:
 *  - a password field: the characters are dropped on arrival and a single `type` step with `isPassword` is recorded;
 *  - a field that looks like a code, card or ID number: replaced by a placeholder;
 *  - focus we cannot know (after Tab or Enter, after a navigation, when the computer cannot describe elements): dropped and
 *    replaced by a note that something was typed.
 * Text that looks like a credential is replaced by a placeholder as well. URLs lose their query string and fragment.
 *
 * Events are processed strictly in order (descriptions are asynchronous), in memory only; nothing here persists.
 */
import type { RecordedStep, RecordedTarget } from '@botdesk/agent';
import { looksLikeCredential } from '@botdesk/agent';
import type { HumanInputEvent, TargetDescription } from '@botdesk/shared';
import { systemNow, truncate, withTimeout, type Now } from '../ports/features/util';

export const REDACTED = '[redacted]';
const MAX_TYPED_CHARS = 500;
const DRAG_DISTANCE_PX = 8;
const DOUBLE_CLICK_MS = 500;
/** A navigation this soon after a click or Enter is the result of that action, not a separate step. */
const NAVIGATION_FOLLOWS_MS = 3000;

const NON_TEXT_INPUTS = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'file',
  'image',
  'range',
  'color',
]);
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
/** Field names whose typed value must not be copied into a skill. */
const SENSITIVE_FIELD =
  /\b(?:otp|2fa|mfa|totp|passcode|pin|cvv|cvc|csc|security\s+code|verification\s+code|one[- ]time|authenticator|ssn|social\s+security|routing\s+number|account\s+number|card\s+number|iban|secret|api\s*key|private\s+key|recovery\s+code|backup\s+code)\b/i;
const REVEALS_SECRET =
  /\b(?:show|reveal|unmask|display|view)\b.{0,20}\b(?:password|passcode|pin|secret)\b|\b(?:password|passcode|pin|secret)\b.{0,20}\b(?:show|reveal|unmask|visible)\b/i;

export interface TraceStats {
  /** Characters typed into password fields; discarded on arrival. */
  passwordChars: number;
  /** Characters typed while the focused field was unknown; discarded. */
  unknownChars: number;
  /** Characters typed into code, card or ID fields; replaced by a placeholder. */
  sensitiveChars: number;
  /** Events dropped because the queue was full. */
  droppedEvents: number;
  /** True when the demonstration was longer than the step limit. */
  truncated: boolean;
}

export interface KeyMoment {
  kind: 'click' | 'enter';
  /** Index of the step that was just recorded. */
  stepIndex: number;
  /** True when a screenshot now could show a secret (password focus, "show password" toggles). */
  sensitive: boolean;
}

export interface TraceBuilderOptions {
  /** What is under a coordinate (`computer.describeAt`); resolve null when the backend cannot say. */
  describe: (x: number, y: number) => Promise<TargetDescription | null>;
  now?: Now;
  describeTimeoutMs?: number;
  /** Called from the processing chain after a click or Enter step was recorded. */
  onKeyMoment?: (moment: KeyMoment) => void;
  maxSteps?: number;
  maxQueue?: number;
}

type Focus =
  | { kind: 'none' }
  | { kind: 'unknown' }
  | { kind: 'field'; target: RecordedTarget; password: boolean; sensitive: boolean };

interface Typing {
  focus: Focus;
  text: string;
  chars: number;
}

/** Keep only http(s) origin + path: query strings and fragments carry tokens, and long path segments may be secrets. */
export function sanitizeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    const path = url.pathname
      .split('/')
      .map((segment) =>
        segment.length >= 32 && /^[A-Za-z0-9_-]+$/.test(segment) ? ':token' : segment,
      )
      .join('/');
    return truncate(`${url.origin}${path}`, 300, '');
  } catch {
    return undefined;
  }
}

function cleanText(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text || looksLikeCredential(text)) return undefined;
  return truncate(text, max);
}

export function toRecordedTarget(desc: TargetDescription | null): RecordedTarget | undefined {
  if (!desc) return undefined;
  const url = sanitizeUrl(desc.url);
  const href = sanitizeUrl(desc.href);
  const formAction = sanitizeUrl(desc.formAction);
  const name = cleanText(desc.name, 80);
  const text = cleanText(desc.text, 120);
  return {
    ...(desc.origin ? { origin: desc.origin } : {}),
    ...(url ? { url } : {}),
    ...(desc.tag ? { tag: desc.tag } : {}),
    ...(desc.role ? { role: desc.role } : {}),
    ...(name ? { name } : {}),
    ...(text ? { text } : {}),
    ...(desc.type ? { type: desc.type } : {}),
    ...(href ? { href } : {}),
    ...(formAction ? { formAction } : {}),
    ...(desc.isSubmit ? { isSubmit: true } : {}),
    ...(desc.isPassword ? { isPassword: true } : {}),
    ...(desc.isFileInput ? { isFileInput: true } : {}),
  };
}

/** Is this a control the keyboard types text into? */
export function isTextField(desc: TargetDescription): boolean {
  if (desc.isPassword) return true;
  const type = (desc.type ?? '').toLowerCase();
  if (desc.tag === 'textarea') return true;
  if (desc.tag === 'input') return !NON_TEXT_INPUTS.has(type);
  return desc.role !== undefined && TEXT_ROLES.has(desc.role);
}

const labelOf = (desc: TargetDescription): string =>
  [desc.name, desc.text].filter(Boolean).join(' ');

export class TraceBuilder {
  readonly #describe: TraceBuilderOptions['describe'];
  readonly #now: Now;
  readonly #timeout: number;
  readonly #onKeyMoment: ((moment: KeyMoment) => void) | undefined;
  readonly #maxSteps: number;
  readonly #maxQueue: number;
  readonly #steps: RecordedStep[] = [];
  readonly #stats: TraceStats = {
    passwordChars: 0,
    unknownChars: 0,
    sensitiveChars: 0,
    droppedEvents: 0,
    truncated: false,
  };
  #chain: Promise<void> = Promise.resolve();
  #queued = 0;
  #focus: Focus = { kind: 'unknown' };
  #typing: Typing | undefined;
  #down:
    | { x: number; y: number; at: number; target: Promise<TargetDescription | null> }
    | undefined;
  #lastClick: { x: number; y: number; at: number; index: number } | undefined;
  #lastActionAt = Number.NEGATIVE_INFINITY;
  #url: string | undefined;

  constructor(options: TraceBuilderOptions) {
    this.#describe = options.describe;
    this.#now = options.now ?? systemNow;
    this.#timeout = options.describeTimeoutMs ?? 3000;
    this.#onKeyMoment = options.onKeyMoment;
    this.#maxSteps = options.maxSteps ?? 300;
    this.#maxQueue = options.maxQueue ?? 5000;
  }

  /** The page the demonstration starts on (not a step: the draft says where to start). */
  setStartUrl(url: string | undefined): void {
    this.#url = sanitizeUrl(url);
  }

  push(event: HumanInputEvent): void {
    this.#enqueue(() => this.#handle(event), event.type === 'text' ? event.text.length : 0);
  }

  navigated(url: string): void {
    this.#enqueue(() => this.#navigated(url), 0);
  }

  /** Resolves when everything queued so far has been processed. */
  idle(): Promise<void> {
    return this.#chain;
  }

  /** What has been held back so far (accurate once `idle()` has resolved). */
  stats(): TraceStats {
    return { ...this.#stats };
  }

  /** Flush pending typing and hand over the steps. The builder is not usable afterwards. */
  async finish(): Promise<{ steps: RecordedStep[]; stats: TraceStats }> {
    await this.#chain;
    this.#flushTyping();
    if (this.#stats.truncated) {
      this.#steps.push({
        kind: 'note',
        text: 'The demonstration was longer than this skill can hold; the rest was not recorded.',
      });
    }
    return { steps: [...this.#steps], stats: { ...this.#stats } };
  }

  // --- queue ----------------------------------------------------------------

  #enqueue(work: () => Promise<void> | void, chars: number): void {
    if (this.#queued >= this.#maxQueue) {
      this.#stats.droppedEvents += 1;
      this.#stats.unknownChars += chars;
      return;
    }
    this.#queued += 1;
    this.#chain = this.#chain.then(async () => {
      try {
        await work();
      } catch {
        // A step that cannot be understood is skipped; recording continues.
      } finally {
        this.#queued -= 1;
      }
    });
  }

  async #describeAt(x: number, y: number): Promise<TargetDescription | null> {
    return (
      (await withTimeout(
        this.#describe(x, y).catch(() => null),
        this.#timeout,
      )) ?? null
    );
  }

  // --- steps ----------------------------------------------------------------

  #push(step: RecordedStep): number {
    if (this.#steps.length >= this.#maxSteps) {
      this.#stats.truncated = true;
      return this.#steps.length - 1;
    }
    this.#steps.push(step);
    return this.#steps.length - 1;
  }

  async #handle(event: HumanInputEvent): Promise<void> {
    if (event.type === 'text') return this.#text(event.text);
    if (event.type === 'key') {
      if (event.action === 'up') return;
      return this.#key(event.key, event.modifiers ?? []);
    }
    const { x, y } = event;
    switch (event.action) {
      case 'move':
        return;
      case 'wheel':
        this.#flushTyping();
        return this.#scroll(event.deltaX ?? 0, event.deltaY ?? 0);
      case 'down':
        // Describe the element NOW: by the time the button comes up the page may already be on its way elsewhere.
        this.#down = { x, y, at: this.#now(), target: this.#describeAt(x, y) };
        return;
      case 'up':
        return this.#up(x, y, event.button);
      case 'click':
        return this.#click(await this.#describeAt(x, y), x, y, 'click', event.button);
      case 'dblclick':
        return this.#click(await this.#describeAt(x, y), x, y, 'double_click', event.button);
      case 'contextmenu':
        return this.#click(await this.#describeAt(x, y), x, y, 'context', 'right');
    }
  }

  async #up(x: number, y: number, button: string | undefined): Promise<void> {
    const down = this.#down;
    this.#down = undefined;
    if (!down) return this.#click(await this.#describeAt(x, y), x, y, 'click', button);
    const target = await down.target;
    if (Math.hypot(x - down.x, y - down.y) > DRAG_DISTANCE_PX) {
      this.#flushTyping();
      const label = target ? cleanText(labelOf(target), 60) : undefined;
      this.#push({
        kind: 'note',
        text: `Drag ${label ? `the "${label}" element` : 'from here'} to another place on the page.`,
      });
      this.#lastActionAt = this.#now();
      return;
    }
    return this.#click(target, down.x, down.y, 'click', button);
  }

  #click(
    desc: TargetDescription | null,
    x: number,
    y: number,
    kind: 'click' | 'double_click' | 'context',
    button: string | undefined,
  ): void {
    this.#flushTyping();
    const target = toRecordedTarget(desc);
    const now = this.#now();
    this.#lastActionAt = now;
    const secretToggle = desc ? REVEALS_SECRET.test(labelOf(desc)) : false;

    if (kind === 'context' || (button !== undefined && button !== 'left')) {
      const label = target ? cleanText(labelOf(desc as TargetDescription), 60) : undefined;
      const verb = kind === 'context' || button === 'right' ? 'Right-click' : 'Middle-click';
      this.#push({
        kind: 'note',
        text: `${verb} ${label ? `the "${label}" control` : 'the control shown in the demonstration'}.`,
      });
      this.#focus = { kind: 'unknown' };
      return;
    }

    const previous = this.#lastClick;
    let index: number;
    if (
      previous &&
      now - previous.at <= DOUBLE_CLICK_MS &&
      Math.hypot(x - previous.x, y - previous.y) <= DRAG_DISTANCE_PX &&
      this.#steps[previous.index]?.kind === 'click'
    ) {
      this.#steps[previous.index] = { kind: 'double_click', ...(target ? { target } : {}) };
      index = previous.index;
    } else if (kind === 'double_click') {
      index = this.#push({ kind: 'double_click', ...(target ? { target } : {}) });
    } else {
      index = this.#push({ kind: 'click', ...(target ? { target } : {}) });
    }
    this.#lastClick = { x, y, at: now, index };

    // Where does the keyboard type now?
    if (!desc) this.#focus = { kind: 'unknown' };
    else if (isTextField(desc) && target) {
      this.#focus = {
        kind: 'field',
        target,
        password: desc.isPassword === true,
        sensitive: SENSITIVE_FIELD.test(labelOf(desc)),
      };
    } else this.#focus = { kind: 'none' };

    const sensitive =
      secretToggle ||
      (this.#focus.kind === 'field' && (this.#focus.password || this.#focus.sensitive));
    this.#onKeyMoment?.({ kind: 'click', stepIndex: index, sensitive });
  }

  #scroll(deltaX: number, deltaY: number): void {
    const vertical = Math.abs(deltaY) >= Math.abs(deltaX);
    const direction = vertical ? (deltaY >= 0 ? 'down' : 'up') : deltaX >= 0 ? 'right' : 'left';
    const last = this.#steps[this.#steps.length - 1];
    if (last?.kind === 'scroll' && last.direction === direction) return;
    this.#push({ kind: 'scroll', direction });
  }

  #text(text: string): void {
    if (!text) return;
    const focus = this.#focus;
    if (focus.kind === 'field' && focus.password) this.#stats.passwordChars += text.length;
    else if (focus.kind === 'field' && focus.sensitive) this.#stats.sensitiveChars += text.length;
    else if (focus.kind !== 'field') this.#stats.unknownChars += text.length;
    // Characters of a secret are never appended anywhere.
    const secret = focus.kind !== 'field' || focus.password || focus.sensitive;
    const typing = this.#typing && this.#typing.focus === focus ? this.#typing : undefined;
    if (!typing) {
      this.#flushTyping();
      this.#typing = {
        focus,
        text: secret ? '' : text.slice(0, MAX_TYPED_CHARS),
        chars: text.length,
      };
      return;
    }
    typing.chars += text.length;
    if (!secret && typing.text.length < MAX_TYPED_CHARS)
      typing.text = (typing.text + text).slice(0, MAX_TYPED_CHARS);
  }

  #flushTyping(): void {
    const typing = this.#typing;
    this.#typing = undefined;
    if (!typing || typing.chars === 0) return;
    const { focus } = typing;
    if (focus.kind !== 'field') {
      this.#push({
        kind: 'note',
        text: 'Some text was typed here. It was not recorded because the field could not be identified (it might have been a password). Ask the user for the value to enter.',
      });
      return;
    }
    if (focus.password) {
      this.#push({ kind: 'type', target: { ...focus.target, isPassword: true }, text: '' });
      return;
    }
    if (focus.sensitive || looksLikeCredential(typing.text)) {
      if (!focus.sensitive) this.#stats.sensitiveChars += typing.chars;
      this.#push({ kind: 'type', target: focus.target, text: REDACTED });
      return;
    }
    this.#push({ kind: 'type', target: focus.target, text: typing.text });
  }

  #key(key: string, modifiers: readonly string[]): void {
    const mod = modifiers.filter((m) => m === 'Control' || m === 'Meta' || m === 'Alt');
    if (['Shift', 'Control', 'Meta', 'Alt', 'CapsLock', 'Fn'].includes(key)) return;
    // A printable key from a client that sends key events instead of committed text.
    if (key.length === 1 && mod.length === 0) return this.#text(key);

    if (key === 'Backspace' && mod.length === 0) {
      const typing = this.#typing;
      if (
        typing &&
        typing.focus.kind === 'field' &&
        !typing.focus.password &&
        !typing.focus.sensitive
      ) {
        typing.text = typing.text.slice(0, -1);
        typing.chars = Math.max(0, typing.chars - 1);
      }
      return;
    }
    this.#flushTyping();
    const focusTarget = this.#focus.kind === 'field' ? this.#focus.target : undefined;
    if (
      [
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'Home',
        'End',
        'PageUp',
        'PageDown',
        'Delete',
        'Backspace',
      ].includes(key) &&
      mod.length === 0
    )
      return;

    const label = [
      ...mod,
      ...(modifiers.includes('Shift') && key.length > 1 ? ['Shift'] : []),
      key,
    ].join('+');
    const index = this.#push({
      kind: 'key',
      key: label,
      ...(focusTarget ? { target: focusTarget } : {}),
    });
    this.#lastActionAt = this.#now();
    if (key === 'Tab') this.#focus = { kind: 'unknown' };
    if (key === 'Enter') {
      const sensitive =
        this.#focus.kind === 'field' && (this.#focus.password || this.#focus.sensitive);
      this.#focus = { kind: 'unknown' };
      this.#onKeyMoment?.({ kind: 'enter', stepIndex: index, sensitive });
    }
  }

  #navigated(url: string): void {
    this.#flushTyping();
    this.#focus = { kind: 'unknown' };
    const clean = sanitizeUrl(url);
    if (!clean || clean === this.#url) return;
    this.#url = clean;
    if (this.#now() - this.#lastActionAt <= NAVIGATION_FOLLOWS_MS) return;
    this.#push({ kind: 'navigate', url: clean });
  }
}
