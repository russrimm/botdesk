import type { PhonePort } from '@botdesk/agent';
import type { TelephonyService } from '../../telephony/service';

/**
 * The agent's `PhonePort` over `TelephonyService`. `available()` is read by `buildAgentPorts`: the port is offered to the
 * agent only while the hub can really place calls, and the agent's own tool is offered only when the user turned calls on.
 */
export function createPhonePort(service: () => TelephonyService): PhonePort & { available(): boolean } {
  return {
    available: () => service().available,
    plan: (ctx, brief) => service().plan(ctx.userId, brief, { botId: ctx.botId }),
    place: (ctx, plan, evidence) => service().place(ctx, plan, evidence),
  };
}
