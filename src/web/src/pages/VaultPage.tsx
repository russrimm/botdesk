import { useRef, useState } from 'react';
import type { ContactInfo, CsvImportResult, VaultItemInput, VaultItemMeta, VaultItemPatch, VaultItemType } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { gap } from '../lib/cx';
import { formatBytes } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { useActions, useApi, useResource, useSelector } from '../store/context';
import { Button, Chip, Field, IconButton, TextArea, TextInput } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page } from '../ui/layout';
import { ConfirmDialog, Dialog } from '../ui/overlay';
import { Tabs, panelId, tabId } from '../ui/layout';

const TYPE_LABEL: Record<VaultItemType, string> = { login: 'Login', contact: 'Contact info', secret: 'Secret' };

const splitList = (value: string): string[] => value.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean);

function titleOf(item: VaultItemMeta): string {
  return item.nickname || item.login?.site || item.secret?.name || item.contact?.fullName || TYPE_LABEL[item.type];
}

function VaultRow({ item, onEdit, onRemove }: { item: VaultItemMeta; onEdit: () => void; onRemove: () => void }) {
  const { login, contact, secret } = item;
  const contactLine = contact ? [contact.fullName, contact.email, [contact.city, contact.region].filter(Boolean).join(', ')].filter(Boolean).join(' · ') : '';
  return (
    <li className="list-item">
      <span className="list-item__icon">
        <Icon name={item.type === 'login' ? 'key' : item.type === 'contact' ? 'user' : 'lock'} size={20} />
      </span>
      <div className="list-item__main">
        <span className="list-item__title">{titleOf(item)}</span>
        <span className="list-item__meta">
          {login ? `${login.username} · ${login.site}` : contact ? contactLine : secret ? `${secret.name}${secret.description ? ` · ${secret.description}` : ''}` : ''}
        </span>
        {item.hints ? <span className="list-item__meta">“{item.hints}”</span> : null}
        <ul className="chips" aria-label="Details">
          <li>
            <Chip>{TYPE_LABEL[item.type]}</Chip>
          </li>
          {login?.hasPassword ? (
            <li>
              <Chip tone="ok" icon="lock">
                Password saved
              </Chip>
            </li>
          ) : null}
          {login?.hasTotp ? (
            <li>
              <Chip tone="ok" icon="clock">
                Authenticator saved
              </Chip>
            </li>
          ) : null}
          {secret ? (
            <li>
              <Chip tone="ok" icon="lock">
                Value saved
              </Chip>
            </li>
          ) : null}
          {login?.allowedDomains.length ? (
            <li>
              <Chip tone="info" icon="globe">
                Fills on {login.allowedDomains.join(', ')}
              </Chip>
            </li>
          ) : null}
          {contact ? (
            <li>
              <Chip tone="info" icon="eye">
                Visible to your Bots
              </Chip>
            </li>
          ) : null}
        </ul>
      </div>
      <div className="list-item__actions">
        <Button size="sm" icon="edit" onClick={onEdit} aria-label={`Edit ${titleOf(item)}`}>
          Edit
        </Button>
        <IconButton icon="trash" label={`Remove ${titleOf(item)}`} size="sm" onClick={onRemove} />
      </div>
    </li>
  );
}

const CONTACT_FIELDS: { key: keyof ContactInfo; label: string; autoComplete: string }[] = [
  { key: 'fullName', label: 'Full name', autoComplete: 'off' },
  { key: 'email', label: 'Email', autoComplete: 'off' },
  { key: 'phone', label: 'Phone', autoComplete: 'off' },
  { key: 'address1', label: 'Address line 1', autoComplete: 'off' },
  { key: 'address2', label: 'Address line 2', autoComplete: 'off' },
  { key: 'city', label: 'City', autoComplete: 'off' },
  { key: 'region', label: 'State or region', autoComplete: 'off' },
  { key: 'postalCode', label: 'Postal code', autoComplete: 'off' },
  { key: 'country', label: 'Country', autoComplete: 'off' },
];

/** Add or edit one item. Passwords, authenticator seeds and secret values are write-only: fields start empty, always. */
export function VaultItemDialog({ item, onClose }: { item: VaultItemMeta | null; onClose: () => void }) {
  const api = useApi();
  const toast = useToast();
  const [type, setType] = useState<VaultItemType>(item?.type ?? 'login');
  const [nickname, setNickname] = useState(item?.nickname ?? '');
  const [hints, setHints] = useState(item?.hints ?? '');
  const [site, setSite] = useState(item?.login?.site ?? '');
  const [username, setUsername] = useState(item?.login?.username ?? '');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [domains, setDomains] = useState(item?.login?.allowedDomains.join(', ') ?? '');
  const [contact, setContact] = useState<ContactInfo>(item?.contact ?? {});
  const [secretName, setSecretName] = useState(item?.secret?.name ?? '');
  const [secretDescription, setSecretDescription] = useState(item?.secret?.description ?? '');
  const [secretValue, setSecretValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const editing = item !== null;

  const validate = (): Record<string, string> => {
    const found: Record<string, string> = {};
    if (type === 'login') {
      if (!site.trim()) found['site'] = 'Enter the site, like example.com.';
      if (!username.trim()) found['username'] = 'Enter the username or email.';
      if (!editing && !password) found['password'] = 'Enter the password.';
    }
    if (type === 'secret') {
      if (!secretName.trim()) found['secretName'] = 'Give the secret a name, like API_TOKEN.';
      if (!editing && !secretValue) found['secretValue'] = 'Enter the value.';
    }
    if (type === 'contact' && Object.values(contact).every((v) => !v?.trim())) found['contact'] = 'Fill in at least one field.';
    return found;
  };

  const save = async (): Promise<void> => {
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    setFailure(null);
    try {
      const meta = { nickname: nickname.trim() || undefined, hints: hints.trim() || undefined };
      if (editing && item) {
        const patch: VaultItemPatch = { ...meta, nickname: nickname.trim(), hints: hints.trim() };
        if (type === 'login') {
          patch.site = site.trim();
          patch.username = username.trim();
          patch.allowedDomains = splitList(domains);
          if (password) patch.password = password;
          if (totp) patch.totpSecret = totp;
        } else if (type === 'contact') {
          patch.contact = contact;
        } else {
          patch.description = secretDescription.trim();
          if (secretValue) patch.secretValue = secretValue;
        }
        await api('PATCH /api/vault/:itemId', { params: { itemId: item.id }, body: patch });
      } else {
        const body: VaultItemInput =
          type === 'login'
            ? { type, ...meta, site: site.trim(), username: username.trim(), password, totpSecret: totp || undefined, allowedDomains: splitList(domains).length ? splitList(domains) : undefined }
            : type === 'contact'
              ? { type, ...meta, contact }
              : { type, nickname: meta.nickname, name: secretName.trim(), description: secretDescription.trim() || undefined, value: secretValue };
        await api('POST /api/vault', { body });
      }
      setPassword('');
      setTotp('');
      setSecretValue('');
      toast.show('Saved. The value is stored securely and can’t be shown again.', { tone: 'success' });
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
      title={editing ? `Edit ${titleOf(item)}` : 'Add to vault'}
      description="Passwords and secret values are write-only. After you save, BotDesk never shows them again, and your Bots never see them."
      size="lg"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="stack"
        style={gap(16)}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        noValidate
      >
        {!editing ? (
          <div role="radiogroup" aria-label="Type" className="segmented">
            {(['login', 'contact', 'secret'] as VaultItemType[]).map((t) => (
              <button key={t} type="button" role="radio" aria-checked={type === t} className="segmented__item" onClick={() => setType(t)}>
                {TYPE_LABEL[t]}
              </button>
            ))}
          </div>
        ) : null}

        {type === 'login' ? (
          <>
            <div className="form-grid">
              <Field label="Site" required error={errors['site']} hint="Where this login is used.">
                {(p) => <TextInput {...p} value={site} placeholder="example.com" autoComplete="off" onChange={(e) => setSite(e.target.value)} />}
              </Field>
              <Field label="Username or email" required error={errors['username']}>
                {(p) => <TextInput {...p} value={username} autoComplete="off" onChange={(e) => setUsername(e.target.value)} />}
              </Field>
            </div>
            <div className="form-grid">
              <Field
                label="Password"
                required={!editing}
                error={errors['password']}
                hint={editing && item?.login?.hasPassword ? 'A password is saved. Type a new one to replace it.' : undefined}
              >
                {(p) => (
                  <TextInput
                    {...p}
                    type="password"
                    value={password}
                    autoComplete="new-password"
                    placeholder={editing && item?.login?.hasPassword ? 'Saved. Type to replace' : ''}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                )}
              </Field>
              <Field
                label="Authenticator secret (optional)"
                hint={editing && item?.login?.hasTotp ? 'One is saved. Type a new one to replace it.' : 'The setup key behind the QR code. Used to make one-time codes.'}
              >
                {(p) => (
                  <TextInput
                    {...p}
                    type="password"
                    value={totp}
                    autoComplete="off"
                    placeholder={editing && item?.login?.hasTotp ? 'Saved. Type to replace' : ''}
                    onChange={(e) => setTotp(e.target.value)}
                  />
                )}
              </Field>
            </div>
            <Field label="Allowed domains" hint="Your Bots can only type this login into these sites. Leave empty to use the site above.">
              {(p) => <TextInput {...p} value={domains} placeholder="example.com, login.example.com" onChange={(e) => setDomains(e.target.value)} />}
            </Field>
          </>
        ) : null}

        {type === 'contact' ? (
          <>
            {errors['contact'] ? (
              <p className="field__error" role="alert">
                {errors['contact']}
              </p>
            ) : null}
            <p className="callout callout--accent">
              <Icon name="eye" size={18} />
              <span>Contact info is visible to your Bots so they can fill in forms. Don’t put secrets here.</span>
            </p>
            <div className="form-grid">
              {CONTACT_FIELDS.map((f) => (
                <Field key={f.key} label={f.label}>
                  {(p) => <TextInput {...p} value={contact[f.key] ?? ''} autoComplete={f.autoComplete} onChange={(e) => setContact((c) => ({ ...c, [f.key]: e.target.value }))} />}
                </Field>
              ))}
            </div>
          </>
        ) : null}

        {type === 'secret' ? (
          <>
            <div className="form-grid">
              <Field label="Name" required error={errors['secretName']} hint="How a Bot refers to it, like API_TOKEN.">
                {(p) => <TextInput {...p} value={secretName} disabled={editing} onChange={(e) => setSecretName(e.target.value)} />}
              </Field>
              <Field
                label="Value"
                required={!editing}
                error={errors['secretValue']}
                hint={editing ? 'A value is saved. Type a new one to replace it.' : undefined}
              >
                {(p) => (
                  <TextInput
                    {...p}
                    type="password"
                    value={secretValue}
                    autoComplete="new-password"
                    placeholder={editing ? 'Saved. Type to replace' : ''}
                    onChange={(e) => setSecretValue(e.target.value)}
                  />
                )}
              </Field>
            </div>
            <Field label="Description">{(p) => <TextInput {...p} value={secretDescription} onChange={(e) => setSecretDescription(e.target.value)} />}</Field>
          </>
        ) : null}

        <div className="form-grid">
          <Field label="Nickname (optional)">{(p) => <TextInput {...p} value={nickname} onChange={(e) => setNickname(e.target.value)} />}</Field>
          {type !== 'secret' ? (
            <Field label="Hints for your Bots (optional)" hint="Followed when a Bot chooses between entries.">
              {(p) => <TextArea {...p} rows={2} value={hints} placeholder="Use for work purchases." onChange={(e) => setHints(e.target.value)} />}
            </Field>
          ) : null}
        </div>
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

function ImportDialog({ onClose }: { onClose: () => void }) {
  const api = useApi();
  const [csv, setCsv] = useState('');
  const [source, setSource] = useState('csv');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CsvImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const onFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (file.size > LIMITS.vault.csvMaxBytes) {
      setError(`That file is larger than ${formatBytes(LIMITS.vault.csvMaxBytes)}.`);
      return;
    }
    setError(null);
    setSource(file.name);
    setCsv(await file.text());
  };

  const run = async (): Promise<void> => {
    if (!csv.trim()) {
      setError('Choose a CSV file or paste its contents.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setResult(await api('POST /api/vault/import-csv', { body: { csv, source } }));
      setCsv('');
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Import logins from CSV"
      description="Export from your browser or password manager. Columns: name, url, username, password."
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={busy} onClick={() => void run()}>
              Import
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div className="stack" role="status">
          <p>
            <strong>Imported {result.imported}</strong>
            {result.skipped > 0 ? `, skipped ${result.skipped}` : ''}.
          </p>
          {result.errors.length > 0 ? (
            <ul className="issues" aria-label="Rows that were skipped">
              {result.errors.map((e) => (
                <li key={`${e.row}-${e.error}`}>
                  Row {e.row}: {e.error}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">Every row was imported. Passwords are saved securely and won’t be shown again.</p>
          )}
        </div>
      ) : (
        <div className="stack">
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
          <Button icon="download" onClick={() => fileRef.current?.click()}>
            Choose a CSV file
          </Button>
          <Field label="Or paste the contents" hint={`Up to ${formatBytes(LIMITS.vault.csvMaxBytes)}. It’s cleared as soon as the import finishes.`} error={error}>
            {(p) => <TextArea {...p} rows={6} value={csv} spellCheck={false} placeholder={'name,url,username,password\nExample,example.com,me@example.com,…'} onChange={(e) => setCsv(e.target.value)} />}
          </Field>
        </div>
      )}
    </Dialog>
  );
}

export function VaultPage() {
  usePageTitle('Vault');
  const version = useSelector((s) => s.versions.vault);
  const actions = useActions();
  const toast = useToast();
  const api = useApi();
  const vault = useResource<VaultItemMeta[]>('vault', async (client, signal) => (await client('GET /api/vault', { signal })).items, version);
  const [filter, setFilter] = useState<'all' | VaultItemType>('all');
  const [editing, setEditing] = useState<VaultItemMeta | 'new' | null>(null);
  const [removing, setRemoving] = useState<VaultItemMeta | null>(null);
  const [importing, setImporting] = useState(false);

  const items = vault.data ?? [];
  const counts = { all: items.length, login: items.filter((i) => i.type === 'login').length, contact: items.filter((i) => i.type === 'contact').length, secret: items.filter((i) => i.type === 'secret').length };
  const shown = filter === 'all' ? items : items.filter((i) => i.type === filter);
  // The empty-state box carries "Add item", so the header copy hides while the box shows. Import CSV is not a duplicate.
  const isEmpty = vault.data !== undefined && shown.length === 0;
  const addItem = (
    <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
      Add item
    </Button>
  );

  return (
    <Page
      title="Vault"
      lede="Sign-ins, contact info and secrets your Bots can use. Passwords and secret values are write-only: BotDesk never shows them again, and your Bots never see them."
      actions={
        <>
          <Button icon="download" onClick={() => setImporting(true)}>
            Import CSV
          </Button>
          {isEmpty ? null : addItem}
        </>
      }
    >
      <Tabs
        group="vault"
        label="Vault item types"
        value={filter}
        onChange={(id) => setFilter(id as typeof filter)}
        tabs={[
          { id: 'all', label: 'All', count: counts.all },
          { id: 'login', label: 'Logins', count: counts.login },
          { id: 'contact', label: 'Contact', count: counts.contact },
          { id: 'secret', label: 'Secrets', count: counts.secret },
        ]}
      />
      <div role="tabpanel" id={panelId('vault', filter)} aria-labelledby={tabId('vault', filter)} style={{ marginTop: 20 }}>
        {vault.loading && !vault.data ? <SkeletonRows count={3} label="Loading vault" /> : null}
        {vault.error && !vault.data ? <ErrorState message={vault.error} onRetry={vault.reload} /> : null}
        {isEmpty ? (
          <EmptyState icon="lock" title={filter === 'all' ? 'Your vault is empty' : 'Nothing here yet'} action={addItem}>
            Save a login once and your Bots can sign in for you without ever seeing the password.
          </EmptyState>
        ) : null}
        {shown.length > 0 ? (
          <ul className="list" aria-label="Vault items">
            {shown.map((item) => (
              <VaultRow key={item.id} item={item} onEdit={() => setEditing(item)} onRemove={() => setRemoving(item)} />
            ))}
          </ul>
        ) : null}
      </div>

      {editing ? (
        <VaultItemDialog
          key={editing === 'new' ? 'new' : editing.id}
          item={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
            vault.reload();
          }}
        />
      ) : null}
      {importing ? (
        <ImportDialog
          onClose={() => {
            setImporting(false);
            vault.reload();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing ? titleOf(removing) : 'this item'}?`}
        message="Your Bots won’t be able to use it anymore. The saved value is deleted and can’t be recovered."
        confirmLabel="Remove"
        onConfirm={async () => {
          if (!removing) return;
          await api('DELETE /api/vault/:itemId', { params: { itemId: removing.id } });
          vault.mutate((current) => current?.filter((i) => i.id !== removing.id));
          toast.show('Removed.', { tone: 'success' });
          actions.announce('Vault item removed.');
        }}
        onClose={() => setRemoving(null)}
      />
    </Page>
  );
}
