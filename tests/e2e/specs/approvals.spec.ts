import { expect, test } from '@playwright/test';
import { ASK, claimMailAddress, conversation, createBot, openBot, say, script } from '../support';

const EMAIL = { to: ['finance@example.com'], subject: 'Weekly report', body: 'The numbers are attached.' };
const CARD = /^Approval request: Send an email to finance@example\.com/;

test.describe('approvals', () => {
  test.beforeEach(async ({ request }) => {
    await claimMailAddress(request);
  });

  test('asks before sending an email and sends it once the user allows it', async ({ page, request }) => {
    const bot = await createBot(request, 'Ledger', { draftsFirst: false });
    await script(request, {
      planner: [{ call: { name: 'email_send', args: EMAIL } }, { text: 'The weekly report went to finance.' }],
      review: [ASK],
    });
    await openBot(page, bot.name);
    await say(page, bot.name, 'Send the weekly report to finance.');

    const card = page.getByRole('group', { name: CARD });
    await expect(card).toBeVisible();
    await expect(card.getByText('Needs your OK')).toBeVisible();
    await expect(card.getByText('Sends a message')).toBeVisible();
    // Nothing has been sent while the card waits.
    await expect(page.getByRole('button', { name: /^Emailed finance@example\.com/ })).toHaveCount(0);

    await card.getByRole('button', { name: 'Allow once' }).click();
    await expect(card.getByText('Allowed', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Emailed finance@example\.com/ })).toBeVisible();
    await expect(conversation(page, bot.name).getByText('The weekly report went to finance.')).toBeVisible();
  });

  test('does not send when the user denies, and the bot carries on', async ({ page, request }) => {
    const bot = await createBot(request, 'Vera', { draftsFirst: false });
    await script(request, {
      planner: [{ call: { name: 'email_send', args: EMAIL } }, { text: 'Understood, I did not send it.' }],
      review: [ASK],
    });
    await openBot(page, bot.name);
    await say(page, bot.name, 'Send the weekly report to finance.');

    const card = page.getByRole('group', { name: CARD });
    await card.getByRole('button', { name: 'Deny' }).click();
    await expect(card.getByText('Denied', { exact: true })).toBeVisible();
    await expect(conversation(page, bot.name).getByText('Understood, I did not send it.')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Emailed finance@example\.com/ })).toHaveCount(0);
  });

  test('saves a draft for review instead when the bot is set to drafts first', async ({ page, request }) => {
    const bot = await createBot(request, 'Drafty');
    await script(request, {
      planner: [{ call: { name: 'email_send', args: EMAIL } }, { text: 'I saved a draft for you.' }],
    });
    await openBot(page, bot.name);
    await say(page, bot.name, 'Send the weekly report to finance.');

    const draft = page.getByRole('group', { name: 'Draft to review: Weekly report' });
    await expect(draft).toBeVisible();
    await expect(draft.getByText('Nothing is sent until you press Send.')).toBeVisible();
    await expect(draft.getByRole('button', { name: 'Send' })).toBeVisible();
    await expect(draft.getByRole('button', { name: 'Discard' })).toBeVisible();
  });
});
