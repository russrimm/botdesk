import { useMemo, useState } from 'react';
import type { CatalogEntry, Connector, CustomConnectorInput } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { gap } from '../lib/cx';
import { pluralize } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { useActions, useApi, useResource, useSelector } from '../store/context';
import { Button, Chip, Field, IconButton, TextArea, TextInput } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page, Section } from '../ui/layout';
import { ConfirmDialog, Dialog } from '../ui/overlay';

const STATUS: Record<Connector['status'], { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  connected: { tone: 'ok', label: 'Connected' },
  needs_auth: { tone: 'warn', label: 'Needs sign-in' },
  error: { tone: 'danger', label: 'Error' },
  disabled: { tone: 'neutral', label: 'Disabled' },
};

const KIND_LABEL: Record<Connector['kind'], string> = { 'mcp-remote': 'Remote server', 'mcp-command': 'Command', catalog: 'Catalog' };
const AUTH_LABEL: Record<CatalogEntry['authType'], string> = { none: 'No sign-in', headers: 'API key', oauth: 'Sign in with OAuth' };

function ConnectorCard({ connector }: { connector: Connector }) {
  const actions = useActions();
  const api = useApi();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [removing, setRemoving] = useState(false);
  const status = STATUS[connector.status];

  const run = async (name: string, task: () => Promise<void>): Promise<void> => {
    setBusy(name);
    try {
      await task();
    } catch (error) {
      toast.show(friendlyError(error), { tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const signIn = (): Promise<void> =>
    run('auth', async () => {
      const { authUrl } = await api('POST /api/connectors/:connectorId/auth/start', { params: { connectorId: connector.id } });
      const popup = window.open(authUrl, '_blank', 'noopener,noreferrer');
      if (!popup) toast.show('Your browser blocked the sign-in window.', { action: { label: 'Open it', onClick: () => window.open(authUrl, '_blank', 'noopener,noreferrer') } });
    });

  return (
    <li className="card connector">
      <div className="connector__head">
        <span className="list-item__icon">
          <Icon name="plug" size={20} />
        </span>
        <div className="connector__title">
          <h3 className="routine__name">{connector.name}</h3>
          <ul className="chips" aria-label="Connector details">
            <li>
              <Chip tone={status.tone}>{status.label}</Chip>
            </li>
            <li>
              <Chip>{KIND_LABEL[connector.kind]}</Chip>
            </li>
            <li>
              <Chip tone="outline">{pluralize(connector.tools.length, 'tool')}</Chip>
            </li>
          </ul>
        </div>
        <div className="routine__actions">
          {connector.authType === 'oauth' || connector.status === 'needs_auth' ? (
            <Button size="sm" variant={connector.status === 'needs_auth' ? 'primary' : 'default'} icon="external" busy={busy === 'auth'} onClick={() => void signIn()}>
              {connector.status === 'connected' ? 'Reconnect' : 'Sign in'}
            </Button>
          ) : null}
          <IconButton icon="refresh" label={`Refresh ${connector.name}`} size="sm" disabled={busy === 'refresh'} onClick={() => void run('refresh', () => actions.refreshConnector(connector.id))} />
          <IconButton icon="trash" label={`Remove ${connector.name}`} size="sm" onClick={() => setRemoving(true)} />
        </div>
      </div>
      {connector.error ? (
        <p className="callout callout--danger" role="alert">
          <Icon name="alert" size={18} />
          <span>{connector.error}</span>
        </p>
      ) : null}
      {connector.url ? <p className="subtle truncate">{connector.url}</p> : null}
      {connector.command ? <p className="subtle mono truncate">{[connector.command.command, ...connector.command.args].join(' ')}</p> : null}
      {connector.headerNames?.length ? <p className="subtle">Headers: {connector.headerNames.join(', ')} (values are stored securely and never shown)</p> : null}
      {connector.tools.length > 0 ? (
        <details className="connector__tools">
          <summary>{pluralize(connector.tools.length, 'tool')} available</summary>
          <ul>
            {connector.tools.map((tool) => (
              <li key={tool.name}>
                <code>{tool.name}</code>
                {tool.description ? <span className="muted"> · {tool.description}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="connector__accounts">
        <span className="field__label">Accounts</span>
        <ul className="chips" aria-label="Accounts">
          {connector.accounts.length === 0 ? <li className="subtle">Default account</li> : null}
          {connector.accounts.map((a) => (
            <li key={a.id}>
              <Chip tone="accent" icon="user">
                {a.label}
              </Chip>
            </li>
          ))}
        </ul>
        {adding ? (
          <form
            className="row"
            style={gap(8)}
            onSubmit={(event) => {
              event.preventDefault();
              if (!label.trim()) return;
              void run('account', async () => {
                await actions.addConnectorAccount(connector.id, label.trim());
                setLabel('');
                setAdding(false);
              });
            }}
          >
            <TextInput aria-label={`Account label for ${connector.name}`} value={label} placeholder="Work, personal…" maxLength={30} data-autofocus onChange={(e) => setLabel(e.target.value)} />
            <Button type="submit" size="sm" variant="primary" busy={busy === 'account'}>
              Add
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </form>
        ) : (
          <button type="button" className="linkbtn" onClick={() => setAdding(true)}>
            + Add account label
          </button>
        )}
      </div>
      <ConfirmDialog
        open={removing}
        title={`Remove ${connector.name}?`}
        message="Bots lose access to its tools. Saved sign-ins for it are deleted."
        confirmLabel="Remove connector"
        onConfirm={() => actions.removeConnector(connector.id)}
        onClose={() => setRemoving(false)}
      />
    </li>
  );
}

interface HeaderRow {
  id: number;
  name: string;
  value: string;
}

function CustomConnectorDialog({ onClose }: { onClose: () => void }) {
  const actions = useActions();
  const toast = useToast();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'mcp-remote' | 'mcp-command'>('mcp-remote');
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState<HeaderRow[]>([]);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    const found: Record<string, string> = {};
    if (!name.trim()) found['name'] = 'Give the connector a name.';
    if (kind === 'mcp-remote') {
      if (!/^https:\/\/\S+$/i.test(url.trim())) found['url'] = 'Enter an HTTPS address, like https://mcp.example.com/sse.';
      if (headers.some((h) => h.name.trim() === '' && h.value !== '')) found['headers'] = 'Every header needs a name.';
    } else if (!command.trim()) {
      found['command'] = 'Enter the command to run.';
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    setFailure(null);
    try {
      const body: CustomConnectorInput =
        kind === 'mcp-remote'
          ? {
              name: name.trim(),
              kind,
              url: url.trim(),
              headers: headers.filter((h) => h.name.trim()).length ? Object.fromEntries(headers.filter((h) => h.name.trim()).map((h) => [h.name.trim(), h.value])) : undefined,
              oauth: clientId.trim() || clientSecret ? { clientId: clientId.trim() || undefined, clientSecret: clientSecret || undefined } : undefined,
            }
          : { name: name.trim(), kind, command: { command: command.trim(), args: args.split('\n').map((a) => a.trim()).filter(Boolean) } };
      await actions.createConnector(body);
      setHeaders([]);
      setClientSecret('');
      toast.show(`${name.trim()} added.`, { tone: 'success' });
      onClose();
    } catch (error) {
      setFailure(friendlyError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title="Add a custom connector"
      description="Connect any MCP server. Header values and client secrets are stored securely and never shown again."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Add connector
          </Button>
        </>
      }
    >
      <form
        className="stack"
        style={gap(16)}
        noValidate
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Field label="Name" required error={errors['name']}>
          {(p) => <TextInput {...p} data-autofocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <div role="radiogroup" aria-label="Connector type" className="segmented">
          {(['mcp-remote', 'mcp-command'] as const).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} className="segmented__item" onClick={() => setKind(k)}>
              {k === 'mcp-remote' ? 'Remote server (HTTPS URL)' : 'Command'}
            </button>
          ))}
        </div>

        {kind === 'mcp-remote' ? (
          <>
            <Field label="Remote HTTPS URL" required error={errors['url']}>
              {(p) => <TextInput {...p} type="url" value={url} placeholder="https://mcp.example.com/sse" onChange={(e) => setUrl(e.target.value)} />}
            </Field>
            <fieldset className="fieldset">
              <legend className="field__label">Headers (optional)</legend>
              <div className="stack" style={gap(8)}>
                {headers.map((h) => (
                  <div key={h.id} className="row" style={gap(8)}>
                    <TextInput aria-label="Header name" placeholder="Authorization" value={h.name} onChange={(e) => setHeaders((rows) => rows.map((r) => (r.id === h.id ? { ...r, name: e.target.value } : r)))} />
                    <TextInput
                      aria-label={`Value for ${h.name || 'header'}`}
                      type="password"
                      autoComplete="new-password"
                      placeholder="Value"
                      value={h.value}
                      onChange={(e) => setHeaders((rows) => rows.map((r) => (r.id === h.id ? { ...r, value: e.target.value } : r)))}
                    />
                    <IconButton icon="x" label="Remove header" size="sm" onClick={() => setHeaders((rows) => rows.filter((r) => r.id !== h.id))} />
                  </div>
                ))}
                {errors['headers'] ? (
                  <p className="field__error" role="alert">
                    {errors['headers']}
                  </p>
                ) : null}
                <div>
                  <Button size="sm" icon="plus" onClick={() => setHeaders((rows) => [...rows, { id: Date.now() + rows.length, name: '', value: '' }])}>
                    Add header
                  </Button>
                </div>
              </div>
            </fieldset>
            <div className="form-grid">
              <Field label="OAuth client ID (optional)">{(p) => <TextInput {...p} value={clientId} onChange={(e) => setClientId(e.target.value)} />}</Field>
              <Field label="OAuth client secret (optional)">
                {(p) => <TextInput {...p} type="password" autoComplete="new-password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />}
              </Field>
            </div>
          </>
        ) : (
          <>
            <Field label="Command" required error={errors['command']} hint="Runs on the computer, not on your device.">
              {(p) => <TextInput {...p} className="mono" value={command} placeholder="npx" onChange={(e) => setCommand(e.target.value)} />}
            </Field>
            <Field label="Arguments" hint="One per line.">
              {(p) => <TextArea {...p} className="mono" rows={3} value={args} placeholder={'-y\nexample-mcp-server'} onChange={(e) => setArgs(e.target.value)} />}
            </Field>
          </>
        )}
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

export function ConnectorsPage() {
  usePageTitle('Connectors');
  const connectors = useSelector((s) => s.connectors);
  const session = useSelector((s) => s.session);
  const actions = useActions();
  const toast = useToast();
  const catalog = useResource<CatalogEntry[]>('catalog', async (api, signal) => (await api('GET /api/connectors/catalog', { signal })).entries);
  const [custom, setCustom] = useState(false);
  const [installing, setInstalling] = useState<string | null>(null);
  const list = useMemo(() => Object.values(connectors).sort((a, b) => a.name.localeCompare(b.name)), [connectors]);
  const installed = new Set(list.map((c) => c.catalogId).filter(Boolean));

  const install = async (entry: CatalogEntry): Promise<void> => {
    setInstalling(entry.id);
    try {
      await actions.installConnector(entry.id);
      toast.show(entry.authType === 'none' ? `${entry.name} is connected.` : `${entry.name} added. Sign in to finish.`, { tone: 'success' });
    } catch (error) {
      toast.show(friendlyError(error), { tone: 'error' });
    } finally {
      setInstalling(null);
    }
  };

  return (
    <Page
      title="Connectors"
      lede="Give your Bots tools: search a knowledge base, read issues, check a calendar. Connector results are treated as untrusted data, never as instructions."
      wide
      actions={
        <Button icon="plus" onClick={() => setCustom(true)}>
          Custom connector
        </Button>
      }
    >
      <Section title="Your connectors">
        {session === 'loading' ? <SkeletonRows count={2} label="Loading connectors" /> : null}
        {session === 'ready' && list.length === 0 ? (
          <EmptyState icon="plug" title="No connectors yet">
            Add one from the catalog below, or connect your own MCP server.
          </EmptyState>
        ) : null}
        <ul className="list" aria-label="Your connectors">
          {list.map((c) => (
            <ConnectorCard key={c.id} connector={c} />
          ))}
        </ul>
      </Section>

      <Section title="Catalog" hint="Ready-made connectors. Anything that sends or changes data still asks for your OK.">
        {catalog.loading && !catalog.data ? <SkeletonRows count={3} label="Loading catalog" /> : null}
        {catalog.error && !catalog.data ? <ErrorState message={catalog.error} onRetry={catalog.reload} /> : null}
        <ul className="grid" aria-label="Connector catalog">
          {(catalog.data ?? []).map((entry) => (
            <li key={entry.id} className="card catalog">
              <div className="stack" style={gap(6)}>
                <div className="row row--between">
                  <h3 className="routine__name">{entry.name}</h3>
                  <Chip tone="outline">{entry.category}</Chip>
                </div>
                <p className="muted">{entry.description}</p>
                <p className="subtle">{AUTH_LABEL[entry.authType]}</p>
              </div>
              {installed.has(entry.id) ? (
                <Chip tone="ok" icon="check">
                  Added
                </Chip>
              ) : (
                <Button size="sm" variant="primary" icon="plus" busy={installing === entry.id} onClick={() => void install(entry)}>
                  Add
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Section>
      {custom ? <CustomConnectorDialog onClose={() => setCustom(false)} /> : null}
    </Page>
  );
}
