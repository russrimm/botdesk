import { useCallback, useSyncExternalStore } from 'react';

/** The non-standard `beforeinstallprompt` event (Chromium). */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

// The browser fires this event once, possibly before React mounts, so it is captured at startup.
let deferred: BeforeInstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const emit = (): void => listeners.forEach((l) => l());

export function captureInstallPrompt(win: Window = window): () => void {
  const onPrompt = (event: Event): void => {
    event.preventDefault();
    deferred = event as BeforeInstallPromptEvent;
    emit();
  };
  const onInstalled = (): void => {
    deferred = null;
    installed = true;
    emit();
  };
  win.addEventListener('beforeinstallprompt', onPrompt);
  win.addEventListener('appinstalled', onInstalled);
  return () => {
    win.removeEventListener('beforeinstallprompt', onPrompt);
    win.removeEventListener('appinstalled', onInstalled);
  };
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function isStandalone(win: Window & { navigator: Navigator & { standalone?: boolean } } = window as never): boolean {
  return Boolean(win.matchMedia?.('(display-mode: standalone)').matches || win.navigator.standalone);
}

export function isIosSafari(nav: Navigator = navigator): boolean {
  return /iPad|iPhone|iPod/.test(nav.userAgent) && !/CriOS|FxiOS/.test(nav.userAgent);
}

export interface InstallState {
  /** The browser offered an install prompt we can trigger. */
  canInstall: boolean;
  /** Already running as an installed app. */
  installed: boolean;
  /** iOS Safari has no prompt: the user must use Share > Add to Home Screen. */
  needsManualSteps: boolean;
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
}

export function useInstallPrompt(): InstallState {
  const can = useSyncExternalStore(subscribe, () => deferred !== null, () => false);
  const done = useSyncExternalStore(subscribe, () => installed || isStandalone(), () => false);
  const install = useCallback(async () => {
    const event = deferred;
    if (!event) return 'unavailable' as const;
    await event.prompt();
    const { outcome } = await event.userChoice;
    deferred = null;
    emit();
    return outcome;
  }, []);
  return { canInstall: can, installed: done, needsManualSteps: !can && !done && isIosSafari(), install };
}
