import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Bot, Group } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { cx, vars } from '../../lib/cx';
import { Link, botPath, groupPath, navigate, useRoute } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { attentionCounts, openTakeovers, pendingApprovals, pendingDrafts, pendingForms, sortBots } from '../../store/selectors';
import { BotAvatar, GroupAvatar, STATUS_LABEL } from '../../ui/Avatar';
import { Button, IconButton } from '../../ui/controls';
import { SkeletonRows, useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';
import { ConfirmDialog, Menu, type MenuItem } from '../../ui/overlay';
import { SectionDialog } from './BotDialogs';
import { Wordmark } from './Logo';
import { PAGE_LINKS } from './pages';

interface RowModel {
  key: string;
  to: string;
  name: string;
  meta: string;
  avatar: ReactNode;
  primary?: boolean;
  unread: number;
  attention: number;
  active: boolean;
  menu: MenuItem[];
  menuLabel: string;
  status?: Bot['status'];
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

export function Rail({ onNavigate, variant = 'rail' }: { onNavigate?: () => void; variant?: 'rail' | 'screen' }) {
  const bots = useSelector((s) => s.bots);
  const session = useSelector((s) => s.session);
  const groups = useSelector((s) => s.groups);
  const unread = useSelector((s) => s.unread);
  const approvals = useSelector((s) => s.approvals);
  const forms = useSelector((s) => s.secureForms);
  const takeovers = useSelector((s) => s.takeovers);
  const drafts = useSelector((s) => s.drafts);
  const connection = useSelector((s) => s.connection);
  const user = useSelector((s) => s.me?.user);
  const route = useRoute();
  const actions = useActions();
  const toast = useToast();
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [sectionBot, setSectionBot] = useState<Bot | null>(null);
  const [deleteBot, setDeleteBot] = useState<Bot | null>(null);
  const [rovingKey, setRovingKey] = useState<string | null>(null);

  const attention = useMemo(
    () => attentionCounts(pendingApprovals(approvals), pendingForms(forms), openTakeovers(takeovers), pendingDrafts(drafts)),
    [approvals, forms, takeovers, drafts],
  );

  const run = (task: Promise<unknown>): void => {
    task.catch((error: unknown) => toast.show(friendlyError(error), { tone: 'error' }));
  };

  const botRow = (bot: Bot): RowModel => ({
    key: `bot:${bot.id}`,
    to: botPath(bot.id),
    name: bot.name,
    meta: bot.status !== 'idle' ? STATUS_LABEL[bot.status] : (bot.label ?? ''),
    status: bot.status,
    avatar: <BotAvatar bot={bot} status size={40} />,
    primary: bot.isPrimary,
    unread: unread[`bot:${bot.id}`] ?? 0,
    attention: attention[bot.id] ?? 0,
    active: route.name === 'bot' && route.botId === bot.id,
    menuLabel: `Actions for ${bot.name}`,
    menu: [
      { label: bot.pinned ? 'Unpin' : 'Pin to top', icon: 'pin', onSelect: () => run(actions.updateBot(bot.id, { pinned: !bot.pinned })) },
      { label: 'Move to section…', icon: 'list', onSelect: () => setSectionBot(bot) },
      {
        label: bot.hidden ? 'Show in list' : 'Hide from list',
        icon: bot.hidden ? 'eye' : 'eye-off',
        onSelect: () => run(actions.updateBot(bot.id, { hidden: !bot.hidden })),
      },
      ...(bot.isPrimary ? [] : [{ label: 'Make primary', icon: 'star' as const, onSelect: () => run(actions.makePrimary(bot.id)) }]),
      { label: 'Bot settings', icon: 'gear', separated: true, onSelect: () => actions.setUi({ botSettingsId: bot.id }) },
      { label: 'Memory', icon: 'book', onSelect: () => navigate(`/memory/${encodeURIComponent(bot.id)}`) },
      {
        label: 'Duplicate',
        icon: 'copy',
        onSelect: () => run(actions.duplicateBot(bot.id).then((copy) => navigate(botPath(copy.id)))),
      },
      { label: 'Delete…', icon: 'trash', tone: 'danger', separated: true, onSelect: () => setDeleteBot(bot) },
    ],
  });

  const groupRow = (group: Group): RowModel => ({
    key: `group:${group.id}`,
    to: groupPath(group.id),
    name: group.name,
    meta: plural(group.botIds.length, 'Bot'),
    avatar: <GroupAvatar group={group} size={40} />,
    unread: unread[`group:${group.id}`] ?? 0,
    attention: 0,
    active: route.name === 'group' && route.groupId === group.id,
    menuLabel: `Actions for ${group.name}`,
    menu: [{ label: 'Manage groups', icon: 'users', onSelect: () => navigate('/groups') }],
  });

  const { pinned, sections, others, hidden, sectionNames } = useMemo(() => {
    const visible = sortBots(bots).filter((b) => !b.hidden);
    const bySection = new Map<string, Bot[]>();
    const rest: Bot[] = [];
    for (const bot of visible) {
      if (bot.pinned) continue;
      if (bot.section) bySection.set(bot.section, [...(bySection.get(bot.section) ?? []), bot]);
      else rest.push(bot);
    }
    return {
      pinned: visible.filter((b) => b.pinned),
      sections: Array.from(bySection.entries()),
      others: rest,
      hidden: sortBots(bots).filter((b) => b.hidden),
      sectionNames: Array.from(new Set(Object.values(bots).map((b) => b.section).filter((s): s is string => Boolean(s)))),
    };
  }, [bots]);

  const groupList = useMemo(() => Object.values(groups).sort((a, b) => a.name.localeCompare(b.name)), [groups]);

  const keys = [...pinned, ...sections.flatMap(([, list]) => list), ...others, ...(hiddenOpen ? hidden : [])].map((b) => `bot:${b.id}`).concat(groupList.map((g) => `group:${g.id}`));
  const activeKey = route.name === 'bot' ? `bot:${route.botId}` : route.name === 'group' ? `group:${route.groupId}` : null;
  const roving = rovingKey && keys.includes(rovingKey) ? rovingKey : activeKey && keys.includes(activeKey) ? activeKey : (keys[0] ?? null);

  // Roving tabindex: one stop for the list; arrows move between rows, Right/Left switch between a row and its menu.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement;
    const links = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-roster-link]'));
    const current = target.closest<HTMLElement>('[data-roster-row]');
    const link = current?.querySelector<HTMLElement>('[data-roster-link]');
    const index = link ? links.indexOf(link) : -1;
    if (index < 0) return;
    let next: HTMLElement | undefined;
    if (event.key === 'ArrowDown') next = links[Math.min(links.length - 1, index + 1)];
    else if (event.key === 'ArrowUp') next = links[Math.max(0, index - 1)];
    else if (event.key === 'Home') next = links[0];
    else if (event.key === 'End') next = links[links.length - 1];
    else if (event.key === 'ArrowRight' && target === link) {
      current?.querySelector<HTMLElement>('[data-roster-menu]')?.focus();
      event.preventDefault();
      return;
    } else if (event.key === 'ArrowLeft' && target !== link) {
      link?.focus();
      event.preventDefault();
      return;
    } else return;
    event.preventDefault();
    next?.focus();
  };

  const renderRow = (row: RowModel, index: number) => (
    <li key={row.key} className="roster__item" data-roster-row style={vars({ '--i': index })}>
      <Link
        to={row.to}
        className={cx('roster__link', row.active && 'is-active')}
        aria-current={row.active ? 'page' : undefined}
        tabIndex={roving === row.key ? 0 : -1}
        data-roster-link=""
        onFocus={() => setRovingKey(row.key)}
        onClick={onNavigate}
      >
        {row.avatar}
        <span className="roster__text">
          <span className="roster__name">
            <span className="truncate">{row.name}</span>
            {row.primary ? <Icon name="star" size={13} filled label="Primary Bot" className="roster__star" /> : null}
          </span>
          <span className={cx('roster__meta truncate', row.status && row.status !== 'idle' && 'is-live')} data-status={row.status}>
            {row.meta}
          </span>
        </span>
        {row.attention > 0 ? (
          <span className="badge badge--human" aria-label={`${plural(row.attention, 'item')} need you`}>
            {row.attention}
          </span>
        ) : null}
        {row.unread > 0 ? (
          <span className="badge" aria-label={`${plural(row.unread, 'unread message')}`}>
            {row.unread > 99 ? '99+' : row.unread}
          </span>
        ) : null}
      </Link>
      <Menu
        label={row.menuLabel}
        items={row.menu}
        triggerProps={{ tabIndex: roving === row.key ? 0 : -1, 'data-roster-menu': '' }}
        className="roster__menu"
      />
    </li>
  );

  let index = 0;
  const section = (title: string, id: string, rows: RowModel[]) =>
    rows.length === 0 ? null : (
      <section aria-labelledby={`roster-${id}`} key={id}>
        <h2 className="rail__heading" id={`roster-${id}`}>
          {title}
        </h2>
        <ul className="roster">{rows.map((row) => renderRow(row, index++))}</ul>
      </section>
    );

  const connectionLabel = connection === 'open' ? 'Live' : connection === 'closed' ? 'Offline' : 'Reconnecting…';

  return (
    <nav className={cx('rail', variant === 'screen' && 'rail--screen')} aria-label="Bots and workspace">
      <div className="rail__head">
        <Link to="/" className="rail__brand" aria-label="BotDesk home" onClick={onNavigate}>
          <Wordmark />
        </Link>
        <IconButton icon="search" label="Search and commands (Ctrl+K)" onClick={() => actions.setUi({ paletteOpen: true })} />
      </div>

      <div className="rail__scroll">
        <Button variant="primary" icon="plus" className="rail__new" onClick={() => actions.setUi({ newBotOpen: true })}>
          New Bot
        </Button>

        <div onKeyDown={onKeyDown} className="rail__roster">
          {section('Pinned', 'pinned', pinned.map(botRow))}
          {sections.map(([name, list]) => section(name, `section-${name}`, list.map(botRow)))}
          {section(pinned.length || sections.length ? 'Bots' : 'Your Bots', 'bots', others.map(botRow))}
          {session === 'loading' && Object.keys(bots).length === 0 ? <SkeletonRows count={4} label="Loading your Bots" /> : null}
          {session !== 'loading' && Object.keys(bots).length === 0 ? <p className="rail__empty">No Bots yet. Create one to get started.</p> : null}
          {groupList.length > 0 ? section('Groups', 'groups', groupList.map(groupRow)) : null}
          {hidden.length > 0 ? (
            <section aria-label="Hidden Bots">
              <button type="button" className="rail__toggle" aria-expanded={hiddenOpen} onClick={() => setHiddenOpen((v) => !v)}>
                <Icon name={hiddenOpen ? 'chevron-down' : 'chevron-right'} size={15} />
                Hidden ({hidden.length})
              </button>
              {hiddenOpen ? <ul className="roster">{hidden.map((b) => renderRow(botRow(b), index++))}</ul> : null}
            </section>
          ) : null}
        </div>

        {variant === 'rail' ? (
          <section aria-labelledby="workspace-heading" className="rail__workspace">
            <h2 className="rail__heading" id="workspace-heading">
              Workspace
            </h2>
            <ul className="wslinks">
              {PAGE_LINKS.map((page) => {
                const active = route.name === page.id;
                return (
                  <li key={page.id}>
                    <Link to={page.path} className={cx('wslinks__link', active && 'is-active')} aria-current={active ? 'page' : undefined} onClick={onNavigate}>
                      <Icon name={page.icon} size={17} />
                      {page.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
      </div>

      <div className="rail__foot">
        <span className="rail__user truncate">{user?.name ?? ''}</span>
        <span className={cx('conn', `conn--${connection}`)} role="status" title="Realtime connection">
          <span className="conn__dot" />
          {connectionLabel}
        </span>
      </div>

      <SectionDialog bot={sectionBot} sections={sectionNames} onClose={() => setSectionBot(null)} />
      <ConfirmDialog
        open={deleteBot !== null}
        title={`Delete ${deleteBot?.name ?? 'this Bot'}?`}
        message="This removes the conversation and everything this Bot remembers. Actions it already took are not undone."
        confirmLabel="Delete Bot"
        onConfirm={async () => {
          if (deleteBot) {
            await actions.deleteBot(deleteBot.id);
            if (route.name === 'bot' && route.botId === deleteBot.id) navigate('/');
          }
        }}
        onClose={() => setDeleteBot(null)}
      />
    </nav>
  );
}
