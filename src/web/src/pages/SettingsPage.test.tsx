// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendKind, BackendsResponse, ComputerRecord, PhoneConfig, PhoneSettings } from '@botdesk/shared';
import { DEFAULT_NETWORK_POLICY, defaultPhoneSettings } from '@botdesk/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { backends, phoneConfig, settings, user as userFixture } from '../../test/fixtures';
import { renderApp, type FakeHandlers } from '../../test/helpers';
import { SettingsPage } from './SettingsPage';

const computer = (extra: Partial<ComputerRecord> = {}): ComputerRecord => ({
  id: 'comp_1',
  userId: userFixture.id,
  backend: 'local-chromium',
  state: 'stopped',
  networkPolicy: { ...DEFAULT_NETWORK_POLICY },
  ...extra,
});

function setup(options: { saved?: BackendKind; backends?: BackendsResponse | null; computer?: ComputerRecord; handlers?: FakeHandlers } = {}) {
  return renderApp(<SettingsPage />, {
    state: {
      me: { user: userFixture, settings: { ...settings, defaultBackend: options.saved ?? 'local-chromium' }, mail: null },
      backends: options.backends === undefined ? backends : options.backends,
      computer: options.computer ?? computer(),
    },
    handlers: options.handlers,
  });
}

const backendSelect = (): HTMLSelectElement => screen.getByLabelText('Default backend') as HTMLSelectElement;

describe('SettingsPage: default backend', () => {
  it('greys out the backends this hub cannot run and says what each one needs', () => {
    setup();
    const options = within(backendSelect()).getAllByRole('option') as HTMLOptionElement[];
    expect(options.map((o) => [o.textContent, o.disabled])).toEqual([
      ['This computer: browser', false],
      ['This computer: Linux desktop (unavailable)', true],
      ['Azure sandbox (not configured)', true],
      ['Azure session (temporary) (not configured)', true],
      ['Cloud browser', false],
      ['Windows 365 Cloud PC (not configured)', true],
      ['Demo computer', false],
    ]);
    const setupList = screen.getByText('4 backends need setup on this hub').closest('details') as HTMLDetailsElement;
    expect(setupList.textContent).toContain('Windows 365 Cloud PC. Set W365_POOL_ID, W365_SESSION_API, and W365_TOKEN_SCOPE.');
    expect(setupList.textContent).toContain('Azure sandbox. Set SANDBOX_IMAGE and SANDBOX_GROUP.');
    expect(setupList.textContent).toContain('This computer: Linux desktop. It needs a Windows host with WSL2.');
    expect(setupList.textContent).toContain('restart it after changing them');
    expect(screen.queryByText(/isn’t configured on this hub/)).toBeNull();
  });

  it('saves a backend the hub can run', async () => {
    const user = userEvent.setup();
    const view = setup({ handlers: { 'PATCH /api/settings': { settings: { ...settings, defaultBackend: 'foundry-browser' } } } });
    await user.selectOptions(backendSelect(), 'foundry-browser');
    expect(view.callsTo('PATCH /api/settings')[0]?.body).toEqual({ defaultBackend: 'foundry-browser' });
    expect(await screen.findByText('Default backend saved.')).toBeTruthy();
    expect(backendSelect().value).toBe('foundry-browser');
  });

  it('says so when the saved default is one this hub cannot run, and offers the hub default instead', async () => {
    const user = userEvent.setup();
    const view = setup({
      saved: 'w365-agents',
      handlers: { 'PUT /api/computer/backend': { computer: computer(), screens: [] } },
    });
    expect(backendSelect().value).toBe('w365-agents');
    expect(screen.getByText(/Windows 365 Cloud PC isn’t configured on this hub\. Set W365_POOL_ID, W365_SESSION_API, and W365_TOKEN_SCOPE\./)).toBeTruthy();
    expect(screen.getByText(/Your Bots use “This computer: browser” instead\./)).toBeTruthy();
    // The running computer is already on the hub default, so there is no "switch now" step to take first.
    expect(screen.queryByRole('button', { name: 'Switch the running computer now' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Use “This computer: browser” as my default' }));
    expect(view.callsTo('PUT /api/computer/backend')[0]?.body).toEqual({ backend: 'local-chromium' });
    await waitFor(() => expect(backendSelect().value).toBe('local-chromium'));
    expect(screen.queryByText(/isn’t configured on this hub/)).toBeNull();
  });

  it('explains a backend that cannot run here for another reason, and offers nothing when the hub default cannot run either', () => {
    setup({
      saved: 'local-linux-desktop',
      backends: { ...backends, default: 'w365-agents' },
    });
    expect(screen.getByText(/This computer: Linux desktop isn’t available on this hub\. It needs a Windows host with WSL2\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /as my default/ })).toBeNull();
  });

  it('still offers every backend when the hub does not say which it can run', () => {
    setup({ backends: null });
    const options = within(backendSelect()).getAllByRole('option') as HTMLOptionElement[];
    expect(options.every((o) => !o.disabled)).toBe(true);
    expect(options[5]?.textContent).toBe('Windows 365 Cloud PC');
    expect(screen.queryByText(/need setup on this hub/)).toBeNull();
  });

  it('asks before switching the running computer to another backend the hub can run', async () => {
    const user = userEvent.setup();
    const view = setup({
      saved: 'mock',
      computer: computer({ state: 'running' }),
      handlers: { 'PUT /api/computer/backend': { computer: computer({ backend: 'mock', state: 'running' }), screens: [] } },
    });
    expect(screen.getByText(/The running computer uses “This computer: browser”\. The new default applies the next time it starts\./)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Switch the running computer now' }));
    await user.click(await screen.findByRole('button', { name: 'Switch' }));
    await waitFor(() => expect(view.callsTo('PUT /api/computer/backend')).toHaveLength(1));
    expect(view.callsTo('PUT /api/computer/backend')[0]?.body).toEqual({ backend: 'mock' });
  });
});

describe('SettingsPage: opened from a Computer settings link', () => {
  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  const spyOnScroll = () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView });
    return scrollIntoView;
  };

  it('scrolls to the Computer section', () => {
    const scrollIntoView = spyOnScroll();
    window.location.hash = '#/settings/computer';
    setup();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect((scrollIntoView.mock.contexts[0] as HTMLElement).id).toBe('settings-computer');
    expect(within(scrollIntoView.mock.contexts[0] as HTMLElement).getByRole('heading', { name: 'Computer' })).toBeTruthy();
  });

  it('stays at the top when opened as plain Settings', () => {
    const scrollIntoView = spyOnScroll();
    window.location.hash = '#/settings';
    setup();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

const CONFIG = 'GET /api/phone/config' as const;
const SAVE = 'PATCH /api/settings' as const;
const DEMO = 'POST /api/dev/phone/demo' as const;

function setupPhone(options: { config?: PhoneConfig; phone?: Partial<PhoneSettings>; dev?: boolean; handlers?: FakeHandlers } = {}) {
  return renderApp(<SettingsPage />, {
    state: {
      me: { user: userFixture, settings: { ...settings, phone: { ...defaultPhoneSettings(), ...options.phone } }, mail: null },
      backends,
      computer: computer(),
      health: options.dev ? { status: 'ok', version: 'test', devMode: true, backend: 'mock', model: { configured: false, mode: 'scripted' } } : null,
    },
    handlers: {
      [CONFIG]: options.config ?? phoneConfig(),
      [SAVE]: (call: { body?: unknown }) => ({ settings: { ...settings, ...(call.body as object) } }),
      ...options.handlers,
    },
  });
}

/** The Phone calls section, once the hub's answer has arrived. */
async function phoneSection(): Promise<HTMLElement> {
  await screen.findByRole('switch', { name: 'Allow phone calls' });
  return document.getElementById('settings-phone') as HTMLElement;
}

const countries = (section: HTMLElement): HTMLInputElement[] => within(section).getAllByRole('checkbox') as HTMLInputElement[];
const savePhone = (section: HTMLElement): HTMLButtonElement => within(section).getByRole('button', { name: 'Save phone settings' }) as HTMLButtonElement;

describe('SettingsPage: phone calls', () => {
  it('is off by default, and says what calls cost, where the audio goes and what the other party hears', async () => {
    const config = phoneConfig();
    setupPhone({ config });
    const section = await phoneSection();
    expect(within(section).getByRole('switch', { name: 'Allow phone calls' }).getAttribute('aria-checked')).toBe('false');
    expect(within(section).getByText('Calls cost money: an estimated $0.12 per minute. In the last 24 hours you placed 2 calls, an estimated $0.45 in all.')).toBeTruthy();
    expect(within(section).getByText('The audio and a text transcript of each call pass through the phone carrier (Twilio) and Microsoft Azure.')).toBeTruthy();
    expect(within(section).getByText(/Calls aren’t recorded as audio\./)).toBeTruthy();
    expect(within(section).getByText('You approve every call first. You see the number, the purpose, what the assistant may say and the most it can cost.')).toBeTruthy();
    expect(within(section).getByText(/The other party hears an AI\./)).toBeTruthy();
    expect(within(section).getByText(config.disclosure)).toBeTruthy();
    expect(within(section).getByText('Fixed')).toBeTruthy();
    expect(within(section).getByText('Every call starts with this. No setting or Bot instruction can change or remove it.')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Play a demo call' })).toBeNull();
  });

  it('lists only the countries this hub allows, and keeps one of them selected', async () => {
    const user = userEvent.setup();
    setupPhone();
    const section = await phoneSection();
    const boxes = countries(section);
    expect(boxes.map((b) => [b.closest('label')?.textContent, b.checked, b.disabled])).toEqual([
      ['United States and Canada (+1)', true, true],
      ['United Kingdom (+44)', false, false],
      ['Ireland (+353)', false, false],
    ]);
    await user.click(boxes[1] as HTMLInputElement);
    expect((boxes[0] as HTMLInputElement).disabled).toBe(false);
    await user.click(boxes[0] as HTMLInputElement);
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
      [false, false],
      [true, true],
      [false, false],
    ]);
  });

  it('turns calls on and saves the whole phone object', async () => {
    const user = userEvent.setup();
    const view = setupPhone();
    const section = await phoneSection();
    expect(savePhone(section).disabled).toBe(true);

    await user.click(within(section).getByRole('switch', { name: 'Allow phone calls' }));
    await user.click(countries(section)[1] as HTMLInputElement);
    const minutes = within(section).getByRole('textbox', { name: 'Longest call (minutes)' });
    await user.clear(minutes);
    await user.type(minutes, '15');
    const cap = within(section).getByRole('textbox', { name: 'Daily spend cap (USD)' });
    await user.clear(cap);
    await user.type(cap, '$3.50');
    expect(within(section).getByText('You have changes that aren’t saved yet.')).toBeTruthy();
    await user.click(savePhone(section));

    expect(view.callsTo(SAVE)).toHaveLength(1);
    expect(view.callsTo(SAVE)[0]?.body).toEqual({
      phone: { enabled: true, allowedCountries: ['1', '44'], maxMinutesPerCall: 15, maxCallsPerDay: 10, dailySpendCapUsd: 3.5, backgroundNumbers: [] },
    });
    expect(await screen.findByText('Phone settings saved.')).toBeTruthy();
    await waitFor(() => expect(savePhone(section).disabled).toBe(true));
    expect(within(section).queryByText('You have changes that aren’t saved yet.')).toBeNull();
    expect(within(section).getByRole('switch', { name: 'Allow phone calls' }).getAttribute('aria-checked')).toBe('true');
  });

  it.each([
    [400, 'bad_request', 'Calls can last at most 20 minutes on this hub.'],
    [409, 'conflict', 'Phone calls are not available on this hub, so they cannot be turned on.'],
  ] as const)('shows what the hub said when it refuses the settings (%i), and keeps what the user typed', async (status, code, said) => {
    const user = userEvent.setup();
    setupPhone({ handlers: { [SAVE]: () => Promise.reject(new ApiError(status, code, said)) } });
    const section = await phoneSection();
    await user.click(within(section).getByRole('switch', { name: 'Allow phone calls' }));
    await user.click(savePhone(section));
    expect((await within(section).findByRole('alert')).textContent).toBe(said);
    expect(within(section).getByRole('switch', { name: 'Allow phone calls' }).getAttribute('aria-checked')).toBe('true');
    expect(savePhone(section).disabled).toBe(false);
  });

  it('checks each limit against what the hub allows, next to the field, and keeps Save off until it is right', async () => {
    const user = userEvent.setup();
    setupPhone();
    const section = await phoneSection();
    const type = async (name: string, value: string): Promise<void> => {
      const field = within(section).getByRole('textbox', { name });
      await user.clear(field);
      await user.type(field, value);
    };
    await type('Longest call (minutes)', '45');
    await type('Calls per day', '11');
    await type('Daily spend cap (USD)', '9');
    expect(within(section).getByText('Enter a whole number from 1 to 30.')).toBeTruthy();
    expect(within(section).getByText('Enter a whole number from 1 to 10.')).toBeTruthy();
    expect(within(section).getByText('Enter an amount from $0.01 to $5.00.')).toBeTruthy();
    expect(savePhone(section).disabled).toBe(true);

    await type('Longest call (minutes)', '30');
    await type('Calls per day', '10');
    await type('Daily spend cap (USD)', '5');
    expect(within(section).queryByRole('alert')).toBeNull();
    expect(savePhone(section).disabled).toBe(false);
  });

  it('checks a number before it is listed, then lists it, saves it and removes it', async () => {
    const user = userEvent.setup();
    const view = setupPhone();
    const section = await phoneSection();
    expect(within(section).getByText('No numbers yet, so background work can’t place calls.')).toBeTruthy();
    const input = within(section).getByRole('textbox', { name: 'Add a number' });
    const add = within(section).getByRole('button', { name: 'Add' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);

    await user.type(input, '555-1234');
    await user.click(add);
    expect(within(section).getByText(/That doesn’t look like a phone number/)).toBeTruthy();

    await user.clear(input);
    await user.type(input, '+44 20 7946 0958');
    await user.click(add);
    expect(within(section).getByText('That number isn’t in a country you allowed above.')).toBeTruthy();

    await user.clear(input);
    await user.type(input, '+1 (555) 555-0123');
    expect(within(section).queryByText('That number isn’t in a country you allowed above.')).toBeNull();
    await user.click(add);
    const list = within(section).getByRole('list', { name: 'Numbers allowed in background work' });
    expect(within(list).getByText('+15555550123')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('');

    await user.type(input, '+15555550123');
    await user.click(add);
    expect(within(section).getByText('That number is already on the list.')).toBeTruthy();

    await user.click(savePhone(section));
    expect((view.callsTo(SAVE)[0]?.body as { phone: PhoneSettings }).phone.backgroundNumbers).toEqual(['+15555550123']);
    await screen.findByText('Phone settings saved.');

    await user.click(within(section).getByRole('button', { name: 'Remove +15555550123' }));
    expect(within(section).queryByRole('list', { name: 'Numbers allowed in background work' })).toBeNull();
    expect(within(section).getByText(/No numbers yet/)).toBeTruthy();
    await user.click(savePhone(section));
    expect((view.callsTo(SAVE)[1]?.body as { phone: PhoneSettings }).phone.backgroundNumbers).toEqual([]);
  });

  it('explains why calls are unavailable, disables the switch and the fields, and still shows the rest', async () => {
    const config = phoneConfig({ available: false, missing: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'], reason: 'Phone calls are not fully configured on this hub.' });
    setupPhone({ config, phone: { enabled: true, backgroundNumbers: ['+15555550123'] } });
    const section = await phoneSection();
    expect(within(section).getByText('Phone calls aren’t available on this hub.')).toBeTruthy();
    expect(within(section).getByText('Phone calls are not fully configured on this hub.')).toBeTruthy();
    expect(within(section).getByText('TWILIO_ACCOUNT_SID')).toBeTruthy();
    expect(within(section).getByText('TWILIO_AUTH_TOKEN')).toBeTruthy();

    const toggle = within(section).getByRole('switch', { name: 'Allow phone calls' }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    for (const control of [...within(section).getAllByRole('textbox'), ...countries(section), ...within(section).getAllByRole('button', { name: /^Remove / }), within(section).getByRole('button', { name: 'Add' })]) {
      expect((control as HTMLInputElement).disabled).toBe(true);
    }
    expect(within(section).queryByRole('button', { name: 'Save phone settings' })).toBeNull();
    expect(within(section).getByText(config.disclosure)).toBeTruthy();
    expect(within(section).getByText('+15555550123')).toBeTruthy();
  });

  it('says so when this hub does not offer phone calls, and asks again on request', async () => {
    const user = userEvent.setup();
    let missing = true;
    const view = setupPhone({ handlers: { [CONFIG]: () => (missing ? Promise.reject(new ApiError(404, 'not_found', 'No such endpoint')) : phoneConfig()) } });
    expect(await screen.findByText('This hub doesn’t offer phone calls.')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Allow phone calls' })).toBeNull();
    missing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('switch', { name: 'Allow phone calls' })).toBeTruthy();
    expect(view.callsTo(CONFIG)).toHaveLength(2);
  });

  it('offers a labeled demo call only in dev mode, and starts it on the hub', async () => {
    const user = userEvent.setup();
    const view = setupPhone({ dev: true, handlers: { [DEMO]: { ok: true, botId: 'bot_scout' } } });
    const section = await phoneSection();
    expect(within(section).getByText('Demo')).toBeTruthy();
    expect(within(section).getByText('Plays a scripted call with a fake phone carrier and a fake voice model. No real call is placed.')).toBeTruthy();
    await user.click(within(section).getByRole('button', { name: 'Play a demo call' }));
    expect(view.callsTo(DEMO)).toHaveLength(1);
    expect(view.callsTo(DEMO)[0]?.body).toEqual({});
    expect(await screen.findByText('The demo call is starting.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Watch it' }));
    expect(window.location.hash).toBe('#/bots/bot_scout');
  });
});
