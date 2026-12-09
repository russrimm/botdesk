import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../lib/cx';
import { Chip } from './controls';

interface PageProps {
  title: string;
  lede?: ReactNode;
  actions?: ReactNode;
  /** Optional back link shown above the title (mobile pages). */
  children: ReactNode;
  wide?: boolean;
}

export function Page({ title, lede, actions, children, wide }: PageProps) {
  return (
    <div className={cx('page', wide && 'page--wide')}>
      <header className="page__head">
        <div className="page__titles">
          <h1 className="page__title">{title}</h1>
          {lede ? <p className="page__lede">{lede}</p> : null}
        </div>
        {actions ? <div className="page__actions">{actions}</div> : null}
      </header>
      {children}
    </div>
  );
}

export function Section({ title, hint, actions, children, className, id }: { title?: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={cx('section', className)}>
      {title || actions ? (
        <div className="section__head">
          <div>
            {title ? <h2 className="section__title">{title}</h2> : null}
            {hint ? <p className="section__hint">{hint}</p> : null}
          </div>
          {actions ? <div className="section__actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export interface TabItem {
  id: string;
  label: string;
  count?: number;
}

export const tabId = (group: string, id: string): string => `${group}-tab-${id}`;
export const panelId = (group: string, id: string): string => `${group}-panel-${id}`;

/** Accessible tabs: roving tabindex, arrow keys, Home/End. Render the matching `role="tabpanel"` yourself. */
export function Tabs({ group, label, tabs, value, onChange, className }: { group: string; label: string; tabs: TabItem[]; value: string; onChange: (id: string) => void; className?: string }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = tabs.findIndex((t) => t.id === value);
    const target =
      event.key === 'ArrowRight'
        ? tabs[(index + 1) % tabs.length]
        : event.key === 'ArrowLeft'
          ? tabs[(index - 1 + tabs.length) % tabs.length]
          : event.key === 'Home'
            ? tabs[0]
            : event.key === 'End'
              ? tabs[tabs.length - 1]
              : undefined;
    if (!target) return;
    event.preventDefault();
    onChange(target.id);
    refs.current[target.id]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className={cx('tabs', className)} onKeyDown={move}>
      {tabs.map((tab) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(node) => {
              refs.current[tab.id] = node;
            }}
            type="button"
            role="tab"
            id={tabId(group, tab.id)}
            aria-selected={selected}
            aria-controls={panelId(group, tab.id)}
            tabIndex={selected ? 0 : -1}
            className="tabs__tab"
            onClick={() => onChange(tab.id)}
          >
            {tab.label}
            {tab.count ? <Chip tone={selected ? 'accent' : 'neutral'}>{tab.count}</Chip> : null}
          </button>
        );
      })}
    </div>
  );
}
