import { openVoiceControl, type VoiceControl, type VoiceFragment } from '../../api/liveChat';

export interface MicrophoneCapture { stream?: MediaStream; stop(): void }
export interface VoicePeer { offer(signal: AbortSignal): Promise<string>; answer(sdp: string): Promise<void>; closeRemote(): void; close(): void }
export interface NativeVoiceDependencies {
  microphone(failed: (message: string) => void): Promise<MicrophoneCapture>;
  peer(media: MicrophoneCapture, failed: (message: string) => void): VoicePeer;
  control: typeof openVoiceControl;
}
export interface NativeVoiceSnapshot {
  status: 'idle' | 'connecting' | 'active' | 'error';
  elapsed: number;
  error?: string;
  closure?: string;
  fragments: VoiceFragment[];
}

export function browserVoiceDependencies(): NativeVoiceDependencies {
  return {
    async microphone(failed) {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot capture microphone audio.');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getAudioTracks()) track.onended = () => failed('The microphone disconnected.');
      return { stream, stop: () => { for (const track of stream.getTracks()) { track.onended = null; track.stop(); } } };
    },
    peer(media, failed) {
      if (!media.stream) throw new Error('No microphone stream is available.');
      const pc = new RTCPeerConnection();
      const audio = new Audio();
      for (const track of media.stream.getAudioTracks()) pc.addTrack(track, media.stream);
      const channel = pc.createDataChannel('oai-events');
      let alive = true;
      pc.ontrack = (event) => {
        if (!alive) return;
        audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void audio.play().catch(() => { if (alive) failed('Audio playback was blocked. Check browser playback permission and start voice again.'); });
      };
      pc.onconnectionstatechange = () => {
        if (alive && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) failed('The voice media connection was lost.');
      };
      channel.onerror = () => { if (alive) failed('The voice data channel failed.'); };
      return {
        async offer(signal) {
          await pc.setLocalDescription(await pc.createOffer());
          signal.throwIfAborted();
          if (pc.iceGatheringState !== 'complete') await new Promise<void>((resolve, reject) => {
            const end = (): void => { pc.removeEventListener('icegatheringstatechange', check); signal.removeEventListener('abort', abort); clearTimeout(timeout); };
            const check = (): void => { if (pc.iceGatheringState === 'complete') { end(); resolve(); } };
            const abort = (): void => { end(); reject(signal.reason); };
            const timeout = setTimeout(() => { end(); reject(new Error('Voice network discovery timed out.')); }, 10_000);
            pc.addEventListener('icegatheringstatechange', check);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort(); else check();
          });
          const sdp = pc.localDescription?.sdp;
          if (!sdp || sdp.length > 65_536) throw new Error('The browser returned an invalid voice offer.');
          return sdp;
        },
        answer: async (sdp) => { await pc.setRemoteDescription({ type: 'answer', sdp }); },
        closeRemote: () => { if (channel.readyState === 'open') channel.send(JSON.stringify({ type: 'session.close' })); },
        close: () => {
          alive = false; pc.ontrack = null; pc.onconnectionstatechange = null; channel.onerror = null;
          audio.pause(); audio.srcObject = null; channel.close(); pc.close();
        },
      };
    },
    control: openVoiceControl,
  };
}

export class NativeVoiceController {
  #snapshot: NativeVoiceSnapshot = { status: 'idle', elapsed: 0, fragments: [] };
  #listeners = new Set<() => void>();
  #generation = 0;
  #media?: MicrophoneCapture;
  #peer?: VoicePeer;
  #control?: VoiceControl;
  #abort?: AbortController;
  #tick?: ReturnType<typeof setInterval>;
  #setup?: ReturnType<typeof setTimeout>;
  #deadline = 0;
  #started = 0;
  #disposed = false;
  constructor(readonly botId: string, private readonly deps: NativeVoiceDependencies = browserVoiceDependencies()) {}
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  getSnapshot = (): NativeVoiceSnapshot => this.#snapshot;
  #update(patch: Partial<NativeVoiceSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
  async start(personaId?: string): Promise<void> {
    if (this.#disposed || this.#abort) return;
    const generation = ++this.#generation;
    const current = (): boolean => generation === this.#generation && !this.#abort?.signal.aborted;
    const abort = new AbortController(); this.#abort = abort;
    this.#started = Date.now(); this.#deadline = this.#started + 300_000;
    this.#update({ status: 'connecting', elapsed: 0, error: undefined, closure: undefined, fragments: [] });
    const fail = (message: string): void => { if (current()) { this.stop(); this.#update({ status: 'error', error: message }); } };
    this.#setup = setTimeout(() => fail('Native voice connection timed out. Check microphone and network access.'), 20_000);
    try {
      const media = await this.deps.microphone(fail);
      if (!current()) { media.stop(); return; }
      this.#media = media;
      const peer = this.deps.peer(media, fail);
      this.#peer = peer;
      const offer = await peer.offer(abort.signal);
      if (!current()) return;
      this.#control = this.deps.control(this.botId, {
        open: () => { if (current()) { try { this.#control?.send({ type: 'start', sdp: offer, ...(personaId ? { persona: personaId } : {}) }); } catch (e) { fail(e instanceof Error ? e.message : 'Voice control failed.'); } } },
        event: (e) => {
          if (!current()) return;
          if (e.type === 'answer') {
            void peer.answer(e.sdp).then(() => {
              if (current()) { clearTimeout(this.#setup); this.#update({ status: 'active' }); }
            }).catch(() => fail('The browser could not establish voice media.'));
          } else if (e.type === 'state') {
            this.#deadline = Math.min(this.#started + 300_000, e.deadline);
            if (e.status === 'closing') { this.stop(); this.#update({ closure: 'Remote closure requested; final usage may be unconfirmed.' }); }
          } else if (e.type === 'fragment') {
            if (!this.#snapshot.fragments.some((f) => f.id === e.fragment.id)) {
              if (this.#snapshot.fragments.length >= 500) { fail('Voice transcript limit reached.'); return; }
              this.#update({ fragments: [...this.#snapshot.fragments, e.fragment] });
            }
          } else if (e.type === 'closed') {
            this.stop();
            this.#update({ closure: e.confirmed ? 'Voice session closed.' : 'Remote closure and final usage could not be confirmed.' });
          } else if (e.type === 'error') fail(e.message);
        },
        error: fail,
        closed: () => fail('Voice control disconnected. Remote closure may be unconfirmed.'),
      });
      this.#tick = setInterval(() => {
        if (!current()) return;
        if (Date.now() >= this.#deadline - 3000) { this.stop(); return; }
        this.#update({ elapsed: Math.floor((Date.now() - this.#started) / 1000) });
        try { this.#control?.send({ type: 'heartbeat' }); } catch { fail('Voice control disconnected.'); }
      }, 5000);
    } catch (e) { fail(e instanceof Error ? `${e.name}: ${e.message}` : 'Microphone or voice setup failed.'); }
  }
  stop(): void {
    ++this.#generation;
    clearInterval(this.#tick); clearTimeout(this.#setup);
    const active = this.#abort !== undefined;
    this.#abort?.abort(); this.#abort = undefined;
    try { this.#control?.send({ type: 'stop' }); } catch { /* The closed control socket itself triggers hub cleanup. */ }
    try { this.#peer?.closeRemote(); } catch { /* The hub sideband also requests remote closure. */ }
    this.#peer?.close(); this.#peer = undefined;
    this.#media?.stop(); this.#media = undefined;
    this.#control?.close(); this.#control = undefined;
    if (active) this.#update({ status: 'idle', closure: 'Remote closure requested; final usage may be unconfirmed.' });
  }
  close(): void { this.stop(); this.#disposed = true; this.#listeners.clear(); }
}
