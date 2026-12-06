import { ScriptedModel, reply } from '../src/index';
import type { InputItem, ModelRequest, ScriptStep, WireComputerAction } from '../src/index';
import type { Harness, HarnessOptions } from './harness';
import { createHarness } from './harness';

/** Planner script: delegate to the computer, then report. */
export const delegate = (task = 'Do the thing on the website.'): ScriptStep[] => [
  reply.call('use_computer', { task }, 'plan1'),
  reply.text('All done.'),
];

export function cuaHarness(options: HarnessOptions = {}, task?: string): Harness {
  const model = options.model ?? new ScriptedModel({ queues: { planner: delegate(task) } });
  return createHarness({ ...options, model });
}

export const center = (h: Harness, id: string) => h.world.computer.center(id);

export const click = (h: Harness, id: string): WireComputerAction => ({
  type: 'click',
  ...center(h, id),
  button: 'left',
});

/** A computer_call whose actions are built when the model is asked (so coordinates reflect the current page). */
export const lazy =
  (
    h: Harness,
    make: () => WireComputerAction[],
    options?: Parameters<typeof reply.computer>[1],
  ): ScriptStep =>
  () =>
    reply.computer(make(), options);

/** All image URLs (data: URLs) a request carries. */
export const imageUrls = (request: ModelRequest): string[] => {
  if (typeof request.input === 'string') return [];
  const urls: string[] = [];
  for (const item of request.input as InputItem[]) {
    if ('output' in item && item.type === 'computer_call_output') urls.push(item.output.image_url);
    else if ('content' in item && Array.isArray(item.content))
      for (const p of item.content) if (p.type === 'input_image') urls.push(p.image_url);
  }
  return urls;
};

/** `function_call_output` texts of a request, in order. */
export const functionOutputs = (request: ModelRequest | undefined): string[] =>
  request && typeof request.input !== 'string'
    ? (request.input as InputItem[]).flatMap((i) =>
        i.type === 'function_call_output' ? [i.output] : [],
      )
    : [];
