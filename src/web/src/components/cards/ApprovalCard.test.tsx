// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { approval, scout } from '../../../test/fixtures';
import { byId, renderApp, type FakeHandlers } from '../../../test/helpers';
import { ApprovalCard } from './ApprovalCard';

const DECISION = 'POST /api/approvals/:approvalId/decision' as const;

function setup(a = approval(), handlers: FakeHandlers = {}) {
  return renderApp(<ApprovalCard approvalId={a.id} />, { state: { bots: byId([scout]), approvals: byId([a]) }, handlers });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ApprovalCard', () => {
  it('shows what will happen, where, and the warnings, with all three choices', () => {
    setup();
    const card = screen.getByRole('group', { name: 'Approval request: Place the order for the chair' });
    expect(within(card).getByText('Scout wants to do this.')).toBeTruthy();
    expect(within(card).getByText('shop.example.com')).toBeTruthy();
    const warnings = within(card).getByRole('list', { name: 'Warnings' });
    expect(within(warnings).getByText('Can’t be undone')).toBeTruthy();
    expect(within(warnings).getByText('Shares data')).toBeTruthy();
    expect(within(card).getByText('Needs your OK')).toBeTruthy();
    for (const name of ['Allow once', 'Always allow', 'Deny']) {
      expect(within(card).getByRole('button', { name })).toBeTruthy();
    }
  });

  it('renders every warning kind as a chip', () => {
    setup(approval({ warnings: ['irreversible', 'security_settings', 'shares_data', 'payment', 'send_message', 'prompt_injection_suspected'] }));
    const warnings = screen.getByRole('list', { name: 'Warnings' });
    expect(within(warnings).getAllByRole('listitem')).toHaveLength(6);
    expect(within(warnings).getByText('Possible prompt injection')).toBeTruthy();
    expect(within(warnings).getByText('Sends a message')).toBeTruthy();
    expect(within(warnings).getByText('Security settings')).toBeTruthy();
  });

  it('only offers "Always allow" when the hub says it is safe to', () => {
    setup(approval({ offerAlways: false }));
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });

  it.each([
    ['Allow once', 'allow_once', 'You allowed this once'],
    ['Always allow', 'always_allow', 'You allowed this and saved a rule'],
    ['Deny', 'deny', 'You denied this'],
  ] as const)('"%s" posts %s and replaces the buttons with the outcome', async (label, decision, copy) => {
    const user = userEvent.setup();
    const view = setup(approval(), {
      [DECISION]: () => ({ approval: approval({ status: decision === 'deny' ? 'denied' : 'allowed', decision, decidedAt: '2026-12-05T18:01:00.000Z' }) }),
    });
    await user.click(screen.getByRole('button', { name: label }));
    expect(await screen.findByText(new RegExp(copy))).toBeTruthy();
    const calls = view.callsTo(DECISION);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual({ approvalId: 'appr_1' });
    expect(calls[0]?.body).toEqual({ decision });
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  });

  it('disables every choice while a decision is in flight so it cannot be sent twice', async () => {
    const user = userEvent.setup();
    const pending = deferred<{ approval: ReturnType<typeof approval> }>();
    const view = setup(approval(), { [DECISION]: () => pending.promise });
    await user.click(screen.getByRole('button', { name: 'Allow once' }));
    for (const name of ['Allow once', 'Always allow', 'Deny']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    await user.click(screen.getByRole('button', { name: 'Deny' }));
    expect(view.callsTo(DECISION)).toHaveLength(1);
    pending.resolve({ approval: approval({ status: 'allowed', decision: 'allow_once' }) });
    expect(await screen.findByText(/You allowed this once/)).toBeTruthy();
  });

  it('shows a friendly error and lets the user try again when the decision fails', async () => {
    const user = userEvent.setup();
    setup(approval(), { [DECISION]: () => Promise.reject(new ApiError(409, 'conflict', 'x')) });
    await user.click(screen.getByRole('button', { name: 'Deny' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed somewhere else/);
    expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows an expired state without any buttons (by status or by the clock)', () => {
    const { unmount } = setup(approval({ status: 'expired' }));
    expect(screen.getByText('Expired')).toBeTruthy();
    expect(screen.getByText(/This request expired/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    unmount();
    setup(approval({ expiresAt: '2000-01-01T00:00:00.000Z' }));
    expect(screen.getByText(/This request expired/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('links to the rule that matched', () => {
    setup(approval({ kind: 'rule', matchedRuleId: 'rule_1', offerAlways: false }));
    const link = screen.getByRole('link', { name: 'Edit rule' });
    expect(link.getAttribute('href')).toBe('#/rules');
    expect(screen.getByText(/matched one of your Ask first rules/)).toBeTruthy();
  });

  it('explains when a background request will expire', () => {
    setup(approval({ background: true, expiresAt: new Date(Date.now() + 20 * 60_000).toISOString() }));
    expect(screen.getByText(/Background task. This request expires in \d+ min/)).toBeTruthy();
  });

  it('loads the approval when it is not in the store yet', async () => {
    const view = renderApp(<ApprovalCard approvalId="appr_1" />, { state: { bots: byId([scout]) }, handlers: { 'GET /api/approvals': { approvals: [approval()] } } });
    expect(screen.getByRole('status', { name: 'Loading approval' })).toBeTruthy();
    expect(await screen.findByRole('group', { name: /Approval request/ })).toBeTruthy();
    expect(view.callsTo('GET /api/approvals')).toHaveLength(1);
  });
});
