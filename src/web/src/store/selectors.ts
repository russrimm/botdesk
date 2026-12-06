import type { Approval, Bot, Draft, Id, Message, SecureFormRequest, Takeover } from '@botdesk/shared';
import type { AppState, ConvKey } from './state';

/** Cache the last result by input identity so selectors keep returning stable references. */
export function memo1<A, R>(fn: (a: A) => R): (a: A) => R {
  let has = false;
  let lastA: A;
  let lastR: R;
  return (a) => {
    if (has && Object.is(a, lastA)) return lastR;
    lastA = a;
    lastR = fn(a);
    has = true;
    return lastR;
  };
}

const byTime = (a: { createdAt: string }, b: { createdAt: string }): number => Date.parse(a.createdAt) - Date.parse(b.createdAt);

/** Roster order: primary first, then pinned, then most recently updated. */
export const sortBots = memo1((bots: Record<Id, Bot>): Bot[] =>
  Object.values(bots).sort(
    (a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) ||
      Number(b.pinned) - Number(a.pinned) ||
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
      a.name.localeCompare(b.name),
  ),
);

export const pendingApprovals = memo1((approvals: Record<Id, Approval>): Approval[] =>
  Object.values(approvals)
    .filter((a) => a.status === 'pending')
    .sort(byTime),
);

export const pendingForms = memo1((forms: Record<Id, SecureFormRequest>): SecureFormRequest[] =>
  Object.values(forms)
    .filter((f) => f.status === 'pending')
    .sort(byTime),
);

/** Requested and active take-overs: both are waiting on the human. */
export const openTakeovers = memo1((takeovers: Record<Id, Takeover>): Takeover[] =>
  Object.values(takeovers)
    .filter((t) => t.status === 'requested' || t.status === 'active')
    .sort(byTime),
);

export const pendingDrafts = memo1((drafts: Record<Id, Draft>): Draft[] =>
  Object.values(drafts)
    .filter((d) => d.status === 'pending')
    .sort(byTime),
);

export const selectMessages = (state: AppState, key: ConvKey): Message[] => {
  const ids = state.conversations[key]?.ids ?? [];
  return ids.map((id) => state.messages[id]).filter((m): m is Message => m !== undefined);
};

/** Items that are waiting on the human, per bot. */
export function attentionCounts(
  approvals: Approval[],
  forms: SecureFormRequest[],
  takeovers: Takeover[],
  drafts: Draft[],
): Record<Id, number> {
  const counts: Record<Id, number> = {};
  for (const item of [...approvals, ...forms, ...takeovers, ...drafts]) counts[item.botId] = (counts[item.botId] ?? 0) + 1;
  return counts;
}
