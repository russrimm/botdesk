import { useEffect, useState, type FormEvent } from 'react';
import { LIMITS, PHONE_COUNTRIES, defaultPhoneSettings, type PhoneConfig, type PhoneSettings } from '@botdesk/shared';
import { ApiError, friendlyError } from '../../api/client';
import { gap } from '../../lib/cx';
import { formatUsd, phoneError } from '../../lib/phone';
import { pluralize } from '../../lib/time';
import { botPath, navigate } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip, Field, IconButton, Switch, TextInput } from '../../ui/controls';
import { SkeletonRows, useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';
import { checkNewNumber, draftOf, validatePhoneDraft, type PhoneDraft } from './phoneForm';

const loadErrorText = (cause: unknown): string => (cause instanceof ApiError && cause.status === 404 ? 'This hub doesn’t offer phone calls.' : friendlyError(cause));

/** Settings > Phone calls: whether Bots may place calls, with which limits, and what the other party hears. Off by default. */
export function PhoneCard() {
  const actions = useActions();
  const config = useSelector((s) => s.phoneConfig);
  const saved = useSelector((s) => s.me?.settings.phone);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    actions.loadPhoneConfig().catch((cause: unknown) => {
      if (current) setLoadError(loadErrorText(cause));
    });
    return () => {
      current = false;
    };
  }, [actions]);

  if (!config) {
    return loadError ? (
      <div className="card card__pad stack">
        <p className="field__error" role="alert">
          {loadError}
        </p>
        <div>
          <Button
            icon="refresh"
            onClick={() => {
              setLoadError(null);
              actions.loadPhoneConfig().catch((cause: unknown) => setLoadError(loadErrorText(cause)));
            }}
          >
            Try again
          </Button>
        </div>
      </div>
    ) : (
      <div className="card card__pad">
        <SkeletonRows count={2} label="Loading phone call settings" />
      </div>
    );
  }
  return <PhoneForm saved={saved ?? defaultPhoneSettings()} config={config} />;
}

function Notes({ config }: { config: PhoneConfig }) {
  const perMinute = config.rates.carrierPerMinute + config.rates.modelPerMinute;
  const carrier = config.carrier ? `${config.carrier.charAt(0).toUpperCase()}${config.carrier.slice(1)}` : 'your phone carrier';
  const notes = [
    `Calls cost money: an estimated ${formatUsd(perMinute)} per minute. In the last 24 hours you placed ${pluralize(config.usage.callsPlaced, 'call')}, an estimated ${formatUsd(config.usage.estimatedSpendUsd)} in all.`,
    `The audio and a text transcript of each call pass through the phone carrier (${carrier}) and Microsoft Azure.`,
    `Calls aren’t recorded as audio. BotDesk keeps the call record and its text transcript for ${LIMITS.phone.retentionDays} days.`,
    'You approve every call first. You see the number, the purpose, what the assistant may say and the most it can cost.',
    'The other party hears an AI. The assistant says so at the start of every call.',
  ];
  return (
    <ul className="phonecard__notes" aria-label="Good to know">
      {notes.map((note) => (
        <li key={note}>
          <Icon name="info" size={16} />
          <span>{note}</span>
        </li>
      ))}
    </ul>
  );
}

function Unavailable({ config }: { config: PhoneConfig }) {
  return (
    <div className="callout callout--warn">
      <Icon name="alert" size={18} />
      <div className="stack" style={gap(6)}>
        <strong>Phone calls aren’t available on this hub.</strong>
        {config.reason ? <span>{config.reason}</span> : null}
        {config.missing && config.missing.length > 0 ? (
          <span>
            The hub still needs:{' '}
            {config.missing.map((name, i) => (
              <span key={name}>
                {i > 0 ? ', ' : ''}
                <code>{name}</code>
              </span>
            ))}
            .
          </span>
        ) : null}
        <span>You can read your settings below. They can’t be changed until the hub is set up.</span>
      </div>
    </div>
  );
}

function PhoneForm({ saved, config }: { saved: PhoneSettings; config: PhoneConfig }) {
  const actions = useActions();
  const toast = useToast();
  const devMode = useSelector((s) => s.health?.devMode ?? false);
  const locked = !config.available;
  const countries = PHONE_COUNTRIES.filter((c) => config.allowedCountries.some((allowed) => allowed.code === c.code));
  const hubCodes = countries.map((c) => c.code);

  // Only what the user changed is kept: everything else follows the saved settings.
  const base = draftOf(saved, hubCodes);
  const [edits, setEdits] = useState<Partial<PhoneDraft>>({});
  const draft: PhoneDraft = { ...base, ...edits };
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [numberText, setNumberText] = useState('');
  const [numberError, setNumberError] = useState<string | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);

  const change = <K extends keyof PhoneDraft>(key: K, value: PhoneDraft[K]): void => {
    setEdits((current) => {
      const next = { ...current, [key]: value };
      if (JSON.stringify(value) === JSON.stringify(base[key])) delete next[key];
      return next;
    });
  };

  const { settings: next, errors } = validatePhoneDraft(draft, config.limits);
  const dirty = Object.keys(edits).length > 0;

  const toggleCountry = (code: string): void => {
    const chosen = new Set(draft.countries);
    if (!chosen.delete(code)) chosen.add(code);
    change('countries', hubCodes.filter((c) => chosen.has(c)));
  };

  const addNumber = (event: FormEvent): void => {
    event.preventDefault();
    const checked = checkNewNumber(numberText, draft.numbers, draft.countries);
    if ('error' in checked) {
      setNumberError(checked.error);
      return;
    }
    change('numbers', [...draft.numbers, checked.number]);
    setNumberText('');
    setNumberError(null);
  };

  const save = async (): Promise<void> => {
    if (!next) return;
    setBusy(true);
    setSaveError(null);
    try {
      await actions.updateSettings({ phone: next });
      setEdits({});
      toast.show('Phone settings saved.', { tone: 'success' });
    } catch (cause) {
      setSaveError(phoneError(cause));
    } finally {
      setBusy(false);
    }
  };

  const playDemo = async (): Promise<void> => {
    setDemoBusy(true);
    try {
      const botId = await actions.startDemoCall();
      toast.show('The demo call is starting.', { tone: 'success', action: { label: 'Watch it', onClick: () => navigate(botPath(botId)) } });
    } catch (cause) {
      toast.show(phoneError(cause), { tone: 'error' });
    } finally {
      setDemoBusy(false);
    }
  };

  return (
    <div className="card card__pad stack phonecard">
      <Switch
        label="Allow phone calls"
        description="Off by default. When it is on, a Bot can ask to call a business for you. Every call still needs your approval."
        checked={draft.enabled}
        disabled={locked}
        onChange={(on) => change('enabled', on)}
      />
      {locked ? <Unavailable config={config} /> : null}
      <Notes config={config} />

      <div className="disclosure">
        <div className="row row--wrap" style={gap(8)}>
          <span className="eyebrow">What the other party hears first</span>
          <Chip tone="outline" icon="lock">
            Fixed
          </Chip>
        </div>
        <p className="disclosure__text">
          <q>{config.disclosure}</q>
        </p>
        <p className="subtle">Every call starts with this. No setting or Bot instruction can change or remove it.</p>
      </div>

      <hr className="rule" />
      <h3 className="phonecard__heading">Limits</h3>
      <div className="form-grid">
        <Field label="Longest call (minutes)" hint={`1 to ${config.limits.maxMinutesPerCall}.`} error={errors.minutes}>
          {(p) => <TextInput {...p} inputMode="numeric" autoComplete="off" disabled={locked} value={draft.minutes} onChange={(e) => change('minutes', e.target.value)} />}
        </Field>
        <Field label="Calls per day" hint={`1 to ${config.limits.maxCallsPerDay}.`} error={errors.callsPerDay}>
          {(p) => <TextInput {...p} inputMode="numeric" autoComplete="off" disabled={locked} value={draft.callsPerDay} onChange={(e) => change('callsPerDay', e.target.value)} />}
        </Field>
        <Field label="Daily spend cap (USD)" hint={`An estimate over 24 hours. Up to ${formatUsd(config.limits.dailySpendCapUsd)}.`} error={errors.capUsd}>
          {(p) => <TextInput {...p} inputMode="decimal" autoComplete="off" disabled={locked} value={draft.capUsd} onChange={(e) => change('capUsd', e.target.value)} />}
        </Field>
      </div>

      <fieldset className="fieldset">
        <legend className="field__label">Countries my Bots may call</legend>
        <div className="stack" style={gap(2)}>
          {countries.map((country) => {
            const checked = draft.countries.includes(country.code);
            return (
              <label key={country.code} className="check check--row">
                <input type="checkbox" checked={checked} disabled={locked || (checked && draft.countries.length === 1)} onChange={() => toggleCountry(country.code)} />
                <span>{`${country.name} (+${country.code})`}</span>
              </label>
            );
          })}
        </div>
        <p className="field__hint">At least one country has to stay selected.</p>
        {errors.countries ? (
          <p className="field__error" role="alert">
            {errors.countries}
          </p>
        ) : null}
      </fieldset>

      <hr className="rule" />
      <div className="stack" style={gap(10)}>
        <div>
          <h3 className="phonecard__heading">Numbers my Bots may call from background work without asking again</h3>
          <p className="subtle">Routines, incoming mail, webhooks and other Bots can only call a number on this list. A call you ask for in chat always needs your approval.</p>
        </div>
        {draft.numbers.length === 0 ? (
          <p className="muted">No numbers yet, so background work can’t place calls.</p>
        ) : (
          <ul className="numbers" aria-label="Numbers allowed in background work">
            {draft.numbers.map((number) => (
              <li key={number}>
                <span className="mono">{number}</span>
                <IconButton icon="trash" label={`Remove ${number}`} size="sm" disabled={locked} onClick={() => change('numbers', draft.numbers.filter((n) => n !== number))} />
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={addNumber} noValidate>
          <Field label="Add a number" error={numberError}>
            {(p) => (
              <div className="row numbers__add" style={gap(8)}>
                <TextInput
                  {...p}
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  placeholder="+1 555 555 0123"
                  disabled={locked}
                  value={numberText}
                  onChange={(e) => {
                    setNumberText(e.target.value);
                    setNumberError(null);
                  }}
                />
                <Button type="submit" icon="plus" disabled={locked || !numberText.trim()}>
                  Add
                </Button>
              </div>
            )}
          </Field>
        </form>
      </div>

      {!locked ? (
        <div className="stack" style={gap(8)}>
          {saveError ? (
            <p className="field__error" role="alert">
              {saveError}
            </p>
          ) : null}
          <div className="row row--wrap" style={gap(12)}>
            <Button variant="primary" busy={busy} disabled={!dirty || next === null} onClick={() => void save()}>
              Save phone settings
            </Button>
            {dirty ? <span className="subtle">You have changes that aren’t saved yet.</span> : null}
          </div>
        </div>
      ) : null}

      {devMode ? (
        <div className="devbox">
          <div className="row row--wrap" style={gap(8)}>
            <Chip tone="info">Demo</Chip>
            <strong>Developer tool</strong>
          </div>
          <p className="muted">Plays a scripted call with a fake phone carrier and a fake voice model. No real call is placed.</p>
          <div>
            <Button icon="play" busy={demoBusy} onClick={() => void playDemo()}>
              Play a demo call
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
