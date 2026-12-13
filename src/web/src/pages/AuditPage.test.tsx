// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import type { AuditEvent } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { scout } from '../../test/fixtures';
import { byId, renderApp } from '../../test/helpers';
import { AuditPage } from './AuditPage';

const event = (id: string, kind: string, detail: Record<string, unknown>, minutesAgo = 1): AuditEvent => ({
  id,
  userId: 'user_1',
  botId: scout.id,
  ts: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  kind,
  detail,
});

const MASKED = '+1 ••• ••• 0123';

function render(events: AuditEvent[]) {
  return renderApp(<AuditPage />, { state: { bots: byId([scout]) }, handlers: { 'GET /api/audit': { events } } });
}

/** The list item of one event, found by its label chip. */
const row = async (label: string): Promise<HTMLElement> => (await screen.findByText(label)).closest('li') as HTMLElement;

describe('AuditPage: phone call events', () => {
  it('names each kind in plain words and shows the metadata it carries', async () => {
    render([
      event('a1', 'phone.call.placed', { callId: 'call_1', to: MASKED, maxMinutes: 10, estimatedMaxCostUsd: 1.2, background: true }),
      event('a2', 'phone.call.answered', { callId: 'call_1' }),
      event('a3', 'phone.call.question', { callId: 'call_1' }),
      event('a4', 'phone.call.answer', { callId: 'call_1' }),
      event('a5', 'phone.call.hangup', { callId: 'call_1', by: 'owner' }),
      event('a6', 'phone.call.ended', { callId: 'call_1', to: MASKED, durationSeconds: 222, outcome: 'achieved', endReason: 'other_party_hung_up', estimatedCostUsd: 0.45 }),
      event('a7', 'phone.call.failed', { callId: 'call_2', endReason: 'connection_lost' }),
      event('a8', 'phone.call.refused', { reason: 'country_not_allowed' }),
    ]);

    expect(within(await row('Call placed')).getByText(`To ${MASKED} · Up to 10 minutes · Estimated maximum cost $1.20 · Background work`)).toBeTruthy();
    expect(within(await row('Call answered')).getByText('The other party picked up')).toBeTruthy();
    expect(within(await row('Question during a call')).getByText('The voice assistant asked you a question')).toBeTruthy();
    expect(within(await row('Question answered')).getByText('You answered the voice assistant’s question')).toBeTruthy();
    expect(within(await row('Call hung up')).getByText('By you')).toBeTruthy();
    expect(within(await row('Call ended')).getByText(`To ${MASKED} · Lasted 3:42 · Goal reached · The other party hung up · Estimated cost $0.45`)).toBeTruthy();
    expect(within(await row('Call failed')).getByText('The connection was lost')).toBeTruthy();
    expect(within(await row('Call refused')).getByText('The country isn’t allowed')).toBeTruthy();
  });

  it('keeps the raw kind as a tooltip and every field in the details', async () => {
    render([event('a1', 'phone.call.ended', { callId: 'call_1', to: MASKED, durationSeconds: 5, outcome: 'unknown', endReason: 'no_answer', estimatedCostUsd: 0.01 })]);
    const item = await row('Call ended');
    expect(within(item).getByText('Call ended').getAttribute('title')).toBe('phone.call.ended');
    expect(item.querySelector('pre')?.textContent).toContain('"callId": "call_1"');
    expect(within(item).queryByText('phone.call.ended')).toBeNull();
  });

  it('still renders kinds it does not know, and values it does not expect, as before', async () => {
    render([
      event('a1', 'computer.started', { backend: 'mock' }),
      event('a2', 'phone.call.future_kind', { callId: 'call_3', mystery: 7 }),
      event('a3', 'phone.call.ended', { callId: 'call_4', endReason: 'brand_new_reason', durationSeconds: 'soon', outcome: ['x'], estimatedCostUsd: null }),
      event('a4', 'phone.call.failed', {}),
    ]);
    expect(within((await screen.findByText('computer.started')).closest('li') as HTMLElement).getByText('backend: mock')).toBeTruthy();
    expect(within((await screen.findByText('phone.call.future_kind')).closest('li') as HTMLElement).getByText('callId: call_3 · mystery: 7')).toBeTruthy();
    expect(within(await row('Call ended')).getByText('brand new reason')).toBeTruthy();
    expect(await screen.findByText('Call failed')).toBeTruthy();
  });
});
