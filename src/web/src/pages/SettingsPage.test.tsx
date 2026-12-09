// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendKind, BackendsResponse, ComputerRecord } from '@botdesk/shared';
import { DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backends, settings, user as userFixture } from '../../test/fixtures';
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
