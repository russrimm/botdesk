/**
 * Azure Playwright Workspaces back-end (`foundry-browser`): a managed, isolated hosted browser reached through the
 * workspace's remote MCP server. See `docs/BACKENDS-MICROSOFT.md`.
 *
 * The in-process fake server used by the tests is in `./testing` (not exported from here on purpose).
 */
export { FoundryBrowserComputer } from './foundry-browser-computer';
export type {
  BackendLogLevel,
  BackendLogger,
  FoundryBrowserAuth,
  FoundryBrowserOptions,
  PlaywrightMcpClient,
  PlaywrightMcpClientConfig,
  PlaywrightMcpClientFactory,
  ToolCallOptions,
  ToolContent,
  ToolResult,
} from './types';
export { MCP_DEFAULT_SCOPE, MCP_DELEGATED_SCOPE, MCP_RESOURCE, buildEndpoint } from './endpoint';
export { McpCallError, SERVICE_ERROR_CODES } from './errors';
export type { McpCallErrorDetail, McpFailureKind, ServiceErrorCode } from './errors';
export { createSdkClient } from './mcp-client';
