import { Link, useRoute, type Route } from '../../router';
import { useSelector } from '../../store/context';
import { useInbox } from '../../store/hooks';
import { cx } from '../../lib/cx';
import { Icon, type IconName } from '../../ui/Icon';
import { sortBots } from '../../store/selectors';

type TabId = 'bots' | 'chat' | 'computer' | 'inbox' | 'more';

export function activeTab(route: Route): TabId {
  switch (route.name) {
    case 'home':
      return 'bots';
    case 'bot':
    case 'group':
      return 'chat';
    case 'computer':
      return 'computer';
    case 'inbox':
      return 'inbox';
    default:
      return 'more';
  }
}

/** Phone navigation: Bots, Chat, Computer, Inbox, More. Computer and Inbox open as sheets. */
export function MobileTabBar() {
  const route = useRoute();
  const inbox = useInbox();
  const last = useSelector((s) => s.ui.lastConversation);
  const bots = useSelector((s) => s.bots);
  const chatTarget = last ?? (sortBots(bots).find((b) => !b.hidden) ? `/bots/${encodeURIComponent((sortBots(bots).find((b) => !b.hidden) as { id: string }).id)}` : '/');
  const current = activeTab(route);
  const tabs: { id: TabId; label: string; icon: IconName; to: string; badge?: number }[] = [
    { id: 'bots', label: 'Bots', icon: 'users', to: '/' },
    { id: 'chat', label: 'Chat', icon: 'message', to: chatTarget },
    { id: 'computer', label: 'Computer', icon: 'monitor', to: '/computer' },
    { id: 'inbox', label: 'Inbox', icon: 'inbox', to: '/inbox', badge: inbox.count },
    { id: 'more', label: 'More', icon: 'dots', to: '/more' },
  ];
  return (
    <nav className="tabbar" aria-label="Main">
      {tabs.map((tab) => (
        <Link key={tab.id} to={tab.to} className={cx('tabbar__tab', current === tab.id && 'is-active')} aria-current={current === tab.id ? 'page' : undefined}>
          <span className="tabbar__icon">
            <Icon name={tab.icon} size={22} />
            {tab.badge ? (
              <span className="badge badge--human tabbar__badge" aria-label={`${tab.badge} waiting`}>
                {tab.badge}
              </span>
            ) : null}
          </span>
          <span className="tabbar__label">{tab.label}</span>
        </Link>
      ))}
    </nav>
  );
}
