import { expect, type APIRequestContext, type Page } from '@playwright/test';

export type ScriptStep = Record<string, unknown>;

/**
 * Loads the scripted model (dev hub only). Each queue is consumed one step per model call; `reset` drops anything left
 * from an earlier test. Queues: `planner` (the bot), `review` (Auto Review), `cua` (the computer-use model).
 */
export async function script(request: APIRequestContext, queues: Record<string, ScriptStep[]>): Promise<void> {
  const response = await request.post('/api/dev/model-script', { data: { reset: true, queues } });
  expect(response.ok(), await response.text()).toBe(true);
}

/** A review verdict that asks the user, for the actions that always need a person. */
export const ASK: ScriptStep = {
  json: { decision: 'ask', warnings: [], matchedRuleIds: [], reason: 'This needs the user to confirm.' },
};

export interface TestBot {
  id: string;
  name: string;
}

export async function createBot(
  request: APIRequestContext,
  name: string,
  patch: Record<string, unknown> = {},
): Promise<TestBot> {
  const created = await request.post('/api/bots', { data: { name, job: `${name} does the work` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { bot } = (await created.json()) as { bot: TestBot };
  if (Object.keys(patch).length > 0) {
    const patched = await request.patch(`/api/bots/${bot.id}`, { data: patch });
    expect(patched.ok(), await patched.text()).toBe(true);
  }
  return bot;
}

/** Opens the app and the bot's conversation from the rail. */
export async function openBot(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: new RegExp(`^${name}, `) }).click();
  await expect(page.getByRole('log', { name: `Conversation with ${name}` })).toBeVisible();
}

export async function say(page: Page, name: string, text: string): Promise<void> {
  await page.getByRole('textbox', { name: `Message ${name}` }).fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}

export const conversation = (page: Page, name: string) => page.getByRole('log', { name: `Conversation with ${name}` });

/** Sending mail needs the user's bot address (one per user). Claims it when there is none yet. */
export async function claimMailAddress(request: APIRequestContext, name = 'e2e'): Promise<void> {
  const current = (await (await request.get('/api/mail/address')).json()) as { address: unknown };
  if (current.address) return;
  const claimed = await request.post('/api/mail/address', { data: { name } });
  expect(claimed.ok(), await claimed.text()).toBe(true);
}
