import { expect, test } from '@playwright/test';

const PASSWORD = 'Tr0ub4dor&3-never-shown';
const TOTP = 'JBSWY3DPEHPK3PXP';

test('the vault is write-only: a saved password or code is never shown or returned again', async ({ page, request }) => {
  await page.goto('/#/vault');
  await page.getByRole('button', { name: 'Add item' }).first().click();

  const dialog = page.getByRole('dialog', { name: 'Add to vault' });
  await dialog.getByRole('textbox', { name: /^Site/ }).fill('portal.example.com');
  await dialog.getByRole('textbox', { name: /^Username or email/ }).fill('ada@example.com');
  await dialog.getByLabel(/^Password/).fill(PASSWORD);
  await dialog.getByLabel(/^Authenticator secret/).fill(TOTP);
  await dialog.getByRole('textbox', { name: /^Nickname/ }).fill('Example portal');
  await dialog.getByRole('button', { name: 'Save' }).click();

  await expect(page.getByText('Saved. The value is stored securely and can’t be shown again.')).toBeVisible();
  const items = page.getByRole('list', { name: 'Vault items' });
  await expect(items.getByText('Example portal')).toBeVisible();

  const html = await page.content();
  expect(html).not.toContain(PASSWORD);
  expect(html).not.toContain(TOTP);

  const listed = await request.get('/api/vault');
  expect(listed.ok()).toBe(true);
  const body = await listed.text();
  expect(body).toContain('portal.example.com');
  expect(body).not.toContain(PASSWORD);
  expect(body).not.toContain(TOTP);
});
