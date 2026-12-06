/**
 * Endpoint of a Playwright Workspaces remote MCP server (verified):
 * https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp#build-the-remote-mcp-endpoint
 *
 *   https://<region>.mcp.playwright.microsoft.com/playwrightworkspaces/<workspace-id>/mcp
 *
 * `<region>` must be the WORKSPACE's region, not the one nearest to the caller.
 */
import { BotdeskError } from '@botdesk/shared';

export const MCP_RESOURCE = 'https://mcp.playwright.microsoft.com';
/** Delegated scope named in the docs. Interactive credentials can request it. */
export const MCP_DELEGATED_SCOPE = 'https://mcp.playwright.microsoft.com/Playwright.Mcp.Tools';
/** Default scope: works with managed identities, service principals and the Azure CLI. */
export const MCP_DEFAULT_SCOPE = `${MCP_RESOURCE}/.default`;

const REGION = /^[a-z0-9]{2,40}$/;
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export function buildEndpoint(options: { workspaceId: string; region: string; endpoint?: string }): URL {
  if (options.endpoint) {
    let url: URL;
    try {
      url = new URL(options.endpoint);
    } catch {
      throw new BotdeskError('bad_request', 'The Playwright Workspaces endpoint is not a valid URL.', 400);
    }
    // Credentials travel in headers, so plain http is accepted only for loopback test servers.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
      throw new BotdeskError('bad_request', 'The Playwright Workspaces endpoint must use https.', 400);
    }
    return url;
  }
  if (!REGION.test(options.region)) {
    throw new BotdeskError('bad_request', 'The Playwright workspace region must be an Azure region name such as "eastus".', 400);
  }
  if (!WORKSPACE_ID.test(options.workspaceId)) {
    throw new BotdeskError('bad_request', 'The Playwright workspace id is not valid.', 400);
  }
  return new URL(`https://${options.region}.mcp.playwright.microsoft.com/playwrightworkspaces/${encodeURIComponent(options.workspaceId)}/mcp`);
}
