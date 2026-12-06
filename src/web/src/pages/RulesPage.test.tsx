// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Rule } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { settings, user as userFixture } from '../../test/fixtures';
import { renderApp, type FakeHandlers } from '../../test/helpers';
import { RulesPage } from './RulesPage';

const LIST = 'GET /api/rules' as const;
const CREATE = 'POST /api/rules' as const;
const PATCH = 'PATCH /api/rules/:ruleId' as const;
const REMOVE = 'DELETE /api/rules/:ruleId' as const;
const SETTINGS = 'PATCH /api/settings' as const;

const rule = (id: string, text: string, effect: Rule['effect'], extra: Partial<Rule> = {}): Rule => ({
  id,
  userId: userFixture.id,
  text,
  effect,
  source: 'user',
  createdAt: '2026-12-05T18:00:00.000Z',
  ...extra,
});

const manyAsk = (n: number): Rule[] => Array.from({ length: n }, (_v, i) => rule(`r_ask_${i}`, `ask rule number ${i}`, 'ask'));

function setup(rules: Rule[], handlers: FakeHandlers = {}) {
  let current = rules;
  return renderApp(<RulesPage />, {
    handlers: {
      [LIST]: () => ({ rules: current }),
      [REMOVE]: (call: { params?: { ruleId?: string | number } }) => {
        current = current.filter((r) => r.id !== call.params?.ruleId);
        return { ok: true };
      },
      ...handlers,
    },
  });
}

describe('RulesPage copy and structure', () => {
  it('uses the "When your Bot wants to / It should" wording and explains that Ask first wins', async () => {
    setup([rule('r1', 'send an email on my behalf', 'ask'), rule('r2', 'read my calendar', 'allow', { source: 'always_allow' })]);
    expect(screen.getByLabelText('When your Bot wants to:')).toBeTruthy();
    const select = screen.getByLabelText('It should:') as HTMLSelectElement;
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Ask first', 'Allow automatically']);
    expect(screen.getByText('Ask first wins.')).toBeTruthy();
    expect(screen.getByText(/If an Ask first rule and an Allow automatically rule both match an action, your Bot asks\./)).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Ask first rules' })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Allow automatically rules' })).toBeTruthy();
    expect(screen.getByText('Saved when you chose “Always allow” on an approval.')).toBeTruthy();
  });

  it('shows how many rules are used out of the documented limits', async () => {
    setup([...manyAsk(3), rule('a1', 'read my calendar', 'allow')]);
    await screen.findByRole('list', { name: 'Ask first rules' });
    expect(LIMITS.autoReview.maxAskRules).toBe(20);
    expect(LIMITS.autoReview.maxAllowRules).toBe(20);
    expect(screen.getByText(`3 of ${LIMITS.autoReview.maxAskRules}`)).toBeTruthy();
    expect(screen.getByText(`1 of ${LIMITS.autoReview.maxAllowRules}`)).toBeTruthy();
    expect(screen.getByText(`3 of ${LIMITS.autoReview.maxAskRules} “Ask first” rules used.`)).toBeTruthy();
  });

  it('limits rule text to the maximum length', () => {
    setup([]);
    expect((screen.getByLabelText('When your Bot wants to:') as HTMLTextAreaElement).maxLength).toBe(LIMITS.autoReview.maxRuleChars);
  });
});

describe('RulesPage limits', () => {
  it('disables adding at the limit for that effect only, and says why', async () => {
    const user = userEvent.setup();
    setup(manyAsk(LIMITS.autoReview.maxAskRules));
    await screen.findByRole('list', { name: 'Ask first rules' });
    const add = screen.getByRole('button', { name: 'Add rule' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(screen.getByText(/You’ve reached the limit of 20 “Ask first” rules\. Delete one to add another\./)).toBeTruthy();
    expect(screen.getByText(`${LIMITS.autoReview.maxAskRules} of ${LIMITS.autoReview.maxAskRules}`)).toBeTruthy();

    await user.selectOptions(screen.getByLabelText('It should:'), 'allow');
    expect((screen.getByRole('button', { name: 'Add rule' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('0 of 20 “Allow automatically” rules used.')).toBeTruthy();
  });

  it('shows the hub’s message if it refuses a rule', async () => {
    const user = userEvent.setup();
    setup([], { [CREATE]: () => Promise.reject(new ApiError(422, 'limit_exceeded', 'You can have at most 20 Ask first rules.')) });
    await user.type(screen.getByLabelText('When your Bot wants to:'), 'delete files');
    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    expect((await screen.findByRole('alert')).textContent).toBe('You can have at most 20 Ask first rules.');
  });
});

describe('RulesPage actions', () => {
  it('requires text, then adds a rule and refreshes the list', async () => {
    const user = userEvent.setup();
    let rules: Rule[] = [];
    const view = setup([], {
      [LIST]: () => ({ rules }),
      [CREATE]: (call: { body?: unknown }) => {
        const body = call.body as { text: string; effect: Rule['effect'] };
        const created = rule('r_new', body.text, body.effect);
        rules = [created];
        return { rule: created };
      },
    });
    await screen.findByText('No rules yet');
    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(screen.getByRole('alert').textContent).toMatch(/Describe the action/);
    expect(view.callsTo(CREATE)).toHaveLength(0);

    await user.type(screen.getByLabelText('When your Bot wants to:'), '  send an email on my behalf  ');
    await user.selectOptions(screen.getByLabelText('It should:'), 'allow');
    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(await screen.findByText('Rule added.')).toBeTruthy();
    expect(view.callsTo(CREATE)[0]?.body).toEqual({ text: 'send an email on my behalf', effect: 'allow' });
    const list = await screen.findByRole('list', { name: 'Allow automatically rules' });
    expect(within(list).getByText('send an email on my behalf')).toBeTruthy();
    expect((screen.getByLabelText('When your Bot wants to:') as HTMLTextAreaElement).value).toBe('');
  });

  it('edits a rule', async () => {
    const user = userEvent.setup();
    const view = setup([rule('r1', 'send an email', 'ask')], { [PATCH]: () => ({ rule: rule('r1', 'send any email', 'allow') }) });
    await user.click(await screen.findByRole('button', { name: 'Edit rule: send an email' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit rule' });
    const text = within(dialog).getByLabelText('When your Bot wants to:');
    await user.clear(text);
    await user.type(text, 'send any email');
    await user.selectOptions(within(dialog).getByLabelText('It should:'), 'allow');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(view.callsTo(PATCH)).toHaveLength(1));
    expect(view.callsTo(PATCH)[0]?.params).toEqual({ ruleId: 'r1' });
    expect(view.callsTo(PATCH)[0]?.body).toEqual({ text: 'send any email', effect: 'allow' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('confirms before deleting a rule', async () => {
    const user = userEvent.setup();
    const view = setup([rule('r1', 'send an email', 'ask'), rule('r2', 'read my calendar', 'allow')]);
    await user.click(await screen.findByRole('button', { name: 'Delete rule: send an email' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this rule?' });
    expect(within(dialog).getByText('send an email')).toBeTruthy();
    expect(view.callsTo(REMOVE)).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete rule' }));
    await waitFor(() => expect(view.callsTo(REMOVE)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit rule: send an email' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Edit rule: read my calendar' })).toBeTruthy();
  });

  it('asks before turning Auto Review off, then warns that rules are not used', async () => {
    const user = userEvent.setup();
    const view = setup([], { [SETTINGS]: { settings: { ...settings, autoReview: false } } });
    const toggle = screen.getByRole('switch', { name: 'Auto Review' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await user.click(toggle);
    const dialog = screen.getByRole('dialog', { name: 'Turn off Auto Review?' });
    expect(view.callsTo(SETTINGS)).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(view.callsTo(SETTINGS)).toHaveLength(1));
    expect(view.callsTo(SETTINGS)[0]?.body).toEqual({ autoReview: false });
    expect(await screen.findByText(/Auto Review is off\./)).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Auto Review' }).getAttribute('aria-checked')).toBe('false');
  });

  it('turns Auto Review back on without a confirmation', async () => {
    const user = userEvent.setup();
    const view = setup([], { [SETTINGS]: { settings: { ...settings, autoReview: true } } });
    view.store.setState((s) => (s.me ? { ...s, me: { ...s.me, settings: { ...s.me.settings, autoReview: false } } } : s));
    await user.click(await screen.findByRole('switch', { name: 'Auto Review' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(view.callsTo(SETTINGS)[0]?.body).toEqual({ autoReview: true }));
  });
});
