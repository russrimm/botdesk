import { useMemo, useState } from 'react';
import type { Connector, Id, Routine, Skill } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { gap } from '../../lib/cx';
import { EVENT_SOURCES, TRIGGER_LABELS } from '../../lib/describe';
import { useActions, useResource, useSelector } from '../../store/context';
import { sortBots } from '../../store/selectors';
import { Button, Field, IconButton, SelectInput, TextArea, TextInput } from '../../ui/controls';
import { Dialog } from '../../ui/overlay';
import { blankTrigger, draftFromRoutine, toRoutineInput, validateRoutineDraft, type RoutineDraft, type TriggerDraft } from './form';

const TYPES: TriggerDraft['type'][] = ['schedule', 'webhook', 'email', 'watch', 'event'];

interface TriggerEditorProps {
  index: number;
  draft: TriggerDraft;
  errors: Record<string, string>;
  connectors: Connector[];
  onChange: (next: TriggerDraft) => void;
  onRemove: () => void;
}

function TriggerEditor({ index, draft, errors, connectors, onChange, onRemove }: TriggerEditorProps) {
  return (
    <fieldset className="trigger">
      <legend className="trigger__legend">
        Trigger {index + 1}: {draft.type === 'event' ? 'App event' : TRIGGER_LABELS[draft.type]}
      </legend>
      <IconButton icon="trash" label={`Remove trigger ${index + 1}`} size="sm" className="trigger__remove" onClick={onRemove} />
      <div className="stack" style={gap(12)}>
        {draft.type === 'schedule' ? (
          <>
            <div role="radiogroup" aria-label={`Trigger ${index + 1} schedule type`} className="segmented">
              {(['interval', 'cron'] as const).map((mode) => (
                <button key={mode} type="button" role="radio" aria-checked={draft.mode === mode} className="segmented__item" onClick={() => onChange({ ...draft, mode })}>
                  {mode === 'interval' ? 'Every few minutes' : 'Cron schedule'}
                </button>
              ))}
            </div>
            {draft.mode === 'interval' ? (
              <Field label="Every (minutes)" error={errors['every']} hint={`At least every ${LIMITS.routines.minScheduleMinutes} minutes.`}>
                {(p) => <TextInput {...p} inputMode="numeric" value={draft.every} onChange={(e) => onChange({ ...draft, every: e.target.value })} />}
              </Field>
            ) : (
              <Field label="Cron expression" error={errors['cron']} hint="Minute, hour, day of month, month, day of week. Example: 0 9 * * 1-5 runs at 9:00 on weekdays.">
                {(p) => <TextInput {...p} className="mono" value={draft.cron} placeholder="0 9 * * 1-5" onChange={(e) => onChange({ ...draft, cron: e.target.value })} />}
              </Field>
            )}
            <Field label="Time zone">{(p) => <TextInput {...p} value={draft.timezone} onChange={(e) => onChange({ ...draft, timezone: e.target.value })} />}</Field>
          </>
        ) : null}

        {draft.type === 'webhook' ? (
          <Field label="Only when the payload matches (optional)" hint="Describe what counts. Leave it empty to run on every call.">
            {(p) => <TextInput {...p} value={draft.filter} onChange={(e) => onChange({ ...draft, filter: e.target.value })} />}
          </Field>
        ) : null}

        {draft.type === 'email' ? (
          <>
            <Field label="From these senders (optional)" error={errors['senders']} hint="Email addresses or domains, separated by commas.">
              {(p) => <TextInput {...p} value={draft.senders} placeholder="billing@example.com, example.org" onChange={(e) => onChange({ ...draft, senders: e.target.value })} />}
            </Field>
            <div className="form-grid">
              <Field label="Subject contains (optional)">{(p) => <TextInput {...p} value={draft.subjectContains} onChange={(e) => onChange({ ...draft, subjectContains: e.target.value })} />}</Field>
              <Field label="Sent to alias (optional)" hint="The part after + in your Bot address.">
                {(p) => <TextInput {...p} value={draft.alias} placeholder="receipts" onChange={(e) => onChange({ ...draft, alias: e.target.value })} />}
              </Field>
            </div>
            <label className="check">
              <input type="checkbox" checked={draft.includeUnauthenticated} onChange={(e) => onChange({ ...draft, includeUnauthenticated: e.target.checked })} />
              <span>Include senders that fail email authentication (not recommended)</span>
            </label>
          </>
        ) : null}

        {draft.type === 'watch' ? (
          <>
            <div role="radiogroup" aria-label={`Trigger ${index + 1} watch target`} className="segmented">
              {(['web', 'app'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={draft.kind === kind}
                  className="segmented__item"
                  onClick={() => onChange({ ...draft, kind, interval: String(kind === 'web' ? LIMITS.routines.watchWebMinIntervalMinutes : LIMITS.routines.watchAppIntervalMinutes) })}
                >
                  {kind === 'web' ? 'Web page' : 'Connected app'}
                </button>
              ))}
            </div>
            {draft.kind === 'web' ? (
              <div className="form-grid">
                <Field label="Web address" error={errors['url']}>
                  {(p) => <TextInput {...p} type="url" value={draft.url} placeholder="https://example.com/pricing" onChange={(e) => onChange({ ...draft, url: e.target.value })} />}
                </Field>
                <Field label="Part of the page (optional)" hint="A CSS selector, like .price.">
                  {(p) => <TextInput {...p} className="mono" value={draft.selector} onChange={(e) => onChange({ ...draft, selector: e.target.value })} />}
                </Field>
              </div>
            ) : (
              <div className="form-grid">
                <Field label="App" error={errors['connectorId']}>
                  {(p) => (
                    <SelectInput {...p} value={draft.connectorId} onChange={(e) => onChange({ ...draft, connectorId: e.target.value })}>
                      <option value="">Choose an app…</option>
                      {connectors.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </SelectInput>
                  )}
                </Field>
                <Field label="What to look for" error={errors['query']}>
                  {(p) => <TextInput {...p} value={draft.query} placeholder="new issues labeled urgent" onChange={(e) => onChange({ ...draft, query: e.target.value })} />}
                </Field>
              </div>
            )}
            <div className="form-grid">
              <Field
                label="Check every (minutes)"
                error={errors['interval']}
                hint={`At least every ${draft.kind === 'web' ? LIMITS.routines.watchWebMinIntervalMinutes : LIMITS.routines.watchAppIntervalMinutes} minutes.`}
              >
                {(p) => <TextInput {...p} inputMode="numeric" value={draft.interval} onChange={(e) => onChange({ ...draft, interval: e.target.value })} />}
              </Field>
              <Field label="What counts as a change (optional)">
                {(p) => <TextInput {...p} value={draft.change} placeholder="a price drop" onChange={(e) => onChange({ ...draft, change: e.target.value })} />}
              </Field>
            </div>
          </>
        ) : null}

        {draft.type === 'event' ? (
          <>
            <div className="form-grid">
              <Field label="App">
                {(p) => (
                  <SelectInput {...p} value={draft.source} onChange={(e) => onChange({ ...draft, source: e.target.value as typeof draft.source })}>
                    {EVENT_SOURCES.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </SelectInput>
                )}
              </Field>
              <Field label="Event (optional)">
                {(p) => <TextInput {...p} value={draft.description} placeholder="a pull request is opened" onChange={(e) => onChange({ ...draft, description: e.target.value })} />}
              </Field>
            </div>
            <Field label="Only when (optional)" error={errors['filter']} hint="One key=value per line, like repo=botdesk.">
              {(p) => <TextArea {...p} rows={2} className="mono" value={draft.filter} onChange={(e) => onChange({ ...draft, filter: e.target.value })} />}
            </Field>
          </>
        ) : null}
      </div>
    </fieldset>
  );
}

interface RoutineDialogProps {
  routine: Routine | null;
  defaultBotId?: Id;
  onClose: () => void;
}

export function RoutineDialog({ routine, defaultBotId, onClose }: RoutineDialogProps) {
  const actions = useActions();
  const bots = useSelector((s) => s.bots);
  const routines = useSelector((s) => s.routines);
  const connectorsById = useSelector((s) => s.connectors);
  const timezone = useSelector((s) => s.me?.settings.timezone ?? 'UTC');
  const skills = useResource<Skill[]>('skills', async (api) => (await api('GET /api/skills')).skills);
  const botList = useMemo(() => sortBots(bots).filter((b) => !b.hidden || b.id === routine?.botId), [bots, routine?.botId]);
  const connectors = useMemo(() => Object.values(connectorsById), [connectorsById]);

  const [draft, setDraft] = useState<RoutineDraft>(() =>
    routine
      ? draftFromRoutine(routine)
      : { botId: defaultBotId ?? botList[0]?.id ?? '', name: '', instruction: '', skillIds: [], triggers: [blankTrigger('schedule', timezone)] },
  );
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const otherWebWatches = useMemo(
    () =>
      Object.values(routines)
        .filter((r) => r.id !== routine?.id)
        .flatMap((r) => r.triggers)
        .filter((t) => t.type === 'watch' && t.target.kind === 'web').length,
    [routines, routine?.id],
  );
  const result = validateRoutineDraft(draft, { otherWebWatches });
  const atTriggerLimit = draft.triggers.length >= LIMITS.routines.triggersPerRoutine;

  const update = (patch: Partial<RoutineDraft>): void => setDraft((d) => ({ ...d, ...patch }));
  const setTrigger = (index: number, next: TriggerDraft): void => update({ triggers: draft.triggers.map((t, i) => (i === index ? next : t)) });

  const save = async (): Promise<void> => {
    setSubmitted(true);
    if (!result.ok) return;
    setBusy(true);
    setFailure(null);
    try {
      await actions.saveRoutine(routine?.id ?? null, toRoutineInput(draft));
      onClose();
    } catch (error) {
      setFailure(friendlyError(error));
    } finally {
      setBusy(false);
    }
  };

  const show = <T,>(value: T | undefined): T | undefined => (submitted ? value : undefined);

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={routine ? 'Edit routine' : 'New routine'}
      description="A routine runs your Bot’s instruction whenever one of its triggers fires. Anything that sends or spends waits for your OK."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {routine ? 'Save routine' : 'Create routine'}
          </Button>
        </>
      }
    >
      <form
        className="stack"
        style={gap(18)}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="form-grid">
          <Field label="Bot" required error={show(result.fields['botId'])}>
            {(p) => (
              <SelectInput {...p} value={draft.botId} onChange={(e) => update({ botId: e.target.value })}>
                {botList.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </SelectInput>
            )}
          </Field>
          <Field label="Name" required error={show(result.fields['name'])}>
            {(p) => <TextInput {...p} data-autofocus value={draft.name} maxLength={80} onChange={(e) => update({ name: e.target.value })} />}
          </Field>
        </div>
        <Field label="What should the Bot do on each run?" required error={show(result.fields['instruction'])}>
          {(p) => <TextArea {...p} rows={3} value={draft.instruction} placeholder="Check the product page and tell me if the price drops below $1,100." onChange={(e) => update({ instruction: e.target.value })} />}
        </Field>

        {(skills.data ?? []).filter((s) => !s.draft).length > 0 ? (
          <fieldset className="fieldset">
            <legend className="field__label">Skills to use (optional)</legend>
            <div className="stack" style={gap(6)}>
              {(skills.data ?? [])
                .filter((s) => !s.draft)
                .map((skill) => (
                  <label key={skill.id} className="check">
                    <input
                      type="checkbox"
                      checked={draft.skillIds.includes(skill.id)}
                      onChange={(e) => update({ skillIds: e.target.checked ? [...draft.skillIds, skill.id] : draft.skillIds.filter((id) => id !== skill.id) })}
                    />
                    <span>{skill.name}</span>
                  </label>
                ))}
            </div>
          </fieldset>
        ) : null}

        <section aria-labelledby="triggers-heading" className="stack" style={gap(12)}>
          <div className="row row--between">
            <h3 id="triggers-heading" className="section__title" style={{ fontSize: 17 }}>
              Triggers <span className="subtle">({draft.triggers.length} of {LIMITS.routines.triggersPerRoutine})</span>
            </h3>
          </div>
          {draft.triggers.map((t, index) => (
            <TriggerEditor
              key={index}
              index={index}
              draft={t}
              errors={show(result.triggers[index]) ?? {}}
              connectors={connectors}
              onChange={(next) => setTrigger(index, next)}
              onRemove={() => update({ triggers: draft.triggers.filter((_x, i) => i !== index) })}
            />
          ))}
          {submitted
            ? result.general.map((message) => (
                <p key={message} className="field__error" role="alert">
                  {message}
                </p>
              ))
            : null}
          <div className="row row--wrap" role="group" aria-label="Add a trigger" style={gap(8)}>
            {TYPES.map((type) => (
              <Button key={type} size="sm" icon="plus" disabled={atTriggerLimit} onClick={() => update({ triggers: [...draft.triggers, blankTrigger(type, timezone)] })}>
                {type === 'event' ? 'App event' : TRIGGER_LABELS[type]}
              </Button>
            ))}
          </div>
          {atTriggerLimit ? <p className="subtle">You’ve reached the limit of {LIMITS.routines.triggersPerRoutine} triggers.</p> : null}
        </section>

        {failure ? (
          <p className="field__error" role="alert">
            {failure}
          </p>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
