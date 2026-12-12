import type { AgentPorts, ComputerDescriptor, RunContext } from '../ports';
import type { UserSettings } from '@botdesk/shared';
import { errorMessage, isAbortError } from '../util/async';
import { browserTools } from './browser-tools';
import { createUseComputerTool, getPageText } from './computer-tools';
import { buildConnectorTools } from './connector-tools';
import { credentialTools } from './credential-tools';
import { fileTools, shellTool } from './file-tools';
import { mailTools } from './mail-tools';
import { memoryTools, skillTools } from './memory-tools';
import { messagingTools } from './message-tools';
import { phoneTools } from './phone-tools';
import { routineTools } from './routine-tools';
import type { Tool } from './types';
import { webFetch, webSearch } from './web-tools';

export interface ToolSet {
  /** Function tools of the planner. */
  planner: Tool[];
  /** Function tools of the computer-use model (next to the `computer` tool). */
  cua: Tool[];
}

const MAX_TOOLS = 120;

export interface ToolSetOptions {
  ctx: RunContext;
  ports: AgentPorts;
  /** From `ComputerPort.describe`; null when the user has no usable computer. */
  descriptor: ComputerDescriptor | null;
  /** Undefined when the settings could not be read (safe defaults apply). */
  settings: UserSettings | undefined;
}

/** The tools this run offers, filtered by what the computer can do, the user's settings and the ports the hub provides. */
export async function buildToolSet(options: ToolSetOptions): Promise<ToolSet> {
  const { ctx, ports, descriptor, settings } = options;
  const caps = descriptor?.capabilities;
  const planner: Tool[] = [];

  // Tools that need a screen.
  const screenTools = new Set([
    'vault_fill',
    'vault_fill_contact',
    'secure_form',
    'secure_fill',
    'request_takeover',
  ]);
  const cua: Tool[] =
    descriptor && caps?.pixel
      ? [...credentialTools.filter((t) => t.scope !== 'planner'), getPageText]
      : [];
  if (descriptor && caps?.pixel) {
    planner.push(createUseComputerTool(() => cua, { desktop: caps.desktopApps }));
  }
  if (descriptor && caps?.semantic) planner.push(...browserTools);
  if (descriptor && caps?.files)
    planner.push(fileTools.readFile, fileTools.writeFile, fileTools.listFiles);
  if (descriptor && caps?.shell) {
    const blocked = descriptor.executesLocally && settings?.localExecution === 'never';
    if (!blocked) planner.push(shellTool);
  }
  planner.push(...credentialTools.filter((t) => !screenTools.has(t.name) || descriptor !== null));

  if (ports.web) {
    planner.push(webFetch);
    if (ports.web.search) planner.push(webSearch);
  }
  if (ports.mail) planner.push(...mailTools);
  // Phone calls need the hub to be able to place them AND the user to have turned them on.
  if (ports.phone && settings?.phone?.enabled) planner.push(...phoneTools);
  if (ports.connectors) {
    try {
      const specs = await ports.connectors.listTools(ctx);
      planner.push(...buildConnectorTools(specs, 48));
    } catch (err) {
      if (isAbortError(err)) throw err;
      ctx.logger.warn('listing connector tools failed', { error: errorMessage(err) });
    }
  }
  planner.push(...memoryTools, ...skillTools);
  if (ports.routines) planner.push(...routineTools);
  planner.push(...messagingTools);

  const seen = new Set<string>();
  const unique = planner
    .filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)))
    .slice(0, MAX_TOOLS);
  return { planner: unique, cua };
}
