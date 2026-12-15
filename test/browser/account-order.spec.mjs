import { test, expect } from '@playwright/test';
import { fixture, PASSWORD } from '../gateway-fixture.mjs';

async function login(page, f) {
  await page.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
  await page.goto(f.base + '/admin/#accounts');
  await page.locator('#admin-password').fill(PASSWORD);
  await page.locator('#login-submit').click();
  await page.locator('#order-toggle').click();
  await expect(page.locator('#order-strict_order')).toBeVisible();
}
const names = page => page.locator('[data-order-row] .order-copy strong');
const live = async f => (await f.admin('account-order')).json();

test('Round robin → drag three named accounts → save, reload, return to round robin', async ({ page }) => {
  const f = await fixture({ accountCount: 3 });
  const patches = [];
  try {
    page.on('request', req => {
      if (req.url().endsWith('/admin/api/account-order') && req.method() === 'PATCH') patches.push(req.postDataJSON());
    });
    await login(page, f);
    await expect(page.locator('#order-live-mode')).toHaveText('Round robin');
    await page.locator('#order-strict_order').click();
    await expect(names(page)).toHaveText(['Fixture 0', 'Fixture 1', 'Fixture 2']);
    await names(page).nth(2).dragTo(names(page).nth(0));
    const expected = ['Fixture 2', 'Fixture 0', 'Fixture 1'];
    await expect(names(page)).toHaveText(expected);
    const quota = page.waitForResponse(r => r.url().endsWith('/admin/api/accounts/quota-refresh') && r.request().method() === 'POST');
    await page.locator('#refresh-all').click();
    await quota;
    await expect(page.locator('#refresh-all')).toBeEnabled();
    await expect(names(page)).toHaveText(expected);
    await page.locator('#account-search').fill('Fixture 2');
    await expect(page.locator('[data-account-card]')).toHaveCount(1);
    await expect(names(page)).toHaveText(expected);
    expect(patches).toEqual([]);
    await page.locator('#order-save').click();
    await expect(page.locator('#order-feedback')).toHaveText('Saved and in effect');
    expect(patches).toEqual([{ mode: 'strict_order', accountIds: ['acc-2', 'acc-0', 'acc-1'] }]);
    expect((await live(f)).accountIds).toEqual(patches[0].accountIds);
    await expect(page.locator('[data-account-card="acc-2"] [data-order-priority]')).toHaveText('Priority #1');
    await page.reload();
    await expect(page.locator('#order-live-mode')).toHaveText('Strict order');
    await page.locator('#order-toggle').click();
    await expect(names(page)).toHaveText(expected);
    await page.locator('#order-round_robin').click();
    await page.locator('#order-save').click();
    await expect(page.locator('#order-live-mode')).toHaveText('Round robin');
    expect(patches[1]).toEqual({ mode: 'round_robin', accountIds: [] });
    expect((await live(f)).mode).toBe('round_robin');
    expect(f.seen).toHaveLength(0);
  } finally { await f.close(); }
});

test('phone, keyboard, language changes and allowlist exclusions preserve the draft after a failed save', async ({ page }) => {
  const f = await fixture({ accountCount: 4, routingAccountIds: ['acc-0', 'acc-1', 'acc-2'] });
  try {
    f.store.data.accounts[2].enabled = false;
    f.store.data.accounts[0].label = 'long-account-name-that-would-wrap@example.invalid';
    await page.setViewportSize({ width: 360, height: 800 });
    await login(page, f);
    await page.locator('#order-strict_order').click();
    await expect(names(page)).toHaveCount(2);
    const denied = page.locator('[data-order-outside="acc-3"]');
    await expect(denied).toContainText('Not allowed by deployment');
    await expect(denied.locator('button')).toHaveCount(0);
    await page.getByRole('button', { name: 'Add Fixture 2' }).click();
    await expect(page.locator('[data-order-row="acc-2"]')).toContainText('Disabled');
    await page.getByRole('button', { name: 'Move up Fixture 1' }).press('Enter');
    await expect(names(page).first()).toHaveText('Fixture 1');
    await expect(page.getByRole('button', { name: 'Move down Fixture 1' })).toBeFocused();
    await page.locator('#lang-zh-HK').click();
    await expect(page.locator('#order-strict_order')).toHaveText('嚴格順序');
    await page.locator('#lang-zh-CN').click();
    await expect(page.locator('#order-strict_order')).toHaveText('严格顺序');
    await expect(names(page).first()).toHaveText('Fixture 1');
    expect(await page.locator('#account-order').evaluate(n => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
    let reject = true;
    await page.route('**/admin/api/account-order', route => {
      if (!reject || route.request().method() !== 'PATCH') return route.continue();
      reject = false;
      return route.fulfill({ status: 503, json: { error: { code: 'WRITE_FAILED' } } });
    });
    await page.locator('#order-save').click();
    await expect(page.locator('#order-editor [role=alert]')).toContainText('WRITE_FAILED');
    await expect(names(page).first()).toHaveText('Fixture 1');
    expect((await live(f)).mode).toBe('round_robin');
    await page.locator('#order-save').click();
    await expect(page.locator('#order-feedback')).toHaveText('已保存并生效');
    expect((await live(f)).accountIds).toEqual(['acc-1', 'acc-0', 'acc-2']);
  } finally { await f.close(); }
});

test('strict lists exclude new accounts; deleted entries remain visible until explicitly removed', async ({ page }) => {
  const f = await fixture({ accountCount: 3, accountOrder: ['acc-1', 'acc-0'] });
  try {
    await login(page, f);
    await expect(names(page)).toHaveText(['Fixture 1', 'Fixture 0']);
    await expect(page.getByRole('button', { name: 'Add Fixture 2' })).toBeVisible();
    expect((await f.admin('accounts/acc-0', { method: 'DELETE' })).ok).toBe(true);
    await page.reload();
    await page.locator('#order-toggle').click();
    await expect(names(page)).toHaveText(['Fixture 1', 'Missing account']);
    await expect(page.locator('#order-save')).toBeDisabled();
    await page.getByRole('button', { name: 'Remove from order Missing account' }).click();
    await page.locator('#order-save').click();
    await expect(page.locator('#order-feedback')).toHaveText('Saved and in effect');
    expect((await live(f)).accountIds).toEqual(['acc-1']);
    await page.getByRole('button', { name: 'Add Fixture 2' }).click();
    expect((await f.admin('account-order', { method: 'PATCH', body: { mode: 'round_robin', accountIds: [] } })).ok).toBe(true);
    await page.locator('#order-save').click();
    await expect(page.locator('#order-editor [role=alert]')).toContainText('changed elsewhere');
    await expect(page.locator('#order-save')).toBeDisabled();
    await page.locator('#order-reset').click();
    await expect(page.locator('#order-round_robin')).toHaveAttribute('aria-pressed', 'true');
    expect((await live(f)).mode).toBe('round_robin');
  } finally { await f.close(); }
});
