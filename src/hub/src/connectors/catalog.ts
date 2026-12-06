/**
 * Static catalog of public remote MCP servers.
 *
 * Every entry was VERIFIED on 2026-12-05 by sending an unauthenticated MCP `initialize` request (Streamable HTTP) to the URL
 * and, for OAuth entries, by following the RFC 9728 `resource_metadata` pointer of the `401` challenge to the authorization
 * server and checking that it advertises dynamic client registration (RFC 7591) and PKCE `S256`, which is what this hub's
 * OAuth flow needs:
 *
 *  - none:  the server answered `200` with an MCP `initialize` result and no credentials.
 *  - oauth: `401` + `WWW-Authenticate: Bearer resource_metadata=...`; authorization server metadata with
 *           `registration_endpoint` and `code_challenge_methods_supported: ["S256"]`.
 *
 * Deliberately NOT listed (add them with "Custom connector"):
 *  - GitHub (`https://api.githubcopilot.com/mcp/`): verified, but it authenticates with `Authorization: Bearer <personal
 *    access token>` (github/github-mcp-server README) because its authorization server has no dynamic client registration.
 *    A catalog install cannot ask for a token, so it would be a dead end here.
 *  - Atlassian (no protected-resource metadata at the expected path), Azure DevOps and Microsoft Foundry MCP (Entra-protected
 *    previews that need tenant registration), Stripe, PayPal, Zapier, Asana (need pre-registered credentials).
 */
import type { CatalogEntry } from '@botdesk/shared';

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'microsoft-learn',
    name: 'Microsoft Learn',
    description: 'Search and read official Microsoft and Azure documentation and code samples.',
    kind: 'mcp-remote',
    url: 'https://learn.microsoft.com/api/mcp',
    authType: 'none',
    category: 'Documentation',
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki',
    description: 'Ask questions about public GitHub repositories and read their generated wikis.',
    kind: 'mcp-remote',
    url: 'https://mcp.deepwiki.com/mcp',
    authType: 'none',
    category: 'Documentation',
  },
  {
    id: 'context7',
    name: 'Context7',
    description: 'Up-to-date documentation and code examples for popular libraries.',
    kind: 'mcp-remote',
    url: 'https://mcp.context7.com/mcp',
    authType: 'none',
    category: 'Documentation',
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    description: 'Search the Cloudflare developer documentation.',
    kind: 'mcp-remote',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    authType: 'none',
    category: 'Documentation',
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Read and update Linear issues, projects and cycles.',
    kind: 'mcp-remote',
    url: 'https://mcp.linear.app/mcp',
    authType: 'oauth',
    category: 'Productivity',
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search and edit Notion pages and databases.',
    kind: 'mcp-remote',
    url: 'https://mcp.notion.com/mcp',
    authType: 'oauth',
    category: 'Productivity',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Look up errors, issues and releases in Sentry.',
    kind: 'mcp-remote',
    url: 'https://mcp.sentry.dev/mcp',
    authType: 'oauth',
    category: 'Monitoring',
  },
  {
    id: 'vercel',
    name: 'Vercel',
    description: 'Projects, deployments and logs on Vercel.',
    kind: 'mcp-remote',
    url: 'https://mcp.vercel.com',
    authType: 'oauth',
    category: 'Developer',
  },
];

export const findCatalogEntry = (id: string): CatalogEntry | undefined =>
  CATALOG.find((entry) => entry.id === id);
