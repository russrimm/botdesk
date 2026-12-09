// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComputerRecord } from '@botdesk/shared';
import { DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { ledger, scout, screen as screenState, user as userFixture } from '../../../test/fixtures';
import { byId, renderApp } from '../../../test/helpers';
import { ComputerPanel } from './ComputerPanel';

const computer = (extra: Partial<ComputerRecord> = {}): ComputerRecord => ({
  id: 'comp_1',
  userId: userFixture.id,
  backend: 'mock',
  state: 'running',
  networkPolicy: { ...DEFAULT_NETWORK_POLICY },
  ...extra,
});

const ledgerScreen = screenState({ id: 'scr_ledger', botId: ledger.id, label: 'Ledger’s screen', controller: 'agent' });

describe('ComputerPanel', () => {
  it('shows a skeleton until the computer is known', () => {
    const { container } = renderApp(<ComputerPanel />);
    expect(container.querySelector('.skeleton')).toBeTruthy();
  });

  it('shows the selected screen live and a Suspend action while running', async () => {
    const user = userEvent.setup();
    const view = renderApp(<ComputerPanel />, {
      state: { bots: byId([scout]), computer: computer({ detail: 'Mock backend' }), screens: byId([screenState()]) },
      handlers: { 'POST /api/computer/stop': { computer: computer({ state: 'suspended' }), screens: [] } },
    });
    expect(view.screenSockets).toHaveLength(1);
    expect(view.screenSockets[0]?.screenId).toBe('scr_scout');
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.getByText('Mock backend')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Suspend' }));
    expect(view.callsTo('POST /api/computer/stop')[0]?.body).toEqual({ suspend: true });
    expect(await screen.findByText('The computer is suspended')).toBeTruthy();
    expect(view.screenSockets[0]?.closed).toBe(true);
  });

  it('lets the user switch between screens', async () => {
    const user = userEvent.setup();
    const view = renderApp(<ComputerPanel />, {
      state: { bots: byId([scout, ledger]), computer: computer(), screens: byId([screenState({ controller: 'human' }), ledgerScreen]) },
    });
    const picker = screen.getByRole('combobox', { name: 'Screen' });
    const labels = within(picker).getAllByRole('option').map((o) => o.textContent);
    expect(labels).toEqual(['Ledger Pro (working)', 'Scout (you)']);
    expect(view.screenSockets.map((s) => s.screenId)).toEqual(['scr_ledger']);
    await user.selectOptions(picker, 'scr_scout');
    expect(view.screenSockets.at(-1)?.screenId).toBe('scr_scout');
    expect(view.screenSockets[0]?.closed).toBe(true);
  });

  it('uses the embedded vendor viewer when the computer provides one, still offering Take control', () => {
    const view = renderApp(<ComputerPanel />, {
      state: {
        bots: byId([scout]),
        computer: computer({ backend: 'foundry-browser', embed: { kind: 'iframe', url: 'https://live.example.com/session/42' } }),
        screens: byId([screenState()]),
      },
    });
    const frame = screen.getByTitle('Scout’s screen (embedded live view)') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe('https://live.example.com/session/42');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    expect(screen.queryByRole('img', { name: /Live view/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Take control' })).toBeTruthy();
    expect(view.screenSockets).toHaveLength(0);
  });

  it('shows each screen\'s own live view when the host has one per screen, over the computer-wide viewer', async () => {
    const user = userEvent.setup();
    renderApp(<ComputerPanel />, {
      state: {
        bots: byId([scout, ledger]),
        computer: computer({ backend: 'foundry-browser', embed: { kind: 'iframe', url: 'https://live.example.com/session/latest' } }),
        screens: byId([
          screenState({ embedUrl: 'https://live.example.com/session/scout' }),
          { ...ledgerScreen, embedUrl: 'https://live.example.com/session/ledger' },
        ]),
      },
    });
    const frame = (): HTMLIFrameElement => document.querySelector('iframe.viewer__embed') as HTMLIFrameElement;
    expect(frame().getAttribute('src')).toBe('https://live.example.com/session/ledger');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Screen' }), 'scr_scout');
    expect(frame().getAttribute('src')).toBe('https://live.example.com/session/scout');
  });

  it('offers to start a stopped computer', async () => {
    const user = userEvent.setup();
    const view = renderApp(<ComputerPanel />, {
      state: { computer: computer({ state: 'stopped' }) },
      handlers: { 'POST /api/computer/start': { computer: computer({ state: 'running' }), screens: [] } },
    });
    expect(screen.getByText('The computer is stopped')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Start computer' }));
    expect(view.callsTo('POST /api/computer/start')).toHaveLength(1);
    expect(await screen.findByText('No screens open yet')).toBeTruthy();
  });

  it('offers recovery when the computer is in an error state', async () => {
    const user = userEvent.setup();
    const view = renderApp(<ComputerPanel />, {
      state: { computer: computer({ state: 'error', detail: 'Sandbox crashed' }) },
      handlers: { 'POST /api/computer/recover': { computer: computer({ state: 'starting' }), screens: [] } },
    });
    expect(screen.getByText('Needs attention')).toBeTruthy();
    expect(screen.getAllByText('Sandbox crashed').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Recover' }));
    expect(view.callsTo('POST /api/computer/recover')).toHaveLength(1);
    expect(await screen.findByText('Starting the computer…')).toBeTruthy();
  });

  it('links to the Computer section of Settings, not just the top of the page', () => {
    renderApp(<ComputerPanel />, { state: { computer: computer({ state: 'error', detail: 'Sandbox crashed' }) } });
    const links = screen.getAllByRole('link', { name: 'Computer settings' });
    expect(links).toHaveLength(2);
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['#/settings/computer', '#/settings/computer']);
  });
});
