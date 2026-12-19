// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '@botdesk/shared';
import { group, ledger, scout } from '../../../test/fixtures';
import { byId, renderApp } from '../../../test/helpers';
import { mentionOptions } from '../../lib/handle';
import { botKey } from '../../store/state';
import { Composer, getSpeechRecognition } from './Composer';

const KEY = botKey(scout.id);

function setup(extra: { replyTo?: { id: string; name: string; snippet: string } | null; inGroup?: boolean; attachmentsAllowed?: boolean } = {}) {
  const onSend = vi.fn();
  const onCancelReply = vi.fn();
  const view = renderApp(
    <Composer
      convKey={KEY}
      placeholder="Message Scout"
      mentionOptions={mentionOptions([scout, ledger], [group()], extra.inGroup ?? false)}
      replyTo={extra.replyTo ?? null}
      onCancelReply={onCancelReply}
      onSend={onSend}
      attachmentsAllowed={extra.attachmentsAllowed ?? true}
    />,
    { state: { bots: byId([scout, ledger]), groups: byId([group()]) } },
  );
  const box = screen.getByRole('textbox', { name: 'Message Scout' }) as HTMLTextAreaElement;
  return { ...view, onSend, onCancelReply, box };
}

const fileInput = (): HTMLInputElement => document.querySelector('input[type="file"]') as HTMLInputElement;

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'SpeechRecognition');
  Reflect.deleteProperty(window, 'webkitSpeechRecognition');
});

describe('Composer sending', () => {
  it('keeps Send disabled until there is something to send, then sends trimmed text and clears', async () => {
    const user = userEvent.setup();
    const { onSend, box, store } = setup();
    const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await user.type(box, '   ');
    expect(send.disabled).toBe(true);
    await user.type(box, '  Find the best chair  ');
    expect(send.disabled).toBe(false);
    await user.click(send);
    expect(onSend).toHaveBeenCalledWith({ text: 'Find the best chair', attachments: undefined, replyToId: undefined });
    expect(box.value).toBe('');
    expect(store.getState().ui.composer[KEY]).toBe('');
  });

  it('sends the trimmed text on Enter and leaves no line break behind', async () => {
    const user = userEvent.setup();
    const { onSend, box, store } = setup();
    await user.type(box, '  Find the best chair  {Enter}');
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith({ text: 'Find the best chair', attachments: undefined, replyToId: undefined });
    expect(box.value).toBe('');
    expect(store.getState().ui.composer[KEY]).toBe('');
  });

  it('inserts a line break at the caret on Ctrl+Enter, replaces a selection, and keeps the caret after the break', async () => {
    const user = userEvent.setup();
    const { onSend, box, store } = setup();
    await user.type(box, 'one two');
    box.setSelectionRange(3, 3);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(box.value).toBe('one\n two');
    expect(store.getState().ui.composer[KEY]).toBe('one\n two');
    expect([box.selectionStart, box.selectionEnd]).toEqual([4, 4]);

    await user.clear(box);
    await user.type(box, 'one two');
    box.setSelectionRange(3, 4);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(box.value).toBe('one\ntwo');
    expect([box.selectionStart, box.selectionEnd]).toEqual([4, 4]);

    // Typing continues at the caret, not at the end.
    await user.keyboard('X');
    expect(box.value).toBe('one\nXtwo');
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(['Control', 'Meta', 'Shift', 'Alt'])('treats %s+Enter as exactly one line break, never a send', async (modifier) => {
    const user = userEvent.setup();
    const { onSend, box } = setup();
    await user.type(box, 'ab');
    box.setSelectionRange(1, 1);
    await user.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
    expect(box.value).toBe('a\nb');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('collapses a selected line break to a caret after it, even though the text does not change', async () => {
    const user = userEvent.setup();
    const { box } = setup();
    await user.type(box, 'a');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await user.type(box, 'b');
    box.setSelectionRange(1, 2);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(box.value).toBe('a\nb');
    expect([box.selectionStart, box.selectionEnd]).toEqual([2, 2]);
    await user.keyboard('X');
    expect(box.value).toBe('a\nXb');
  });

  it('scrolls the box to the caret only when a line break lands below the visible lines', async () => {
    const user = userEvent.setup();
    const { box } = setup();
    await user.type(box, 'one two');
    // jsdom has no layout: fake a 100px box over 400px of text, and 300px of text up to the caret.
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 100 });
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 400 });
    const heightToCaret = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
    box.setSelectionRange(3, 3);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(box.scrollTop).toBe(200);

    heightToCaret.mockReturnValue(250);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(box.scrollTop).toBe(200);
  });

  it('does nothing on Enter when there is nothing to send, without adding a line break', async () => {
    const user = userEvent.setup();
    const { onSend, box } = setup();
    await user.click(box);
    await user.keyboard('{Enter}');
    expect(box.value).toBe('');
    await user.type(box, '   {Enter}');
    expect(box.value).toBe('   ');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('sends on Enter when only an attachment is waiting', async () => {
    const user = userEvent.setup();
    const { onSend, box } = setup();
    await user.upload(fileInput(), new File(['hello notes'], 'notes.txt', { type: 'text/plain' }));
    await screen.findByRole('list', { name: 'Attachments' });
    await user.type(box, '{Enter}');
    expect(onSend).toHaveBeenCalledWith({
      text: '',
      attachments: [{ name: 'notes.txt', mime: 'text/plain', dataBase64: btoa('hello notes') }],
      replyToId: undefined,
    });
    expect(box.value).toBe('');
    expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull();
  });

  it('leaves an Enter that confirms an IME composition to the IME', async () => {
    const user = userEvent.setup();
    const { onSend, box } = setup();
    await user.type(box, 'にほん');
    // Chrome flags the confirming Enter as composing; Safari reports it after compositionend, as keyCode 229.
    expect(fireEvent.keyDown(box, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe('にほん');
    await user.keyboard('{Enter}');
    expect(onSend.mock.calls[0]?.[0]).toMatchObject({ text: 'にほん' });
  });

  it('shows the reply context, sends replyToId, and clears the reply', async () => {
    const user = userEvent.setup();
    const { onSend, onCancelReply, box } = setup({ replyTo: { id: 'm1', name: 'Scout', snippet: 'Here are the options' } });
    expect(screen.getByText(/Replying to/).textContent).toContain('Scout: Here are the options');
    await user.type(box, 'Pick the second one');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith({ text: 'Pick the second one', attachments: undefined, replyToId: 'm1' });
    expect(onCancelReply).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel reply' }));
    expect(onCancelReply).toHaveBeenCalledTimes(2);
  });
});

describe('Composer mentions', () => {
  it('opens suggestions on @, filters as you type, and inserts the handle with Enter', async () => {
    const user = userEvent.setup();
    const { onSend, box } = setup();
    await user.type(box, 'ask @Le');
    const list = screen.getByRole('listbox', { name: 'Mention suggestions' });
    const options = within(list).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['@LedgerProFinance']);
    expect(box.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    await user.keyboard('{Enter}');
    expect(box.value).toBe('ask @LedgerPro ');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    await user.type(box, 'check invoices{Enter}');
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toMatchObject({ text: 'ask @LedgerPro check invoices' });
  });

  it('inserts a line break instead of a mention on Ctrl+Enter', async () => {
    const user = userEvent.setup();
    const { onSend, box } = setup();
    await user.type(box, 'ask @Le');
    expect(screen.getByRole('listbox')).toBeTruthy();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(box.value).toBe('ask @Le\n');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('lists every Bot and group for a bare @, supports arrow keys, mouse selection and Escape', async () => {
    const user = userEvent.setup();
    const { box } = setup();
    await user.type(box, '@');
    const names = within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent);
    expect(names).toEqual(['@ScoutResearch', '@LedgerProFinance', '@OpscrewGroup']);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getAllByRole('option')[2]?.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowUp}');
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box.value).toBe('@');

    await user.clear(box);
    await user.type(box, 'hey @');
    fireEvent.mouseDown(screen.getByRole('option', { name: /@Opscrew/ }));
    expect(box.value).toBe('hey @Opscrew ');
  });

  it('adds @everyone only inside groups, and ignores @ in the middle of a word', async () => {
    const user = userEvent.setup();
    const { box } = setup({ inGroup: true });
    await user.type(box, '@ev');
    expect(within(screen.getByRole('listbox')).getByRole('option').textContent).toContain('@everyone');
    await user.clear(box);
    await user.type(box, 'write to sam@exam');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('Composer hint', () => {
  it('does not offer to attach files where attachments are not allowed (Fast chat)', () => {
    const { container } = setup({ attachmentsAllowed: false });
    expect(container.querySelector('.composer__hint--keys')?.textContent).toBe('@ to mention a Bot');
  });
  it('teaches Enter to send and Ctrl+Enter (⌘ on a Mac) for a new line once there is text', async () => {
    const user = userEvent.setup();
    const { box, container } = setup();
    const hint = (): string | null | undefined => container.querySelector('.composer__hint--keys')?.textContent;
    expect(hint()).toBe('@ to mention a Bot · drop or paste files to attach');
    await user.type(box, 'hi');
    expect(hint()).toBe('Enter to send · Ctrl + Enter for a new line · @ to mention');
    expect(box.getAttribute('enterkeyhint')).toBe('send');

    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
    await user.type(box, '!');
    expect(hint()).toBe('Enter to send · ⌘ + Enter for a new line · @ to mention');
  });
});

describe('Composer attachments', () => {
  it('attaches picked files, lets the user remove them, and sends them as base64', async () => {
    const user = userEvent.setup();
    const { onSend } = setup();
    const notes = new File(['hello notes'], 'notes.txt', { type: 'text/plain' });
    const photo = new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' });
    await user.upload(fileInput(), [notes, photo]);
    const list = await screen.findByRole('list', { name: 'Attachments' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    await user.click(within(list).getByRole('button', { name: 'Remove photo.png' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    // Files alone are enough to send.
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith({
      text: '',
      attachments: [{ name: 'notes.txt', mime: 'text/plain', dataBase64: btoa('hello notes') }],
      replyToId: undefined,
    });
    expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull();
  });

  it('accepts pasted and dropped files', async () => {
    const { box, container } = setup();
    const pasted = new File(['p'], 'pasted.png', { type: 'image/png' });
    fireEvent.paste(box, { clipboardData: { files: [pasted] } });
    expect(await screen.findByText(/pasted\.png/)).toBeTruthy();
    const dropped = new File(['d'], 'dropped.pdf', { type: 'application/pdf' });
    const composer = container.querySelector('.composer') as HTMLElement;
    fireEvent.drop(composer, { dataTransfer: { files: [dropped], types: ['Files'] } });
    expect(await screen.findByText(/dropped\.pdf/)).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Attachments' })).getAllByRole('listitem')).toHaveLength(2);
  });

  it('refuses files over the size limit and more than the file limit', async () => {
    const user = userEvent.setup({ applyAccept: false });
    setup();
    const big = new File(['x'], 'big.bin');
    Object.defineProperty(big, 'size', { value: LIMITS.mail.maxAttachmentBytes + 1 });
    await user.upload(fileInput(), big);
    expect((await screen.findByRole('alert')).textContent).toMatch(/big\.bin is larger than/);
    expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull();

    const many = Array.from({ length: LIMITS.mail.maxAttachments + 2 }, (_, i) => new File([String(i)], `f${i}.txt`, { type: 'text/plain' }));
    await user.upload(fileInput(), many);
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Attachments' })).getAllByRole('listitem')).toHaveLength(LIMITS.mail.maxAttachments));
    expect(screen.getAllByRole('alert').some((a) => a.textContent?.includes(`up to ${LIMITS.mail.maxAttachments} files`))).toBe(true);
  });
});

describe('Composer dictation', () => {
  function installRecognition(failure?: 'constructor' | 'start') {
    const instances: FakeRecognition[] = [];
    class FakeRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        if (failure === 'constructor') throw new DOMException('Unavailable', 'NotSupportedError');
        instances.push(this);
      }
      start() {
        if (failure === 'start') throw new DOMException('Denied', 'NotAllowedError');
      }
      stop() {}
    }
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, writable: true, value: FakeRecognition });
    return instances;
  }

  it.each([
    ['not-allowed', /permission|privacy/i],
    ['audio-capture', /input device|redirection/i],
    ['network', /network|connection/i],
    ['service-not-allowed', /speech.*service/i],
    ['language-not-supported', /language/i],
    ['unexpected-service-error', /speech recognition failed/i],
  ])('preserves %s with relevant guidance and permits another attempt', async (error, guidance) => {
    const instances = installRecognition();
    const user = userEvent.setup();
    const { box } = setup();
    await user.type(box, 'Keep my draft');
    await user.click(screen.getByRole('button', { name: 'Dictate' }));
    act(() => instances[0]?.onerror?.({ error }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(error);
    expect(alert.textContent).toMatch(guidance);
    if (error === 'network' || error === 'service-not-allowed' || error === 'language-not-supported') {
      expect(alert.textContent).not.toMatch(/check microphone access/i);
    }
    expect(box.value).toBe('Keep my draft');
    expect(screen.queryByRole('button', { name: 'Stop dictation' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Dictate' }));
    expect(screen.getByRole('button', { name: 'Stop dictation' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/Listening/);
  });

  it.each(['aborted', 'no-speech'])('ends quietly for %s', async (error) => {
    const instances = installRecognition();
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole('button', { name: 'Dictate' }));
    act(() => instances[0]?.onerror?.({ error }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeTruthy();
  });

  it.each([
    ['constructor', 'NotSupportedError', /speech.*service/i],
    ['start', 'NotAllowedError', /permission|privacy/i],
  ] as const)('reports synchronous %s failure without leaving dictation active', async (failure, code, guidance) => {
    installRecognition(failure);
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole('button', { name: 'Dictate' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(code);
    expect(alert.textContent).toMatch(guidance);
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop dictation' })).toBeNull();
  });

  it('hides the dictation button when the browser has no Web Speech API', () => {
    setup();
    expect(screen.queryByRole('button', { name: /Dictate|Stop dictation/ })).toBeNull();
  });

  it('feature-detects both prefixed and unprefixed implementations', () => {
    class Fake {}
    expect(getSpeechRecognition({} as unknown as Window & typeof globalThis)).toBeNull();
    expect(getSpeechRecognition({ SpeechRecognition: Fake } as unknown as Window & typeof globalThis)).toBe(Fake);
    expect(getSpeechRecognition({ webkitSpeechRecognition: Fake } as unknown as Window & typeof globalThis)).toBe(Fake);
  });

  it('dictates into the message and stops on request', async () => {
    const instances: { start: () => void; stop: () => void; onresult: ((e: unknown) => void) | null; started: number; stopped: number }[] = [];
    class FakeRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      started = 0;
      stopped = 0;
      onresult: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        instances.push(this);
      }
      start() {
        this.started += 1;
      }
      stop() {
        this.stopped += 1;
      }
    }
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, writable: true, value: FakeRecognition });
    const user = userEvent.setup();
    const { box } = setup();
    await user.type(box, 'Remind me');
    await user.click(screen.getByRole('button', { name: 'Dictate' }));
    const rec = instances[0];
    expect(rec?.started).toBe(1);
    expect(screen.getByRole('button', { name: 'Stop dictation' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('status').textContent).toMatch(/Listening/);

    act(() => {
      rec?.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: ' to call the dentist ' }], { isFinal: true })] });
    });
    expect(box.value).toBe('Remind me to call the dentist');
    act(() => {
      rec?.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'tomorrow' }], { isFinal: false })] });
    });
    expect(screen.getByRole('status').textContent).toContain('tomorrow');
    expect(box.value).toBe('Remind me to call the dentist');

    await user.click(screen.getByRole('button', { name: 'Stop dictation' }));
    expect(rec?.stopped).toBe(1);
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeTruthy();
  });
});
