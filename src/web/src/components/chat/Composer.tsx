import { useId, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import type { SendMessageRequest } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { cx, localId } from '../../lib/cx';
import { activeMention, applyMention, filterMentions, type MentionOption } from '../../lib/handle';
import { formatBytes } from '../../lib/time';
import { useActions, useSelector } from '../../store/context';
import type { ConvKey } from '../../store/state';
import { IconButton, Button } from '../../ui/controls';
import { useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';

const MAX_FILES = LIMITS.mail.maxAttachments;
const MAX_FILE_BYTES = LIMITS.mail.maxAttachmentBytes;

interface DraftFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  dataBase64: string;
}

interface SpeechResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}

/** Constructor availability does not guarantee a usable speech recognition service. */
export function getSpeechRecognition(win: Window & typeof globalThis = window): (new () => SpeechRecognitionLike) | null {
  const w = win as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function dictationErrorMessage(code: string): string | null {
  switch (code) {
    case 'aborted':
    case 'no-speech':
      return null;
    case 'not-allowed':
    case 'NotAllowedError':
    case 'SecurityError':
      return `Speech input was disallowed (${code}). Check site or host permission and Windows microphone privacy settings.`;
    case 'audio-capture':
      return `Audio capture failed (${code}). Check the input device and, on VDI, microphone redirection.`;
    case 'network':
      return `Speech recognition could not reach its service (${code}). Check the network connection or try dictation in a standalone browser.`;
    case 'service-not-allowed':
    case 'NotSupportedError':
      return `The speech recognition service is unavailable or disallowed (${code}). Try dictation in standalone Edge or another supported browser.`;
    case 'language-not-supported':
      return `The speech recognition language is not supported (${code}). Check the browser language or try another supported browser.`;
    default:
      return `Speech recognition failed (${code}). Try dictation in a standalone browser and include this code when reporting the problem.`;
  }
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file.'));
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(file);
  });
}

const isMac = (): boolean => /Mac|iPhone|iPad/i.test(globalThis.navigator?.platform ?? '');

const MIRRORED_STYLES = [
  'direction',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'tabSize',
  'textIndent',
  'textTransform',
  'wordBreak',
  'wordSpacing',
] as const;

/**
 * Scrolls a textarea down far enough to show the line the caret is on. Moving the caret from script does not scroll in
 * every browser, so the wrapped height of the text up to the caret is measured on a hidden copy of the box.
 */
function revealCaret(el: HTMLTextAreaElement, index: number): void {
  if (el.scrollHeight <= el.clientHeight) return;
  const copy = document.createElement('div');
  const style = getComputedStyle(el);
  for (const name of MIRRORED_STYLES) copy.style[name] = style[name];
  Object.assign(copy.style, {
    position: 'absolute',
    top: '0',
    left: '-9999px',
    visibility: 'hidden',
    boxSizing: 'border-box',
    width: `${el.clientWidth}px`,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
  });
  // The zero-width space keeps a trailing line break from collapsing, so the caret's own line is counted.
  copy.textContent = `${el.value.slice(0, index)}\u200b`;
  document.body.append(copy);
  const bottom = copy.offsetHeight;
  copy.remove();
  if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
}

interface ComposerProps {
  convKey: ConvKey;
  placeholder: string;
  mentionOptions: MentionOption[];
  replyTo: { id: string; name: string; snippet: string } | null;
  onCancelReply: () => void;
  onSend: (request: SendMessageRequest) => void;
}

export function Composer({ convKey, placeholder, mentionOptions, replyTo, onCancelReply, onSend }: ComposerProps) {
  const actions = useActions();
  const toast = useToast();
  const text = useSelector((s) => s.ui.composer[convKey] ?? '');
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const recognition = useRef<SpeechRecognitionLike | null>(null);
  const latestText = useRef(text);
  const popupId = useId();
  const Speech = getSpeechRecognition();

  const setText = (next: string): void => actions.setComposerText(convKey, next);

  useLayoutEffect(() => {
    latestText.current = text;
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      revealCaret(el, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text]);

  const mention = activeMention(text, caret);
  const matches = mention ? filterMentions(mentionOptions, mention.query) : [];
  const popupOpen = mention !== null && matches.length > 0 && dismissed !== mention.start;
  const active = Math.min(highlight, Math.max(0, matches.length - 1));

  const insertMention = (option: MentionOption): void => {
    if (!mention) return;
    const next = applyMention(text, caret, mention.start, option.handle);
    setText(next.text);
    pendingCaret.current = next.caret;
    setCaret(next.caret);
    setHighlight(0);
    areaRef.current?.focus();
  };

  const addFiles = async (incoming: File[]): Promise<void> => {
    const accepted: DraftFile[] = [];
    for (const file of incoming) {
      if (files.length + accepted.length >= MAX_FILES) {
        toast.show(`You can attach up to ${MAX_FILES} files.`, { tone: 'error' });
        break;
      }
      if (file.size > MAX_FILE_BYTES) {
        toast.show(`${file.name} is larger than ${formatBytes(MAX_FILE_BYTES)}.`, { tone: 'error' });
        continue;
      }
      try {
        accepted.push({ id: localId('file'), name: file.name, mime: file.type || 'application/octet-stream', size: file.size, dataBase64: await readAsBase64(file) });
      } catch {
        toast.show(`Couldn’t read ${file.name}.`, { tone: 'error' });
      }
    }
    if (accepted.length) setFiles((current) => [...current, ...accepted]);
  };

  const clearDictation = (): void => {
    const rec = recognition.current;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
    }
    recognition.current = null;
    setListening(false);
    setInterim('');
  };

  const stopDictation = (): void => {
    const rec = recognition.current;
    clearDictation();
    rec?.stop();
  };

  const reportDictationError = (code: string): void => {
    const message = dictationErrorMessage(code);
    if (message) toast.show(message, { tone: 'error' });
    clearDictation();
  };

  const toggleDictation = (): void => {
    if (listening) return stopDictation();
    if (!Speech) return;
    try {
      const rec = new Speech();
      rec.lang = globalThis.navigator?.language ?? 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        let finalText = '';
        let partial = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const transcript = result?.[0]?.transcript ?? '';
          if (result?.isFinal) finalText += transcript;
          else partial += transcript;
        }
        if (finalText) {
          const base = latestText.current;
          const joined = `${base}${base && !/\s$/.test(base) ? ' ' : ''}${finalText.trim()}`;
          latestText.current = joined;
          actions.setComposerText(convKey, joined);
        }
        setInterim(partial);
      };
      rec.onerror = (event) => reportDictationError(event.error);
      rec.onend = clearDictation;
      recognition.current = rec;
      setListening(true);
      rec.start();
    } catch (error) {
      const code = error instanceof Error || error instanceof DOMException ? error.name : 'unknown';
      reportDictationError(code);
    }
  };

  const canSend = text.trim().length > 0 || files.length > 0;

  const send = (): void => {
    if (!canSend) return;
    if (listening) stopDictation();
    onSend({
      text: text.trim(),
      attachments: files.length ? files.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 })) : undefined,
      replyToId: replyTo?.id,
    });
    setText('');
    setFiles([]);
    onCancelReply();
  };

  // Replaces the selection with a line feed. The caret goes through pendingCaret because React rewrites the value.
  const insertLineBreak = (el: HTMLTextAreaElement): void => {
    const { value, selectionStart: from, selectionEnd: to } = el;
    const next = `${value.slice(0, from)}\n${value.slice(to)}`;
    setCaret(from + 1);
    setHighlight(0);
    if (next === value) {
      el.setSelectionRange(from + 1, from + 1);
      return;
    }
    pendingCaret.current = from + 1;
    setText(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // An Enter that confirms an IME composition belongs to the IME. Safari reports it after compositionend, as keyCode 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const plainEnter = event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
    if (popupOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setHighlight((active + 1) % matches.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setHighlight((active - 1 + matches.length) % matches.length);
        return;
      }
      if (plainEnter || (event.key === 'Tab' && !event.ctrlKey && !event.metaKey)) {
        const option = matches[active];
        if (option) {
          event.preventDefault();
          insertMention(option);
          return;
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(mention?.start ?? null);
        return;
      }
    }
    if (event.key !== 'Enter') return;
    // Always cancel the browser's own Enter, so it never leaves a stray line break, even when there is nothing to send.
    event.preventDefault();
    if (plainEnter) send();
    else insertLineBreak(event.currentTarget);
  };

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    setText(event.target.value);
    setCaret(event.target.selectionStart);
    setHighlight(0);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pasted = Array.from(event.clipboardData.files);
    if (pasted.length > 0) {
      event.preventDefault();
      void addFiles(pasted);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    void addFiles(Array.from(event.dataTransfer.files));
  };

  const hasText = text.length > 0;

  return (
    <div
      className={cx('composer', dragging && 'is-dragging')}
      onDragEnter={(event) => {
        if (event.dataTransfer.types.includes('Files')) setDragging(true);
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      {dragging ? (
        <div className="composer__drop" aria-hidden="true">
          <Icon name="paperclip" size={20} /> Drop files to attach
        </div>
      ) : null}
      {replyTo ? (
        <div className="composer__reply">
          <Icon name="reply" size={15} />
          <span className="truncate">
            Replying to <strong>{replyTo.name}</strong>: {replyTo.snippet}
          </span>
          <IconButton icon="x" label="Cancel reply" size="sm" onClick={onCancelReply} />
        </div>
      ) : null}
      {files.length > 0 ? (
        <ul className="composer__files" aria-label="Attachments">
          {files.map((file) => (
            <li key={file.id} className="filechip">
              <Icon name={file.mime.startsWith('image/') ? 'image' : 'file'} size={14} />
              <span className="truncate">
                {file.name} · {formatBytes(file.size)}
              </span>
              <button type="button" className="filechip__remove" aria-label={`Remove ${file.name}`} onClick={() => setFiles((all) => all.filter((f) => f.id !== file.id))}>
                <Icon name="x" size={13} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="composer__box">
        {popupOpen ? (
          <ul className="mentions" role="listbox" id={popupId} aria-label="Mention suggestions">
            {matches.map((option, i) => (
              <li
                key={`${option.kind}:${option.id}`}
                id={`${popupId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={cx('mentions__item', i === active && 'is-active')}
                onMouseDown={(event) => {
                  event.preventDefault();
                  insertMention(option);
                }}
              >
                <span className="mentions__handle">@{option.handle}</span>
                {option.hint ? <span className="subtle truncate">{option.hint}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        <input ref={fileRef} type="file" multiple hidden onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
        <IconButton icon="paperclip" label="Attach files" onClick={() => fileRef.current?.click()} />
        <textarea
          ref={areaRef}
          className="composer__input"
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={placeholder}
          aria-controls={popupOpen ? popupId : undefined}
          aria-activedescendant={popupOpen ? `${popupId}-${active}` : undefined}
          aria-autocomplete="list"
          enterKeyHint="send"
          onChange={onChange}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => setCaret(event.currentTarget.selectionStart)}
          onClick={(event) => setCaret(event.currentTarget.selectionStart)}
          onPaste={onPaste}
        />
        {Speech ? (
          <IconButton
            icon="mic"
            label={listening ? 'Stop dictation' : 'Dictate'}
            aria-pressed={listening}
            className={listening ? 'is-listening' : undefined}
            onClick={toggleDictation}
          />
        ) : null}
        <Button variant="primary" icon="send" className="composer__send" disabled={!canSend} onClick={send} aria-label="Send message">
          <span className="composer__send-label">Send</span>
        </Button>
      </div>
      {listening ? (
        <p className="composer__hint" role="status">
          <span className="dot-live" aria-hidden="true" /> Listening… {interim ? <em>{interim}</em> : null}
        </p>
      ) : (
        <p className="composer__hint composer__hint--keys">
          {hasText ? (
            <>
              <span>
                <kbd>Enter</kbd> to send ·
              </span>{' '}
              <span>
                <kbd>{isMac() ? '⌘' : 'Ctrl'}</kbd> + <kbd>Enter</kbd> for a new line ·
              </span>{' '}
              <span>
                <kbd>@</kbd> to mention
              </span>
            </>
          ) : (
            <>
              <span>
                <kbd>@</kbd> to mention a Bot ·
              </span>{' '}
              <span>drop or paste files to attach</span>
            </>
          )}
        </p>
      )}
    </div>
  );
}
