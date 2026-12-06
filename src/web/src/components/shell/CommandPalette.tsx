import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { applyTheme } from '../../lib/theme';
import { cx } from '../../lib/cx';
import { useInstallPrompt } from '../../pwa/install';
import { botPath, groupPath, navigate } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { sortBots } from '../../store/selectors';
import type { ThemePref } from '../../store/state';
import { BotAvatar, GroupAvatar } from '../../ui/Avatar';
import { Icon, type IconName } from '../../ui/Icon';
import { useModal } from '../../ui/overlay';
import { PAGE_LINKS } from './pages';

interface Command {
  id: string;
  label: string;
  group: 'Bots' | 'Groups' | 'Pages' | 'Actions';
  hint?: string;
  keywords?: string;
  icon?: IconName;
  lead?: React.ReactNode;
  run: () => void;
}

const GROUP_ORDER: Command['group'][] = ['Bots', 'Groups', 'Actions', 'Pages'];

/** Ctrl/Cmd+K: jump to a Bot, group, page or action. */
export function CommandPalette() {
  const open = useSelector((s) => s.ui.paletteOpen);
  const actions = useActions();

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        actions.setUi({ paletteOpen: !open });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, actions]);

  return open ? <PaletteDialog onClose={() => actions.setUi({ paletteOpen: false })} /> : null;
}

function PaletteDialog({ onClose }: { onClose: () => void }) {
  const bots = useSelector((s) => s.bots);
  const groups = useSelector((s) => s.groups);
  const theme = useSelector((s) => s.ui.theme);
  const panelOpen = useSelector((s) => s.ui.panelOpen);
  const actions = useActions();
  const install = useInstallPrompt();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listId = useId();
  useModal(true, onClose, ref);

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [];
    for (const bot of sortBots(bots)) {
      list.push({ id: `bot:${bot.id}`, label: bot.name, group: 'Bots', hint: bot.label ?? (bot.hidden ? 'Hidden' : undefined), keywords: `${bot.job ?? ''} chat open`, lead: <BotAvatar bot={bot} size={28} />, run: () => navigate(botPath(bot.id)) });
    }
    for (const group of Object.values(groups)) {
      list.push({ id: `group:${group.id}`, label: group.name, group: 'Groups', hint: 'Group chat', keywords: 'chat open', lead: <GroupAvatar group={group} size={28} />, run: () => navigate(groupPath(group.id)) });
    }
    list.push({ id: 'new-bot', label: 'New Bot', group: 'Actions', icon: 'plus', keywords: 'create add', run: () => actions.setUi({ newBotOpen: true }) });
    list.push({ id: 'toggle-panel', label: panelOpen ? 'Hide computer panel' : 'Show computer panel', group: 'Actions', icon: 'panel-right', keywords: 'inbox', run: () => actions.setUi({ panelOpen: !panelOpen }) });
    for (const option of ['system', 'light', 'dark'] as ThemePref[]) {
      if (option === theme) continue;
      list.push({
        id: `theme:${option}`,
        label: `Theme: ${option === 'system' ? 'match system' : option}`,
        group: 'Actions',
        icon: option === 'dark' ? 'moon' : 'sun',
        keywords: 'appearance dark light mode',
        run: () => {
          actions.setUi({ theme: option });
          applyTheme(option);
        },
      });
    }
    if (install.canInstall) {
      list.push({ id: 'install', label: 'Install BotDesk', group: 'Actions', icon: 'download', keywords: 'app pwa', run: () => void install.install() });
    }
    for (const page of PAGE_LINKS) {
      list.push({ id: `page:${page.id}`, label: page.label, group: 'Pages', hint: page.hint, icon: page.icon, run: () => navigate(page.path) });
    }
    return list;
  }, [bots, groups, theme, panelOpen, actions, install]);

  const results = useMemo(() => {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = commands.filter((c) => {
      const haystack = `${c.label} ${c.group} ${c.hint ?? ''} ${c.keywords ?? ''}`.toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    });
    return filtered.sort((a, b) => {
      const starts = Number(b.label.toLowerCase().startsWith(tokens[0] ?? '')) - Number(a.label.toLowerCase().startsWith(tokens[0] ?? ''));
      return starts || GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
    });
  }, [commands, query]);

  const active = Math.min(index, Math.max(0, results.length - 1));

  const choose = (command: Command | undefined): void => {
    if (!command) return;
    onClose();
    command.run();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((active + 1) % Math.max(1, results.length));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((active - 1 + results.length) % Math.max(1, results.length));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(results[active]);
    }
  };

  const rows = results.map((command, i) => ({ command, i, heading: i === 0 || results[i - 1]?.group !== command.group }));
  return (
    <div
      className="backdrop backdrop--top"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={ref} className="palette" role="dialog" aria-modal="true" aria-label="Command palette" tabIndex={-1}>
        <div className="palette__search">
          <Icon name="search" size={18} />
          <input
            data-autofocus
            className="palette__input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            aria-label="Search Bots, pages and actions"
            placeholder="Search Bots, pages and actions…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
            }}
            onKeyDown={onKeyDown}
          />
          <kbd>Esc</kbd>
        </div>
        <ul className="palette__list" role="listbox" id={listId} aria-label="Results">
          {results.length === 0 ? (
            <li className="palette__empty" role="presentation">
              Nothing matches “{query}”.
            </li>
          ) : null}
          {rows.map(({ command, i, heading }) => (
            <li key={command.id} role="presentation">
              {heading ? (
                <div className="palette__group" role="presentation">
                  {command.group}
                </div>
              ) : null}
              <div
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={cx('palette__item', i === active && 'is-active')}
                onMouseMove={() => setIndex(i)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(command);
                }}
              >
                <span className="palette__lead">{command.lead ?? (command.icon ? <Icon name={command.icon} size={18} /> : null)}</span>
                <span className="palette__label truncate">{command.label}</span>
                {command.hint ? <span className="palette__hint truncate">{command.hint}</span> : null}
              </div>
            </li>
          ))}
        </ul>
        <p className="palette__foot">
          <kbd>↑</kbd> <kbd>↓</kbd> to move · <kbd>Enter</kbd> to open
        </p>
      </div>
    </div>
  );
}
