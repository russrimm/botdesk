/**
 * Windows 365 for Agents back-end (`w365-agents`): a Cloud PC driven with the Computer-Use MCP tools, either checked out of an
 * agent pool through the session API (plain HTTP POST) or started through the Computer-Use MCP server on the Agent 365 Tooling
 * Gateway (`gateway`, with `agentUserTokens` for the token). See `docs/BACKENDS-MICROSOFT.md`.
 *
 * The in-process fake service used by the tests is in `./testing` (not exported from here on purpose).
 */
export { W365Computer } from './w365-computer';
export type {
  BackendLogLevel,
  BackendLogger,
  CheckoutResult,
  McpPostClient,
  McpPostConfig,
  McpToolInfo,
  SessionApiConfig,
  ToolContent,
  ToolResult,
  W365GatewayOptions,
  W365Options,
  W365SessionApi,
  W365SessionKind,
} from './types';
export { HttpSessionApi } from './session-api';
export { HttpMcpPostClient } from './mcp-post';
export { GATEWAY_ORIGIN, GATEWAY_SERVER_ID, GATEWAY_TOKEN_SCOPE, GatewayMcpClient, bindGatewaySession, gatewayUrlFor } from './gateway';
export type { GatewayMcpConfig } from './gateway';
export { TOKEN_EXCHANGE_SCOPE, agentUserTokens } from './agent-auth';
export type { AgentUserTokenConfig, AgentUserTokenProvider } from './agent-auth';
export { W365Error } from './errors';
export type { W365ErrorDetail, W365FailureKind } from './errors';
export { DEFAULT_TOOL_NAMES } from './tool-catalog';
