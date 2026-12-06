import type { ConnectorsPort, RunContext } from '@botdesk/agent';
import type { ConnectorServiceImpl } from '../../connectors/service';

/** The agent's `ConnectorsPort` over `ConnectorServiceImpl`. Credentials never leave the hub: specs carry tools only. */
export function createConnectorsPort(connectors: () => ConnectorServiceImpl): ConnectorsPort {
  return {
    listTools: (ctx: RunContext) => connectors().listToolSpecs(ctx.userId),
    call: (ctx, request) => connectors().callTool(ctx.userId, request, ctx.signal),
  };
}
