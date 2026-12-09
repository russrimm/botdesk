// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { VaultItemMeta } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { user as userFixture, vaultLogin } from '../../test/fixtures';
import { renderApp, type FakeHandlers } from '../../test/helpers';
import { VaultPage } from './VaultPage';

const LIST = 'GET /api/vault' as const;
const CREATE = 'POST /api/vault' as const;
const PATCH = 'PATCH /api/vault/:itemId' as const;
const REMOVE = 'DELETE /api/vault/:itemId' as const;
const IMPORT = 'POST /api/vault/import-csv' as const;

const NOW = '2026-12-05T18:00:00.000Z';
const contactItem: VaultItemMeta = {
  id: 'vault_2',
  userId: userFixture.id,
  type: 'contact',
  nickname: 'Home',
  contact: { fullName: 'Alex Rivera', email: 'alex@example.com', city: 'Austin', region: 'TX' },
  createdAt: NOW,
  updatedAt: NOW,
};
const secretItem: VaultItemMeta = {
  id: 'vault_3',
  userId: userFixture.id,
  type: 'secret',
  secret: { name: 'API_TOKEN', description: 'Staging key' },
  createdAt: NOW,
  updatedAt: NOW,
};

const SECRET_PASSWORD = 'Tr0ub4dor&3-new';

function setup(items: VaultItemMeta[] = [vaultLogin(), contactItem, secretItem], handlers: FakeHandlers = {}) {
  let current = items;
  return renderApp(<VaultPage />, {
    handlers: {
      [LIST]: () => ({ items: current }),
      [REMOVE]: (call: { params?: { itemId?: string | number } }) => {
        current = current.filter((i) => i.id !== call.params?.itemId);
        return { ok: true };
      },
      ...handlers,
    },
  });
}

describe('VaultPage list', () => {
  it('shows what is stored without ever showing a value', async () => {
    setup();
    const list = await screen.findByRole('list', { name: 'Vault items' });
    const rows = within(list).getAllByRole('listitem').filter((li) => li.classList.contains('list-item'));
    expect(rows).toHaveLength(3);
    expect(within(rows[0] as HTMLElement).getByText('alex@example.com · shop.example.com')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('Password saved')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('Authenticator saved')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('Fills on example.com')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('Visible to your Bots')).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText('Value saved')).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText('API_TOKEN · Staging key')).toBeTruthy();
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0);
    expect(screen.getByText(/Passwords and secret values are write-only/)).toBeTruthy();
  });

  it('filters by type with accessible tabs', async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByRole('list', { name: 'Vault items' });
    const tabs = screen.getByRole('tablist', { name: 'Vault item types' });
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['All3', 'Logins1', 'Contact1', 'Secrets1']);
    await user.click(within(tabs).getByRole('tab', { name: /Secrets/ }));
    const rows = within(screen.getByRole('list', { name: 'Vault items' })).getAllByRole('listitem').filter((li) => li.classList.contains('list-item'));
    expect(rows).toHaveLength(1);
    expect(screen.queryByText('alex@example.com · shop.example.com')).toBeNull();
  });

  it('shows an empty state and an error state with retry', async () => {
    const view = setup([]);
    expect(await screen.findByText('Your vault is empty')).toBeTruthy();
    view.unmount();

    let fail = true;
    const second = renderApp(<VaultPage />, {
      handlers: { [LIST]: () => (fail ? Promise.reject(new ApiError(0, 'network', 'x')) : { items: [vaultLogin()] }) },
    });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Can’t reach BotDesk/);
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Vault items' })).toBeTruthy();
    expect(second.callsTo(LIST)).toHaveLength(2);
  });
});

describe('VaultPage write-only behavior', () => {
  it('opens an edit dialog with empty secret fields and never sends an unchanged password', async () => {
    const user = userEvent.setup();
    const view = setup(undefined, { [PATCH]: () => ({ item: vaultLogin() }) });
    await user.click(await screen.findByRole('button', { name: 'Edit Example Shop' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit Example Shop' });
    const password = within(dialog).getByLabelText(/^Password/) as HTMLInputElement;
    const totp = within(dialog).getByLabelText(/^Authenticator secret/) as HTMLInputElement;
    expect(password.type).toBe('password');
    expect(password.value).toBe('');
    expect(password.placeholder).toBe('Saved. Type to replace');
    expect(totp.value).toBe('');
    expect(within(dialog).getByText('A password is saved. Type a new one to replace it.')).toBeTruthy();
    expect((within(dialog).getByLabelText(/^Site/) as HTMLInputElement).value).toBe('shop.example.com');

    await user.clear(within(dialog).getByLabelText(/^Username or email/));
    await user.type(within(dialog).getByLabelText(/^Username or email/), 'new@example.com');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/Saved\. The value is stored securely and can’t be shown again/)).toBeTruthy();
    const call = view.callsTo(PATCH)[0];
    expect(call?.params).toEqual({ itemId: 'vault_1' });
    const body = call?.body as Record<string, unknown>;
    expect(body).toMatchObject({ site: 'shop.example.com', username: 'new@example.com', allowedDomains: ['example.com'] });
    expect(Object.keys(body)).not.toContain('password');
    expect(Object.keys(body)).not.toContain('totpSecret');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('sends a replacement password only when one is typed, and never renders it afterwards', async () => {
    const user = userEvent.setup();
    const view = setup(undefined, { [PATCH]: () => ({ item: vaultLogin() }) });
    await user.click(await screen.findByRole('button', { name: 'Edit Example Shop' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/^Password/), SECRET_PASSWORD);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await screen.findByText(/Saved\./);
    expect((view.callsTo(PATCH)[0]?.body as { password?: string }).password).toBe(SECRET_PASSWORD);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML).not.toContain(SECRET_PASSWORD);
    expect(JSON.stringify(view.store.getState())).not.toContain(SECRET_PASSWORD);
    // Re-opening starts empty again.
    await user.click(screen.getByRole('button', { name: 'Edit Example Shop' }));
    expect((screen.getByLabelText(/^Password/) as HTMLInputElement).value).toBe('');
  });

  it('requires the essentials for a new login and sends nothing until they are filled', async () => {
    const user = userEvent.setup();
    const view = setup([], { [CREATE]: () => ({ item: vaultLogin() }) });
    // The header button gives way to the empty-state box once the list loads, so wait for that first.
    await screen.findByText('Your vault is empty');
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    const dialog = screen.getByRole('dialog', { name: 'Add to vault' });
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(within(dialog).getAllByRole('alert').map((a) => a.textContent)).toEqual([
      'Enter the site, like example.com.',
      'Enter the username or email.',
      'Enter the password.',
    ]);
    expect(view.callsTo(CREATE)).toHaveLength(0);

    await user.type(within(dialog).getByLabelText(/^Site/), 'example.org');
    await user.type(within(dialog).getByLabelText(/^Username or email/), 'me@example.org');
    await user.type(within(dialog).getByLabelText(/^Password/), SECRET_PASSWORD);
    await user.type(within(dialog).getByLabelText(/^Allowed domains/), 'example.org, login.example.org');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await screen.findByText(/Saved\./);
    expect(view.callsTo(CREATE)[0]?.body).toMatchObject({
      type: 'login',
      site: 'example.org',
      username: 'me@example.org',
      password: SECRET_PASSWORD,
      allowedDomains: ['example.org', 'login.example.org'],
    });
    expect(document.body.innerHTML).not.toContain(SECRET_PASSWORD);
  });

  it('saves a secret value once, with a masked input', async () => {
    const user = userEvent.setup();
    const view = setup([], { [CREATE]: () => ({ item: secretItem }) });
    await screen.findByText('Your vault is empty');
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Secret' }));
    const value = within(dialog).getByLabelText(/^Value/) as HTMLInputElement;
    expect(value.type).toBe('password');
    await user.type(within(dialog).getByLabelText(/^Name/), 'API_TOKEN');
    await user.type(value, 'tok-live-123');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await screen.findByText(/Saved\./);
    expect(view.callsTo(CREATE)[0]?.body).toMatchObject({ type: 'secret', name: 'API_TOKEN', value: 'tok-live-123' });
    expect(document.body.innerHTML).not.toContain('tok-live-123');
  });

  it('keeps the dialog open with the hub’s message when saving fails', async () => {
    const user = userEvent.setup();
    setup(undefined, { [PATCH]: () => Promise.reject(new ApiError(400, 'bad_request', 'That site is not valid.')) });
    await user.click(await screen.findByRole('button', { name: 'Edit Example Shop' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));
    expect(await within(screen.getByRole('dialog')).findByText('That site is not valid.')).toBeTruthy();
  });
});

describe('VaultPage remove and import', () => {
  it('confirms before removing and updates the list', async () => {
    const user = userEvent.setup();
    const view = setup();
    await user.click(await screen.findByRole('button', { name: 'Remove Example Shop' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove Example Shop?' });
    expect(within(dialog).getByText(/can’t be recovered/)).toBeTruthy();
    expect(view.callsTo(REMOVE)).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(view.callsTo(REMOVE)).toHaveLength(1));
    expect(view.callsTo(REMOVE)[0]?.params).toEqual({ itemId: 'vault_1' });
    await waitFor(() => expect(screen.queryByText('alex@example.com · shop.example.com')).toBeNull());
    expect(screen.getByText('Removed.')).toBeTruthy();
  });

  it('imports pasted CSV, summarizes the result and clears the pasted text', async () => {
    const user = userEvent.setup();
    const csv = 'name,url,username,password\nShop,shop.example.com,me@example.com,pw1\nBad,,,';
    const view = setup([], {
      [IMPORT]: { imported: 2, skipped: 1, errors: [{ row: 3, error: 'Missing password' }] },
    });
    await user.click(await screen.findByRole('button', { name: 'Import CSV' }));
    const dialog = screen.getByRole('dialog', { name: 'Import logins from CSV' });
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));
    expect(within(dialog).getByRole('alert').textContent).toBe('Choose a CSV file or paste its contents.');
    expect(view.callsTo(IMPORT)).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText('Or paste the contents'), { target: { value: csv } });
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));
    expect(await within(dialog).findByText('Imported 2')).toBeTruthy();
    expect(view.callsTo(IMPORT)[0]?.body).toEqual({ csv, source: 'csv' });
    expect(within(dialog).getByRole('status').textContent).toContain('skipped 1');
    expect(within(dialog).getByRole('list', { name: 'Rows that were skipped' }).textContent).toBe('Row 3: Missing password');
    expect(document.body.innerHTML).not.toContain('pw1');
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
