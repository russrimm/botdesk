import type { ComputerAction, MouseButton } from '@botdesk/shared';
import type { ComputerCallItem } from '../model/types';
import { oneLine } from '../util/text';

const BUTTONS: Record<string, MouseButton> = {
  left: 'left',
  right: 'right',
  middle: 'middle',
  wheel: 'middle',
  back: 'back',
  forward: 'forward',
};

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? (value as string[])
    : undefined;
}

export type ParsedAction = { action: ComputerAction } | { error: string };

/** Map one wire action (GA `computer_call.actions[]` item) to the shared `ComputerAction`. */
export function parseWireAction(raw: unknown): ParsedAction {
  if (!raw || typeof raw !== 'object') return { error: 'The action is not an object.' };
  const a = raw as Record<string, unknown>;
  const keys = strings(a.keys);
  const modifiers = keys && keys.length > 0 ? { keys } : {};
  switch (a.type) {
    case 'screenshot':
      return { action: { type: 'screenshot' } };
    case 'click':
    case 'double_click': {
      const x = num(a.x);
      const y = num(a.y);
      if (x === undefined || y === undefined)
        return { error: `${String(a.type)} needs numeric x and y.` };
      if (a.type === 'double_click')
        return { action: { type: 'double_click', x, y, ...modifiers } };
      const button = typeof a.button === 'string' ? BUTTONS[a.button] : 'left';
      if (!button) return { error: `Unknown mouse button "${String(a.button)}".` };
      return { action: { type: 'click', x, y, button, ...modifiers } };
    }
    case 'move': {
      const x = num(a.x);
      const y = num(a.y);
      if (x === undefined || y === undefined) return { error: 'move needs numeric x and y.' };
      return { action: { type: 'move', x, y } };
    }
    case 'drag': {
      const path = Array.isArray(a.path) ? a.path : [];
      const points = path.flatMap((p) => {
        const pt = p as { x?: unknown; y?: unknown } | null;
        const x = num(pt?.x);
        const y = num(pt?.y);
        return x !== undefined && y !== undefined ? [{ x, y }] : [];
      });
      if (points.length < 2) return { error: 'drag needs a path of at least two points.' };
      return { action: { type: 'drag', path: points } };
    }
    case 'scroll': {
      const x = num(a.x);
      const y = num(a.y);
      if (x === undefined || y === undefined) return { error: 'scroll needs numeric x and y.' };
      return {
        action: {
          type: 'scroll',
          x,
          y,
          scrollX: num(a.scroll_x) ?? num(a.scrollX) ?? 0,
          scrollY: num(a.scroll_y) ?? num(a.scrollY) ?? 0,
        },
      };
    }
    case 'type':
      return typeof a.text === 'string'
        ? { action: { type: 'type', text: a.text } }
        : { error: 'type needs a text string.' };
    case 'keypress': {
      const k = strings(a.keys);
      return k && k.length > 0
        ? { action: { type: 'keypress', keys: k } }
        : { error: 'keypress needs a non-empty keys array.' };
    }
    case 'wait': {
      const ms = num(a.ms);
      return { action: { type: 'wait', ...(ms !== undefined ? { ms } : {}) } };
    }
    default:
      return { error: `Unsupported action type "${String(a.type)}".` };
  }
}

export interface ParsedBatch {
  actions: ComputerAction[];
  errors: string[];
}

/** All actions of a `computer_call` in order (GA `actions[]`, falling back to the preview single `action`). */
export function parseBatch(call: ComputerCallItem): ParsedBatch {
  const wire: unknown[] =
    call.actions && call.actions.length > 0
      ? call.actions
      : call.action
        ? [call.action]
        : [{ type: 'screenshot' }];
  const actions: ComputerAction[] = [];
  const errors: string[] = [];
  wire.forEach((raw, i) => {
    const parsed = parseWireAction(raw);
    if ('action' in parsed) actions.push(parsed.action);
    else errors.push(`Action ${i + 1}: ${parsed.error}`);
  });
  return { actions, errors };
}

/** Short description that never includes typed text (it may be personal data). */
export function describeAction(a: ComputerAction): string {
  switch (a.type) {
    case 'screenshot':
      return 'looked at the screen';
    case 'click':
      return `${a.button && a.button !== 'left' ? `${a.button}-` : ''}clicked (${Math.round(a.x)}, ${Math.round(a.y)})`;
    case 'double_click':
      return `double-clicked (${Math.round(a.x)}, ${Math.round(a.y)})`;
    case 'move':
      return `moved the pointer to (${Math.round(a.x)}, ${Math.round(a.y)})`;
    case 'drag':
      return `dragged across ${a.path.length} points`;
    case 'scroll':
      return `scrolled ${a.scrollY < 0 ? 'up' : a.scrollY > 0 ? 'down' : a.scrollX < 0 ? 'left' : 'right'}`;
    case 'type':
      return `typed ${a.text.length} character${a.text.length === 1 ? '' : 's'}`;
    case 'keypress':
      return `pressed ${a.keys.join('+')}`;
    case 'wait':
      return 'waited';
  }
}

export function describeBatch(actions: readonly ComputerAction[]): string {
  const meaningful = actions.filter((a) => a.type !== 'screenshot');
  if (meaningful.length === 0) return 'looked at the screen';
  const shown = meaningful.slice(0, 4).map(describeAction).join(', ');
  const more = meaningful.length > 4 ? ` (+${meaningful.length - 4} more)` : '';
  return oneLine(`${shown}${more}`, 160);
}

export function batchSignature(actions: readonly ComputerAction[]): string {
  return JSON.stringify(actions);
}

/** Actions that cannot change page state (no flush needed before looking at what is under the pointer). */
export function isPassiveAction(a: ComputerAction): boolean {
  return a.type === 'screenshot' || a.type === 'move' || a.type === 'wait';
}
