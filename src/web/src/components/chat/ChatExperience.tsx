import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { SendMessageRequest } from '@botdesk/shared';
import { chatCapabilities, loadReplySpeech, type ChatCapabilities } from '../../api/chat';
import { friendlyError } from '../../api/client';
import { readStorage, writeStorage } from '../../lib/storage';
import { useActions, useStore } from '../../store/context';
import type { ConvKey } from '../../store/state';
import { Button } from '../../ui/controls';
import { SpeechPlayback } from './speechPlayback';

type ChatMode = 'fast' | 'agent';
interface ChatExperience {
  capabilities?: ChatCapabilities;
  capabilityError?: string;
  mode: ChatMode;
  setMode: (mode: ChatMode) => void;
  playback: SpeechPlayback;
  send: (request: SendMessageRequest) => Promise<boolean>;
  retry: (messageId: string) => Promise<void>;
}

const ChatContext = createContext<ChatExperience | null>(null);

export function ChatExperienceProvider({ convKey, enabled, children }: { convKey: ConvKey; enabled: boolean; children: ReactNode }) {
  const store = useStore();
  const actions = useActions();
  const [capabilities, setCapabilities] = useState<ChatCapabilities>();
  const [capabilityError, setCapabilityError] = useState<string>();
  const [selectedMode, selectMode] = useState<ChatMode>();
  const [playback] = useState(() => new SpeechPlayback({
    load: loadReplySpeech,
    audio: (url) => new Audio(url),
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
  }, readStorage<boolean>('botdesk.autoSpeech', true) === true));
  const mode = enabled && capabilities?.fast ? selectedMode ?? 'fast' : 'agent';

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
      }
      if (connection === 'open') {
        void playback.observe(state.liveMessageIds.flatMap((id) => state.messages[id] ? [state.messages[id]] : []));
      }
    };
    const unsubscribe = store.subscribe(() => {
      observe();
    });
    return () => { unsubscribe(); playback.close(); };
  }, [playback, store]);

  const send = async (request: SendMessageRequest, retryOf?: string): Promise<boolean> => {
    const turn = playback.beginTurn();
    const extended = enabled && !retryOf ? { ...request, chatMode: mode } : request;
    const fast = 'chatMode' in extended && extended.chatMode === 'fast';
    const sent = await actions.sendMessage(convKey, extended, retryOf);
    const state = store.getState();
    if (sent && fast && capabilities?.speech && state.connection === 'open') {
      playback.expectReply(sent.id, turn);
      void playback.observe(state.liveMessageIds.flatMap((id) => state.messages[id] ? [state.messages[id]] : []));
    }
    return sent !== undefined;
  };

  return <ChatContext.Provider value={{
    capabilities, capabilityError, mode, playback, send,
    retry: async (id) => {
      const pending = store.getState().pending[id];
      if (pending?.key === convKey) await send(pending.request, id);
    },
    setMode: (next) => { playback.stop(); selectMode(next); },
  }}>{children}</ChatContext.Provider>;
}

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

export function ReadReplyButton({ messageId }: { messageId: string }) {
  const { capabilities, playback } = useChatExperience();
  const state = useSyncExternalStore(playback.subscribe, playback.getSnapshot);
  if (!capabilities?.speech) return null;
  const active = state.messageId === messageId && (state.status === 'playing' || state.status === 'loading');
  return <Button size="sm" variant="ghost" onClick={() => active ? playback.stop() : void playback.play(messageId)}>
    {active ? 'Stop speech' : 'Read aloud'}
  </Button>;
}
