import { useEffect, useState } from 'react';
import { friendlyError } from '../../api/client';
import { WARNING_LABELS } from '../../lib/describe';
import { formatClock, hostOf, timeUntil } from '../../lib/time';
import { useNow } from '../../lib/useNow';
import { Link } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { CardShell, CardSkeleton } from './CardShell';
import { PhoneBrief } from './PhoneBrief';
import type { ApprovalDecision } from '@botdesk/shared';

const DECISION_COPY: Record<ApprovalDecision, string> = {
  allow_once: 'You allowed this once',
  always_allow: 'You allowed this and saved a rule',
  deny: 'You denied this',
};

/** Approval request: Allow once / Always allow (when offered) / Deny. A phone call shows its whole brief and is never "always". */
export function ApprovalCard({ approvalId, compact }: { approvalId: string; compact?: boolean }) {
  const approval = useSelector((s) => s.approvals[approvalId]);
  const botName = useSelector((s) => (approval ? s.bots[approval.botId]?.name : undefined));
  const actions = useActions();
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(30_000);

  useEffect(() => {
    if (!approval) void actions.loadApprovals().catch(() => undefined);
  }, [approval, actions]);

  if (!approval) return <CardSkeleton label="approval" />;

  const phone = approval.action.tool === 'phone_call';
  const pending = approval.status === 'pending';
  const expiredByClock = pending && approval.expiresAt !== undefined && Date.parse(approval.expiresAt) <= now;
  const expired = approval.status === 'expired' || expiredByClock;

  const decide = async (decision: ApprovalDecision): Promise<void> => {
    setBusy(decision);
    setError(null);
    try {
      await actions.decideApproval(approval.id, decision);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const status = expired ? (
    <Chip tone="neutral">Expired</Chip>
  ) : approval.status === 'allowed' ? (
    <Chip tone="ok" icon="check">
      Allowed
    </Chip>
  ) : approval.status === 'denied' ? (
    <Chip tone="danger" icon="x">
      Denied
    </Chip>
  ) : (
    <Chip tone="human">Needs your OK</Chip>
  );

  return (
    <CardShell
      tone={pending && !expired ? 'human' : approval.status === 'allowed' ? 'ok' : approval.status === 'denied' ? 'danger' : 'muted'}
      icon={phone ? 'phone' : 'shield'}
      kicker={phone ? 'Phone call' : approval.kind === 'safety_check' ? 'Safety check' : 'Approval'}
      title={approval.action.summary}
      status={status}
      label={`Approval request: ${approval.action.summary}`}
      compact={compact}
      className={phone ? 'xcard--phone' : undefined}
    >
      <div className="xcard__stack">
        {botName ? <p className="xcard__meta">{botName} wants to {phone ? 'place this call' : 'do this'}.</p> : null}
        {phone ? (
          <PhoneBrief args={approval.action.args} />
        ) : approval.action.target ? (
          <p className="xcard__target">
            <Icon name="globe" size={14} />
            <span className="truncate" title={approval.action.target}>
              {hostOf(approval.action.target)}
            </span>
          </p>
        ) : null}
        {approval.warnings.length > 0 ? (
          <ul className="chips" aria-label="Warnings">
            {approval.warnings.map((w) => (
              <li key={w}>
                <Chip tone={w === 'prompt_injection_suspected' || w === 'irreversible' ? 'danger' : 'warn'} icon="alert">
                  {WARNING_LABELS[w]}
                </Chip>
              </li>
            ))}
          </ul>
        ) : null}
        {approval.matchedRuleId ? (
          <p className="xcard__meta">
            This matched one of your Ask first rules. <Link to="/rules">Edit rule</Link>
          </p>
        ) : null}
        {pending && !expired && approval.background && approval.expiresAt ? (
          <p className="xcard__meta">Background task. This request expires {timeUntil(approval.expiresAt, now)}.</p>
        ) : null}

        {pending && !expired ? (
          <div className="xcard__actions">
            <Button variant="primary" size="sm" icon="check" busy={busy === 'allow_once'} disabled={busy !== null} onClick={() => void decide('allow_once')}>
              Allow once
            </Button>
            {approval.offerAlways && !phone ? (
              <Button size="sm" busy={busy === 'always_allow'} disabled={busy !== null} onClick={() => void decide('always_allow')}>
                Always allow
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" busy={busy === 'deny'} disabled={busy !== null} onClick={() => void decide('deny')}>
              Deny
            </Button>
          </div>
        ) : null}

        {expired ? <p className="xcard__meta">This request expired. Ask your Bot to try again if you still want it.</p> : null}
        {!pending && !expired && approval.decision ? (
          <p className="xcard__meta">
            {DECISION_COPY[approval.decision]}
            {approval.decidedAt ? ` at ${formatClock(approval.decidedAt)}` : ''}.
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
