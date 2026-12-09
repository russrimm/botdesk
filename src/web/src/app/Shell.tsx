import { useEffect, useLayoutEffect, useRef } from 'react';
import { BotSettingsDialog, NewBotDialog } from '../components/shell/BotDialogs';
import { CommandPalette } from '../components/shell/CommandPalette';
import { InboxPanel } from '../components/shell/InboxPanel';
import { MobileTabBar } from '../components/shell/MobileTabBar';
import { Rail } from '../components/shell/Rail';
import { RightPanel } from '../components/shell/RightPanel';
import { ConversationView } from '../components/chat/ConversationView';
import { ComputerPanel } from '../components/computer/ComputerPanel';
import { readStorage } from '../lib/storage';
import { useLayout, type Layout } from '../lib/useLayout';
import { AuditPage } from '../pages/AuditPage';
import { ConnectorsPage } from '../pages/ConnectorsPage';
import { GroupsPage } from '../pages/GroupsPage';
import { MailPage } from '../pages/MailPage';
import { MemoryPage } from '../pages/MemoryPage';
import { HomeRedirect, MorePage, NotFoundPage } from '../pages/MorePage';
import { NotificationsPage } from '../pages/NotificationsPage';
import { RoutinesPage } from '../pages/RoutinesPage';
import { RulesPage } from '../pages/RulesPage';
import { SettingsPage } from '../pages/SettingsPage';
import { SkillsPage } from '../pages/SkillsPage';
import { TeachPage } from '../pages/TeachPage';
import { VaultPage } from '../pages/VaultPage';
import { navigate, parseRoute, routePath, useRoute, type Route } from '../router';
import { useActions, useSelector } from '../store/context';
import { useInbox } from '../store/hooks';
import { LiveRegion } from '../ui/feedback';
import { Sheet } from '../ui/overlay';

/** The page for a route, rendered in the center column (or full screen on phones). */
function RouteView({ route, layout }: { route: Route; layout: Layout }) {
  switch (route.name) {
    case 'home':
      return layout === 'mobile' ? <Rail variant="screen" /> : <HomeRedirect />;
    case 'bot':
      return <ConversationView key={`bot:${route.botId}`} kind="bot" id={route.botId} />;
    case 'group':
      return <ConversationView key={`group:${route.groupId}`} kind="group" id={route.groupId} />;
    case 'vault':
      return <VaultPage />;
    case 'rules':
      return <RulesPage />;
    case 'skills':
      return <SkillsPage />;
    case 'routines':
      return <RoutinesPage />;
    case 'connectors':
      return <ConnectorsPage />;
    case 'mail':
      return <MailPage />;
    case 'memory':
      return <MemoryPage />;
    case 'groups':
      return <GroupsPage />;
    case 'notifications':
      return <NotificationsPage />;
    case 'settings':
      return <SettingsPage />;
    case 'audit':
      return <AuditPage />;
    case 'teach':
      return <TeachPage />;
    case 'more':
      return <MorePage />;
    case 'computer':
    case 'inbox':
      return null;
    case 'notfound':
      return <NotFoundPage />;
  }
}

/** Screen-reader announcements for new messages, approvals and take-over requests. */
function AnnouncementRegion() {
  const announcements = useSelector((s) => s.ui.announcements);
  const polite = [...announcements].reverse().find((a) => a.politeness === 'polite');
  const assertive = [...announcements].reverse().find((a) => a.politeness === 'assertive');
  return (
    <>
      <LiveRegion key={`p${polite?.id ?? 0}`} text={polite?.text ?? ''} />
      <LiveRegion key={`a${assertive?.id ?? 0}`} text={assertive?.text ?? ''} politeness="assertive" />
    </>
  );
}

/** Three-column desktop, two-column tablet (panel as an overlay) and single-column phone layouts. */
export function Shell() {
  const layout = useLayout();
  const route = useRoute();
  const actions = useActions();
  const panelOpen = useSelector((s) => s.ui.panelOpen);
  const lastConversation = useSelector((s) => s.ui.lastConversation);
  const inbox = useInbox();

  // The panel is a persistent column only on desktop. Other layouts start with it closed (it opens on demand as
  // an overlay), and returning to desktop restores the saved preference, so resizing never pops it open over the chat.
  const previousLayout = useRef(layout);
  useEffect(() => {
    if (previousLayout.current === layout) return;
    previousLayout.current = layout;
    actions.setUi({ panelOpen: layout === 'desktop' ? readStorage<boolean>('botdesk.panelOpen', true) : false });
  }, [layout, actions]);

  // `#/computer` and `#/inbox` are deep links: open the right panel on larger screens, a sheet on phones.
  useEffect(() => {
    if (layout !== 'mobile' && (route.name === 'computer' || route.name === 'inbox')) {
      actions.setUi({ panelOpen: true, panelTab: route.name });
      navigate(lastConversation ?? '/', { replace: true });
    }
  }, [layout, route.name, lastConversation, actions]);

  const centerRoute: Route = route.name === 'computer' || route.name === 'inbox' ? parseRoute(`#${lastConversation ?? '/'}`) : route;
  const closeSheet = (): void => navigate(lastConversation ?? '/');
  const showPanel = layout !== 'mobile' && panelOpen;

  // Every page shares this one scroll container, so a new page would open wherever the last one was scrolled to.
  // A layout effect, so it runs before a page's own effects (Settings scrolls to a section after it).
  const stage = useRef<HTMLElement>(null);
  const page = routePath(centerRoute);
  useLayoutEffect(() => {
    if (stage.current) stage.current.scrollTop = 0;
  }, [page]);

  return (
    <div className="app" data-layout={layout} data-panel={showPanel ? 'open' : 'closed'}>
      <a
        className="skip-link"
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to main content
      </a>
      {layout !== 'mobile' ? (
        <aside className="app__rail">
          <Rail />
        </aside>
      ) : null}
      <main id="main" ref={stage} className="app__stage" tabIndex={-1} data-attention={inbox.count > 0 ? 'true' : undefined}>
        <RouteView route={centerRoute} layout={layout} />
      </main>
      {layout === 'desktop' && showPanel ? (
        <div className="app__panel">
          <RightPanel />
        </div>
      ) : null}
      {layout === 'tablet' && showPanel ? (
        <>
          <div className="scrim" aria-hidden="true" onClick={() => actions.setUi({ panelOpen: false })} />
          <div className="app__panel app__panel--overlay">
            <RightPanel overlay />
          </div>
        </>
      ) : null}
      {layout === 'mobile' ? (
        <>
          <MobileTabBar />
          <Sheet open={route.name === 'computer'} title="Computer" onClose={closeSheet}>
            <ComputerPanel />
          </Sheet>
          <Sheet open={route.name === 'inbox'} title="Inbox" onClose={closeSheet}>
            <InboxPanel />
          </Sheet>
        </>
      ) : null}
      <CommandPalette />
      <NewBotDialog />
      <BotSettingsDialog />
      <AnnouncementRegion />
    </div>
  );
}
