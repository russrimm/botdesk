import { expect, test } from '@playwright/test';
import { conversation, say, script } from '../support';

test('creates a Bot from the New Bot dialog and chats with it', async ({ page, request }) => {
  await script(request, { planner: [{ text: 'Hello! I can browse, fill in forms and research for you.' }] });
  await page.goto('/');

  await page.getByRole('button', { name: 'New Bot' }).click();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Scout');
  await page.getByRole('button', { name: 'Create Bot' }).click();
  await expect(page.getByRole('heading', { name: 'Scout', level: 1 })).toBeVisible();

  await say(page, 'Scout', 'Hi there');
  const log = conversation(page, 'Scout');
  await expect(log.getByText('Hi there')).toBeVisible();
  await expect(log.getByText('Hello! I can browse, fill in forms and research for you.')).toBeVisible();
});
