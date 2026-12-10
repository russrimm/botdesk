import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cx, gap } from '../lib/cx';
import { Button } from './controls';
import { Icon, type IconName } from './Icon';

// -- toasts ---------------------------------------------------------------------

type ToastTone = 'info' | 'success' | 'error';

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  action?: { label: string; onClick: () => void };
}

interface ToastApi {
  show: (message: string, options?: { tone?: ToastTone; action?: ToastItem['action'] }) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const [fullscreenRoot, setFullscreenRoot] = useState<Element | null>(null);
  useEffect(() => {
    const syncFullscreen = (): void => setFullscreenRoot(document.fullscreenElement);
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const show = useCallback<ToastApi['show']>(
    (message, options = {}) => {
      seq.current += 1;
      const id = seq.current;
      const tone = options.tone ?? 'info';
      setItems((list) => [...list.slice(-3), { id, message, tone, action: options.action }]);
      setTimeout(() => dismiss(id), tone === 'error' ? 8000 : 5000);
    },
    [dismiss],
  );
  const api = useMemo(() => ({ show }), [show]);
  const toasts = (
    <div className="toasts" aria-live="polite" aria-label="Messages" role="region">
      {items.map((t) => (
        <div key={t.id} className={cx('toast', `toast--${t.tone}`)} role={t.tone === 'error' ? 'alert' : 'status'}>
          <Icon name={t.tone === 'error' ? 'alert' : t.tone === 'success' ? 'check' : 'info'} size={18} />
          <span className="toast__text">{t.message}</span>
          {t.action ? (
            <button
              type="button"
              className="toast__action"
              onClick={() => {
                t.action?.onClick();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          ) : null}
          <button type="button" className="toast__close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
  return (
    <ToastContext.Provider value={api}>
      {children}
      {fullscreenRoot ? createPortal(toasts, fullscreenRoot) : toasts}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) return { show: () => undefined };
  return api;
}

// -- loading, empty and error states ------------------------------------------------

export function Skeleton({ width, height = 14, radius = 8, className }: { width?: number | string; height?: number | string; radius?: number; className?: string }) {
  return <span className={cx('skeleton', className)} style={{ width, height, borderRadius: radius }} aria-hidden="true" />;
}

export function SkeletonRows({ count = 3, label = 'Loading' }: { count?: number; label?: string }) {
  return (
    <div className="stack" role="status" aria-label={label} style={gap(12)}>
      {Array.from({ length: count }, (_v, i) => (
        <div key={i} className="skeleton-row">
          <Skeleton width={40} height={40} radius={12} />
          <div className="stack" style={gap(8)}>
            <Skeleton width={`${60 - i * 8}%`} />
            <Skeleton width={`${85 - i * 10}%`} height={11} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ icon = 'sparkles', title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty__icon">
        <Icon name={icon} size={26} />
      </span>
      <h3 className="empty__title">{title}</h3>
      {children ? <div className="empty__text">{children}</div> : null}
      {action ? <div className="empty__action">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="empty empty--error" role="alert">
      <span className="empty__icon">
        <Icon name="alert" size={26} />
      </span>
      <h3 className="empty__title">Something didn’t load</h3>
      <div className="empty__text">{message}</div>
      {onRetry ? (
        <div className="empty__action">
          <Button icon="refresh" onClick={onRetry}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Visually hidden live region for announcements (new messages, approvals). */
export function LiveRegion({ text, politeness = 'polite' }: { text: string; politeness?: 'polite' | 'assertive' }) {
  const [shown, setShown] = useState('');
  useEffect(() => {
    // Clear first so repeated identical text is announced again.
    const clear = setTimeout(() => setShown(''), 0);
    const set = setTimeout(() => setShown(text), 60);
    return () => {
      clearTimeout(clear);
      clearTimeout(set);
    };
  }, [text]);
  return (
    <div className="sr-only" aria-live={politeness} aria-atomic="true" role={politeness === 'assertive' ? 'alert' : 'status'}>
      {shown}
    </div>
  );
}
