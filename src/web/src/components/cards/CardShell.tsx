import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';
import { Icon, type IconName } from '../../ui/Icon';

export type CardTone = 'accent' | 'human' | 'ok' | 'danger' | 'muted' | 'warn';

interface CardShellProps {
  tone?: CardTone;
  icon: IconName;
  /** Small caps label above the title ("Approval", "Secure form"). */
  kicker: string;
  title: ReactNode;
  status?: ReactNode;
  /** Accessible name for the whole card. */
  label: string;
  children?: ReactNode;
  compact?: boolean;
  className?: string;
}

/** Shared frame for the in-chat action cards (approval, secure form, take-over, draft, suggestion). */
export function CardShell({ tone = 'accent', icon, kicker, title, status, label, children, compact, className }: CardShellProps) {
  return (
    <section className={cx('xcard', `xcard--${tone}`, compact && 'xcard--compact', className)} role="group" aria-label={label}>
      <header className="xcard__head">
        <span className="xcard__icon" aria-hidden="true">
          <Icon name={icon} size={18} />
        </span>
        <div className="xcard__titles">
          <span className="xcard__kicker">{kicker}</span>
          <h4 className="xcard__title">{title}</h4>
        </div>
        {status ? <div className="xcard__status">{status}</div> : null}
      </header>
      {children ? <div className="xcard__body">{children}</div> : null}
    </section>
  );
}

export function CardSkeleton({ label }: { label: string }) {
  return (
    <div className="xcard xcard--muted" role="status" aria-label={`Loading ${label}`}>
      <div className="skeleton" style={{ height: 18, width: '55%' }} />
      <div className="skeleton" style={{ height: 14, width: '80%', marginTop: 10 }} />
    </div>
  );
}
