import { useEffect, useState } from 'react';
import { friendlyError } from '../../api/client';
import { Link } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip } from '../../ui/controls';
import { CardShell, CardSkeleton } from './CardShell';

/** A Bot's idea for a routine, connector or skill: Add / Dismiss. */
export function SuggestionCard({ suggestionId, compact }: { suggestionId: string; compact?: boolean }) {
  const suggestion = useSelector((s) => s.suggestions[suggestionId]);
  const actions = useActions();
  const [busy, setBusy] = useState<'accept' | 'dismiss' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!suggestion) void actions.loadLists().catch(() => undefined);
  }, [suggestion, actions]);

  if (!suggestion) return <CardSkeleton label="suggestion" />;

  const run = async (kind: 'accept' | 'dismiss'): Promise<void> => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'accept') await actions.acceptSuggestion(suggestion.id);
      else await actions.dismissSuggestion(suggestion.id);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const target = suggestion.kind === 'routine' ? '/routines' : suggestion.kind === 'connector' ? '/connectors' : '/skills';

  return (
    <CardShell
      tone={suggestion.status === 'pending' ? 'accent' : suggestion.status === 'accepted' ? 'ok' : 'muted'}
      icon="sparkles"
      kicker={`Suggested ${suggestion.kind}`}
      title={suggestion.title}
      status={
        suggestion.status === 'accepted' ? (
          <Chip tone="ok" icon="check">
            Added
          </Chip>
        ) : suggestion.status === 'dismissed' ? (
          <Chip>Dismissed</Chip>
        ) : undefined
      }
      label={`Suggestion: ${suggestion.title}`}
      compact={compact}
    >
      <div className="xcard__stack">
        <p className="xcard__reason">{suggestion.description}</p>
        {suggestion.status === 'pending' ? (
          <div className="xcard__actions">
            <Button variant="primary" size="sm" icon="plus" busy={busy === 'accept'} disabled={busy !== null} onClick={() => void run('accept')}>
              Add
            </Button>
            <Button size="sm" variant="ghost" busy={busy === 'dismiss'} disabled={busy !== null} onClick={() => void run('dismiss')}>
              Dismiss
            </Button>
          </div>
        ) : null}
        {suggestion.status === 'accepted' ? (
          <p className="xcard__meta">
            Added. You can change it on the <Link to={target}>{suggestion.kind === 'routine' ? 'Routines' : suggestion.kind === 'connector' ? 'Connectors' : 'Skills'}</Link> page.
          </p>
        ) : null}
        {error ? (
          <p className="field__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </CardShell>
  );
}
