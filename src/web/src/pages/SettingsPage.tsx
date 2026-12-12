import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { BackendKind, BackendStatus, LocalExecutionPolicy, NetworkPolicy, NetworkPolicyMode } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { PushCard } from '../components/shell/PushCard';
import { gap } from '../lib/cx';
import { BACKEND_INFO, backendNeeds, backendOptionLabel } from '../lib/describe';
import { applyTheme } from '../lib/theme';
import { formatDateTime } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { useInstallPrompt } from '../pwa/install';
import { Link, useRoute } from '../router';
import { useActions, useSelector } from '../store/context';
import type { ThemePref } from '../store/state';
import { Button, Chip, Field, IconButton, SelectInput, Switch, TextArea, TextInput } from '../ui/controls';
import { useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page, Section } from '../ui/layout';
import { ConfirmDialog } from '../ui/overlay';
import { PhoneCard } from './settings/PhoneCard';

const FALLBACK_ZONES = ['UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Tokyo', 'Australia/Sydney'];

function timeZones(current: string): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? FALLBACK_ZONES;
  return supported.includes(current) ? supported : [current, ...supported];
}

const MODE_LABEL: Record<NetworkPolicyMode, string> = {
  'allow-all': 'Allow all websites',
  'allow-except': 'Allow everything except these sites',
  'allowlist-only': 'Only allow these sites',
};

const EXEC_OPTIONS: { value: LocalExecutionPolicy; label: string; hint: string }[] = [
  { value: 'ask', label: 'Ask me each time', hint: 'Recommended. A Bot asks before running anything on your own machine.' },
  { value: 'allow', label: 'Allow without asking', hint: 'Bots can run commands on your machine. Auto Review still applies.' },
  { value: 'never', label: 'Never allow', hint: 'Bots only work inside their own computer.' },
];

const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/** One host per line. Accepts pasted URLs and trims them to the hostname. */
export function parseHosts(input: string): { hosts: string[]; invalid: string[] } {
  const hosts: string[] = [];
  const invalid: string[] = [];
  for (const raw of input.split(/[\n,]+/)) {
    const value = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!value) continue;
    if (HOST.test(value) || value === 'localhost') hosts.push(value);
    else invalid.push(raw.trim());
  }
  return { hosts: Array.from(new Set(hosts)), invalid };
}

function Radio<T extends string>({ name, value, options, onChange }: { name: string; value: T; options: { value: T; label: string; hint?: ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" aria-label={name} className="stack" style={gap(8)}>
      {options.map((o) => (
        <label key={o.value} className="radio">
          <input type="radio" name={name} checked={value === o.value} onChange={() => onChange(o.value)} />
          <span>
            <strong>{o.label}</strong>
            {o.hint ? <span className="radio__hint">{o.hint}</span> : null}
          </span>
        </label>
      ))}
    </div>
  );
}

function NetworkPolicyEditor() {
  const actions = useActions();
  const toast = useToast();
  const stored = useSelector((s) => s.computer?.networkPolicy ?? s.me?.settings.networkPolicy);
  const [mode, setMode] = useState<NetworkPolicyMode>(stored?.mode ?? 'allow-all');
  const [hostText, setHostText] = useState((stored?.hosts ?? []).join('\n'));
  const [blockPrivate, setBlockPrivate] = useState(stored?.blockPrivateRanges ?? true);
  const [confirmPrivate, setConfirmPrivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsed = parseHosts(hostText);
  const dirty = mode !== stored?.mode || blockPrivate !== stored?.blockPrivateRanges || parsed.hosts.join() !== (stored?.hosts ?? []).join();

  const save = async (): Promise<void> => {
    if (parsed.invalid.length > 0) return setError(`“${parsed.invalid[0]}” isn’t a valid site name. Use names like example.com.`);
    if (mode !== 'allow-all' && parsed.hosts.length === 0) return setError('Add at least one site for this mode.');
    setError(null);
    setBusy(true);
    try {
      const policy: NetworkPolicy = { mode, hosts: mode === 'allow-all' ? [] : parsed.hosts, blockPrivateRanges: blockPrivate };
      await actions.setNetworkPolicy(policy);
      toast.show('Network policy saved.', { tone: 'success' });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card card__pad stack">
      <Field label="Which sites can the computer reach?">
        {(p) => (
          <SelectInput {...p} value={mode} onChange={(e) => setMode(e.target.value as NetworkPolicyMode)}>
            {(Object.keys(MODE_LABEL) as NetworkPolicyMode[]).map((m) => (
              <option key={m} value={m}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </SelectInput>
        )}
      </Field>
      {mode !== 'allow-all' ? (
        <Field label={mode === 'allow-except' ? 'Blocked sites' : 'Allowed sites'} error={error} hint="One per line. Subdomains are included, so example.com covers www.example.com.">
          {(p) => <TextArea {...p} rows={4} className="mono" value={hostText} placeholder={'example.com\nintranet.example.org'} spellCheck={false} onChange={(e) => setHostText(e.target.value)} />}
        </Field>
      ) : error ? (
        <p className="field__error" role="alert">
          {error}
        </p>
      ) : null}
      <Switch
        label="Block private networks"
        description="Keeps the computer away from internal addresses and cloud metadata services. Strongly recommended."
        checked={blockPrivate}
        onChange={(next) => (next ? setBlockPrivate(true) : setConfirmPrivate(true))}
      />
      <div>
        <Button variant="primary" busy={busy} disabled={!dirty} onClick={() => void save()}>
          Save network policy
        </Button>
      </div>
      <ConfirmDialog
        open={confirmPrivate}
        title="Allow private networks?"
        message="The computer could reach machines on internal networks and cloud metadata endpoints. Only turn this off if you understand the risk."
        confirmLabel="Allow private networks"
        onConfirm={() => setBlockPrivate(false)}
        onClose={() => setConfirmPrivate(false)}
      />
    </div>
  );
}

type ComputerAction = 'stop' | 'recover' | 'reset' | 'backend';

function ComputerControls() {
  const computer = useSelector((s) => s.computer);
  // The saved default. `updateSettings` applies a change right away and puts the old value back if the hub refuses it.
  const backend = useSelector((s) => s.me?.settings.defaultBackend ?? 'mock');
  const backends = useSelector((s) => s.backends);
  const actions = useActions();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ComputerAction | null>(null);

  const run = async (name: string, task: () => Promise<void>, done?: string): Promise<void> => {
    setBusy(name);
    try {
      await task();
      if (done) toast.show(done, { tone: 'success' });
    } catch (cause) {
      toast.show(friendlyError(cause), { tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const statusOf = (kind: BackendKind): BackendStatus | undefined => backends?.backends.find((b) => b.kind === kind);
  const selected = statusOf(backend);
  // The saved default may be one this hub cannot run (it was chosen before, or on another hub). The hub then uses its own default.
  const blocked = selected !== undefined && !selected.available ? selected : null;
  const needSetup = (backends?.backends ?? []).filter((b) => !b.available);
  const fallback = backends && statusOf(backends.default)?.available ? backends.default : null;

  const state = computer?.state;
  const running = state === 'running' || state === 'starting';
  const COPY: Record<ComputerAction, { title: string; body: string; label: string }> = {
    stop: { title: 'Stop the computer?', body: 'Running work is interrupted. Saved files and sign-ins stay.', label: 'Stop computer' },
    recover: { title: 'Recover the computer?', body: 'It is rebuilt from the last saved copy. Work that is running now is interrupted.', label: 'Recover' },
    reset: { title: 'Reset the computer?', body: 'You get a fresh computer from your last saved data. Installed packages are dropped and running work is interrupted.', label: 'Reset computer' },
    backend: { title: 'Switch the computer?', body: `Your Bots’ computer restarts as “${BACKEND_INFO[backend].label}”. Running work is interrupted.`, label: 'Switch' },
  };

  return (
    <div className="card card__pad stack">
      <div className="row row--between row--wrap">
        <div>
          <span className="eyebrow">Your Bots’ computer</span>
          <p style={{ marginTop: 4 }}>{computer ? BACKEND_INFO[computer.backend].label : 'Loading…'}</p>
          {computer?.detail ? <p className="subtle">{computer.detail}</p> : null}
          {computer?.startedAt && running ? <p className="subtle">Started {formatDateTime(computer.startedAt)}</p> : null}
        </div>
        {state ? <Chip tone={state === 'running' ? 'ok' : state === 'error' ? 'danger' : state === 'starting' ? 'warn' : 'neutral'}>{state === 'error' ? 'Needs attention' : state[0]?.toUpperCase() + state.slice(1)}</Chip> : null}
      </div>
      <div className="row row--wrap" role="group" aria-label="Computer controls">
        <Button icon="play" variant="primary" busy={busy === 'start'} disabled={running || !computer} onClick={() => void run('start', actions.startComputer, 'Starting the computer…')}>
          Start
        </Button>
        <Button icon="pause" busy={busy === 'suspend'} disabled={state !== 'running'} onClick={() => void run('suspend', () => actions.stopComputer(true), 'Computer suspended. Everything is kept.')}>
          Suspend
        </Button>
        <Button icon="stop" disabled={!computer || state === 'stopped'} onClick={() => setConfirm('stop')}>
          Stop
        </Button>
        <Button icon="refresh" disabled={!computer} onClick={() => setConfirm('recover')}>
          Recover
        </Button>
        <Button icon="trash" variant="danger" disabled={!computer} onClick={() => setConfirm('reset')}>
          Reset
        </Button>
      </div>
      <p className="subtle">Suspend keeps everything exactly as it is. Stop ends running work. Recover rebuilds from the last saved copy. Reset starts fresh from your saved data.</p>

      <Field label="Default backend" hint={BACKEND_INFO[backend].hint}>
        {(p) => (
          <SelectInput
            {...p}
            value={backend}
            onChange={(e) => void run('default', () => actions.updateSettings({ defaultBackend: e.target.value as BackendKind }), 'Default backend saved.')}
          >
            {(Object.keys(BACKEND_INFO) as BackendKind[]).map((k) => (
              <option key={k} value={k} disabled={statusOf(k)?.available === false}>
                {backendOptionLabel(k, statusOf(k))}
              </option>
            ))}
          </SelectInput>
        )}
      </Field>
      {blocked ? (
        <div className="callout callout--warn">
          <Icon name="alert" size={18} />
          <div className="stack" style={gap(8)}>
            <span>
              {BACKEND_INFO[backend].label} isn’t {blocked.missing?.length ? 'configured' : 'available'} on this hub. {backendNeeds(blocked)}
              {computer && computer.backend !== backend ? ` Your Bots use “${BACKEND_INFO[computer.backend].label}” instead.` : ''}
            </span>
            {fallback ? (
              <div>
                <Button size="sm" busy={busy === 'fallback'} onClick={() => void run('fallback', () => actions.setBackend(fallback), 'Default backend saved.')}>
                  Use “{BACKEND_INFO[fallback].label}” as my default
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      ) : computer && computer.backend !== backend ? (
        <div className="callout callout--warn">
          <Icon name="info" size={18} />
          <div className="stack" style={gap(8)}>
            <span>The running computer uses “{BACKEND_INFO[computer.backend].label}”. The new default applies the next time it starts.</span>
            <div>
              <Button size="sm" onClick={() => setConfirm('backend')}>
                Switch the running computer now
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {needSetup.length > 0 ? (
        <details className="backend-setup">
          <summary>
            {needSetup.length} {needSetup.length === 1 ? 'backend needs' : 'backends need'} setup on this hub
          </summary>
          <p className="subtle">The hub reads its settings when it starts, so restart it after changing them.</p>
          <ul>
            {needSetup.map((b) => (
              <li key={b.kind}>
                <strong>{BACKEND_INFO[b.kind].label}.</strong> {backendNeeds(b)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <ConfirmDialog
        open={confirm !== null}
        title={confirm ? COPY[confirm].title : ''}
        message={confirm ? COPY[confirm].body : ''}
        confirmLabel={confirm ? COPY[confirm].label : 'Confirm'}
        tone={confirm === 'reset' || confirm === 'stop' ? 'danger' : 'primary'}
        onConfirm={async () => {
          if (confirm === 'stop') await actions.stopComputer(false);
          else if (confirm === 'recover') await actions.recoverComputer();
          else if (confirm === 'reset') await actions.resetComputer();
          else if (confirm === 'backend') await actions.setBackend(backend);
        }}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}

const NO_FACTS: Record<string, string> = {};

function Facts() {
  const facts = useSelector((s) => s.me?.settings.facts ?? NO_FACTS);
  const actions = useActions();
  const toast = useToast();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const save = (next: Record<string, string>): void => {
    actions.updateSettings({ facts: next }).catch((cause: unknown) => toast.show(friendlyError(cause), { tone: 'error' }));
  };
  return (
    <div className="card card__pad stack">
      <p className="muted">Facts every Bot knows about you, like your name or role. They are shared with all your Bots.</p>
      <ul className="list" aria-label="Facts about you">
        {Object.entries(facts).map(([k, v]) => (
          <li key={k} className="list-item">
            <div className="list-item__main">
              <span className="list-item__title">{k}</span>
              <span className="list-item__meta">{v}</span>
            </div>
            <IconButton
              icon="trash"
              label={`Remove ${k}`}
              size="sm"
              onClick={() => {
                const { [k]: _gone, ...rest } = facts;
                save(rest);
              }}
            />
          </li>
        ))}
      </ul>
      <form
        className="row row--wrap"
        style={{ alignItems: 'flex-end' }}
        onSubmit={(event) => {
          event.preventDefault();
          if (!key.trim() || !value.trim()) return;
          save({ ...facts, [key.trim()]: value.trim() });
          setKey('');
          setValue('');
        }}
      >
        <Field label="Fact" className="grow">
          {(p) => <TextInput {...p} value={key} placeholder="Job title" onChange={(e) => setKey(e.target.value)} />}
        </Field>
        <Field label="Value" className="grow">
          {(p) => <TextInput {...p} value={value} placeholder="Product manager" onChange={(e) => setValue(e.target.value)} />}
        </Field>
        <Button type="submit" icon="plus">
          Add
        </Button>
      </form>
    </div>
  );
}

function InstallCard() {
  const install = useInstallPrompt();
  const toast = useToast();
  return (
    <div className="card card__pad pushcard">
      <span className="list-item__icon">
        <Icon name="download" size={20} />
      </span>
      <div className="list-item__main">
        <span className="list-item__title">Install BotDesk</span>
        <span className="list-item__meta">
          {install.installed
            ? 'BotDesk is installed on this device.'
            : install.canInstall
              ? 'Add BotDesk to your home screen or desktop for a full-screen app that works offline.'
              : install.needsManualSteps
                ? 'In Safari, tap Share, then “Add to Home Screen”.'
                : 'Your browser’s menu has an Install or Add to Home Screen option when this site qualifies.'}
        </span>
      </div>
      {install.installed ? (
        <Chip tone="ok" icon="check">
          Installed
        </Chip>
      ) : (
        <Button size="sm" variant="primary" disabled={!install.canInstall} onClick={() => void install.install().then((outcome) => outcome === 'accepted' && toast.show('Installed. Find BotDesk with your other apps.', { tone: 'success' }))}>
          Install
        </Button>
      )}
    </div>
  );
}

export function SettingsPage() {
  usePageTitle('Settings');
  const settings = useSelector((s) => s.me?.settings);
  const user = useSelector((s) => s.me?.user);
  const health = useSelector((s) => s.health);
  const theme = useSelector((s) => s.ui.theme);
  const actions = useActions();
  const toast = useToast();
  const zones = useMemo(() => timeZones(settings?.timezone ?? 'UTC'), [settings?.timezone]);
  const route = useRoute();
  const section = route.name === 'settings' ? route.section : undefined;
  const loaded = settings !== undefined;

  // `#/settings/computer` (the "Computer settings" links) lands on the Computer section, not at the top of a long page.
  useEffect(() => {
    if (section && loaded) document.getElementById(`settings-${section}`)?.scrollIntoView?.({ block: 'start' });
  }, [section, loaded]);

  const save = (patch: Parameters<typeof actions.updateSettings>[0], message = 'Saved.'): void => {
    actions.updateSettings(patch).then(
      () => toast.show(message, { tone: 'success' }),
      (error: unknown) => toast.show(friendlyError(error), { tone: 'error' }),
    );
  };

  if (!settings) return <Page title="Settings">{null}</Page>;

  return (
    <Page title="Settings" lede={user ? `Signed in as ${user.name}${user.email ? ` (${user.email})` : ''}.` : undefined}>
      <Section title="Appearance">
        <div className="card card__pad">
          <Radio<ThemePref>
            name="Theme"
            value={theme}
            onChange={(next) => {
              actions.setUi({ theme: next });
              applyTheme(next);
            }}
            options={[
              { value: 'system', label: 'Match my device' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
        </div>
      </Section>

      <Section title="General">
        <div className="card card__pad stack">
          <Field label="Time zone" hint="Used for routine schedules.">
            {(p) => (
              <SelectInput {...p} value={settings.timezone} onChange={(e) => save({ timezone: e.target.value }, 'Time zone saved.')}>
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, ' ')}
                  </option>
                ))}
              </SelectInput>
            )}
          </Field>
          <Switch label="Notifications" description="Show updates from your Bots in BotDesk." checked={settings.notifications} onChange={(next) => save({ notifications: next })} />
        </div>
        <div style={{ marginTop: 12 }}>
          <PushCard />
        </div>
      </Section>

      <Section title="Safety" hint="What your Bots may do without asking.">
        <div className="card card__pad stack">
          <Switch
            label="Auto Review"
            description={
              <>
                Review each action before it runs. <Link to="/rules">Edit your rules</Link>
              </>
            }
            checked={settings.autoReview}
            onChange={(next) => save({ autoReview: next })}
          />
          <hr className="rule" />
          <div>
            <p className="field__label" style={{ marginBottom: 8 }}>
              Running things on your own machine
            </p>
            <Radio<LocalExecutionPolicy> name="Local execution" value={settings.localExecution} onChange={(next) => save({ localExecution: next })} options={EXEC_OPTIONS} />
          </div>
        </div>
      </Section>

      <Section id="settings-computer" title="Computer" hint="One computer, shared by all your Bots. Each Bot works on its own screen.">
        <ComputerControls />
      </Section>

      <Section title="Network access" hint="Limit where the computer can go on the internet.">
        <NetworkPolicyEditor />
      </Section>

      <Section id="settings-phone" title="Phone calls" hint="Let a Bot call a business for you.">
        <PhoneCard />
      </Section>

      <Section title="About you">
        <Facts />
      </Section>

      <Section title="App">
        <InstallCard />
        <dl className="facts card card__pad" style={{ marginTop: 12 }}>
          <dt>Version</dt>
          <dd>{health?.version ?? 'Unknown'}</dd>
          <dt>Computer backend</dt>
          <dd>{health ? BACKEND_INFO[health.backend].label : 'Unknown'}</dd>
          <dt>Model</dt>
          <dd>{health ? (health.model.configured ? `${health.model.deployment ?? 'Configured'} (${health.model.mode})` : `Not configured (${health.model.mode})`) : 'Unknown'}</dd>
          <dt>Mode</dt>
          <dd>{health?.devMode ? 'Development (no sign-in)' : 'Production'}</dd>
        </dl>
      </Section>
    </Page>
  );
}
