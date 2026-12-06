import { useMemo } from 'react';
import { openTakeovers, pendingApprovals, pendingDrafts, pendingForms } from './selectors';
import { useSelector } from './context';

/** Everything waiting on the human, plus the total (tab badge, roster and app badge). */
export function useInbox() {
  const approvals = useSelector((s) => s.approvals);
  const forms = useSelector((s) => s.secureForms);
  const takeovers = useSelector((s) => s.takeovers);
  const drafts = useSelector((s) => s.drafts);
  return useMemo(() => {
    const a = pendingApprovals(approvals);
    const f = pendingForms(forms);
    const t = openTakeovers(takeovers);
    const d = pendingDrafts(drafts);
    return { approvals: a, forms: f, takeovers: t, drafts: d, count: a.length + f.length + t.length + d.length };
  }, [approvals, forms, takeovers, drafts]);
}
