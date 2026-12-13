// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Skill } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { group, ledger, routine, scout, user as userFixture, vaultLogin } from '../../test/fixtures';
import { byId, renderApp, type AppRender } from '../../test/helpers';
import { GroupsPage } from './GroupsPage';
import { RoutinesPage } from './RoutinesPage';
import { SkillsPage } from './SkillsPage';
import { VaultPage } from './VaultPage';

type Mode = 'loading' | 'empty' | 'items';

interface PageCase {
  name: string;
  /** Accessible name of the create button. */
  button: string;
  /** Title of the empty-state box. */
  box: string;
  /** Text of the one item the "items" mode renders. */
  item: string;
  /** Name of the dialog the button opens. */
  dialog: string;
  render: (mode: Mode) => AppRender;
}

const NOW = '2026-12-05T18:00:00.000Z';
const skill: Skill = {
  id: 'skill_1',
  userId: userFixture.id,
  name: 'Weekly report',
  description: 'Summarize the week.',
  instructions: '',
  source: 'user',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
};

// A request that never settles: the page stays in its loading state.
const pending = (): Promise<never> => new Promise<never>(() => undefined);

const pages: PageCase[] = [
  {
    name: 'Skills',
    button: 'New skill',
    box: 'No skills yet',
    item: 'Weekly report',
    dialog: 'New skill',
    render: (mode) => renderApp(<SkillsPage />, { handlers: { 'GET /api/skills': mode === 'loading' ? pending : { skills: mode === 'items' ? [skill] : [] } } }),
  },
  {
    name: 'Routines',
    button: 'New routine',
    box: 'No routines yet',
    item: 'Price watch',
    dialog: 'New routine',
    render: (mode) =>
      renderApp(<RoutinesPage />, {
        state: { session: mode === 'loading' ? 'loading' : 'ready', bots: byId([scout]), routines: mode === 'items' ? byId([routine()]) : {} },
        handlers: { 'GET /api/skills': { skills: [] } },
      }),
  },
  {
    name: 'Groups',
    button: 'New group',
    box: 'No groups yet',
    item: 'Ops crew',
    dialog: 'New group',
    render: (mode) =>
      renderApp(<GroupsPage />, {
        state: { session: mode === 'loading' ? 'loading' : 'ready', bots: byId([scout, ledger]), groups: mode === 'items' ? byId([group()]) : {} },
      }),
  },
  {
    name: 'Vault',
    button: 'Add item',
    box: 'Your vault is empty',
    item: 'Example Shop',
    dialog: 'Add to vault',
    render: (mode) => renderApp(<VaultPage />, { handlers: { 'GET /api/vault': mode === 'loading' ? pending : { items: mode === 'items' ? [vaultLogin()] : [] } } }),
  },
];

const header = (): HTMLElement => document.querySelector('.page__head') as HTMLElement;
const box = (): HTMLElement | null => document.querySelector('.empty');

describe.each(pages)('$name create button', (page) => {
  it('shows once, inside the empty-state box, when the list is empty', async () => {
    page.render('empty');
    await screen.findByText(page.box);
    const buttons = screen.getAllByRole('button', { name: page.button });
    expect(buttons).toHaveLength(1);
    expect(box()?.contains(buttons[0] ?? null)).toBe(true);
  });

  it('shows once, in the header, when there are items', async () => {
    page.render('items');
    await screen.findByText(page.item);
    const buttons = screen.getAllByRole('button', { name: page.button });
    expect(buttons).toHaveLength(1);
    expect(header().contains(buttons[0] ?? null)).toBe(true);
    expect(box()).toBeNull();
  });

  it('stays in the header while the list is loading', () => {
    page.render('loading');
    const buttons = screen.getAllByRole('button', { name: page.button });
    expect(buttons).toHaveLength(1);
    expect(header().contains(buttons[0] ?? null)).toBe(true);
  });

  it('opens the create dialog from the box', async () => {
    page.render('empty');
    await screen.findByText(page.box);
    await userEvent.setup().click(screen.getByRole('button', { name: page.button }));
    expect(await screen.findByRole('dialog', { name: page.dialog })).toBeTruthy();
  });
});

describe('Groups create button', () => {
  it('is disabled in the box while there is no Bot to put in a group', () => {
    renderApp(<GroupsPage />, { state: { bots: {} } });
    const button = screen.getByRole('button', { name: 'New group' }) as HTMLButtonElement;
    expect(box()?.contains(button)).toBe(true);
    expect(button.disabled).toBe(true);
  });
});

describe('Vault header', () => {
  it('keeps Import CSV when the box holds the only Add item', async () => {
    renderApp(<VaultPage />, { handlers: { 'GET /api/vault': { items: [] } } });
    await screen.findByText('Your vault is empty');
    expect(within(header()).getByRole('button', { name: 'Import CSV' })).toBeTruthy();
    expect(within(header()).queryByRole('button', { name: 'Add item' })).toBeNull();
  });

  it('moves Add item into the box on a type tab with nothing in it', async () => {
    renderApp(<VaultPage />, { handlers: { 'GET /api/vault': { items: [vaultLogin()] } } });
    await userEvent.setup().click(await screen.findByRole('tab', { name: /Secrets/ }));
    await screen.findByText('Nothing here yet');
    const buttons = screen.getAllByRole('button', { name: 'Add item' });
    expect(buttons).toHaveLength(1);
    expect(box()?.contains(buttons[0] ?? null)).toBe(true);
    expect(within(header()).getByRole('button', { name: 'Import CSV' })).toBeTruthy();
  });
});

describe('Skills header', () => {
  it.each(['loading', 'empty', 'items'] as const)('has Import skills once, in the header, while the list is %s', async (mode) => {
    pages[0]?.render(mode);
    if (mode !== 'loading') await screen.findByText(mode === 'empty' ? 'No skills yet' : 'Weekly report');
    const buttons = screen.getAllByRole('button', { name: 'Import skills' });
    expect(buttons).toHaveLength(1);
    expect(header().contains(buttons[0] ?? null)).toBe(true);
    expect(box()?.contains(buttons[0] ?? null) ?? false).toBe(false);
  });

  it('opens the import dialog from the header', async () => {
    renderApp(<SkillsPage />, { handlers: { 'GET /api/skills': { skills: [] }, 'GET /api/skills/import/sources': { sources: [] } } });
    await screen.findByText('No skills yet');
    await userEvent.setup().click(within(header()).getByRole('button', { name: 'Import skills' }));
    expect(await screen.findByRole('dialog', { name: 'Import skills' })).toBeTruthy();
  });
});
