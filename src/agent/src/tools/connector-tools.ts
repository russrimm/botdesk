import type { ConnectorToolSpec } from '../ports';
import { z } from 'zod';
import type { JsonObject } from '../model/types';
import type { ReviewCategory } from '../review/types';
import { oneLine, safeJson } from '../util/text';
import { deniedResult } from './helpers';
import type { Tool, ToolResult } from './types';
import { defineTool } from './types';

const MAX_NAME = 64;

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '') || 'x'
  );
}

function shortHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(0, 5);
}

/** `mcp__<connector>__<tool>`, at most 64 characters of `[a-z0-9_-]`, unique within `taken`. */
export function connectorToolName(
  connector: string,
  tool: string,
  taken: ReadonlySet<string>,
): string {
  const c = slug(connector);
  const t = slug(tool);
  let name = `mcp__${c}__${t}`;
  if (name.length > MAX_NAME) {
    const hash = shortHash(`${connector}/${tool}`);
    const room = MAX_NAME - 'mcp____'.length - hash.length - 1;
    const cPart = c.slice(0, Math.max(4, Math.floor(room / 3)));
    const tPart = t.slice(0, Math.max(4, room - cPart.length));
    name = `mcp__${cPart}__${tPart}_${hash}`;
  }
  let candidate = name;
  for (let i = 2; taken.has(candidate); i += 1) candidate = `${name.slice(0, MAX_NAME - 3)}_${i}`;
  return candidate;
}

export function normalizeInputSchema(schema: Record<string, unknown>): JsonObject {
  const copy: JsonObject = { ...schema };
  delete copy.$schema;
  if (copy.type !== 'object') return { type: 'object', properties: {} };
  if (!copy.properties || typeof copy.properties !== 'object') copy.properties = {};
  return copy;
}

const DELETE = /(?:delete|remove|destroy|drop|purge|revoke|cancel|terminate)/i;
const PAYMENT = /(?:pay|charge|purchase|transfer|refund|checkout|invoice)/i;
const SECURITY = /(?:permission|role|grant|token|secret|password|oauth|admin|invite|access)/i;
const PUBLISH = /(?:publish|deploy|merge|release|push)/i;
const SEND = /(?:send|post|reply|comment|message|notify|share|email|tweet|forward)/i;

/** Category of a connector tool: MCP annotations first, then the tool's name. Unknown write tools are reviewed. */
export function classifyConnectorTool(
  spec: Pick<ConnectorToolSpec, 'name' | 'readOnly' | 'destructive'>,
): ReviewCategory {
  if (spec.readOnly) return 'read';
  if (spec.destructive || DELETE.test(spec.name)) return 'delete';
  if (PAYMENT.test(spec.name)) return 'payment';
  if (SECURITY.test(spec.name)) return 'security_settings';
  if (PUBLISH.test(spec.name)) return 'publish';
  if (SEND.test(spec.name)) return 'send_message';
  return 'write';
}

function humanize(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim();
}

/** One function tool per connector tool. Results are outside content and always wrapped as untrusted. */
export function buildConnectorTools(specs: readonly ConnectorToolSpec[], max = 64): Tool[] {
  const taken = new Set<string>();
  const tools: Tool[] = [];
  for (const spec of specs.slice(0, max)) {
    const name = connectorToolName(spec.connectorName, spec.name, taken);
    taken.add(name);
    tools.push(
      defineTool({
        name,
        description: `[${spec.connectorName}] ${spec.description ? oneLine(spec.description, 400) : humanize(spec.name)}`,
        schema: z.record(z.string(), z.unknown()),
        parameters: normalizeInputSchema(spec.inputSchema),
        describe: () => `${spec.connectorName}: ${humanize(spec.name)}`,
        async run(args, rt): Promise<ToolResult> {
          const category = classifyConnectorTool(spec);
          const summary = `Use ${spec.connectorName} to ${humanize(spec.name)}`;
          const input = {
            tool: name,
            category,
            summary,
            args,
            text: safeJson(args),
            outgoing: true,
          };
          const outcome =
            category === 'read' ? await rt.gate.guard(input) : await rt.gate.check(input);
          if (!outcome.allowed) return deniedResult(outcome, summary);
          const result = await rt.ports.connectors!.call(rt.ctx, {
            connectorId: spec.connectorId,
            tool: spec.name,
            args,
            ...(spec.accountId ? { accountId: spec.accountId } : {}),
          });
          return {
            text: result.text || '(no output)',
            ok: !result.isError,
            untrusted: `connector:${spec.connectorName}/${spec.name}`,
            summary: `${spec.connectorName}: ${humanize(spec.name)}`,
          };
        },
      }),
    );
  }
  return tools;
}
