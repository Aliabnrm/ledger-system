import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { chromium, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { installWeb } from '../src/web.js';
import { passwordHash } from '../src/auth.js';

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl) throw new Error('Set TEST_DATABASE_URL to a local PostgreSQL admin connection.');
const name = 'ledger_ui_' + randomUUID().replaceAll('-', '');
const url = new URL(adminUrl);
url.pathname = '/' + name;
const root = new pg.Client({ connectionString: adminUrl });
const owner = new pg.Client({ connectionString: url.href });
const pool = new pg.Pool({ connectionString: url.href, options: '-c role=ledger_runtime' });
let inbox = '';
const app = buildApp(pool, [], false, { sandbox: true, deliver: async (_, __, code) => { inbox = code; } });
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const password = randomUUID();
const accounts: Record<string, string> = {};
const issues: string[] = [];
await root.connect();
try {
  await root.query(`CREATE DATABASE "${name}"`);
  await owner.connect();
  for (const migration of (await readdir(new URL('../db/', import.meta.url))).filter(file => /^\d+_.+\.sql$/.test(file)).sort()) {
    await owner.query(await readFile(new URL('../db/' + migration, import.meta.url), 'utf8'));
  }
  const ids: Record<string, string> = {};
  for (const username of ['admin', 'alice', 'bob']) {
    const salt = Buffer.from(randomUUID().replaceAll('-', ''), 'hex');
    ids[username] = (await owner.query('INSERT INTO ledger.users(identity_subject,role) VALUES ($1,$2) RETURNING id',
      [username, username === 'admin' ? 'admin' : 'customer'])).rows[0].id;
    await owner.query('INSERT INTO ledger.credentials VALUES ($1,$2,$3,$4)', [ids[username], username, salt, await passwordHash(password, salt)]);
    if (username !== 'admin') accounts[username] = (await owner.query('SELECT ledger.open_account($1) AS id', [ids[username]])).rows[0].id;
  }
  await owner.query("SELECT ledger.post_operation($1,'seed','deposit',NULL,$2,10000,NULL,NULL,'USD')", [ids.admin, accounts.alice]);
  await installWeb(app);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  // Chrome is supported when the Playwright browser download is unavailable.
  browser = await chromium.launch({ channel: process.env.UI_BROWSER_CHANNEL ?? 'chrome', headless: true });
  const customer = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const alice = await customer.newPage();
  const admin = await adminContext.newPage();
  const bob = await mobile.newPage();
  for (const page of [alice, admin, bob]) page.on('pageerror', error => issues.push(error.message));

  async function login(page: Page, username: string) {
    await page.goto(origin + '/ui/');
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByLabel('Password', { exact: true }).press('Enter');
    await expect(page.getByRole('heading', { name: /^(Overview|Account overview)$/ })).toBeVisible();
    await expect(page.locator('.account-card').first()).toBeVisible();
  }
  await login(alice, 'alice');
  await mkdir('work', { recursive: true });
  await alice.screenshot({ path: 'work/ui-desktop.png', fullPage: true });
  await expect(alice.getByTestId('total-balance')).toHaveText('$100.00');
  const access = await new AxeBuilder({ page: alice }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(access.violations, JSON.stringify(access.violations)).toEqual([]);

  await alice.getByRole('button', { name: 'Send money ↗', exact: true }).click();
  await alice.getByRole('button', { name: 'Review transfer', exact: true }).focus();
  await alice.keyboard.press('Tab');
  await expect(alice.getByRole('button', { name: 'Close dialog' })).toBeFocused();
  await alice.keyboard.press('Escape');
  await expect(alice.getByRole('dialog')).toHaveCount(0);
  await expect(alice.getByRole('button', { name: 'Send money ↗', exact: true })).toBeFocused();
  await alice.getByRole('button', { name: 'Send money ↗', exact: true }).click();
  await alice.getByLabel('To account', { exact: true }).fill(accounts.bob);
  await alice.getByLabel('Amount in USD', { exact: true }).fill('30.00');
  await alice.getByRole('button', { name: 'Review transfer', exact: true }).click();
  await expect(alice.getByRole('dialog')).toContainText('$30.00');
  const pendingKeys: string[] = [];
  let lostResponse = true;
  await alice.route('**/transfers', async route => {
    pendingKeys.push(route.request().headers()['idempotency-key']);
    if (lostResponse) {
      lostResponse = false;
      await route.fetch();
      await route.abort('failed');
    } else await route.continue();
  });
  await alice.getByRole('button', { name: 'Confirm payment', exact: true }).click();
  await expect(alice.getByRole('heading', { name: 'Payment outcome needs confirmation' })).toBeVisible();
  await alice.reload();
  await expect(alice.getByRole('button', { name: 'Retry original request' })).toBeVisible();
  await alice.getByRole('button', { name: 'Retry original request' }).click();
  await expect(alice.getByRole('heading', { name: 'Transaction details', exact: true })).toBeVisible();
  await expect(alice.getByRole('dialog')).toContainText('$30.00');
  expect(pendingKeys).toHaveLength(2);
  expect(pendingKeys[0]).toBe(pendingKeys[1]);
  const payment = (await owner.query("SELECT id FROM ledger.operations WHERE actor_id=$1 AND type='transfer' AND outcome='posted'", [ids.alice])).rows;
  expect(payment).toHaveLength(1);
  await alice.getByRole('button', { name: 'Close dialog' }).click();
  await expect(alice.getByTestId('total-balance')).toHaveText('$70.00');
  await alice.getByRole('button', { name: 'Activity', exact: true }).click();
  await alice.getByLabel('Type', { exact: true }).selectOption('transfer');
  await alice.getByRole('button', { name: 'Apply filters', exact: true }).click();
  await expect(alice.locator('tbody tr')).toHaveCount(1);

  await login(admin, 'admin');
  await admin.getByRole('button', { name: 'Change status →', exact: true }).click();
  await admin.getByLabel('Account', { exact: true }).selectOption(accounts.alice);
  await admin.getByLabel('Reason', { exact: true }).fill('Browser test review');
  await admin.getByRole('button', { name: 'Save status', exact: true }).click();
  await expect(admin.getByRole('status').filter({ hasText: 'Account status changed' })).toContainText('suspended');
  await admin.getByRole('button', { name: 'Change status →', exact: true }).click();
  await admin.getByLabel('New status').selectOption('active');
  await admin.getByLabel('Reason', { exact: true }).fill('Review complete');
  await admin.getByRole('button', { name: 'Save status', exact: true }).click();
  await expect(admin.getByRole('status').filter({ hasText: 'Account status changed' })).toContainText('active');
  await admin.getByRole('button', { name: 'Activity', exact: true }).click();
  await admin.getByLabel('History account').selectOption(accounts.alice);
  await admin.getByRole('row').filter({ hasText: 'transfer' }).getByRole('button', { name: 'View', exact: true }).click();
  await admin.getByRole('button', { name: 'Reverse full transfer' }).click();
  await admin.getByLabel('Reason', { exact: true }).fill('Browser exercise correction');
  await admin.getByRole('button', { name: 'Review reversal', exact: true }).click();
  await admin.getByRole('button', { name: 'Confirm payment', exact: true }).click();
  await expect(admin.getByRole('dialog')).toContainText('Browser exercise correction');
  await expect(admin.getByRole('button', { name: 'View original payment', exact: true })).toBeVisible();
  await admin.getByRole('button', { name: 'View original payment', exact: true }).click();
  await expect(admin.getByRole('button', { name: 'View linked reversal' })).toBeVisible();
  await admin.getByRole('button', { name: 'Close dialog' }).click();
  await admin.getByRole('button', { name: 'Operations', exact: true }).click();
  await expect(admin.getByRole('heading', { name: 'Balances match the ledger' })).toBeVisible();
  await expect(admin.getByRole('heading', { name: 'Audit trail', exact: true })).toBeVisible();
  await admin.screenshot({ path: 'work/ui-admin.png', fullPage: true });
  const adminAccess = await new AxeBuilder({ page: admin }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(adminAccess.violations, JSON.stringify(adminAccess.violations)).toEqual([]);

  await admin.getByRole('button', { name: '+ Add funds', exact: true }).click();
  await admin.getByLabel('To account', { exact: true }).selectOption(accounts.bob);
  await admin.getByLabel('Amount in USD').fill('5.00');
  await admin.getByRole('button', { name: 'Review deposit' }).click();
  await admin.getByRole('button', { name: 'Confirm payment' }).click();
  await expect(admin.getByRole('heading', { name: 'Transaction details' })).toBeVisible();
  await admin.getByRole('button', { name: 'Close dialog' }).click();
  await login(bob, 'bob');
  await expect(bob.getByTestId('total-balance')).toHaveText('$5.00');
  await expect(bob.getByRole('button', { name: '+ Add funds' })).toHaveCount(0);
  const denied = await bob.evaluate(async id => {
    const token = sessionStorage.getItem('ledger.token');
    return (await fetch('/accounts/' + id, { headers: { Authorization: 'Bearer ' + token } })).status;
  }, accounts.alice);
  expect(denied).toBe(404);
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await bob.screenshot({ path: 'work/ui-mobile.png', fullPage: true });
  const mobileAccess = await new AxeBuilder({ page: bob }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(mobileAccess.violations, JSON.stringify(mobileAccess.violations)).toEqual([]);
  await bob.getByRole('button', { name: 'Sign out', exact: true }).filter({ visible: true }).click();
  await expect(bob.getByRole('heading', { name: 'Sign in to Ledger' })).toBeVisible();
  await owner.query("INSERT INTO ledger.users(identity_subject,role) VALUES ('system:sandbox-funding','admin')");
  const click = (name: string) => bob.getByRole('button', { name, exact: true }).filter({ visible: true }).click();
  async function requestCode() {
    await bob.getByLabel('Email address').fill('new@example.org');
    await click('Send code');
    await expect(bob.getByLabel('Verification code')).toBeVisible();
    await bob.getByLabel('Verification code').fill(inbox);
  }
  await click('Create account');
  await requestCode();
  const signupAccess = await new AxeBuilder({ page: bob }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(signupAccess.violations, JSON.stringify(signupAccess.violations)).toEqual([]);
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await bob.getByLabel('Username').fill('new_customer');
  await bob.getByLabel('New password').fill(password);
  await click('Verify and create wallet');
  await expect(bob.getByText(/Email verified/)).toBeVisible();
  await login(bob, 'new_customer');
  await expect(bob.getByTestId('total-balance')).toHaveText('$100.00');
  await click('My profile');
  await bob.getByLabel('Display name').fill('Taylor');
  await click('Save profile');
  await expect(bob.getByText('Profile saved.')).toBeVisible();
  await click('Sign out');
  await click('Forgot password?');
  await requestCode();
  const replacement = randomUUID();
  await bob.getByLabel('New password').fill(replacement);
  await click('Save new password');
  await expect(bob.getByText(/Password changed/)).toBeVisible();
  await bob.getByLabel('Username').fill('new_customer');
  await bob.getByLabel('Password', { exact: true }).fill(replacement);
  await click('Sign in');
  await click('My profile');
  await expect(bob.getByLabel('Display name')).toHaveValue('Taylor');
  expect(issues).toEqual([]);
  expect((await owner.query('SELECT ledger.reconciliation_count() AS count')).rows[0].count).toBe(0);
  console.log('Browser checks passed: signup, profile, password reset, sign-in, exact payment, response loss and reload, same-key retry, filters, suspension, reversal, funding, audit, permissions, mobile layout and accessibility.');
} finally {
  await browser?.close();
  await app.close();
  await pool.end();
  await owner.end();
  await root.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await root.end();
}
