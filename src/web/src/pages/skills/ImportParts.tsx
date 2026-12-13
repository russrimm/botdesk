import { useEffect, useId, useRef, type RefObject } from 'react';
import { skillOriginUrl, type SkillImportResult, type SkillListing, type SkillNote, type SkillPreview } from '@botdesk/shared';
import { cx, gap } from '../../lib/cx';
import { formatBytes, pluralize } from '../../lib/time';
import { useResource } from '../../store/context';
import { Button, Chip } from '../../ui/controls';
import { ErrorState, SkeletonRows } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';
import { nameFromFolder, type Row } from './importModel';

const isNarrow = (): boolean => globalThis.matchMedia?.('(max-width: 899px)').matches ?? false;

export function Notes({ notes }: { notes: SkillNote[] }) {
  if (notes.length === 0) return null;
  return (
    <ul className="import-notes" aria-label="Notes">
      {notes.map((note, index) => (
        <li key={index} className={cx('callout', note.tone === 'warn' && 'callout--warn')}>
          <Icon name={note.tone === 'warn' ? 'alert' : 'info'} size={18} />
          <span>{note.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** "Imported 3 skills as drafts, skipped 1, 1 failed." */
export function summarize(result: SkillImportResult, published: boolean): string {
  const parts = [`Imported ${pluralize(result.imported, 'skill')}${result.imported > 0 ? (published ? ' and published them' : ' as drafts') : ''}`];
  if (result.skipped > 0) parts.push(`skipped ${result.skipped}`);
  if (result.failed > 0) parts.push(`${result.failed} failed`);
  return `${parts.join(', ')}.`;
}

const OUTCOME = {
  imported: { label: 'Imported', tone: 'ok' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
} as const;

export function Results({ result, published }: { result: SkillImportResult; published: boolean }) {
  return (
    <div className="stack" style={gap(14)}>
      <h3 className="import__summary">{summarize(result, published)}</h3>
      <ul className="list" aria-label="Import results">
        {result.results.map((item) => (
          <li key={item.folder} className="list-item list-item--top">
            <div className="list-item__main">
              <span className="list-item__title">
                {item.name ?? nameFromFolder(item.folder, result.repository)} <Chip tone={OUTCOME[item.status].tone}>{OUTCOME[item.status].label}</Chip>
              </span>
              {item.reason ? <span className="list-item__meta">{item.reason}</span> : null}
              <Notes notes={item.notes} />
            </div>
          </li>
        ))}
      </ul>
      {result.imported > 0 ? (
        <p className="callout">
          <Icon name="info" size={18} />
          <span>
            {published
              ? 'They are published. Turn a skill on for a Bot in that Bot’s settings so it can use it.'
              : 'They are drafts. Read each one on the Skills page, publish it, then turn it on for a Bot in that Bot’s settings.'}
          </span>
        </p>
      ) : null}
    </div>
  );
}

interface PreviewPaneProps {
  listing: SkillListing;
  /** The folder to preview; null shows the hint. The empty string is a skill at the root of the repository. */
  folder: string | null;
  selected: boolean;
  canSelect: boolean;
  onToggle: () => void;
  onBack: () => void;
}

export function PreviewPane({ listing, folder, selected, canSelect, onToggle, onBack }: PreviewPaneProps) {
  const preview = useResource<SkillPreview | null>(`skill-preview:${listing.commit}:${folder === null ? 'none' : `folder:${folder}`}`, async (client, signal) =>
    folder === null
      ? null
      : (await client('POST /api/skills/import/preview', { body: { repository: listing.repository, commit: listing.commit, folder }, signal })).preview,
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = preview.data?.folder;
  // On a narrow screen the preview replaces the list: start at its top, and move focus to it so a screen reader begins at the skill.
  useEffect(() => {
    if (shown === undefined || !isNarrow()) return;
    heading.current?.closest('.dialog__body')?.scrollTo?.({ top: 0 });
    heading.current?.focus({ preventScroll: true });
  }, [shown]);

  if (folder === null) return <p className="muted import__hint">Choose Preview on a skill to read it exactly as a Bot would.</p>;
  if (preview.error && !preview.data) return <ErrorState message={preview.error} onRetry={preview.reload} />;
  const data = preview.data;
  if (!data) return <SkeletonRows count={3} label="Loading preview" />;
  return (
    <div className="stack" style={gap(12)}>
      <Button className="import__back" size="sm" variant="ghost" icon="reply" onClick={onBack}>
        Back to the list
      </Button>
      <h3 className="import-preview__title" ref={heading} tabIndex={-1}>
        {data.name ?? nameFromFolder(data.folder, listing.repository)}
      </h3>
      {data.description ? <p>{data.description}</p> : null}
      <ul className="chips" aria-label="Details">
        <li>
          <Chip tone="outline">{pluralize(data.chars, 'character')}</Chip>
        </li>
        <li>
          <Chip tone="outline">{formatBytes(data.bytes)}</Chip>
        </li>
        <li>
          <Chip tone={data.license ? 'outline' : 'warn'}>{data.license ? `License: ${data.license}` : 'License not stated'}</Chip>
        </li>
      </ul>
      <a href={skillOriginUrl({ repository: listing.repository, folder: data.folder, commit: listing.commit })} target="_blank" rel="noopener noreferrer">
        View the source on GitHub
      </a>
      <div className="import-preview__select">
        <Button variant={selected ? 'default' : 'primary'} disabled={!selected && (!canSelect || data.state === 'blocked')} onClick={onToggle}>
          {selected ? 'Remove from selection' : 'Select this skill'}
        </Button>
      </div>
      {data.state === 'blocked' ? (
        <p className="callout callout--danger">
          <Icon name="alert" size={18} />
          <span>Can’t be imported. {data.reason}</span>
        </p>
      ) : null}
      <Notes notes={data.notes} />
      <div className="stack" style={gap(6)}>
        <h4 className="field__label">Instructions, as a Bot reads them</h4>
        <p className="field__hint">This is the Markdown source, not a rendered page, so comments a viewer would hide are visible here.</p>
        <pre className="import-preview__text" tabIndex={0} aria-label="Instructions as source text">
          {data.instructions}
        </pre>
        {data.cut ? <p className="field__hint">Only the first {data.instructions.length.toLocaleString('en-US')} characters are shown.</p> : null}
      </div>
    </div>
  );
}

interface RowProps {
  row: Row;
  selected: boolean;
  /** Why this skill cannot be added to the selection right now (the skill limits); undefined when it can. */
  limitReason: string | undefined;
  buttons: RefObject<Map<string, HTMLButtonElement>>;
  onToggle: () => void;
  onPreview: () => void;
  onRetry: () => void;
}

export function SkillRow({ row, selected, limitReason, buttons, onToggle, onPreview, onRetry }: RowProps) {
  const id = useId();
  const { candidate, detail, name } = row;
  const ready = detail?.state === 'ready';
  const problem = detail?.state === 'blocked' ? detail.reason : detail?.state === 'error' ? `Couldn’t read this skill. ${detail.reason ?? ''}`.trim() : undefined;
  const hint = ready && !selected ? limitReason : undefined;
  return (
    <li className="import-row" data-selected={selected}>
      <input id={`${id}-box`} type="checkbox" checked={selected} disabled={!ready || hint !== undefined} aria-labelledby={`${id}-name`} aria-describedby={`${id}-info`} onChange={onToggle} />
      <div className="import-row__body">
        <label id={`${id}-name`} htmlFor={`${id}-box`} className="import-row__name">
          {name}
        </label>
        <div id={`${id}-info`} className="stack" style={gap(2)}>
          <p className={cx('import-row__desc', problem && 'import-row__desc--problem')}>{problem ?? detail?.description ?? 'Reading the description…'}</p>
          {hint ? <p className="import-row__hint">{hint}</p> : null}
        </div>
        <ul className="chips" aria-label="Details">
          <li>
            <Chip tone="outline">{formatBytes(candidate.bytes)}</Chip>
          </li>
          {candidate.extraFiles > 0 ? (
            <li>
              <Chip tone="info" title={`${pluralize(candidate.extraFiles, 'file')} next to SKILL.md will not be imported`}>
                Has extra files
              </Chip>
            </li>
          ) : null}
          {candidate.imported ? (
            <li>
              <Chip tone="ok" icon="check">
                Imported
              </Chip>
            </li>
          ) : null}
          {detail?.nameTaken ? (
            <li>
              <Chip tone="warn">Name in use</Chip>
            </li>
          ) : null}
          {detail?.state === 'blocked' ? (
            <li>
              <Chip tone="danger">Can’t import</Chip>
            </li>
          ) : null}
        </ul>
      </div>
      <div className="import-row__actions">
        {detail?.state === 'error' ? (
          <Button size="sm" variant="ghost" aria-label={`Try ${name} again`} onClick={onRetry}>
            Try again
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Preview ${name}`}
          ref={(node) => {
            if (node) buttons.current.set(candidate.folder, node);
            else buttons.current.delete(candidate.folder);
          }}
          onClick={onPreview}
        >
          Preview
        </Button>
      </div>
    </li>
  );
}
