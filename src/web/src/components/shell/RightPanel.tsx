import type { MouseEvent } from 'react';
import { navigate, useRoute } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { useInbox } from '../../store/hooks';
import { Chip, IconButton } from '../../ui/controls';
import { Tabs, panelId, tabId } from '../../ui/layout';
import { ComputerPanel } from '../computer/ComputerPanel';
import { InboxPanel } from './InboxPanel';

/** Desktop / tablet right panel: the live Computer and the approvals inbox. */
export function RightPanel({ overlay }: { overlay?: boolean }) {
  const tab = useSelector((s) => s.ui.panelTab);
  const route = useRoute();
  const actions = useActions();
  const inbox = useInbox();

  const select = (id: string): void => {
    actions.setUi({ panelTab: id === 'inbox' ? 'inbox' : 'computer' });
    if (route.name === 'computer' || route.name === 'inbox') navigate('/', { replace: true });
  };

  // As an overlay the panel covers the page a link in it opens, so following one has to dismiss the panel.
  const closeOnNavigate = (event: MouseEvent<HTMLElement>): void => {
    const plain = event.button === 0 && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
    if (plain && (event.target as Element).closest('a[href^="#/"]')) actions.setUi({ panelOpen: false });
  };

  return (
    <aside className="panel" aria-label="Computer and inbox" data-overlay={overlay ? 'true' : undefined} onClick={overlay ? closeOnNavigate : undefined}>
      <header className="panel__head">
        <Tabs
          group="panel"
          label="Right panel"
          value={tab}
          onChange={select}
          tabs={[
            { id: 'computer', label: 'Computer' },
            { id: 'inbox', label: 'Inbox', count: inbox.count },
          ]}
        />
        <IconButton icon="x" label="Hide panel" size="sm" onClick={() => actions.setUi({ panelOpen: false })} />
      </header>
      <div className="panel__body" role="tabpanel" id={panelId('panel', tab)} aria-labelledby={tabId('panel', tab)}>
        {tab === 'computer' ? <ComputerPanel /> : <InboxPanel />}
      </div>
    </aside>
  );
}

export function InboxBadge({ className }: { className?: string }) {
  const { count } = useInbox();
  return count > 0 ? (
    <Chip tone="human" className={className}>
      {count}
    </Chip>
  ) : null;
}
