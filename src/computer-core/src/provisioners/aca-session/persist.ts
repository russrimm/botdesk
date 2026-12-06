/**
 * Hub-side orchestration for ephemeral computers (ACA dynamic sessions): the session's disk is destroyed with the
 * session, so the Hub exports the computer's state to Blob before stopping it and imports it again after the next start.
 * `StateBlobStore` is the Hub's Blob abstraction (`STORAGE_ACCOUNT_URL`); the state bundle format is documented in
 * `remote/protocol.ts` (`botdesk-computer-state` v1: workspace files + browser storage state).
 */
import type { Computer } from '@botdesk/shared';

export interface StateBlobStore {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, data: Uint8Array): Promise<void>;
}

export interface SessionPersistenceOptions {
  /** Called for failures that do not stop the flow (a corrupt saved state, a failed checkpoint). */
  onError?: (error: unknown, phase: 'restore' | 'save' | 'checkpoint') => void;
}

export interface SessionPersistence {
  /** Starts the computer and restores the last saved state, if any. A bad saved state is reported, not fatal. */
  start(computer: Computer, key: string): Promise<{ restored: boolean; bytes: number; error?: unknown }>;
  /** Saves the state, then stops the computer (also when saving failed; the save error is then rethrown). */
  stop(computer: Computer, key: string): Promise<{ saved: boolean; bytes: number }>;
  /** Saves the state of a running computer. */
  checkpoint(computer: Computer, key: string): Promise<number>;
  /** Checkpoints every `intervalMs` while running; returns a function that stops it. */
  autoCheckpoint(computer: Computer, key: string, intervalMs: number): () => void;
}

function requireStateSupport(computer: Computer): Required<Pick<Computer, 'exportState' | 'importState'>> {
  if (!computer.exportState || !computer.importState) throw new Error('This computer does not support exportState/importState.');
  return { exportState: computer.exportState.bind(computer), importState: computer.importState.bind(computer) };
}

export function persistAroundSession(store: StateBlobStore, options: SessionPersistenceOptions = {}): SessionPersistence {
  const checkpoint = async (computer: Computer, key: string): Promise<number> => {
    const { exportState } = requireStateSupport(computer);
    const data = await exportState();
    await store.put(key, data);
    return data.byteLength;
  };
  return {
    async start(computer, key) {
      const { importState } = requireStateSupport(computer);
      await computer.start();
      const saved = await store.get(key);
      if (!saved) return { restored: false, bytes: 0 };
      try {
        await importState(saved);
        return { restored: true, bytes: saved.byteLength };
      } catch (error) {
        options.onError?.(error, 'restore');
        return { restored: false, bytes: saved.byteLength, error };
      }
    },
    async stop(computer, key) {
      let failure: unknown;
      let bytes = 0;
      try {
        bytes = await checkpoint(computer, key);
      } catch (error) {
        failure = error;
        options.onError?.(error, 'save');
      }
      await computer.stop();
      if (failure !== undefined) throw failure;
      return { saved: true, bytes };
    },
    checkpoint,
    autoCheckpoint(computer, key, intervalMs) {
      let running = false;
      const timer = setInterval(() => {
        if (running) return;
        running = true;
        checkpoint(computer, key)
          .catch((error: unknown) => options.onError?.(error, 'checkpoint'))
          .finally(() => {
            running = false;
          });
      }, intervalMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
  };
}
