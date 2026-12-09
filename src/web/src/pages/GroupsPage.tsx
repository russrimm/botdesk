import { useMemo, useState } from 'react';
import type { Group } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { pluralize } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { Link, groupPath } from '../router';
import { useActions, useSelector } from '../store/context';
import { sortBots } from '../store/selectors';
import { BotAvatar, GroupAvatar } from '../ui/Avatar';
import { Button, Field, IconButton, TextInput } from '../ui/controls';
import { EmptyState, SkeletonRows, useToast } from '../ui/feedback';
import { Page } from '../ui/layout';
import { ConfirmDialog, Dialog } from '../ui/overlay';

function GroupDialog({ group, onClose }: { group: Group | null; onClose: () => void }) {
  const bots = useSelector((s) => s.bots);
  const actions = useActions();
  const toast = useToast();
  const [name, setName] = useState(group?.name ?? '');
  const [selected, setSelected] = useState<string[]>(group?.botIds ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const botList = useMemo(() => sortBots(bots).filter((b) => !b.hidden || selected.includes(b.id)), [bots, selected]);

  const save = async (): Promise<void> => {
    if (!name.trim()) return setError('Give the group a name.');
    if (selected.length === 0) return setError('Choose at least one Bot.');
    setBusy(true);
    setError(null);
    try {
      if (group) await actions.updateGroup(group.id, { name: name.trim(), botIds: selected });
      else await actions.createGroup(name.trim(), selected);
      toast.show(group ? 'Group updated.' : 'Group created.', { tone: 'success' });
      onClose();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={group ? 'Edit group' : 'New group'}
      description="Mention a Bot with @ to ask it something in the group, or @everyone to ask them all."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {group ? 'Save' : 'Create group'}
          </Button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        noValidate
      >
        <Field label="Name" required error={error}>
          {(p) => <TextInput {...p} data-autofocus value={name} maxLength={60} placeholder="Ops crew" onChange={(e) => setName(e.target.value)} />}
        </Field>
        <fieldset className="fieldset">
          <legend className="field__label">Members</legend>
          <div className="stack" style={{ '--gap': '8px' } as React.CSSProperties}>
            {botList.map((bot) => (
              <label key={bot.id} className="check check--row">
                <input type="checkbox" checked={selected.includes(bot.id)} onChange={(e) => setSelected((ids) => (e.target.checked ? [...ids, bot.id] : ids.filter((id) => id !== bot.id)))} />
                <BotAvatar bot={bot} size={28} />
                <span>{bot.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function GroupsPage() {
  usePageTitle('Groups');
  const groups = useSelector((s) => s.groups);
  const bots = useSelector((s) => s.bots);
  const session = useSelector((s) => s.session);
  const actions = useActions();
  const [editing, setEditing] = useState<Group | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Group | null>(null);
  const list = useMemo(() => Object.values(groups).sort((a, b) => a.name.localeCompare(b.name)), [groups]);
  // The empty-state box carries the create button, so the header copy hides while the box shows.
  const isEmpty = session === 'ready' && list.length === 0;
  const newGroup = (
    <Button variant="primary" icon="plus" onClick={() => setEditing('new')} disabled={Object.keys(bots).length === 0}>
      New group
    </Button>
  );

  return (
    <Page
      title="Groups"
      lede="Put several Bots in one conversation. They answer when you @mention them."
      actions={isEmpty ? undefined : newGroup}
    >
      {session === 'loading' ? <SkeletonRows count={2} label="Loading groups" /> : null}
      {isEmpty ? (
        <EmptyState icon="users" title="No groups yet" action={newGroup}>
          Try a group for a project: one Bot researches, another keeps the budget.
        </EmptyState>
      ) : null}
      <ul className="list" aria-label="Groups">
        {list.map((group) => (
          <li key={group.id} className="list-item">
            <GroupAvatar group={group} size={44} />
            <div className="list-item__main">
              <span className="list-item__title">{group.name}</span>
              <span className="list-item__meta">
                {pluralize(group.botIds.length, 'Bot')}: {group.botIds.map((id) => bots[id]?.name ?? 'Unknown').join(', ')}
              </span>
            </div>
            <div className="list-item__actions">
              <Link to={groupPath(group.id)} className="btn btn--sm">
                Open chat
              </Link>
              <Button size="sm" onClick={() => setEditing(group)} aria-label={`Edit ${group.name}`}>
                Edit
              </Button>
              <IconButton icon="trash" label={`Delete ${group.name}`} size="sm" onClick={() => setDeleting(group)} />
            </div>
          </li>
        ))}
      </ul>
      {editing ? <GroupDialog key={editing === 'new' ? 'new' : editing.id} group={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete “${deleting?.name ?? 'this group'}”?`}
        message="The group chat is deleted. The Bots and their own conversations stay."
        confirmLabel="Delete group"
        onConfirm={async () => {
          if (deleting) await actions.deleteGroup(deleting.id);
        }}
        onClose={() => setDeleting(null)}
      />
    </Page>
  );
}
