import { useMemo } from 'react';
import type { AppNotification } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { PushCard } from '../components/shell/PushCard';
import { cx } from '../lib/cx';
import { timeAgo } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { botPath, navigate } from '../router';
import { useActions, useSelector } from '../store/context';
import { Button } from '../ui/controls';
import { EmptyState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon, type IconName } from '../ui/Icon';
import { Page } from '../ui/layout';

const KIND_ICON: Record<AppNotification['kind'], IconName> = {
  done: 'check',
  needs_approval: 'shield',
  needs_takeover: 'pointer',
  secure_form: 'lock',
  error: 'alert',
  suggestion: 'sparkles',
};

export function NotificationsPage() {
  usePageTitle('Notifications');
  const notifications = useSelector((s) => s.notifications);
  const bots = useSelector((s) => s.bots);
  const session = useSelector((s) => s.session);
  const actions = useActions();
  const toast = useToast();
  const list = useMemo(() => Object.values(notifications).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), [notifications]);
  const unread = list.filter((n) => !n.read).length;

  const open = (n: AppNotification): void => {
    actions.markNotificationRead(n.id).catch((error: unknown) => toast.show(friendlyError(error), { tone: 'error' }));
    if (n.kind === 'needs_approval' || n.kind === 'needs_takeover' || n.kind === 'secure_form') navigate(n.botId ? botPath(n.botId) : '/inbox');
    else if (n.botId) navigate(botPath(n.botId));
  };

  return (
    <Page
      title="Notifications"
      lede="Everything your Bots told you, newest first."
      actions={
        <Button disabled={unread === 0} onClick={() => actions.markAllNotificationsRead().catch((error: unknown) => toast.show(friendlyError(error), { tone: 'error' }))}>
          Mark all read
        </Button>
      }
    >
      <div style={{ marginBottom: 24 }}>
        <PushCard />
      </div>
      {session === 'loading' ? <SkeletonRows count={4} label="Loading notifications" /> : null}
      {session === 'ready' && list.length === 0 ? (
        <EmptyState icon="bell" title="No notifications yet">
          When a Bot finishes something or needs you, it shows up here.
        </EmptyState>
      ) : null}
      <ul className="list" aria-label="Notifications">
        {list.map((n) => (
          <li key={n.id}>
            <button type="button" className={cx('list-item notif', !n.read && 'is-unread')} onClick={() => open(n)}>
              <span className="list-item__icon">
                <Icon name={KIND_ICON[n.kind]} size={20} />
              </span>
              <span className="list-item__main">
                <span className="list-item__title">
                  {n.title}
                  {!n.read ? <span className="sr-only"> (unread)</span> : null}
                </span>
                <span className="list-item__meta">{n.body}</span>
                {n.botId && bots[n.botId] ? <span className="subtle">{bots[n.botId]?.name}</span> : null}
              </span>
              <span className="subtle nowrap">{timeAgo(n.createdAt)}</span>
              {!n.read ? <span className="unread-dot" aria-hidden="true" /> : null}
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}
