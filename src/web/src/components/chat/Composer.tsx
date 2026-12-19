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
import { friendlyError } from '../../api/client';
import { readStorage, writeStorage } from '../../lib/storage';
import type { SpeechPlayback } from './speechPlayback';
import { Utterance, silenceDuration, type SpeechRecognitionLike } from './utterance';

const MAX_FILES = LIMITS.mail.maxAttachments;
const MAX_FILE_BYTES = LIMITS.mail.maxAttachmentBytes;

interface DraftFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  dataBase64: string;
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
    case 'incomplete-result':
    case 'finalization-timeout':
      return 'Speech recognition did not finalize the whole utterance. Your draft is retained; review it and select Send.';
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
  onSend: (request: SendMessageRequest) => void | boolean | Promise<void | boolean>;
  onSendAndWait?: (request: SendMessageRequest, finished: (success: boolean) => void) => Promise<boolean>;
  attachmentsAllowed?: boolean;
  playback?: SpeechPlayback;
  nativeVoiceActive?: boolean;
}

export function Composer({ convKey, placeholder, mentionOptions, replyTo, onCancelReply, onSend, onSendAndWait, attachmentsAllowed = true, playback, nativeVoiceActive = false }: ComposerProps) {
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
  const [handsFree, setHandsFree] = useState(() => readStorage<boolean>('botdesk.handsFree', false) === true);
  const [silenceMs, setSilenceMs] = useState(() => silenceDuration(readStorage<unknown>('botdesk.silenceMs', 750)));
  const [sending, setSending] = useState(false);
  const [continuous, setContinuous] = useState(false);
  const session = useRef(0);
  const sessionActive = useRef(false);
  const restart = useRef<() => void>(() => {});
  const restartTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const recognition = useRef<SpeechRecognitionLike | null>(null);
  const utterance = useRef<Utterance | null>(null);
  const releaseCapture = useRef<(() => void) | null>(null);
  const releaseSession = useRef<(() => void) | null>(null);
  const autoSend = useRef<(value: string) => void>(() => {});
  const mounted = useRef(false);
  const lifetime = useRef(0);
  const latestText = useRef(text);
  const popupId = useId();
  const Speech = getSpeechRecognition();

  const setText = (next: string): void => actions.setComposerText(convKey, next);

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
    if (recognition.current) stopDictation();
    if (!attachmentsAllowed) {
      toast.show('Switch to Computer agent to attach files.', { tone: 'error' });
      return;
    }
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
    utterance.current?.detach();
    utterance.current = null;
    const rec = recognition.current;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      rec.onspeechstart = rec.onspeechend = null;
    }
    recognition.current = null;
    releaseCapture.current?.();
    releaseCapture.current = null;
    setListening(false);
    setInterim('');
  };

  const stopDictation = (): void => {
    sessionActive.current = false;
    session.current++;
    clearTimeout(restartTimer.current);
    setContinuous(false);
    releaseSession.current?.();
    releaseSession.current = null;
    const rec = recognition.current;
    clearDictation();
    try { rec?.stop(); }
    catch (error) {
      const code = error instanceof Error ? error.name : 'unknown';
      const message = dictationErrorMessage(code);
      if (message) toast.show(message, { tone: 'error' });
    }
  };

  useLayoutEffect(() => {
    if ((utterance.current || sessionActive.current) && latestText.current !== text) stopDictation();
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
    // A store draft change cancels capture; recognition updates set latestText before dispatch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const reportDictationError = (code: string): void => {
    const message = dictationErrorMessage(code);
    if (message) toast.show(message, { tone: 'error' });
    clearDictation();
  };

  const toggleDictation = (): void => {
    if (listening || continuous) return stopDictation();
    startDictation();
  };

  const startDictation = (): void => {
    if (!Speech) return;
    if (sending) return;
    if (handsFree && latestText.current.trim()) {
      toast.show('Send or clear your typed draft before hands-free dictation. Manual dictation can append to it.', { tone: 'error' });
      return;
    }
    try {
      if (handsFree && onSendAndWait && !sessionActive.current) {
        sessionActive.current = true;
        session.current++;
        setContinuous(true);
      }
      releaseCapture.current = playback?.beginCapture(stopDictation) ?? null;
      if (sessionActive.current && !releaseSession.current) releaseSession.current = playback?.beginSession(stopDictation) ?? null;
      const rec = new Speech();
      rec.lang = globalThis.navigator?.language ?? 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      if (handsFree) {
        utterance.current = new Utterance(rec, silenceMs, (final, partial) => {
          latestText.current = [final, partial].filter(Boolean).join(' ');
          actions.setComposerText(convKey, latestText.current);
          setInterim(partial);
        }, (value, error) => {
          if (recognition.current !== rec) return;
          clearDictation();
          if (error) {
            stopDictation();
            const message = dictationErrorMessage(error);
            if (message) toast.show(message, { tone: 'error' });
          } else if (value) autoSend.current(value);
          else stopDictation();
        });
      } else {
        rec.onresult = (event) => {
          if (recognition.current !== rec) return;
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
        rec.onerror = (event) => { if (recognition.current === rec) reportDictationError(event.error); };
        rec.onend = () => { if (recognition.current === rec) clearDictation(); };
      }
      recognition.current = rec;
      setListening(true);
      rec.start();
    } catch (error) {
      const code = error instanceof Error || error instanceof DOMException ? error.name : 'unknown';
      reportDictationError(code);
      stopDictation();
    }
  };

  const canSend = text.trim().length > 0 || files.length > 0;

  const send = (): void => {
    if (!canSend || sending) return;
    if (!attachmentsAllowed && files.length) {
      toast.show('Switch to Computer agent to send these attachments.', { tone: 'error' });
      return;
    }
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

  useLayoutEffect(() => {
    restart.current = startDictation;
    autoSend.current = (value) => {
      if (!mounted.current || latestText.current !== value || !value.trim()) return;
      if (!attachmentsAllowed && files.length) {
        toast.show('Switch to Computer agent to send these attachments.', { tone: 'error' });
        return;
      }
      const generation = lifetime.current;
      const captureSession = session.current;
      const continuing = sessionActive.current && onSendAndWait !== undefined;
      let acknowledged = false;
      let replyFinished = false;
      const resume = (): void => {
        if (!acknowledged || !replyFinished || !sessionActive.current || session.current !== captureSession) return;
        restartTimer.current = setTimeout(() => {
          if (!mounted.current || !sessionActive.current || session.current !== captureSession || document.visibilityState === 'hidden') return;
          if (latestText.current.trim()) return stopDictation();
          restart.current();
        }, 0);
      };
      setSending(true);
      void (async () => {
        try {
          const request: SendMessageRequest = {
            text: value.trim(),
            attachments: files.length ? files.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 })) : undefined,
            replyToId: replyTo?.id,
          };
          const sent = continuing ? await onSendAndWait(request, (success) => {
            if (!mounted.current || session.current !== captureSession || !sessionActive.current) return;
            if (!success) { stopDictation(); return; }
            replyFinished = true;
            resume();
          }) : await onSend(request);
          if (!mounted.current || generation !== lifetime.current) return;
          if (sent === false) {
            stopDictation();
            toast.show('Message was not sent. Your draft is retained. Retry the failed message or review the draft before sending again.', { tone: 'error' });
          } else {
            if (latestText.current === value) {
              latestText.current = '';
              setText('');
            }
            setFiles([]);
            onCancelReply();
            acknowledged = true;
          }
        } catch (error) {
          stopDictation();
          if (mounted.current && generation === lifetime.current) toast.show(friendlyError(error), { tone: 'error' });
        } finally {
          if (mounted.current && generation === lifetime.current) setSending(false);
          resume();
        }
      })();
    };
  });

  useLayoutEffect(() => {
    mounted.current = true;
    const cancel = (): void => {
      if (document.visibilityState === 'hidden') stopDictation();
    };
    document.addEventListener('visibilitychange', cancel);
    const generation = lifetime.current;
    const currentSession = session;
    return () => {
      mounted.current = false;
      sessionActive.current = false;
      currentSession.current++;
      clearTimeout(restartTimer.current);
      lifetime.current = generation + 1;
      document.removeEventListener('visibilitychange', cancel);
      const rec = recognition.current;
      utterance.current?.detach();
      if (rec) {
        rec.onresult = rec.onerror = rec.onend = null;
        rec.onspeechstart = rec.onspeechend = null;
      }
      recognition.current = null;
      releaseCapture.current?.();
      releaseCapture.current = null;
      releaseSession.current?.();
      releaseSession.current = null;
      try { rec?.stop(); }
      catch (error) {
        const message = dictationErrorMessage(error instanceof Error ? error.name : 'unknown');
        if (message) toast.show(message, { tone: 'error' });
      }
    };
    // Capture lifetime belongs to this conversation, not rerenders or transcript updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convKey]);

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
    if (recognition.current) stopDictation();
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
              <button type="button" className="filechip__remove" disabled={sending} aria-label={`Remove ${file.name}`} onClick={() => {
                if (recognition.current) stopDictation();
                setFiles((all) => all.filter((f) => f.id !== file.id));
              }}>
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
        <IconButton icon="paperclip" label={attachmentsAllowed ? 'Attach files' : 'Attachments require Computer agent'} disabled={!attachmentsAllowed || sending} onClick={() => fileRef.current?.click()} />
        <textarea
          ref={areaRef}
          className="composer__input"
          rows={1}
          value={text}
          disabled={sending}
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
            label={continuous ? 'Stop hands-free' : listening ? 'Stop dictation' : 'Dictate'}
            aria-pressed={listening || continuous}
            disabled={nativeVoiceActive || (sending && !continuous)}
            className={listening || continuous ? 'is-listening' : undefined}
            onClick={toggleDictation}
          />
        ) : null}
        <Button variant="primary" icon="send" className="composer__send" disabled={!canSend || sending} onClick={send} aria-label="Send message">
          <span className="composer__send-label">Send</span>
        </Button>
      </div>
      {Speech ? (
        <div className="chat-controls__row">
          <label className="chat-controls__toggle">
            <input type="checkbox" checked={handsFree} disabled={sending} onChange={(event) => {
              stopDictation();
              setHandsFree(event.target.checked);
              writeStorage('botdesk.handsFree', event.target.checked);
            }} />
            Hands-free auto-send
          </label>
          {handsFree ? (
            <label>
              Silence: {silenceMs} ms
              <input aria-label="Auto-send silence duration" type="range" min={500} max={1000} step={50} value={silenceMs} disabled={sending} onChange={(event) => {
                stopDictation();
                const next = silenceDuration(Number(event.target.value));
                setSilenceMs(next);
                writeStorage('botdesk.silenceMs', next);
              }} />
            </label>
          ) : null}
        </div>
      ) : null}
      {continuous && !listening ? (
        <p className="composer__hint" role="status">Hands-free is waiting for the AI reply and speech to finish. Select Stop hands-free to end the session.</p>
      ) : listening ? (
        <p className="composer__hint" role="status">
          <span className="dot-live" aria-hidden="true" /> Listening… {interim ? <em>{interim}</em> : null}
          {handsFree ? ' Auto-send after silence and finalized text. Select the mic again to stop and keep the draft.' : null}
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
                <kbd>@</kbd> to mention a Bot{attachmentsAllowed ? ' ·' : ''}
              </span>
              {attachmentsAllowed ? <>{' '}<span>drop or paste files to attach</span></> : null}
            </>
          )}
        </p>
      )}
      {Speech && handsFree && !listening && !continuous ? (
        <p className="composer__hint">{onSendAndWait ? 'Select the mic to start a hands-free conversation. Listening resumes after each reply finishes.' : 'Select the mic for one utterance.'} Sends finalized text, not streamed audio.</p>
      ) : null}
    </div>
  );
}
