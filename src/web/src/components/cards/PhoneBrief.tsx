import type { ReactNode } from 'react';
import { formatUsd } from '../../lib/phone';
import { pluralize } from '../../lib/time';

export interface PhoneBriefData {
  number?: string;
  purpose?: string;
  askFor?: string;
  facts: string[];
  authorized: string[];
  maxMinutes?: number;
  estimatedMaxCostUsd?: number;
  disclosure?: string;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap((item) => text(item) ?? []) : []);
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined);

/** `args` comes from the Bot: every field is checked for its type and anything else is left out. */
export function readPhoneBrief(args: Record<string, unknown> | undefined): PhoneBriefData {
  return {
    number: text(args?.['number']),
    purpose: text(args?.['purpose']),
    askFor: text(args?.['askFor']),
    facts: texts(args?.['facts']),
    authorized: texts(args?.['authorized']),
    maxMinutes: count(args?.['maxMinutes']),
    estimatedMaxCostUsd: count(args?.['estimatedMaxCostUsd']),
    disclosure: text(args?.['disclosure']),
  };
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="phonebrief__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Items({ items }: { items: string[] }) {
  return (
    <ul className="phonebrief__list">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

/** What a Bot wants a phone call to do, as the approval card shows it. Everything is rendered as plain text. */
export function PhoneBrief({ args }: { args: Record<string, unknown> | undefined }) {
  const brief = readPhoneBrief(args);
  return (
    <dl className="phonebrief">
      {brief.number ? (
        <Row label="Number">
          <span className="mono">{brief.number}</span>
        </Row>
      ) : null}
      {brief.purpose ? <Row label="Purpose">{brief.purpose}</Row> : null}
      {brief.askFor ? <Row label="Ask for">{brief.askFor}</Row> : null}
      <Row label="The assistant may share only these facts">
        {brief.facts.length > 0 ? <Items items={brief.facts} /> : 'None. The assistant won’t share any details about you.'}
      </Row>
      {brief.authorized.length > 0 ? (
        <Row label="May agree to without asking you">
          <Items items={brief.authorized} />
        </Row>
      ) : null}
      {brief.maxMinutes !== undefined ? <Row label="Limits">{`Up to ${pluralize(brief.maxMinutes, 'minute')}`}</Row> : null}
      {brief.estimatedMaxCostUsd !== undefined ? <Row label="Estimated maximum cost">{`${formatUsd(brief.estimatedMaxCostUsd)} (an estimate, not a quote)`}</Row> : null}
      {brief.disclosure ? (
        <Row label="It will start by saying">
          <q className="phonebrief__say">{brief.disclosure}</q>
        </Row>
      ) : null}
    </dl>
  );
}
