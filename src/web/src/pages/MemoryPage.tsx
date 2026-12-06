import { useMemo, useState } from 'react';
import type { MemoryEntry, MemoryKind } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { formatDateTime } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { botPath, navigate, useRoute } from '../router';
import { useApi, useResource, useSelector } from '../store/context';
import { sortBots } from '../store/selectors';
import { BotAvatar } from '../ui/Avatar';
import { Button, Chip, Field, IconButton, SelectInput, TextArea } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../ui/feedback';
import { Page, Tabs, panelId, tabId } from '../ui/layout';
import { ConfirmDialog } from '../ui/overlay';

const KINDS: { id: MemoryKind; label: string; hint: string }[] = [
  { id: 'preference', label: 'Preferences', hint: 'How you like things done.' },
  { id: 'rule', label: 'Rules', hint: 'Things this Bot should always or never do.' },
  { id: 'fact', label: 'Facts', hint: 'Things it knows about you and your work.' },
  { id: 'worklog', label: 'Work log', hint: 'What it has done recently.' },
];

export function MemoryPage() {
  usePageTitle('Memory');
  const route = useRoute();
  const api = useApi();
  const toast = useToast();
  const bots = useSelector((s) => s.bots);
  const version = useSelector((s) => s.versions.memory);
  const list = useMemo(() => sortBots(bots).filter((b) => !b.hidden || (route.name === 'memory' && route.botId === b.id)), [bots, route]);
  const routeBotId = route.name === 'memory' ? route.botId : undefined;
  const botId = routeBotId && bots[routeBotId] ? routeBotId : list[0]?.id;
  const bot = botId ? bots[botId] : undefined;

  const memory = useResource<MemoryEntry[]>(`memory:${botId ?? 'none'}`, async (client, signal) => (botId ? (await client('GET /api/bots/:botId/memory', { params: { botId }, signal })).entries : []), version);
  const [kind, setKind] = useState<MemoryKind>('preference');
  const [text, setText] = useState('');
  const [newKind, setNewKind] = useState<MemoryKind>('preference');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<MemoryEntry | null>(null);

  const entries = (memory.data ?? []).filter((e) => e.kind === kind).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const counts = Object.fromEntries(KINDS.map((k) => [k.id, (memory.data ?? []).filter((e) => e.kind === k.id).length])) as Record<MemoryKind, number>;

  const add = async (): Promise<void> => {
    if (!botId) return;
    if (!text.trim()) {
      setError('Write what the Bot should remember.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('POST /api/bots/:botId/memory', { params: { botId }, body: { kind: newKind, text: text.trim() } });
      setText('');
      setKind(newKind);
      memory.reload();
      toast.show('Remembered.', { tone: 'success' });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title="Memory" lede="What each Bot remembers. Remove anything that’s wrong or that you’d rather it forgot.">
      {list.length === 0 ? (
        <EmptyState icon="book" title="No Bots yet">
          Create a Bot and its memory shows up here.
        </EmptyState>
      ) : (
        <>
          <div className="row row--wrap" style={{ marginBottom: 20 }}>
            {bot ? <BotAvatar bot={bot} size={40} /> : null}
            <Field label="Bot" className="grow">
              {(p) => (
                <SelectInput {...p} value={botId ?? ''} onChange={(e) => navigate(`/memory/${encodeURIComponent(e.target.value)}`)}>
                  {list.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </SelectInput>
              )}
            </Field>
            {bot ? (
              <Button variant="ghost" onClick={() => navigate(botPath(bot.id))}>
                Open chat
              </Button>
            ) : null}
          </div>
          <Tabs group="memory" label="Memory kinds" value={kind} onChange={(id) => setKind(id as MemoryKind)} tabs={KINDS.map((k) => ({ id: k.id, label: k.label, count: counts[k.id] }))} />
          <div role="tabpanel" id={panelId('memory', kind)} aria-labelledby={tabId('memory', kind)} style={{ marginTop: 20 }}>
            <p className="muted" style={{ marginBottom: 12 }}>
              {KINDS.find((k) => k.id === kind)?.hint}
            </p>
            {memory.loading && !memory.data ? <SkeletonRows count={3} label="Loading memory" /> : null}
            {memory.error && !memory.data ? <ErrorState message={memory.error} onRetry={memory.reload} /> : null}
            {memory.data && entries.length === 0 ? <EmptyState icon="book" title="Nothing here yet">As you work together, {bot?.name ?? 'your Bot'} will add to this.</EmptyState> : null}
            <ul className="list" aria-label={KINDS.find((k) => k.id === kind)?.label}>
              {entries.map((entry) => (
                <li key={entry.id} className="list-item">
                  <div className="list-item__main">
                    <span className="list-item__title" style={{ fontWeight: 500 }}>
                      {entry.text}
                    </span>
                    <span className="chips">
                      <Chip tone={entry.source === 'user' ? 'accent' : 'neutral'}>{entry.source === 'user' ? 'You added this' : 'Learned by the Bot'}</Chip>
                      {entry.scope === 'user' ? <Chip tone="info">Shared with all Bots</Chip> : null}
                      <Chip tone="outline">{formatDateTime(entry.createdAt)}</Chip>
                    </span>
                  </div>
                  <IconButton icon="trash" label={`Forget: ${entry.text}`} size="sm" onClick={() => setDeleting(entry)} />
                </li>
              ))}
            </ul>
          </div>

          <form
            className="card card__pad stack"
            style={{ marginTop: 28 }}
            onSubmit={(event) => {
              event.preventDefault();
              void add();
            }}
          >
            <h2 className="section__title">Tell {bot?.name ?? 'your Bot'} something to remember</h2>
            <Field label="What" error={error}>
              {(p) => <TextArea {...p} rows={2} value={text} maxLength={500} placeholder="I prefer morning meetings." onChange={(e) => setText(e.target.value)} />}
            </Field>
            <div className="row row--wrap" style={{ alignItems: 'flex-end' }}>
              <Field label="Type" className="grow">
                {(p) => (
                  <SelectInput {...p} value={newKind} onChange={(e) => setNewKind(e.target.value as MemoryKind)}>
                    {KINDS.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.label.replace(/s$/, '')}
                      </option>
                    ))}
                  </SelectInput>
                )}
              </Field>
              <Button type="submit" variant="primary" icon="plus" busy={busy}>
                Remember
              </Button>
            </div>
          </form>
        </>
      )}
      <ConfirmDialog
        open={deleting !== null}
        title="Forget this?"
        message={deleting?.text}
        confirmLabel="Forget"
        onConfirm={async () => {
          if (!deleting) return;
          await api('DELETE /api/memory/:entryId', { params: { entryId: deleting.id } });
          memory.mutate((current) => current?.filter((e) => e.id !== deleting.id));
        }}
        onClose={() => setDeleting(null)}
      />
    </Page>
  );
}
