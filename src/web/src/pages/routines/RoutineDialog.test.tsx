// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LIMITS } from '@botdesk/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { ledger, routine, scout } from '../../../test/fixtures';
import { byId, renderApp, type FakeHandlers } from '../../../test/helpers';
import { RoutineDialog } from './RoutineDialog';

const CREATE = 'POST /api/routines' as const;
const PATCH = 'PATCH /api/routines/:routineId' as const;

function setup(extra: { routine?: ReturnType<typeof routine> | null; handlers?: FakeHandlers } = {}) {
  const onClose = vi.fn();
  const view = renderApp(<RoutineDialog routine={extra.routine ?? null} onClose={onClose} />, {
    state: { bots: byId([scout, ledger]) },
    handlers: { 'GET /api/skills': { skills: [] }, [CREATE]: { routine: routine() }, [PATCH]: { routine: routine() }, ...extra.handlers },
  });
  return { ...view, onClose, dialog: screen.getByRole('dialog') };
}

const addButtons = (dialog: HTMLElement): HTMLButtonElement[] => within(within(dialog).getByRole('group', { name: 'Add a trigger' })).getAllByRole('button') as HTMLButtonElement[];

describe('RoutineDialog', () => {
  it('starts with one schedule trigger and the first Bot selected', () => {
    const { dialog } = setup();
    expect(within(dialog).getByRole('heading', { name: /Triggers/ }).textContent).toContain('1 of 8');
    expect(within(dialog).getByRole('group', { name: 'Trigger 1: Schedule' })).toBeTruthy();
    expect((within(dialog).getByLabelText(/^Every \(minutes\)/) as HTMLInputElement).value).toBe('60');
    expect((within(dialog).getByLabelText(/^Bot/) as HTMLSelectElement).value).toBe(scout.id);
    expect(addButtons(dialog).map((b) => b.textContent)).toEqual(['Schedule', 'Webhook', 'Email', 'Watch', 'App event']);
  });

  it('holds back errors until the first save attempt, then enforces the 5-minute minimum', async () => {
    const user = userEvent.setup();
    const { dialog, callsTo, onClose } = setup();
    const every = within(dialog).getByLabelText(/^Every \(minutes\)/);
    await user.clear(every);
    await user.type(every, '3');
    expect(within(dialog).queryByText('At least every 5 minutes.', { selector: '.field__error' })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Create routine' }));
    const errors = within(dialog).getAllByRole('alert').map((a) => a.textContent);
    expect(errors).toEqual(['Give the routine a name.', 'Tell the Bot what to do on each run.', 'At least every 5 minutes.']);
    expect(callsTo(CREATE)).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(every.getAttribute('aria-invalid')).toBe('true');
  });

  it('creates a routine from a valid form and closes', async () => {
    const user = userEvent.setup();
    const { dialog, callsTo, onClose } = setup();
    await user.type(within(dialog).getByLabelText(/^Name/), 'Price watch');
    await user.type(within(dialog).getByLabelText(/^What should the Bot do/), 'Check the price');
    const every = within(dialog).getByLabelText(/^Every \(minutes\)/);
    await user.clear(every);
    await user.type(every, '5');
    await user.click(within(dialog).getByRole('button', { name: 'Create routine' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(callsTo(CREATE)[0]?.body).toEqual({
      botId: scout.id,
      name: 'Price watch',
      instruction: 'Check the price',
      skillIds: [],
      triggers: [{ type: 'schedule', everyMinutes: 5, timezone: 'America/Chicago' }],
    });
  });

  it(`stops adding triggers at ${LIMITS.routines.triggersPerRoutine} and says so`, async () => {
    const user = userEvent.setup();
    const { dialog } = setup();
    for (let i = 1; i < LIMITS.routines.triggersPerRoutine; i++) {
      await user.click(within(dialog).getByRole('button', { name: 'Webhook' }));
    }
    expect(within(dialog).getByRole('heading', { name: /Triggers/ }).textContent).toContain('8 of 8');
    expect(within(dialog).getAllByRole('group', { name: /^Trigger \d/ })).toHaveLength(8);
    expect(addButtons(dialog).every((b) => b.disabled)).toBe(true);
    expect(within(dialog).getByText('You’ve reached the limit of 8 triggers.')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Remove trigger 8' }));
    expect(addButtons(dialog).every((b) => !b.disabled)).toBe(true);
    expect(within(dialog).queryByText(/reached the limit/)).toBeNull();
  });

  it('shows trigger-specific fields and their own limits (web watch at 15 minutes)', async () => {
    const user = userEvent.setup();
    const { dialog } = setup();
    await user.click(within(dialog).getByRole('button', { name: 'Watch' }));
    expect((within(dialog).getByLabelText(/^Check every/) as HTMLInputElement).value).toBe('15');
    expect(within(dialog).getByText('At least every 15 minutes.')).toBeTruthy();
    await user.click(within(dialog).getByRole('radio', { name: 'Connected app' }));
    expect((within(dialog).getByLabelText(/^Check every/) as HTMLInputElement).value).toBe('10');
    await user.click(within(dialog).getByRole('radio', { name: 'Cron schedule' }));
    expect(within(dialog).getByLabelText(/^Cron expression/)).toBeTruthy();
  });

  it('edits an existing routine through PATCH', async () => {
    const user = userEvent.setup();
    const existing = routine({ name: 'Old name' });
    const { dialog, callsTo, onClose } = setup({ routine: existing });
    expect(within(dialog).getByRole('heading', { name: 'Edit routine' })).toBeTruthy();
    const name = within(dialog).getByLabelText(/^Name/);
    await user.clear(name);
    await user.type(name, 'New name');
    await user.click(within(dialog).getByRole('button', { name: 'Save routine' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(callsTo(PATCH)[0]?.params).toEqual({ routineId: 'rt_1' });
    expect(callsTo(PATCH)[0]?.body).toMatchObject({ name: 'New name', instruction: 'Check the price' });
  });

  it('keeps the dialog open and shows the hub’s message when saving fails', async () => {
    const user = userEvent.setup();
    const { dialog, onClose } = setup({
      routine: routine(),
      handlers: { [PATCH]: () => Promise.reject(new ApiError(400, 'bad_request', 'Too many routines run each hour.')) },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Save routine' }));
    expect(await within(dialog).findByText('Too many routines run each hour.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
