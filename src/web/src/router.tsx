import { useMemo, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';

export type Route =
  | { name: 'home' }
  | { name: 'bot'; botId: string }
  | { name: 'group'; groupId: string }
  | { name: 'computer' }
  | { name: 'inbox' }
  | { name: 'more' }
  | { name: 'vault' }
  | { name: 'rules' }
  | { name: 'skills' }
  | { name: 'routines' }
  | { name: 'connectors' }
  | { name: 'mail' }
  | { name: 'memory'; botId?: string }
  | { name: 'groups' }
  | { name: 'notifications' }
  | { name: 'settings'; section?: 'computer' }
  | { name: 'audit' }
  | { name: 'teach'; botId?: string }
  | { name: 'notfound' };

export type RouteName = Route['name'];

const SIMPLE: RouteName[] = [
  'computer',
  'inbox',
  'more',
  'vault',
  'rules',
  'skills',
  'routines',
  'connectors',
  'mail',
  'groups',
  'notifications',
  'settings',
  'audit',
];

/** Parse `#/bots/abc` style hashes. Hash routing keeps deep links working on any static host. */
export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '').split('?')[0] ?? '';
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const [first, second] = parts;
  if (!first) return { name: 'home' };
  if (first === 'bots' && second) return { name: 'bot', botId: second };
  if (first === 'groups' && second) return { name: 'group', groupId: second };
  if (first === 'memory') return { name: 'memory', botId: second };
  if (first === 'teach') return { name: 'teach', botId: second };
  // `#/settings/computer` opens the Settings page scrolled to its Computer section.
  if (first === 'settings' && second === 'computer' && parts.length === 2) return { name: 'settings', section: 'computer' };
  const simple = SIMPLE.find((name) => name === first);
  if (simple && parts.length === 1) return { name: simple } as Route;
  return { name: 'notfound' };
}

export function routePath(route: Route): string {
  switch (route.name) {
    case 'home':
      return '/';
    case 'bot':
      return `/bots/${encodeURIComponent(route.botId)}`;
    case 'group':
      return `/groups/${encodeURIComponent(route.groupId)}`;
    case 'memory':
    case 'teach':
      return route.botId ? `/${route.name}/${encodeURIComponent(route.botId)}` : `/${route.name}`;
    case 'settings':
      return route.section ? `/settings/${route.section}` : '/settings';
    case 'notfound':
      return '/';
    default:
      return `/${route.name}`;
  }
}

export const botPath = (botId: string): string => routePath({ name: 'bot', botId });
export const groupPath = (groupId: string): string => routePath({ name: 'group', groupId });

export function navigate(path: string, opts: { replace?: boolean } = {}): void {
  const target = `#${path}`;
  if (globalThis.location.hash === target) return;
  if (opts.replace) globalThis.location.replace(target);
  else globalThis.location.hash = target;
}

function subscribe(listener: () => void): () => void {
  globalThis.addEventListener('hashchange', listener);
  return () => globalThis.removeEventListener('hashchange', listener);
}

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => globalThis.location.hash, () => '');
}

export function useRoute(): Route {
  const hash = useHash();
  return useMemo(() => parseRoute(hash), [hash]);
}

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
  children?: ReactNode;
}

/** Hash link that works with middle-click, copy-link and keyboard like any anchor. */
export function Link({ to, children, onClick, ...rest }: LinkProps) {
  const handle = (event: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(event);
  };
  return (
    <a href={`#${to}`} onClick={handle} {...rest}>
      {children}
    </a>
  );
}
