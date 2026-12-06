// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { form, scout } from '../../../test/fixtures';
import { byId, renderApp, type FakeHandlers } from '../../../test/helpers';
import { SecureFormCard } from './SecureFormCard';

const SUBMIT = 'POST /api/secure-forms/:formId/submit' as const;
const CANCEL = 'POST /api/secure-forms/:formId/cancel' as const;

const PASSWORD = 'hunter2-correct-horse';
const EMAIL = 'alex@example.com';
const OTP = '482913';

function setup(f = form(), handlers: FakeHandlers = {}) {
  return renderApp(<SecureFormCard formId={f.id} />, { state: { bots: byId([scout]), secureForms: byId([f]) }, handlers });
}

async function fillAll(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/^Email/), EMAIL);
  await user.type(screen.getByLabelText(/^Password/), PASSWORD);
  await user.type(screen.getByLabelText(/^One-time code/), OTP);
}

describe('SecureFormCard', () => {
  it('tells the user the values never reach the Bot', () => {
    setup();
    const card = screen.getByRole('group', { name: 'Secure form: Sign in to Example Shop' });
    const note = within(card).getByText((_, el) => el?.tagName === 'SPAN' && el.textContent === 'Never shown to Scout. Filled directly to shop.example.com.');
    expect(note).toBeTruthy();
    expect(within(card).getByText('Needs you')).toBeTruthy();
  });

  it('masks secret fields, offers a reveal toggle, and keeps other fields in their own input modes', async () => {
    const user = userEvent.setup();
    setup();
    const password = screen.getByLabelText(/^Password/) as HTMLInputElement;
    expect(password.type).toBe('password');
    expect(password.autocomplete).toBe('off');
    expect((screen.getByLabelText(/^Email/) as HTMLInputElement).type).toBe('email');
    const otp = screen.getByLabelText(/^One-time code/) as HTMLInputElement;
    expect(otp.inputMode).toBe('numeric');
    expect(otp.autocomplete).toBe('one-time-code');
    expect(otp.type).toBe('text');

    const toggle = screen.getByRole('button', { name: 'Show Password' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await user.click(toggle);
    expect(password.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide Password' }).getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Hide Password' }));
    expect(password.type).toBe('password');
  });

  it('requires the required fields before anything is sent', async () => {
    const user = userEvent.setup();
    const view = setup();
    await user.click(screen.getByRole('button', { name: 'Fill securely' }));
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent);
    expect(alerts).toEqual(['Email is required.', 'Password is required.']);
    expect(view.callsTo(SUBMIT)).toHaveLength(0);
    expect(screen.getByLabelText(/^Email/).getAttribute('aria-invalid')).toBe('true');
  });

  it('submits the values (and the save choice), then never renders them again', async () => {
    const user = userEvent.setup();
    const view = setup(form(), { [SUBMIT]: () => ({ form: form({ status: 'submitted' }) }) });
    await fillAll(user);
    await user.click(screen.getByRole('checkbox', { name: /Securely save to Scout’s vault/ }));
    await user.click(screen.getByRole('button', { name: 'Fill securely' }));

    expect(await screen.findByText('Filled into the page. Secret values were never shown to Scout.')).toBeTruthy();
    const calls = view.callsTo(SUBMIT);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual({ formId: 'form_1' });
    expect(calls[0]?.body).toEqual({ values: { username: EMAIL, password: PASSWORD, otp: OTP }, saveToVault: true });

    expect(screen.getByText('Filled')).toBeTruthy();
    expect(screen.queryByLabelText(/^Password/)).toBeNull();
    for (const secret of [PASSWORD, OTP]) {
      expect(document.body.innerHTML).not.toContain(secret);
      expect(JSON.stringify(view.store.getState())).not.toContain(secret);
    }
  });

  it('does not ask to save when the hub does not offer it, and omits saveToVault', async () => {
    const user = userEvent.setup();
    const view = setup(form({ offerSave: false }), { [SUBMIT]: () => ({ form: form({ status: 'submitted' }) }) });
    expect(screen.queryByRole('checkbox')).toBeNull();
    await fillAll(user);
    await user.click(screen.getByRole('button', { name: 'Fill securely' }));
    await screen.findByText(/Filled into the page/);
    expect(view.callsTo(SUBMIT)[0]?.body).toEqual({ values: { username: EMAIL, password: PASSWORD, otp: OTP } });
  });

  it('keeps what was typed when the submit fails, so the user can retry, and never echoes it in the error', async () => {
    const user = userEvent.setup();
    setup(form(), { [SUBMIT]: () => Promise.reject(new ApiError(0, 'network', 'offline')) });
    await fillAll(user);
    await user.click(screen.getByRole('button', { name: 'Fill securely' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toContain(PASSWORD);
    expect((screen.getByLabelText(/^Password/) as HTMLInputElement).value).toBe(PASSWORD);
    expect((screen.getByRole('button', { name: 'Fill securely' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('cancels without sending any values', async () => {
    const user = userEvent.setup();
    const view = setup(form(), { [CANCEL]: () => ({ form: form({ status: 'cancelled' }) }) });
    await user.type(screen.getByLabelText(/^Password/), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Cancelled. Nothing was filled.')).toBeTruthy();
    expect(view.callsTo(CANCEL)).toHaveLength(1);
    expect(view.callsTo(CANCEL)[0]?.body).toBeUndefined();
    expect(view.callsTo(SUBMIT)).toHaveLength(0);
    expect(document.body.innerHTML).not.toContain(PASSWORD);
  });

  it('shows an expired form as closed', () => {
    setup(form({ expiresAt: '2000-01-01T00:00:00.000Z' }));
    expect(screen.getByText(/expired before it was filled/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByLabelText(/^Password/)).toBeNull();
  });

  it('loads the form when it is not in the store yet', async () => {
    const view = renderApp(<SecureFormCard formId="form_1" />, { state: { bots: byId([scout]) }, handlers: { 'GET /api/secure-forms/:formId': { form: form() } } });
    expect(screen.getByRole('status', { name: 'Loading form' })).toBeTruthy();
    expect(await screen.findByRole('group', { name: /Secure form/ })).toBeTruthy();
    expect(view.callsTo('GET /api/secure-forms/:formId')).toHaveLength(1);
  });
});
