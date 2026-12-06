/**
 * Windows 365 for Agents back-end (`w365-agents`): a Cloud PC checked out of an agent pool, driven with the Computer-Use
 * MCP tools over plain HTTP POST. See `docs/BACKENDS-MICROSOFT.md`.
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
  W365Options,
  W365SessionApi,
  W365SessionKind,
} from './types';
export { HttpSessionApi } from './session-api';
export { HttpMcpPostClient } from './mcp-post';
export { W365Error } from './errors';
export type { W365ErrorDetail, W365FailureKind } from './errors';
export { DEFAULT_TOOL_NAMES } from './tool-catalog';
