import { describe, expect, it } from 'vitest';
import { BotdeskError, defaultPhoneSettings } from '@botdesk/shared';
import { ScriptedModel, reply } from '../src/index';
import { createHarness } from './harness';
import type { Harness } from './harness';
import { toolOutputs } from './helpers';

const CALL = {
  number: '+1 (555) 555-0123',
  purpose: 'Ask whether the order is ready for pickup.',
  ask_for: 'the pharmacist',
  facts: ['The order is under the name Alex'],
  max_minutes: 5,
};

const planner = (args: Record<string, unknown> = CALL): ScriptedModel =>
  new ScriptedModel({ queues: { planner: [reply.call('phone_call', args, 'p1'), reply.text('Started.')] } });

const outputOf = (h: Harness): string => toolOutputs(h.model.requestsFor('planner')[1]!)['p1'] ?? '';

describe('phone_call', () => {
  it('is offered only when the hub has the phone port and the user turned phone calls on', async () => {
    const names = async (h: Harness): Promise<string[]> => {
      await h.run('hi');
      return (h.model.requests[0]?.tools ?? []).map((t) => (t.type === 'function' ? t.name : t.type));
    };
    const script = (): ScriptedModel => new ScriptedModel({ script: [reply.text('x')] });
    expect(await names(createHarness({ model: script(), world: { phone: true } }))).toContain('phone_call');
    expect(await names(createHarness({ model: script() }))).not.toContain('phone_call');
    const off = { phone: { ...defaultPhoneSettings(), enabled: false } };
    expect(await names(createHarness({ model: script(), world: { phone: true, settings: off } }))).not.toContain('phone_call');
  });

  it('tells the Bot about phone calls in its instructions only when the tool is offered', async () => {
    const withPhone = createHarness({ model: new ScriptedModel({ script: [reply.text('x')] }), world: { phone: true } });
    await withPhone.run('hi');
    expect(JSON.stringify(withPhone.model.requests[0])).toContain('## Phone calls');
    const without = createHarness({ model: new ScriptedModel({ script: [reply.text('x')] }) });
    await without.run('hi');
    expect(JSON.stringify(without.model.requests[0])).not.toContain('## Phone calls');
  });

  it('always asks the owner, shows everything on the card, and dials only what was approved', async () => {
    const h = createHarness({ model: planner(), world: { phone: true } });
    h.world.approval.decide = 'allow_once';
    const result = await h.run('Call the pharmacy');

    const card = h.world.approval.last;
    expect(card).toMatchObject({ kind: 'action', warnings: ['shares_data'], offerAlways: false, background: false });
    expect(card?.action).toMatchObject({
      tool: 'phone_call',
      target: '+15555550123',
      args: {
        number: '+15555550123',
        purpose: 'Ask whether the order is ready for pickup.',
        askFor: 'the pharmacist',
        facts: ['The order is under the name Alex'],
        maxMinutes: 5,
        plan: 'fingerprint_1',
      },
    });
    expect(card?.action.args?.['estimatedMaxCostUsd']).toBeGreaterThan(0);
    expect(card?.action.args?.['disclosure']).toContain('AI assistant');
    expect(card?.reason).toContain('always need your approval');
    expect(h.model.callsFor('review')).toHaveLength(0);

    expect(h.world.phone.placed).toHaveLength(1);
    expect(h.world.phone.placed[0]).toMatchObject({ approvalId: h.world.approval.requests[0]?.id, plan: { number: '+15555550123', fingerprint: 'fingerprint_1' } });
    expect(result.parts).toContainEqual({ type: 'call', callId: 'call_1' });
    expect(outputOf(h)).toContain('is being placed');
    expect(outputOf(h)).toContain('+1 ••• ••• 0123');
    expect(outputOf(h)).not.toContain('5555550123');
  });

  it('places nothing when the owner says no, and does not ask again in the same turn', async () => {
    const h = createHarness({
      model: new ScriptedModel({ queues: { planner: [reply.call('phone_call', CALL, 'p1'), reply.call('phone_call', CALL, 'p2'), reply.text('Not called.')] } }),
      world: { phone: true },
    });
    h.world.approval.decide = 'deny';
    await h.run('Call the pharmacy');
    expect(h.world.phone.placed).toEqual([]);
    expect(h.world.approval.requests).toHaveLength(1);
    expect(toolOutputs(h.model.requestsFor('planner')[1]!)['p1']).toContain('The user denied this action');
    expect(toolOutputs(h.model.requestsFor('planner')[2]!)['p2']).toContain('already denied');
  });

  it('refuses what the hub refuses before any card is shown, in words the Bot can act on', async () => {
    const h = createHarness({ model: planner({ ...CALL, number: '+44 20 7946 0958' }), world: { phone: true } });
    h.world.phone.refuse.plan = new BotdeskError('policy_denied', 'Calls to +44 (United Kingdom) are not allowed.', 422);
    await h.run('Call London');
    expect(h.world.approval.requests).toEqual([]);
    expect(h.world.phone.placed).toEqual([]);
    expect(outputOf(h)).toContain('The call was NOT placed: Calls to +44 (United Kingdom) are not allowed.');
    expect(outputOf(h)).toContain('Do not try to work around this');
  });

  it('reports a refusal at dial time the same way', async () => {
    const h = createHarness({ model: planner(), world: { phone: true } });
    h.world.approval.decide = 'allow_once';
    h.world.phone.refuse.place = new BotdeskError('limit_exceeded', 'The limit of 10 calls per day was reached.', 429);
    await h.run('Call the pharmacy');
    expect(outputOf(h)).toContain('The call was NOT placed: The limit of 10 calls per day was reached.');
  });

  it('never lets a credential or card number reach the call, and never asks about it', async () => {
    const h = createHarness({ model: planner({ ...CALL, facts: ['Pay with card 4242 4242 4242 4242'] }), world: { phone: true } });
    h.world.approval.decide = 'allow_once';
    await h.run('Call the pharmacy');
    expect(h.world.approval.requests).toEqual([]);
    expect(h.world.phone.placed).toEqual([]);
    expect(outputOf(h)).toContain('credential');
  });

  it.each(['routine', 'webhook', 'email', 'bot'] as const)('a %s run cannot call unless the owner already allowed that number', async (trigger) => {
    const refused = createHarness({ model: planner(), world: { phone: true }, ctx: { trigger } });
    await refused.run('Call the pharmacy');
    expect(refused.world.phone.placed).toEqual([]);
    expect(refused.world.approval.requests).toEqual([]);
    expect(toolOutputs(refused.model.requestsFor('planner')[1]!)['p1']).toContain('background work');

    const allowed = createHarness({ model: planner(), world: { phone: true }, ctx: { trigger } });
    allowed.world.phone.standingAllowed = true;
    await allowed.run('Call the pharmacy');
    expect(allowed.world.phone.placed).toHaveLength(1);
    expect(allowed.world.phone.placed[0]?.approvalId).toBeUndefined();
    expect(allowed.world.approval.requests).toEqual([]);
  });
});
