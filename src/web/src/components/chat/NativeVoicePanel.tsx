import { useEffect, useState, useSyncExternalStore } from 'react';
import { loadVoiceSessions, type LiveCapabilities, type SavedVoiceSession, type VoiceFragment } from '../../api/liveChat';
import { Button } from '../../ui/controls';
import type { NativeVoiceController } from './nativeVoice';

export interface CaptionLine { key: string; speaker: VoiceFragment['speaker']; text: string }

/** Joins consecutive same-speaker fragments (ordered by start time) into one line; deltas carry their own spacing. */
export function captionLines(fragments: VoiceFragment[]): CaptionLine[] {
  const lines: CaptionLine[] = [];
  for (const fragment of [...fragments].sort((a, b) => a.start_ms - b.start_ms)) {
    const last = lines.at(-1);
    if (last?.speaker === fragment.speaker) last.text += fragment.delta;
    else lines.push({ key: fragment.id, speaker: fragment.speaker, text: fragment.delta });
  }
  return lines.map((line) => ({ ...line, text: line.text.replace(/\s+/g, ' ').trim() })).filter((line) => line.text);
}

function Captions({ fragments }: { fragments: VoiceFragment[] }) {
  return <div className="native-voice__captions" role="log" aria-label="Voice transcript">
    {captionLines(fragments).map((line) => <p key={line.key}><strong>{line.speaker === 'user' ? 'You' : 'BotDesk'}:</strong> {line.text}</p>)}
  </div>;
}
export function NativeVoicePanel({ controller, capabilities, beforeStart }: {
  controller: NativeVoiceController; capabilities: LiveCapabilities; beforeStart(persona: string): void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [saved, setSaved] = useState<SavedVoiceSession[]>([]);
  const [historyError, setHistoryError] = useState<string>();
  useEffect(() => {
    if (state.status !== 'idle' && state.status !== 'error') return;
    const abort = new AbortController();
    const refresh = (): void => { void loadVoiceSessions(controller.botId, abort.signal).then((sessions) => {
      if (!abort.signal.aborted) { setSaved(sessions); setHistoryError(undefined); }
    }).catch(() => { if (!abort.signal.aborted) setHistoryError('Saved voice sessions could not be loaded.'); }); };
    refresh();
    const timer = setTimeout(refresh, 3500);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [controller, state.status]);
  const active = state.status === 'active' || state.status === 'connecting';
  const personaName = (id: string | undefined): string | undefined => capabilities.personas.find((p) => p.id === id)?.name;
  const [called, setCalled] = useState<string>();
  // Small screens start collapsed so the conversation keeps room; a person can open the list with one tap.
  const roomy = (): boolean => typeof matchMedia !== 'function' || matchMedia('(min-width: 900px) and (min-height: 800px)').matches;
  const [expanded, setExpanded] = useState(roomy);
  const clock = `${Math.floor(state.elapsed / 60)}:${String(state.elapsed % 60).padStart(2, '0')}`;
  const showOptions = active || expanded;
  return <section className="native-voice" aria-label="Voice calls">
    {active ? <div className="native-voice__call" data-state={state.status}>
      <span className="native-voice__ring" aria-hidden="true" />
      <div role="status">{state.status === 'connecting' ? `Calling ${personaName(called) ?? 'voice'}…` : `On a call with ${personaName(called) ?? 'voice'} · ${clock}`}</div>
      <Button size="sm" variant="danger" onClick={() => controller.stop()}>{state.status === 'connecting' ? 'Cancel call' : 'End call'}</Button>
    </div> : <div className="native-voice__dial">
      <button type="button" className="native-voice__toggle" aria-expanded={expanded} aria-controls="native-voice-contacts" onClick={() => setExpanded(!expanded)}>
        <strong>Place a voice call</strong>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>
      <div id="native-voice-contacts" className="native-voice__contacts" hidden={!expanded}>
        {capabilities.personas.map((persona) => <button key={persona.id} type="button" className="native-voice__contact" aria-label={`Call ${persona.name}`} onClick={() => { setCalled(persona.id); if (!roomy()) setExpanded(false); beforeStart(persona.id); }}>
          <span aria-hidden="true" className="native-voice__phone">☎</span>
          <span><strong>{persona.name}</strong><small>{persona.tagline}</small></span>
        </button>)}
      </div>
    </div>}
    {showOptions ? <p className="composer__hint">You're talking to an AI with an AI-generated voice. Interrupt any time. Headphones recommended. Call time, including silence, is billable; calls end after five minutes.</p> : null}
    {state.error ? <p role="alert" className="chat-controls__error">{state.error}</p> : null}
    {state.closure ? <p className="composer__hint">{state.closure}</p> : null}
    <Captions fragments={state.fragments} />
    {showOptions || state.fragments.length ? <p className="composer__hint">Live captions may overlap and are not completed chat messages.</p> : null}
    {historyError ? <p className="chat-controls__error">{historyError}</p> : null}
    {showOptions && saved.length ? <details><summary>Saved calls</summary>{saved.map((session) => <details key={session.id}>
      <summary>{personaName(session.persona) ?? 'Call'} · {new Date(session.createdAt).toLocaleString()} — {session.confirmed ? 'closed' : 'final usage unconfirmed'}</summary>
      <Captions fragments={session.fragments} />
    </details>)}</details> : null}
  </section>;
}
