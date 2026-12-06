// Dev-only stdio MCP server used by the connector tests (an `mcp-command` connector spawns this file).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = new McpServer({ name: 'stdio-fixture', version: '1.0.0' });
server.registerTool(
  'ping',
  { description: 'Reply with pong', inputSchema: {}, annotations: { readOnlyHint: true } },
  async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }),
);
await server.connect(new StdioServerTransport());
