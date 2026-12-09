/**
 * Microsoft-hosted computer back-ends. See `docs/BACKENDS-MICROSOFT.md`.
 *
 *  - `FoundryBrowserComputer` (`backend: 'foundry-browser'`): a managed, isolated browser from Azure Playwright Workspaces,
 *    reached through the workspace's remote MCP server. Semantic mode only.
 *  - `W365Computer` (`backend: 'w365-agents'`): a Cloud PC checked out of a Windows 365 for Agents pool. Pixel mode, semantic
 *    mode through Edge, allow-listed shell and files.
 *
 * Their in-process fake services (used by the tests) are in `./foundry-browser/testing` and `./w365/testing` and are not
 * exported here on purpose.
 */
export { FoundryBrowserComputer, MCP_DEFAULT_SCOPE, MCP_DELEGATED_SCOPE, MCP_RESOURCE, McpCallError, SERVICE_ERROR_CODES, buildEndpoint, createSdkClient } from './foundry-browser';
export type {
  BackendLogLevel,
  BackendLogger,
  FoundryBrowserAuth,
  FoundryBrowserOptions,
  McpCallErrorDetail,
  McpFailureKind,
  PlaywrightMcpClient,
  PlaywrightMcpClientConfig,
  PlaywrightMcpClientFactory,
  ServiceErrorCode,
} from './foundry-browser';

export {
  DEFAULT_TOOL_NAMES,
  GATEWAY_ORIGIN,
  GATEWAY_SERVER_ID,
  GATEWAY_TOKEN_SCOPE,
  GatewayMcpClient,
  HttpMcpPostClient,
  HttpSessionApi,
  TOKEN_EXCHANGE_SCOPE,
  W365Computer,
  W365Error,
  agentUserTokens,
  bindGatewaySession,
  gatewayUrlFor,
} from './w365';
export type {
  AgentUserTokenConfig,
  AgentUserTokenProvider,
  CheckoutResult,
  GatewayMcpConfig,
  McpPostClient,
  McpPostConfig,
  McpToolInfo,
  SessionApiConfig,
  W365ErrorDetail,
  W365FailureKind,
  W365GatewayOptions,
  W365Options,
  W365SessionApi,
  W365SessionKind,
} from './w365';
