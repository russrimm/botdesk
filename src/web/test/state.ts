import type { Id } from '@botdesk/shared';
import { createInitialState, type AppState } from '../src/store/state';
import { settings, user } from './fixtures';

export const byId = <T extends { id: Id }>(list: readonly T[]): Record<Id, T> => Object.fromEntries(list.map((item) => [item.id, item]));

/** A ready, signed-in state; override any slice. */
export function stateWith(overrides: Partial<AppState> = {}): AppState {
  return { ...createInitialState(), session: 'ready', me: { user, settings, mail: null }, ...overrides };
}
