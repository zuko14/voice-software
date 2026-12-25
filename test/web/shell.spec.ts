import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { boot, club, signIn, world, T1, T2 } from './world.ts';

// ---------- sign in ----------
test('signing in lands a client user on Home inside the shell; a wrong password says so in words', async ({ page }) => {
  await boot(page, world());
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  await signIn(page, 'wrong-password');
  await expect(page.getByRole('alert')).toContainText('do not match');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
});

test('an invited person must choose a password before anything else', async ({ page }) => {
  await boot(page, world({ must_change_password: true }));
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/set-password/);
  await page.goto('/app');                                                                   // cannot skip it
  await expect(page).toHaveURL(/\/set-password/);

  await page.getByLabel('New password', { exact: true }).fill('short');
  await page.getByLabel('Confirm new password').fill('short');
  await page.getByRole('button', { name: 'Save password' }).click();
  await expect(page.getByText('Use at least 12 characters.', { exact: false }).last()).toBeVisible();
  await page.getByLabel('New password', { exact: true }).fill('a long enough password');
  await page.getByLabel('Confirm new password').fill('a different long password');
  await page.getByRole('button', { name: 'Save password' }).click();
  await expect(page.getByText('The two passwords are not the same.')).toBeVisible();
  await page.getByLabel('Confirm new password').fill('a long enough password');
  await page.getByRole('button', { name: 'Save password' }).click();
  await expect(page).toHaveURL(/\/app$/);
});

test('platform staff set up two-step sign-in on first use, and are asked for the code afterwards', async ({ page }) => {
  const w = world({ platform_role: 'owner', memberships: [] });
  await boot(page, w);
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Set up two-step sign-in' })).toBeVisible();
  await expect(page.getByText('JBSWY3DPEHPK3PXP')).toBeVisible();
  await page.getByLabel('6-digit code').fill('000000');
  await page.getByRole('button', { name: 'Check code' }).click();
  await expect(page.getByRole('alert')).toContainText('not right');
  await page.getByLabel('6-digit code').fill('123456');
  await page.getByRole('button', { name: 'Check code' }).click();
  await expect(page).toHaveURL(/\/owner$/);
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();

  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Enter your two-step code' })).toBeVisible();
  await page.getByLabel('6-digit code').fill('123456');
  await page.getByRole('button', { name: 'Check code' }).click();
  await expect(page).toHaveURL(/\/owner$/);
});

// ---------- tenants ----------
test('the client switcher appears only for people in several clients, and the choice is sent with every request', async ({ page }) => {
  const w = world({ memberships: [club(T1, 'Sea View Clinic'), club(T2, 'Harbour Realty', 'supervisor')] });
  await boot(page, w);
  await page.goto('/login');
  await signIn(page);
  const sw = page.getByLabel('Client');
  await expect(sw).toBeVisible();
  await expect(sw.locator('option')).toHaveText(['Sea View Clinic', 'Harbour Realty']);
  await sw.selectOption(T2);
  await page.reload();
  await expect(sw).toHaveValue(T2);                                                          // remembered
  await expect.poll(() => w.seen.some((x) => x.path === '/api/v1/credits')).toBe(true);     // the credits bar asks too
  const reloadAt = w.seen.findLastIndex((x) => x.path === '/api/v1/me');
  const after = w.seen.slice(reloadAt);
  expect(after.some((x) => x.path === '/api/v1/credits')).toBe(true);
  expect(after.every((x) => x.tenant === T2)).toBe(true);                                    // and every request is sent as X-Tenant-Id

  const single = await page.context().newPage();
  await boot(single, world());
  await single.goto('/login');
  await signIn(single);
  await expect(single.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(single.getByLabel('Client')).toHaveCount(0);
});

// ---------- expiry ----------
test('when the session ends the person signs in again and returns to the same page', async ({ page }) => {
  const w = world();
  await boot(page, w);
  await page.goto('/login');
  await signIn(page);
  await page.getByRole('link', { name: 'Calls' }).click();
  await expect(page).toHaveURL(/\/app\/calls$/);
  await expect(page.getByRole('heading', { name: 'Calls', level: 1 })).toBeVisible();

  w.expired = true;
  await page.goto('/app/calls');                                                             // the next request finds the session over
  await expect(page).toHaveURL(/\/login\?next=%2Fapp%2Fcalls/);
  await signIn(page);
  await expect(page).toHaveURL(/\/app\/calls$/);

  await page.goto('/login?next=https://evil.example.test/');                                 // only paths of this app are followed
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await signIn(page);
  await expect(page).toHaveURL(/localhost:4173\/app$/);
});

// ---------- glass, phone, keyboard, motion ----------
const blurred = (page: Page) => page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => { const s = getComputedStyle(e); return (s.backdropFilter && s.backdropFilter !== 'none') || (s.getPropertyValue('-webkit-backdrop-filter') && s.getPropertyValue('-webkit-backdrop-filter') !== 'none'); }).length);

test('at most three elements blur what is behind them, even with a dialog open', async ({ page }) => {
  await boot(page, world());
  await page.goto('/login');
  expect(await blurred(page)).toBeLessThanOrEqual(3);
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  expect(await blurred(page)).toBeLessThanOrEqual(2);                                        // side bar and top bar
  for (const bar of ['.sidebar', '.topbar']) expect(await page.locator(bar).evaluate((e) => getComputedStyle(e).backdropFilter), `${bar} really blurs`).toContain('blur');
  await page.getByRole('button', { name: 'Account' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await blurred(page)).toBeLessThanOrEqual(3);
  const box = (await page.getByRole('dialog').boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - page.viewportSize()!.width / 2), 'a dialog opens in the middle').toBeLessThan(12);
});

test('works on a 360 px phone: no sideways scroll, a bottom bar with five items instead of the side bar', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await boot(page, world({ memberships: [club(T1, 'Sea View Clinic'), club(T2, 'Harbour Realty')] }));
  await page.goto('/login');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const nav = page.getByRole('navigation', { name: 'Main' });
  const box = (await nav.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(740 - 4);                                       // sits at the bottom
  expect(await nav.getByRole('link').count()).toBe(5);
  for (const l of await nav.getByRole('link').all()) expect((await l.boundingBox())!.height).toBeGreaterThanOrEqual(44); // a thumb can hit it
});

test('everything is reachable by keyboard: sign in, move around, open the account dialog, close it, focus returns', async ({ page }) => {
  await boot(page, world());
  await page.goto('/login');
  await expect(page.getByLabel('Email')).toBeFocused();                                     // the form is ready to type into
  await page.keyboard.type('asha@example.test');
  await page.keyboard.press('Tab');
  await page.keyboard.type('correct horse battery');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();           // first stop, then the content
  await page.keyboard.press('Enter');
  await expect(page.locator('#content')).toBeFocused();

  const opener = page.getByRole('button', { name: 'Account' });
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });
  test('nothing animates or transitions', async ({ page }) => {
    await boot(page, world());
    await page.goto('/login');
    await signIn(page);
    await page.getByRole('button', { name: 'Account' }).click();
    const moving = await page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => {
      const s = getComputedStyle(e);
      return (s.animationName !== 'none' && parseFloat(s.animationDuration) > 0) || s.transitionDuration.split(',').some((d) => parseFloat(d) > 0);
    }).length);
    expect(moving).toBe(0);
  });
});

// ---------- weight ----------
test('the first screen needs at most 180 KB of gzip JavaScript', () => {
  const dist = new URL('../../web/dist/', import.meta.url).pathname;
  const html = readFileSync(`${dist}index.html`, 'utf8');
  const files = new Set([...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]!));   // the entry and what it preloads; lazy chunks are not loaded yet
  expect(files.size).toBeGreaterThan(0);
  const total = [...files].reduce((n, f) => n + gzipSync(readFileSync(`${dist}${f}`)).length, 0);
  console.log(`first-screen JS: ${(total / 1024).toFixed(1)} KB gzip in ${files.size} file(s); all chunks: ${readdirSync(`${dist}assets`).filter((f) => f.endsWith('.js')).length}`);
  expect(total).toBeLessThanOrEqual(180 * 1024);
});

// ---------- appearance ----------
test('the app is light until the person chooses dark, whatever the device prefers, and it remembers', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await boot(page, world());
  await page.goto('/login');
  await expect(page).toHaveTitle('Kremark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await signIn(page);
  await page.getByRole('button', { name: 'Account' }).click();
  await page.getByLabel('Appearance').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
