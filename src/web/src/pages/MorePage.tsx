import { useEffect } from 'react';
import { applyTheme } from '../lib/theme';
import { usePageTitle } from '../lib/usePageTitle';
import { useInstallPrompt } from '../pwa/install';
import { Link, botPath, navigate } from '../router';
import { useActions, useSelector } from '../store/context';
import { sortBots } from '../store/selectors';
import type { ThemePref } from '../store/state';
import { Button, Chip } from '../ui/controls';
import { EmptyState } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page } from '../ui/layout';
import { PAGE_LINKS } from '../components/shell/pages';

/** Mobile "More" tab: every workspace page, appearance and install. */
export function MorePage() {
  usePageTitle('More');
  const theme = useSelector((s) => s.ui.theme);
  const user = useSelector((s) => s.me?.user);
  const actions = useActions();
  const install = useInstallPrompt();
  const unreadNotifications = useSelector((s) => Object.values(s.notifications).filter((n) => !n.read).length);
  const next: ThemePref = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';

  return (
    <Page title="More" lede={user ? `Signed in as ${user.name}.` : undefined}>
      <ul className="list" aria-label="Workspace">
        {PAGE_LINKS.map((page) => (
          <li key={page.id}>
            <Link to={page.path} className="list-item morelink">
              <span className="list-item__icon">
                <Icon name={page.icon} size={20} />
              </span>
              <span className="list-item__main">
                <span className="list-item__title">{page.label}</span>
                <span className="list-item__meta">{page.hint}</span>
              </span>
              {page.id === 'notifications' && unreadNotifications > 0 ? <Chip tone="human">{unreadNotifications}</Chip> : null}
              <Icon name="chevron-right" size={18} />
            </Link>
          </li>
        ))}
      </ul>
      <div className="row row--wrap" style={{ marginTop: 24 }}>
        <Button
          icon={theme === 'dark' ? 'moon' : 'sun'}
          onClick={() => {
            actions.setUi({ theme: next });
            applyTheme(next);
          }}
        >
          Theme: {theme === 'system' ? 'match device' : theme}
        </Button>
        {install.canInstall ? (
          <Button icon="download" onClick={() => void install.install()}>
            Install app
          </Button>
        ) : null}
      </div>
    </Page>
  );
}

/** Desktop home: jump to the primary Bot, or invite the user to create one. */
export function HomeRedirect() {
  const bots = useSelector((s) => s.bots);
  const session = useSelector((s) => s.session);
  const last = useSelector((s) => s.ui.lastConversation);
  const actions = useActions();
  const first = sortBots(bots).find((b) => !b.hidden);

  useEffect(() => {
    if (last) navigate(last, { replace: true });
    else if (first) navigate(botPath(first.id), { replace: true });
  }, [last, first]);

  if (session === 'ready' && !first && !last) {
    return (
      <div className="conv conv--empty">
        <EmptyState
          icon="bot"
          title="Meet your first Bot"
          action={
            <Button variant="primary" icon="plus" onClick={() => actions.setUi({ newBotOpen: true })}>
              Create a Bot
            </Button>
          }
        >
          A Bot is a teammate with its own conversation, memory and a computer to work on. Give it a name and a job to get started.
        </EmptyState>
      </div>
    );
  }
  return null;
}

export function NotFoundPage() {
  usePageTitle('Not found');
  return (
    <Page title="Page not found">
      <EmptyState icon="search" title="That page doesn’t exist" action={<Link to="/" className="btn btn--primary">Back to your Bots</Link>}>
        The link may be old or mistyped.
      </EmptyState>
    </Page>
  );
}
