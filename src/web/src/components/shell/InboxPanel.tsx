import { useMemo } from 'react';
import type { Approval } from '@botdesk/shared';
import { useInbox } from '../../store/hooks';
import { useSelector } from '../../store/context';
import { EmptyState } from '../../ui/feedback';
import { ApprovalCard } from '../cards/ApprovalCard';
import { DraftCard } from '../cards/DraftCard';
import { SecureFormCard } from '../cards/SecureFormCard';
import { SuggestionCard } from '../cards/SuggestionCard';
import { TakeoverCard } from '../cards/TakeoverCard';
import { Icon } from '../../ui/Icon';

function Group({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  if (count === 0) return null;
  return (
    <section className="inbox__group" aria-label={`${title}, ${count}`}>
      <h3 className="inbox__heading">
        {title} <span className="inbox__count">{count}</span>
      </h3>
      <div className="inbox__list">{children}</div>
    </section>
  );
}

/** Approvals inbox: everything a Bot is waiting on you for, newest context first. */
export function InboxPanel() {
  const inbox = useInbox();
  const allApprovals = useSelector((s) => s.approvals);
  const suggestions = useSelector((s) => s.suggestions);
  const pendingSuggestions = useMemo(() => Object.values(suggestions).filter((s) => s.status === 'pending'), [suggestions]);
  const recent = useMemo(
    () =>
      Object.values(allApprovals)
        .filter((a): a is Approval => a.status !== 'pending')
        .sort((a, b) => Date.parse(b.decidedAt ?? b.createdAt) - Date.parse(a.decidedAt ?? a.createdAt))
        .slice(0, 4),
    [allApprovals],
  );

  return (
    <div className="inbox">
      {inbox.count === 0 && pendingSuggestions.length === 0 ? (
        <EmptyState icon="check" title="You’re all caught up">
          Approvals, sign-in forms, take-over requests and drafts show up here when a Bot needs you.
        </EmptyState>
      ) : null}

      <Group title="Needs your OK" count={inbox.approvals.length}>
        {inbox.approvals.map((a) => (
          <ApprovalCard key={a.id} approvalId={a.id} compact />
        ))}
      </Group>
      <Group title="Needs your details" count={inbox.forms.length}>
        {inbox.forms.map((f) => (
          <SecureFormCard key={f.id} formId={f.id} compact />
        ))}
      </Group>
      <Group title="Needs you at the computer" count={inbox.takeovers.length}>
        {inbox.takeovers.map((t) => (
          <TakeoverCard key={t.id} takeoverId={t.id} compact />
        ))}
      </Group>
      <Group title="Drafts to review" count={inbox.drafts.length}>
        {inbox.drafts.map((d) => (
          <DraftCard key={d.id} draftId={d.id} compact />
        ))}
      </Group>
      <Group title="Ideas" count={pendingSuggestions.length}>
        {pendingSuggestions.map((s) => (
          <SuggestionCard key={s.id} suggestionId={s.id} compact />
        ))}
      </Group>

      {recent.length > 0 ? (
        <details className="inbox__recent">
          <summary>
            <Icon name="clock" size={15} /> Recently decided
          </summary>
          <div className="inbox__list">
            {recent.map((a) => (
              <ApprovalCard key={a.id} approvalId={a.id} compact />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
