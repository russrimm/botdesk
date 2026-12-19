import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { SendMessageRequest } from '@botdesk/shared';
import { chatCapabilities, loadReplySpeech, type ChatCapabilities } from '../../api/chat';
import { friendlyError } from '../../api/client';
import { readStorage, writeStorage } from '../../lib/storage';
import { useActions, useStore } from '../../store/context';
import type { ConvKey } from '../../store/state';
import { Button } from '../../ui/controls';
import { SpeechPlayback } from './speechPlayback';
import { loadLiveCapabilities, type LiveCapabilities } from '../../api/liveChat';
import { NativeVoiceController } from './nativeVoice';
import { NativeVoicePanel } from './NativeVoicePanel';

type ChatMode = 'fast' | 'agent';
interface ChatExperience {
  capabilities?: ChatCapabilities;
  capabilityError?: string;
  mode: ChatMode;
  setMode: (mode: ChatMode) => void;
  playback: SpeechPlayback;
  send: (request: SendMessageRequest) => Promise<boolean>;
  sendAndWait: (request: SendMessageRequest, finished: (success: boolean) => void) => Promise<boolean>;
  retry: (messageId: string) => Promise<void>;
  native?: NativeVoiceController;
  nativeActive: boolean;
  liveCapabilities?: LiveCapabilities;
  liveError?: string;
  startNative: (persona: string) => void;
}

const ChatContext = createContext<ChatExperience | null>(null);

export function ChatExperienceProvider({ convKey, enabled, botId, children }: { convKey: ConvKey; enabled: boolean; botId?: string; children: ReactNode }) {
  const store = useStore();
  const actions = useActions();
  const [capabilities, setCapabilities] = useState<ChatCapabilities>();
  const [capabilityError, setCapabilityError] = useState<string>();
  const [selectedMode, selectMode] = useState<ChatMode>();
  const [liveCapabilities, setLiveCapabilities] = useState<LiveCapabilities>();
  const [liveError, setLiveError] = useState<string>();
  const [native] = useState(() => enabled && botId ? new NativeVoiceController(botId) : undefined);
  const nativeState = useSyncExternalStore(native?.subscribe ?? emptySubscribe, native?.getSnapshot ?? idleVoice);
  const nativeActive = nativeState.status === 'active' || nativeState.status === 'connecting';
  const [playback] = useState(() => new SpeechPlayback({
    load: loadReplySpeech,
    audio: (url) => new Audio(url),
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
  }, readStorage<boolean>('botdesk.autoSpeech', true) === true));
  const mode = enabled && capabilities?.fast ? selectedMode ?? 'fast' : 'agent';

  useEffect(() => {
    if (!native) return;
    const abort = new AbortController();
    void loadLiveCapabilities(abort.signal).then((value) => {
      if (!abort.signal.aborted) setLiveCapabilities(value);
    }).catch(() => { if (!abort.signal.aborted) setLiveError('Native voice capabilities could not be loaded.'); });
    return () => { abort.abort(); native.stop(); };
  }, [native]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    chatCapabilities(controller.signal)
      .then((value) => { if (!controller.signal.aborted) setCapabilities(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setCapabilityError(friendlyError(error)); });
    return () => controller.abort();
  }, [enabled]);

  useEffect(() => {
    let connection = store.getState().connection;
    const observe = (): void => {
      const state = store.getState();
      if (state.connection !== connection) {
        connection = state.connection;
        if (connection !== 'open') playback.stop();
        if (connection !== 'open') native?.stop();
      }
      if (connection === 'open') {
        void playback.observe(state.liveMessageIds.flatMap((id) => state.messages[id] ? [state.messages[id]] : []));
      }
    };
    const unsubscribe = store.subscribe(() => {
      observe();
    });
    return () => { unsubscribe(); playback.close(); };
  }, [playback, store, native]);

  const send = async (request: SendMessageRequest, retryOf?: string, finished?: (success: boolean) => void): Promise<boolean> => {
    native?.stop();
    const turn = playback.beginTurn(finished !== undefined);
    const extended = enabled && !retryOf ? { ...request, chatMode: mode } : request;
    const fast = 'chatMode' in extended && extended.chatMode === 'fast';
    const sent = await actions.sendMessage(convKey, extended, retryOf);
    const state = store.getState();
    if (sent && state.connection === 'open' && (finished || (fast && capabilities?.speech))) {
      playback.expectReply(sent.id, turn, finished, fast && capabilities?.speech === true && playback.getSnapshot().auto);
      void playback.observe(state.liveMessageIds.flatMap((id) => state.messages[id] ? [state.messages[id]] : []));
    } else finished?.(false);
    return sent !== undefined;
  };

  return <ChatContext.Provider value={{
    capabilities, capabilityError, mode, playback, send,
    native, nativeActive, liveCapabilities, liveError,
    startNative: (persona) => {
      if (!native) return;
      playback.stop();
      const release = playback.beginCapture(() => native.stop());
      const unsubscribe = native.subscribe(() => {
        if (!['active', 'connecting'].includes(native.getSnapshot().status)) { release(); unsubscribe(); }
      });
      void native.start(persona);
    },
    sendAndWait: (request, finished) => send(request, undefined, finished),
    retry: async (id) => {
      const pending = store.getState().pending[id];
      if (pending?.key === convKey) await send(pending.request, id);
    },
    setMode: (next) => { native?.stop(); playback.stop(); selectMode(next); },
  }}>{children}</ChatContext.Provider>;
}
const emptySubscribe = (): (() => void) => () => {};
const idleNativeState = { status: 'idle' as const, elapsed: 0, fragments: [] };
const idleVoice = () => idleNativeState;

export function useChatExperience(): ChatExperience {
  const value = useContext(ChatContext);
  if (!value) throw new Error('ChatExperienceProvider is missing');
  return value;
}

export function ChatControls() {
  const { capabilities, capabilityError, mode, setMode, playback } = useChatExperience();
  const state = useSyncExternalStore(playback.subscribe, playback.getSnapshot);
  if (capabilityError) return <p className="composer__hint">Fast chat and voice unavailable: {capabilityError}</p>;
  if (!capabilities?.fast && !capabilities?.speech) return null;
  return (
    <div className="chat-controls">
      <div className="chat-controls__row">
        <label className="chat-controls__mode">
          <span>Chat mode</span>
          <select aria-label="Chat mode" value={mode} onChange={(event) => setMode(event.target.value === 'fast' ? 'fast' : 'agent')}>
            {capabilities.fast ? <option value="fast">Fast chat</option> : null}
            <option value="agent">Computer agent</option>
          </select>
        </label>
        {capabilities.speech ? (
          <label className="chat-controls__toggle">
            <input type="checkbox" checked={state.auto} onChange={(event) => {
              playback.setAuto(event.target.checked);
              writeStorage('botdesk.autoSpeech', event.target.checked);
            }} />
            Speak fast replies
          </label>
        ) : null}
        {state.status === 'playing' || state.status === 'loading' ? (
          <Button size="sm" variant="ghost" onClick={() => playback.stop()}>
            {state.status === 'loading' ? 'Cancel speech' : 'Stop speech'}
          </Button>
        ) : state.messageId ? (
          <Button size="sm" variant="ghost" onClick={() => { if (state.messageId) void playback.play(state.messageId); }}>Play reply</Button>
        ) : null}
      </div>
      <p className="composer__hint">
        {mode === 'fast' ? 'Quick conversation, no computer actions.' : 'Tools, research, and computer actions.'}
        {capabilities.speech ? ` AI-generated voice: ${capabilities.voice.replace('en-US-', '').replace(':', ' ').replace('LatestNeural', '')}.` : ''}
      </p>
      {state.error ? <p className="chat-controls__error" role="alert">{state.error}</p> : null}
    </div>
  );
}

export function NativeChatControls() {
  const { native, liveCapabilities, liveError, startNative } = useChatExperience();
  if (liveError) return <p className="composer__hint">{liveError}</p>;
  if (!native || !liveCapabilities?.enabled) return null;
  return <NativeVoicePanel controller={native} capabilities={liveCapabilities} beforeStart={startNative} />;
}
export function ReadReplyButton({ messageId }: { messageId: string }) {
  const { capabilities, playback, native } = useChatExperience();
  const state = useSyncExternalStore(playback.subscribe, playback.getSnapshot);
  if (!capabilities?.speech) return null;
  const active = state.messageId === messageId && (state.status === 'playing' || state.status === 'loading');
  return <Button size="sm" variant="ghost" onClick={() => { native?.stop(); if (active) playback.stop(); else void playback.play(messageId); }}>
    {active ? 'Stop speech' : 'Read aloud'}
  </Button>;
}
