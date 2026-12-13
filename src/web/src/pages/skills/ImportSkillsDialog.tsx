import { useEffect, useReducer, useRef, useState } from 'react';
import type { SkillImportResult, SkillListRequest, SkillListing, SkillSource } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { cx, gap } from '../../lib/cx';
import { pluralize } from '../../lib/time';
import { useApi, useResource } from '../../store/context';
import { Button, Field, SelectInput, TextInput } from '../../ui/controls';
import { EmptyState, ErrorState, LiveRegion, SkeletonRows } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';
import { Dialog } from '../../ui/overlay';
import { PAGE, browseReducer, freshBrowse, matchesQuery, nameFromFolder, nextToRead, type Row } from './importModel';
import { PreviewPane, Results, SkillRow, summarize } from './ImportParts';

const CUSTOM = 'custom';
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;

interface Options {
  onNameTaken: 'skip' | 'number';
  publish: boolean;
  again: boolean;
}

/**
 * "Import skills": pick a source from the menu (or any public GitHub repository), search its skills, preview them as
 * source text, and import the ones you choose. The hub reads GitHub; this dialog only talks to the hub.
 */
export function ImportSkillsDialog({ onClose }: { onClose: () => void }) {
  const api = useApi();
  const sources = useResource<SkillSource[]>('skill-import-sources', async (client, signal) => (await client('GET /api/skills/import/sources', { signal })).sources);
  const [choice, setChoice] = useState<string | null>(null);
  const [form, setForm] = useState({ repository: '', ref: '', folder: '' });
  const [formError, setFormError] = useState<string | null>(null);
  const [custom, setCustom] = useState<SkillListRequest | null>(null);
  const [nonce, setNonce] = useState(0);
  const [browse, dispatch] = useReducer(browseReducer, undefined, freshBrowse);
  const [options, setOptions] = useState<Options>({ onNameTaken: 'skip', publish: false, again: false });
  const [result, setResult] = useState<SkillImportResult | null>(null);
  const [published, setPublished] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const returnFocus = useRef<string | null>(null);

  // The first source is the default: the list starts loading as soon as the menu is known.
  const chosen = choice ?? sources.data?.[0]?.id ?? null;
  const request: SkillListRequest | null = chosen === CUSTOM ? custom : chosen ? { sourceId: chosen } : null;
  const listing = useResource<SkillListing | null>(`skill-listing:${JSON.stringify([request, nonce])}`, async (client, signal) =>
    request ? client('POST /api/skills/import/list', { body: { ...request, ...(nonce > 0 ? { refresh: true } : {}) }, signal }) : null,
  );
  const data = listing.data ?? undefined;
  const source = sources.data?.find((entry) => entry.id === chosen);

  const rows: Row[] = (data?.skills ?? []).map((candidate) => {
    const detail = browse.details[candidate.folder];
    return { candidate, detail, name: detail?.name ?? nameFromFolder(candidate.folder, data?.repository ?? '') };
  });
  const query = browse.query.trim();
  const matching = query ? rows.filter((row) => matchesQuery(row, query)) : rows;
  const visible = matching.slice(0, browse.shown);
  const repository = data?.repository;
  const commit = data?.commit;
  const wantedKey = JSON.stringify(nextToRead(rows, visible, query !== ''));
  const read = Object.keys(browse.details).length;

  // Read the descriptions of what is on screen (and, while searching, of everything), one batch at a time.
  useEffect(() => {
    if (!repository || !commit || browse.describeError) return;
    const folders = JSON.parse(wantedKey) as string[];
    if (folders.length === 0) return;
    const controller = new AbortController();
    api('POST /api/skills/import/describe', { body: { repository, commit, folders }, signal: controller.signal })
      .then((answer) => dispatch({ type: 'details', skills: answer.skills }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) dispatch({ type: 'describe-failed', message: friendlyError(error) });
      });
    return () => controller.abort();
  }, [api, repository, commit, wantedKey, browse.retry, browse.describeError]);

  // Back from the preview on a narrow screen: the list is shown again, and focus returns to the skill that was open.
  useEffect(() => {
    if (browse.preview === null && returnFocus.current !== null) {
      buttons.current.get(returnFocus.current)?.focus();
      returnFocus.current = null;
    }
  }, [browse.preview]);

  const limit = data ? Math.min(data.maxSelect, data.room) : 0;
  const atLimit = browse.selected.length >= limit;
  const limitReason =
    data && atLimit
      ? data.room === 0
        ? 'You have the most skills allowed. Delete some to import more.'
        : data.room < data.maxSelect
          ? `You have room for ${pluralize(data.room, 'more skill')}.`
          : `Up to ${data.maxSelect} at once.`
      : undefined;
  const importedFolders = new Set(data?.skills.filter((skill) => skill.imported).map((skill) => skill.folder));
  const selectedImported = browse.selected.filter((folder) => importedFolders.has(folder));
  const willImport = browse.selected.filter(
    (folder) => !(importedFolders.has(folder) && !options.again) && !(options.onNameTaken === 'skip' && browse.details[folder]?.nameTaken),
  );
  const left = browse.selected.length - willImport.length;

  const chooseSource = (value: string): void => {
    setChoice(value);
    setFormError(null);
    dispatch({ type: 'reset' });
  };
  const loadCustom = (): void => {
    const name = form.repository.trim();
    if (!REPOSITORY.test(name)) {
      setFormError('Enter the repository as owner/repo, for example github/awesome-copilot.');
      return;
    }
    setFormError(null);
    setCustom({ repository: name, ...(form.ref.trim() ? { ref: form.ref.trim() } : {}), ...(form.folder.trim() ? { folder: form.folder.trim() } : {}) });
    dispatch({ type: 'reset' });
  };
  const checkAgain = (): void => {
    setNonce((n) => n + 1);
    dispatch({ type: 'reset' });
  };
  const runImport = async (): Promise<void> => {
    if (!data) return;
    setBusy(true);
    setFailure(null);
    try {
      const answer = await api('POST /api/skills/import', {
        body: { repository: data.repository, commit: data.commit, folders: browse.selected, onNameTaken: options.onNameTaken, again: options.again, publish: options.publish },
      });
      setResult(answer);
      setPublished(options.publish);
      setAnnouncement(summarize(answer, options.publish));
    } catch (cause) {
      setFailure(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };
  const importMore = (): void => {
    setResult(null);
    setAnnouncement('');
    dispatch({ type: 'reset' });
    listing.reload();
  };

  const footer = result ? (
    <>
      <Button onClick={importMore}>Import more</Button>
      <Button variant="primary" onClick={onClose}>
        Done
      </Button>
    </>
  ) : (
    <>
      <Button onClick={onClose} disabled={busy}>
        Cancel
      </Button>
      <Button variant="primary" busy={busy} disabled={willImport.length === 0} onClick={() => void runImport()}>
        {willImport.length === 0 ? 'Import skills' : `Import ${pluralize(willImport.length, 'skill')}`}
      </Button>
    </>
  );

  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      size="xl"
      title="Import skills"
      description="Pull ready-made skills from GitHub. They arrive as drafts: you read them first, then publish."
      footer={footer}
    >
      <LiveRegion text={announcement} />
      {result ? (
        <Results result={result} published={published} />
      ) : (
        <div className={cx('import', browse.preview !== null && 'import--previewing')}>
          <div className="import__source">
            <Field label="Source">
              {(p) => (
                <SelectInput {...p} data-autofocus value={chosen ?? ''} onChange={(event) => chooseSource(event.target.value)}>
                  {sources.data ? null : <option value="">{sources.error ? 'The menu could not be loaded' : 'Loading the menu…'}</option>}
                  {(sources.data ?? []).map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                  <option value={CUSTOM}>Another GitHub repository…</option>
                </SelectInput>
              )}
            </Field>
            {sources.error && !sources.data ? <ErrorState message={sources.error} onRetry={sources.reload} /> : null}
            {chosen === CUSTOM ? (
              <form
                className="import__custom"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  loadCustom();
                }}
              >
                <Field label="Repository" required error={formError} hint="Any public repository with folders that hold a SKILL.md, as owner/repo.">
                  {(p) => <TextInput {...p} value={form.repository} placeholder="github/awesome-copilot" autoComplete="off" spellCheck={false} onChange={(event) => setForm({ ...form, repository: event.target.value })} />}
                </Field>
                <Field label="Branch or tag" hint="The default branch when empty.">
                  {(p) => <TextInput {...p} value={form.ref} placeholder="main" autoComplete="off" spellCheck={false} onChange={(event) => setForm({ ...form, ref: event.target.value })} />}
                </Field>
                <Field label="Folder" hint="Where the skills are, such as skills. The whole repository when empty.">
                  {(p) => <TextInput {...p} value={form.folder} placeholder="skills" autoComplete="off" spellCheck={false} onChange={(event) => setForm({ ...form, folder: event.target.value })} />}
                </Field>
                <div className="import__custom-go">
                  <Button type="submit" variant="primary" icon="search" busy={custom !== null && listing.loading && !data}>
                    Load skills
                  </Button>
                </div>
              </form>
            ) : source ? (
              <p className="muted">{source.description}</p>
            ) : null}
          </div>

          {request && listing.error && !data ? <ErrorState message={listing.error} onRetry={checkAgain} /> : null}
          {request && listing.loading && !data ? <SkeletonRows count={4} label="Loading skills" /> : null}

          {data ? (
            <>
              <p className="import__meta">
                <a href={data.url} target="_blank" rel="noopener noreferrer">
                  {data.repository}
                </a>{' '}
                · {data.ref} · commit {data.commit.slice(0, 7)} ·{' '}
                {data.license ? `License: ${data.license}.` : 'GitHub found no license for the repository. Each skill may state its own; check the source.'}{' '}
                <button type="button" className="linkbtn" onClick={checkAgain}>
                  Check GitHub again
                </button>
              </p>
              {data.truncated ? (
                <p className="callout callout--warn">
                  <Icon name="info" size={18} />
                  <span>This repository has more skills than can be listed here. Choose a folder to narrow it down.</span>
                </p>
              ) : null}
              <div className="import__browser">
                <div className="import__list-pane">
                  <div className="stack" style={gap(10)}>
                    <TextInput
                      type="search"
                      aria-label="Search skills"
                      placeholder="Search by name or description"
                      value={browse.query}
                      autoComplete="off"
                      onChange={(event) => dispatch({ type: 'search', query: event.target.value })}
                    />
                    <p className="import__count subtle">
                      {query ? `${matching.length} of ${pluralize(rows.length, 'skill')} match` : pluralize(rows.length, 'skill')}
                      {query && read < rows.length ? ` · reading descriptions, ${read} of ${rows.length} so far` : ''}
                      {' · '}
                      {data.room === 0 ? 'you have the most skills allowed' : `select up to ${limit}`}
                    </p>
                    {browse.describeError ? (
                      <div className="callout callout--danger" role="alert">
                        <Icon name="alert" size={18} />
                        <span>
                          {browse.describeError}{' '}
                          <button type="button" className="linkbtn" onClick={() => dispatch({ type: 'retry' })}>
                            Try again
                          </button>
                        </span>
                      </div>
                    ) : null}
                    {rows.length === 0 ? (
                      <EmptyState icon="search" title="No skills found">
                        This {data.folder ? `folder (${data.folder})` : 'repository'} has no folders with a SKILL.md. Check the folder name, or choose another source.
                      </EmptyState>
                    ) : null}
                    {rows.length > 0 && matching.length === 0 ? <p className="muted">Nothing matches “{query}”.</p> : null}
                    <ul className="import__list" aria-label={`Skills in ${data.repository}`}>
                      {visible.map((row) => (
                        <SkillRow
                          key={row.candidate.folder}
                          row={row}
                          selected={browse.selected.includes(row.candidate.folder)}
                          limitReason={limitReason}
                          buttons={buttons}
                          onToggle={() => dispatch({ type: 'toggle', folder: row.candidate.folder, limit })}
                          onPreview={() => {
                            returnFocus.current = row.candidate.folder;
                            dispatch({ type: 'preview', folder: row.candidate.folder });
                          }}
                          onRetry={() => dispatch({ type: 'retry', folder: row.candidate.folder })}
                        />
                      ))}
                    </ul>
                    {matching.length > visible.length ? (
                      <div>
                        <Button onClick={() => dispatch({ type: 'more' })}>Show {Math.min(PAGE, matching.length - visible.length)} more</Button>
                      </div>
                    ) : null}
                    {browse.selected.length > 0 ? (
                      <p className="import__count">
                        {pluralize(browse.selected.length, 'skill')} selected.{' '}
                        <button type="button" className="linkbtn" onClick={() => dispatch({ type: 'unselect-all' })}>
                          Clear selection
                        </button>
                      </p>
                    ) : null}
                    <fieldset className="fieldset import__options">
                      <legend className="field__label">If a skill with the same name already exists</legend>
                      <div className="stack" style={gap(8)}>
                        <label className="radio">
                          <input type="radio" name="name-taken" checked={options.onNameTaken === 'skip'} onChange={() => setOptions({ ...options, onNameTaken: 'skip' })} />
                          <span>
                            Skip the new one
                            <span className="radio__hint">Yours stays as it is.</span>
                          </span>
                        </label>
                        <label className="radio">
                          <input type="radio" name="name-taken" checked={options.onNameTaken === 'number'} onChange={() => setOptions({ ...options, onNameTaken: 'number' })} />
                          <span>
                            Import it with a number added
                            <span className="radio__hint">For example pdf-2.</span>
                          </span>
                        </label>
                      </div>
                    </fieldset>
                    {selectedImported.length > 0 ? (
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={options.again}
                          onChange={(event) => setOptions({ ...options, again: event.target.checked, onNameTaken: event.target.checked ? 'number' : options.onNameTaken })}
                        />
                        <span>
                          Import {pluralize(selectedImported.length, 'skill')} again that you imported before
                          <span className="radio__hint">They are skipped unless you tick this.</span>
                        </span>
                      </label>
                    ) : null}
                    <label className="check">
                      <input type="checkbox" checked={options.publish} onChange={(event) => setOptions({ ...options, publish: event.target.checked })} />
                      <span>
                        Publish right away
                        <span className="radio__hint">Skips your review. These are third-party instructions your Bots will follow, so leave this off unless you have read them.</span>
                      </span>
                    </label>
                    {left > 0 ? (
                      <p className="import__count subtle">
                        {pluralize(left, 'selected skill')} will be skipped: {options.again ? '' : 'already imported, or '}the name is in use.
                      </p>
                    ) : null}
                    {failure ? (
                      <p className="field__error" role="alert">
                        {failure}
                      </p>
                    ) : null}
                  </div>
                </div>
                <aside className="import__preview" aria-label="Preview">
                  <PreviewPane
                    listing={data}
                    folder={browse.preview}
                    selected={browse.preview !== null && browse.selected.includes(browse.preview)}
                    canSelect={browse.selected.length < limit}
                    onToggle={() => browse.preview !== null && dispatch({ type: 'toggle', folder: browse.preview, limit })}
                    onBack={() => dispatch({ type: 'preview', folder: null })}
                  />
                </aside>
              </div>
            </>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
