import { expect, test } from '@playwright/test';
import { conversation, createBot, openBot, say, script } from '../support';

test('hands the screen to the user for a step the bot cannot do, then carries on', async ({ page, request }) => {
  const bot = await createBot(request, 'Atlas');
  await script(request, {
    planner: [
      { call: { name: 'request_takeover', args: { reason: 'Please finish the device check, then press I’m done.', kind: 'verification' } } },
      { text: 'Thanks, the device check is complete.' },
    ],
  });
  await openBot(page, bot.name);
  await say(page, bot.name, 'Go through the device check.');

  const card = page.getByRole('group', { name: /^Take-over request: Please finish the device check/ });
  await expect(card.getByText('Atlas needs you to take over')).toBeVisible();
  await expect(card.getByText('Needs you', { exact: true })).toBeVisible();

  // The computer panel shows the bot's screen live while the agent holds it.
  const panel = page.getByRole('complementary', { name: 'Computer and inbox' });
  await expect(panel.getByRole('img', { name: /^Live view of Atlas/ })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Take control' })).toBeVisible();

  await card.getByRole('button', { name: 'Take over' }).click();
  await expect(card.getByText('You have control')).toBeVisible();
  await expect(panel.getByRole('group', { name: 'You are controlling this screen' })).toBeVisible();

  await panel.getByRole('textbox', { name: 'Note for your Bot' }).fill('Device check passed.');
  await panel.getByRole('button', { name: 'I’m done' }).click();
  await expect(card.getByText('Handed back')).toBeVisible();
  await expect(conversation(page, bot.name).getByText('Thanks, the device check is complete.')).toBeVisible();
});

test('lets the user decline a take-over, and the bot is told it did not happen', async ({ page, request }) => {
  const bot = await createBot(request, 'Orbit');
  await script(request, {
    planner: [
      { call: { name: 'request_takeover', args: { reason: 'Please solve the CAPTCHA.', kind: 'captcha' } } },
      { text: 'No problem, I will stop here.' },
    ],
  });
  await openBot(page, bot.name);
  await say(page, bot.name, 'Sign in to the portal.');

  const card = page.getByRole('group', { name: /^Take-over request: Please solve the CAPTCHA/ });
  await card.getByRole('button', { name: 'Not now' }).click();
  await expect(card.getByText('Cancelled')).toBeVisible();
  await expect(conversation(page, bot.name).getByText('No problem, I will stop here.')).toBeVisible();
});
