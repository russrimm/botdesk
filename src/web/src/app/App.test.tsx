// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_NETWORK_POLICY, type ComputerRecord } from '@botdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { createServices } from '../store/context';
import { approval, backends, group, ledger, message, scout, settings, text, user } from '../../test/fixtures';
import { fakeApi, fakeRealtime, fakeScreenSockets, installMatchMedia, removeMatchMedia, type FakeHandlers } from '../../test/helpers';
import { App } from './App';

afterEach(() => {
  removeMatchMedia();
});

function boot(width: number, hash = '#/bots/bot_scout', handlers: FakeHandlers = {}) {
  const media = installMatchMedia(width);
  window.location.hash = hash;
  const fake = fakeApi({
    'GET /api/me': { user, settings, mail: null },
    'GET /api/health': { status: 'ok', version: 'test', devMode: true, backend: 'mock', model: { configured: false, mode: 'scripted' } },
    'GET /api/bots': { bots: [scout, ledger] },
    'GET /api/groups': { groups: [group()] },
    'GET /api/bots/:botId/messages': (call: { params?: { botId?: string | number } }) => ({
      items: call.params?.botId === scout.id ? [message('m1', [text('Hello from Scout')])] : [],
    }),
    'GET /api/groups/:groupId/messages': { items: [] },
    ...handlers,
  });
  const realtime = fakeRealtime();
  const sockets = fakeScreenSockets();
  const services = createServices({ api: fake.api, createRealtime: realtime.createRealtime, createScreenSocket: sockets.factory });
  const view = render(<App services={services} />);
  return { ...view, ...fake, emit: realtime.emit, services, media, sockets: sockets.sockets };
}

const layoutOf = (): string | null => document.querySelector('.app')?.getAttribute('data-layout') ?? null;
const rail = (): HTMLElement | null => screen.queryByRole('navigation', { name: 'Bots and workspace' });
const tabBar = (): HTMLElement | null => screen.queryByRole('navigation', { name: 'Main' });

describe('desktop layout', () => {
  it('shows the roster, the conversation and the computer panel side by side', async () => {
    boot(1440);
    expect(await screen.findByText('Hello from Scout')).toBeTruthy();
    expect(layoutOf()).toBe('desktop');
    const nav = rail();
    expect(nav).toBeTruthy();
    const current = within(nav as HTMLElement).getByRole('link', { name: /^Scout/ });
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(within(nav as HTMLElement).getByRole('link', { name: /^Ledger Pro/ })).toBeTruthy();
    expect(within(nav as HTMLElement).getByRole('button', { name: 'New Bot' })).toBeTruthy();
    expect(tabBar()).toBeNull();
    expect(document.querySelector('.app__panel')).toBeTruthy();
    expect(screen.getByRole('log', { name: 'Conversation with Scout' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Message Scout' })).toBeTruthy();
  });

  it('shows a sign-in gate when the session is not authorized', async () => {
    boot(1440, '#/', { 'GET /api/me': () => Promise.reject(new ApiError(401, 'unauthorized', 'Unauthorized')) });
    expect(await screen.findByRole('heading', { name: 'Sign in to BotDesk' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Sign in/ }).getAttribute('href')).toBe('/.auth/login/aad?post_login_redirect_uri=%2F');
  });

  it('offers a retry when the hub cannot be reached', async () => {
    const user2 = userEvent.setup();
    let fail = true;
    const view = boot(1440, '#/', { 'GET /api/me': () => (fail ? Promise.reject(new ApiError(0, 'network', 'x')) : { user, settings, mail: null }) });
    expect(await screen.findByRole('heading', { name: 'Can’t reach BotDesk' })).toBeTruthy();
    fail = false;
    await user2.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('navigation', { name: 'Bots and workspace' })).toBeTruthy();
    expect(view.callsTo('GET /api/me')).toHaveLength(2);
  });
});

describe('phone layout', () => {
  it('replaces the rail with a bottom tab bar and keeps the conversation full width', async () => {
    boot(390);
    expect(await screen.findByText('Hello from Scout')).toBeTruthy();
    expect(layoutOf()).toBe('mobile');
    expect(rail()).toBeNull();
    expect(document.querySelector('.app__panel')).toBeNull();
    const bar = tabBar() as HTMLElement;
    const tabs = within(bar).getAllByRole('link');
    expect(tabs.map((t) => t.textContent)).toEqual(['Bots', 'Chat', 'Computer', 'Inbox', 'More']);
    expect(tabs.map((t) => t.getAttribute('aria-current'))).toEqual([null, 'page', null, null, null]);
    expect(screen.getByRole('link', { name: 'Back to Bots' }).getAttribute('href')).toBe('#/');
  });

  it('opens Computer and Inbox as sheets from the tab bar and returns to the chat when closed', async () => {
    const user2 = userEvent.setup();
    boot(390);
    await screen.findByText('Hello from Scout');
    await user2.click(within(tabBar() as HTMLElement).getByRole('link', { name: 'Computer' }));
    const sheet = await screen.findByRole('dialog', { name: 'Computer' });
    expect(sheet).toBeTruthy();
    await user2.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Computer' })).toBeNull());
    expect(window.location.hash).toBe('#/bots/bot_scout');
    await user2.click(within(tabBar() as HTMLElement).getByRole('link', { name: 'Inbox' }));
    expect(await screen.findByRole('dialog', { name: 'Inbox' })).toBeTruthy();
  });

  it('shows the roster as its own screen on the Bots tab', async () => {
    const user2 = userEvent.setup();
    boot(390);
    await screen.findByText('Hello from Scout');
    await user2.click(within(tabBar() as HTMLElement).getByRole('link', { name: 'Bots' }));
    const roster = await screen.findByRole('navigation', { name: 'Bots and workspace' });
    expect(within(roster).getByRole('link', { name: /^Ledger Pro/ })).toBeTruthy();
    expect(within(tabBar() as HTMLElement).getByRole('link', { name: 'Bots' }).getAttribute('aria-current')).toBe('page');
  });
});

describe('responsive switching', () => {
  it('follows the viewport width across the breakpoints without losing the conversation', async () => {
    const view = boot(1440);
    await screen.findByText('Hello from Scout');
    expect(layoutOf()).toBe('desktop');
    expect(document.querySelector('.app')?.getAttribute('data-panel')).toBe('open');

    act(() => view.media.setWidth(768));
    expect(layoutOf()).toBe('mobile');
    expect(rail()).toBeNull();
    expect(tabBar()).toBeTruthy();
    expect(screen.getByText('Hello from Scout')).toBeTruthy();

    act(() => view.media.setWidth(769));
    expect(layoutOf()).toBe('tablet');
    expect(rail()).toBeTruthy();
    expect(tabBar()).toBeNull();
    expect(document.querySelector('.app')?.getAttribute('data-panel')).toBe('closed');
    expect(document.querySelector('.scrim')).toBeNull();

    act(() => view.media.setWidth(1199));
    expect(layoutOf()).toBe('tablet');
    expect(document.querySelector('.app__panel')).toBeNull();

    act(() => view.media.setWidth(1200));
    expect(layoutOf()).toBe('desktop');
    expect(document.querySelector('.app')?.getAttribute('data-panel')).toBe('open');
    expect(document.querySelector('.app__panel')).toBeTruthy();
    expect(screen.getByText('Hello from Scout')).toBeTruthy();
  });

  it('opens the panel on demand as an overlay on tablets', async () => {
    const user2 = userEvent.setup();
    boot(1000);
    await screen.findByText('Hello from Scout');
    expect(layoutOf()).toBe('tablet');
    await user2.click(screen.getByRole('button', { name: 'Show computer panel' }));
    expect(document.querySelector('.app__panel--overlay')).toBeTruthy();
    expect(document.querySelector('.scrim')).toBeTruthy();
  });
});

const NOT_CONFIGURED = 'The w365-agents backend is not configured: set W365_POOL_ID, W365_SESSION_API, W365_TOKEN_SCOPE.';

const needsAttention = (extra: Partial<ComputerRecord> = {}) => ({
  computer: { id: 'comp_1', userId: user.id, backend: 'w365-agents', state: 'error', detail: NOT_CONFIGURED, networkPolicy: { ...DEFAULT_NETWORK_POLICY }, ...extra },
  screens: [],
});

describe('the computer panel as an overlay on tablets', () => {
  const overlay = (): HTMLElement | null => document.querySelector('.app__panel--overlay');

  // A window narrower than 1200px (a side panel, a zoomed browser) shows the panel on top of the page. Its "Computer
  // settings" link opened Settings behind it, so the user kept seeing the same error and thought nothing had happened.
  it('closes when a link in it opens a page, so that page is not left hidden behind it', async () => {
    const user2 = userEvent.setup();
    boot(1000, '#/bots/bot_scout', { 'GET /api/computer': needsAttention() });
    await screen.findByText('Hello from Scout');
    expect(layoutOf()).toBe('tablet');
    await user2.click(screen.getByRole('button', { name: 'Show computer panel' }));
    const panel = overlay() as HTMLElement;
    expect(within(panel).getAllByText(NOT_CONFIGURED).length).toBeGreaterThan(0);

    await user2.click(within(panel).getAllByRole('link', { name: 'Computer settings' })[0] as HTMLElement);
    expect(window.location.hash).toBe('#/settings/computer');
    expect(overlay()).toBeNull();
    expect(document.querySelector('.scrim')).toBeNull();
    expect(document.querySelector('.app')?.getAttribute('data-panel')).toBe('closed');
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
  });

  it('closes for a link in the Inbox tab too', async () => {
    const user2 = userEvent.setup();
    const view = boot(1000, '#/bots/bot_scout', { 'GET /api/computer': needsAttention() });
    await screen.findByText('Hello from Scout');
    await user2.click(screen.getByRole('button', { name: 'Show computer panel' }));
    act(() => view.emit({ type: 'approval.updated', approval: approval({ matchedRuleId: 'rule_1' }) }));
    await user2.click(await screen.findByRole('tab', { name: /Inbox/ }));
    const card = await screen.findByRole('group', { name: 'Approval request: Place the order for the chair' });
    await user2.click(within(card).getByRole('link', { name: 'Edit rule' }));
    expect(window.location.hash).toBe('#/rules');
    expect(overlay()).toBeNull();
  });

  it('stays open while the user works in it', async () => {
    const user2 = userEvent.setup();
    const view = boot(1000, '#/bots/bot_scout', {
      'GET /api/computer': needsAttention(),
      'POST /api/computer/recover': needsAttention({ state: 'starting', detail: undefined }),
    });
    await screen.findByText('Hello from Scout');
    await user2.click(screen.getByRole('button', { name: 'Show computer panel' }));
    await user2.click(within(overlay() as HTMLElement).getByRole('button', { name: 'Recover' }));
    await waitFor(() => expect(view.callsTo('POST /api/computer/recover')).toHaveLength(1));
    expect(overlay()).toBeTruthy();
    expect(window.location.hash).toBe('#/bots/bot_scout');
  });

  it('does not close for a link the browser opens elsewhere', async () => {
    const user2 = userEvent.setup();
    boot(1000, '#/bots/bot_scout', { 'GET /api/computer': needsAttention() });
    await screen.findByText('Hello from Scout');
    await user2.click(screen.getByRole('button', { name: 'Show computer panel' }));
    await user2.keyboard('{Control>}');
    await user2.click(within(overlay() as HTMLElement).getAllByRole('link', { name: 'Computer settings' })[0] as HTMLElement);
    await user2.keyboard('{/Control}');
    expect(overlay()).toBeTruthy();
  });
});

describe('page changes', () => {
  it('opens each page at its top instead of where the last page was scrolled to', async () => {
    const user2 = userEvent.setup();
    boot(1440);
    await screen.findByText('Hello from Scout');
    const stage = document.getElementById('main') as HTMLElement;
    stage.scrollTop = 480;
    await user2.click(within(rail() as HTMLElement).getByRole('link', { name: 'Settings' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
    expect(stage.scrollTop).toBe(0);
  });

  it('learns which computer backends the hub can run when it connects', async () => {
    const view = boot(1440, '#/bots/bot_scout', { 'GET /api/computer/backends': backends });
    await screen.findByText('Hello from Scout');
    expect(view.services.store.getState().backends).toEqual(backends);
  });
});

describe('command palette', () => {
  it('opens with Ctrl+K, filters, and jumps to the chosen Bot', async () => {
    const user2 = userEvent.setup();
    boot(1440);
    await screen.findByText('Hello from Scout');
    await user2.keyboard('{Control>}k{/Control}');
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    const search = within(palette).getByRole('combobox', { name: 'Search Bots, pages and actions' });
    await waitFor(() => expect(document.activeElement).toBe(search));
    await user2.type(search, 'led');
    const options = within(palette).getAllByRole('option');
    expect(options[0]?.textContent).toContain('Ledger Pro');
    expect(search.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    await user2.keyboard('{Enter}');
    await waitFor(() => expect(window.location.hash).toBe('#/bots/bot_ledger'));
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
    expect(await screen.findByRole('log', { name: 'Conversation with Ledger Pro' })).toBeTruthy();
  });

  it('finds pages and closes with Escape', async () => {
    const user2 = userEvent.setup();
    boot(1440);
    await screen.findByText('Hello from Scout');
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    await user2.type(within(palette).getByRole('combobox'), 'vault');
    expect(within(palette).getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Vault')]);
    await user2.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
  });
});

describe('realtime updates', () => {
  it('shows unread counts and announces messages from other Bots', async () => {
    const view = boot(1440);
    await screen.findByText('Hello from Scout');
    act(() => view.emit({ type: 'message.created', message: message('m9', [text('Finished the report')], { conversationId: 'conv_ledger', authorId: ledger.id }) }));
    const link = within(rail() as HTMLElement).getByRole('link', { name: /^Ledger Pro/ });
    expect(within(link).getByLabelText('1 unread message')).toBeTruthy();
    expect(await screen.findByText('Ledger Pro: Finished the report')).toBeTruthy();
    expect(document.title).toBe('(1) Scout · BotDesk');
  });

  it('announces a new approval assertively and lets the user decide from the inbox', async () => {
    const user2 = userEvent.setup();
    const view = boot(1440, '#/bots/bot_scout', {
      'POST /api/approvals/:approvalId/decision': () => ({ approval: approval({ status: 'allowed', decision: 'allow_once' }) }),
    });
    await screen.findByText('Hello from Scout');
    act(() => view.emit({ type: 'approval.updated', approval: approval() }));
    expect(await screen.findByText('Scout needs approval: Place the order for the chair', { selector: '[role="alert"]' })).toBeTruthy();
    await user2.click(await screen.findByRole('tab', { name: /Inbox/ }));
    const card = await screen.findByRole('group', { name: 'Approval request: Place the order for the chair' });
    await user2.click(within(card).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(view.callsTo('POST /api/approvals/:approvalId/decision')).toHaveLength(1));
  });
});
