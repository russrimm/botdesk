// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../app/App';
import { VaultPage } from '../pages/VaultPage';
import { createServices } from '../store/context';
import { group, ledger, message, scout, settings, text, user, vaultLogin } from '../../test/fixtures';
import { fakeApi, fakeRealtime, fakeScreenSockets, installMatchMedia, removeMatchMedia, renderApp } from '../../test/helpers';
import { Button, Switch } from './controls';
import { Dialog } from './overlay';

afterEach(() => {
  removeMatchMedia();
});

const INTERACTIVE_ROLES = ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'img', 'listbox', 'option', 'menuitem'];

/** Elements with these roles that have no accessible name. */
function unnamed(container: HTMLElement): string[] {
  const missing: string[] = [];
  for (const role of INTERACTIVE_ROLES) {
    const named = new Set(within(container).queryAllByRole(role, { name: /\S/ }));
    for (const element of within(container).queryAllByRole(role)) {
      if (!named.has(element)) missing.push(`${role}: ${element.outerHTML.slice(0, 140)}`);
    }
  }
  return missing;
}

function bootApp(width = 1440) {
  installMatchMedia(width);
  window.location.hash = '#/bots/bot_scout';
  const fake = fakeApi({
    'GET /api/me': { user, settings, mail: null },
    'GET /api/bots': { bots: [scout, ledger] },
    'GET /api/groups': { groups: [group()] },
    'GET /api/bots/:botId/messages': { items: [message('m1', [text('Hello from Scout')])] },
    'GET /api/groups/:groupId/messages': { items: [] },
  });
  const services = createServices({ api: fake.api, createRealtime: fakeRealtime().createRealtime, createScreenSocket: fakeScreenSockets().factory });
  return render(<App services={services} />);
}

describe('app landmarks and names', () => {
  it('detects unnamed controls (self-check of the helper used below)', () => {
    const { container } = render(
      <div>
        <button type="button" />
        <a href="#x" />
        <button type="button" aria-label="Named" />
      </div>,
    );
    expect(unnamed(container)).toHaveLength(2);
  });

  it('has one main landmark, a labelled navigation, a skip link and a single h1', async () => {
    bootApp();
    await screen.findByText('Hello from Scout');
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('navigation', { name: 'Bots and workspace' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Scout']);
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    fireEvent.click(skip);
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('gives every control, link, image and field an accessible name (desktop and phone)', async () => {
    const desktop = bootApp(1440);
    await screen.findByText('Hello from Scout');
    expect(unnamed(desktop.container)).toEqual([]);
    desktop.unmount();
    const phone = bootApp(390);
    await screen.findByText('Hello from Scout');
    expect(unnamed(phone.container)).toEqual([]);
  });

  it('keeps the message list a labelled log and exposes live regions for announcements', async () => {
    bootApp();
    await screen.findByText('Hello from Scout');
    expect(screen.getByRole('log', { name: 'Conversation with Scout' })).toBeTruthy();
    const live = Array.from(document.querySelectorAll('[aria-live]')).map((el) => el.getAttribute('aria-live'));
    expect(live).toContain('polite');
    expect(live).toContain('assertive');
  });

  it('names the palette controls too', async () => {
    const user2 = userEvent.setup();
    bootApp();
    await screen.findByText('Hello from Scout');
    await user2.keyboard('{Control>}k{/Control}');
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(unnamed(palette)).toEqual([]);
  });
});

describe('roster keyboard navigation', () => {
  it('is a single tab stop with arrow-key movement between rows', async () => {
    const user2 = userEvent.setup();
    bootApp();
    await screen.findByText('Hello from Scout');
    const nav = screen.getByRole('navigation', { name: 'Bots and workspace' });
    const links = Array.from(nav.querySelectorAll<HTMLElement>('[data-roster-link]'));
    expect(links.length).toBeGreaterThanOrEqual(3);
    expect(links.map((l) => l.tabIndex)).toEqual(links.map((l) => (l.getAttribute('aria-current') === 'page' ? 0 : -1)));
    const [first, second] = links;
    first?.focus();
    await user2.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(second);
    expect(second?.tabIndex).toBe(0);
    expect(first?.tabIndex).toBe(-1);
    await user2.keyboard('{End}');
    expect(document.activeElement).toBe(links[links.length - 1]);
    await user2.keyboard('{Home}');
    expect(document.activeElement).toBe(first);
  });
});

describe('tabs', () => {
  it('uses roving tabindex, arrow keys, Home/End and links each tab to a panel', async () => {
    const user2 = userEvent.setup();
    renderApp(<VaultPage />, { handlers: { 'GET /api/vault': { items: [vaultLogin()] } } });
    await screen.findByRole('list', { name: 'Vault items' });
    const tabs = within(screen.getByRole('tablist', { name: 'Vault item types' })).getAllByRole('tab');
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false']);
    tabs[0]?.focus();
    await user2.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1, -1]);
    await user2.keyboard('{End}');
    expect(document.activeElement).toBe(tabs[3]);
    await user2.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(tabs[0]);
    await user2.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(tabs[3]);
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs[3]?.id);
    expect(tabs[3]?.getAttribute('aria-controls')).toBe(panel.id);
  });
});

function DialogDemo() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Demo dialog"
        description="Some context"
        footer={
          <>
            <Button>One</Button>
            <Button>Two</Button>
          </>
        }
      >
        <input aria-label="Field" />
      </Dialog>
    </>
  );
}

describe('dialogs', () => {
  it('moves focus in, traps Tab, closes on Escape and restores focus', async () => {
    const user2 = userEvent.setup();
    render(<DialogDemo />);
    const trigger = screen.getByRole('button', { name: 'Open dialog' });
    await user2.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Demo dialog' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    const order = [within(dialog).getByRole('button', { name: 'Close' }), within(dialog).getByLabelText('Field'), within(dialog).getByRole('button', { name: 'One' }), within(dialog).getByRole('button', { name: 'Two' })];
    expect(document.activeElement).toBe(order[0]);
    for (const expected of [order[1], order[2], order[3], order[0]]) {
      await user2.tab();
      expect(document.activeElement).toBe(expected);
    }
    await user2.tab({ shift: true });
    expect(document.activeElement).toBe(order[3]);
    await user2.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe('');
  });
});

describe('switch', () => {
  it('is a labelled switch that toggles with Space and Enter', async () => {
    const user2 = userEvent.setup();
    function Demo() {
      const [on, setOn] = useState(false);
      return <Switch label="Notifications" description="Tell me when a Bot finishes." checked={on} onChange={setOn} />;
    }
    render(<Demo />);
    const toggle = screen.getByRole('switch', { name: 'Notifications' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.getAttribute('aria-describedby')).toBeTruthy();
    toggle.focus();
    await user2.keyboard(' ');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await user2.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    act(() => undefined);
  });
});
