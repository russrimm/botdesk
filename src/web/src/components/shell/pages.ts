import type { IconName } from '../../ui/Icon';

export interface PageLink {
  id: string;
  label: string;
  path: string;
  icon: IconName;
  hint: string;
}

/** Workspace pages: shown in the rail, the mobile More tab and the command palette. */
export const PAGE_LINKS: PageLink[] = [
  { id: 'vault', label: 'Vault', path: '/vault', icon: 'lock', hint: 'Logins, contact info and secrets your Bots can use' },
  { id: 'rules', label: 'Auto Review', path: '/rules', icon: 'shield', hint: 'Decide what needs your OK' },
  { id: 'skills', label: 'Skills', path: '/skills', icon: 'sparkles', hint: 'Reusable know-how for your Bots' },
  { id: 'routines', label: 'Routines', path: '/routines', icon: 'repeat', hint: 'Work that runs on a schedule or a trigger' },
  { id: 'connectors', label: 'Connectors', path: '/connectors', icon: 'plug', hint: 'Apps and tools your Bots can use' },
  { id: 'mail', label: 'Mail', path: '/mail', icon: 'mail', hint: 'Your Bot address, inbox and drafts' },
  { id: 'memory', label: 'Memory', path: '/memory', icon: 'book', hint: 'What each Bot remembers' },
  { id: 'groups', label: 'Groups', path: '/groups', icon: 'users', hint: 'Group chats with several Bots' },
  { id: 'teach', label: 'Teach a task', path: '/teach', icon: 'record', hint: 'Show a Bot how, once' },
  { id: 'notifications', label: 'Notifications', path: '/notifications', icon: 'bell', hint: 'Everything your Bots told you' },
  { id: 'audit', label: 'Audit log', path: '/audit', icon: 'list', hint: 'What your Bots did, without secrets' },
  { id: 'settings', label: 'Settings', path: '/settings', icon: 'gear', hint: 'Time zone, computer and policies' },
];
