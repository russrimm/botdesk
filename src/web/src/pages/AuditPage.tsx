import { useState } from 'react';
import type { AuditEvent } from '@botdesk/shared';
import { describeAuditEvent } from '../lib/audit';
import { formatDateTime } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { useResource, useSelector } from '../store/context';
import { sortBots } from '../store/selectors';
import { Button, Chip, Field, SelectInput } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/layout';

function summarize(detail: Record<string, unknown>): string {
  return Object.entries(detail)
    .slice(0, 4)
    .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
    .join(' · ');
}

export function AuditPage() {
  usePageTitle('Audit log');
  const bots = useSelector((s) => s.bots);
  const [botId, setBotId] = useState('');
  const audit = useResource<AuditEvent[]>(
    `audit:${botId}`,
    async (api, signal) => (await api('GET /api/audit', { query: { limit: '100', botId: botId || undefined }, signal })).events,
  );

  return (
    <Page
      title="Audit log"
      lede="What your Bots did and what you decided. Events carry metadata only. Passwords, secrets and form values are never recorded."
      actions={
        <Button icon="refresh" onClick={audit.reload}>
          Refresh
        </Button>
      }
    >
      <div style={{ maxWidth: 320, marginBottom: 20 }}>
        <Field label="Show events for">
          {(p) => (
            <SelectInput {...p} value={botId} onChange={(e) => setBotId(e.target.value)}>
              <option value="">Everything</option>
              {sortBots(bots).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </SelectInput>
          )}
        </Field>
      </div>
      {audit.loading && !audit.data ? <SkeletonRows count={5} label="Loading audit log" /> : null}
      {audit.error && !audit.data ? <ErrorState message={audit.error} onRetry={audit.reload} /> : null}
      {audit.data?.length === 0 ? <EmptyState icon="list" title="No events yet">Activity shows up here as your Bots work.</EmptyState> : null}
      <ol className="audit" aria-label="Audit events">
        {(audit.data ?? []).map((event) => {
          const known = describeAuditEvent(event);
          return (
            <li key={event.id} className="audit__item">
              <time className="audit__time" dateTime={event.ts}>
                {formatDateTime(event.ts)}
              </time>
              <div className="audit__body">
                <div className="row row--wrap" style={{ '--gap': '8px' } as React.CSSProperties}>
                  {known ? (
                    <Chip tone={known.tone} icon={known.icon} title={event.kind}>
                      {known.label}
                    </Chip>
                  ) : (
                    <Chip tone="outline" className="mono">
                      {event.kind}
                    </Chip>
                  )}
                  {event.botId && bots[event.botId] ? <Chip tone="accent">{bots[event.botId]?.name}</Chip> : null}
                </div>
                {Object.keys(event.detail).length > 0 ? (
                  <details>
                    <summary className="muted">{known?.summary || summarize(event.detail)}</summary>
                    <pre className="audit__json">{JSON.stringify(event.detail, null, 2)}</pre>
                  </details>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </Page>
  );
}
