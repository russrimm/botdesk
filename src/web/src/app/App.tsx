import { useEffect, useState } from 'react';
import { applyServerEvent } from '../store/reducers';
import { useActions, useSelector, useServices, ServicesProvider, createServices, type Services } from '../store/context';
import { useInbox } from '../store/hooks';
import { botKey } from '../store/state';
import { useRoute } from '../router';
import { PAGE_LINKS } from '../components/shell/pages';
import { Wordmark } from '../components/shell/Logo';
import { applyTheme } from '../lib/theme';
import { writeStorage } from '../lib/storage';
import { Button } from '../ui/controls';
import { ToastProvider } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Shell } from './Shell';

/** Keep one `/ws` connection alive, apply its events to the store, and resync after a reconnect. */
function useRealtime(): void {
  const { store, createRealtime } = useServices();
  const actions = useActions();
  useEffect(() => {
    const realtime = createRealtime({
      onEvent: (event) => {
        store.setState((s) => applyServerEvent(s, event));
        if ((event.type === 'message.created' || event.type === 'message.updated') && !store.getState().convByConversationId[event.message.conversationId]) {
          void actions.resolveUnmapped();
        }
      },
      onStatus: (connection) => store.setState((s) => (s.connection === connection ? s : { ...s, connection })),
      onOpen: ({ reconnect }) => {
        if (reconnect) void actions.resync();
      },
    });
    realtime.start();
    return () => realtime.stop();
  }, [store, createRealtime, actions]);
}

/** Persist the few things that should survive a reload: theme, last-read markers, panel preference. */
function usePersistence(): void {
  const { store } = useServices();
  useEffect(() => {
    let last = store.getState();
    return store.subscribe(() => {
      const next = store.getState();
      if (next.lastRead !== last.lastRead) writeStorage('botdesk.lastRead', next.lastRead);
      if (next.ui.theme !== last.ui.theme) writeStorage('botdesk.theme', next.ui.theme);
      if (next.ui.panelOpen !== last.ui.panelOpen && globalThis.matchMedia?.('(min-width: 1200px)').matches) writeStorage('botdesk.panelOpen', next.ui.panelOpen);
      last = next;
    });
  }, [store]);
}

/** Tab title with the unread/attention count, plus the installed-app badge where supported. */
function useDocumentTitle(): void {
  const route = useRoute();
  const unread = useSelector((s) => s.unread);
  const bots = useSelector((s) => s.bots);
  const groups = useSelector((s) => s.groups);
  const pageTitle = useSelector((s) => s.ui.pageTitle);
  const inbox = useInbox();
  const total = Object.values(unread).reduce((sum, n) => sum + n, 0) + inbox.count;
  const subject =
    pageTitle ??
    (route.name === 'bot' ? bots[route.botId]?.name : route.name === 'group' ? groups[route.groupId]?.name : PAGE_LINKS.find((p) => p.id === route.name)?.label);
  useEffect(() => {
    document.title = `${total > 0 ? `(${total}) ` : ''}${subject ? `${subject} · ` : ''}BotDesk`;
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (total > 0) void nav.setAppBadge?.(total).catch(() => undefined);
    else void nav.clearAppBadge?.().catch(() => undefined);
  }, [total, subject]);
}

function Gate({ title, children, action }: { title: string; children: string; action: React.ReactNode }) {
  return (
    <main className="gate" id="main">
      <div className="gate__card card">
        <Wordmark size={36} />
        <h1 className="gate__title">{title}</h1>
        <p className="muted">{children}</p>
        <div>{action}</div>
      </div>
    </main>
  );
}

function AppBody() {
  const session = useSelector((s) => s.session);
  const message = useSelector((s) => s.sessionError);
  const theme = useSelector((s) => s.ui.theme);
  const actions = useActions();

  useEffect(() => {
    void actions.bootstrap();
  }, [actions]);
  useEffect(() => applyTheme(theme), [theme]);
  useRealtime();
  usePersistence();
  useDocumentTitle();

  if (session === 'unauthorized') {
    return (
      <Gate
        title="Sign in to BotDesk"
        action={
          <a className="btn btn--primary" href={`/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent('/')}`}>
            <Icon name="user" size={17} /> Sign in
          </a>
        }
      >
        {message ?? 'Your session ended. Sign in again to pick up where you left off.'}
      </Gate>
    );
  }
  if (session === 'error') {
    return (
      <Gate
        title="Can’t reach BotDesk"
        action={
          <Button variant="primary" icon="refresh" onClick={() => void actions.bootstrap()}>
            Try again
          </Button>
        }
      >
        {message ?? 'Check your connection and try again.'}
      </Gate>
    );
  }
  return <Shell />;
}

export function App({ services }: { services?: Services }) {
  const [value] = useState(() => services ?? createServices());
  return (
    <ServicesProvider services={value}>
      <ToastProvider>
        <AppBody />
      </ToastProvider>
    </ServicesProvider>
  );
}

export { botKey };
