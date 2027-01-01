import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { PAGES } from '../components/docs/pages';

const file = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const read = (path) => readFileSync(file(path), 'utf8');
const source = (href) => read(`app${href}/page.mdx`);

let problems;
test.beforeEach(async ({ page }) => {
  problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => ['error', 'warning'].includes(message.type()) && problems.push(message.text()));
  page.on('response', (response) => response.status() >= 400 && problems.push(`${response.status()} ${response.url()}`));
});
test.afterEach(() => expect(problems).toEqual([]));

test('has a page in the menu for every page on disk, and no other', () => {
  const onDisk = readdirSync(file('app/docs'), { recursive: true })
    .filter((path) => path.endsWith('page.mdx'))
    .map((path) => `/docs/${path}`.replace(/\/page\.mdx$/, ''));
  expect(onDisk.sort()).toEqual(PAGES.map(({ href }) => href).sort());
});

for (const [index, { href }] of PAGES.entries())
  test(`${href}: has a heading, marks itself in the menu and loads its pictures`, async ({ page }) => {
    expect((await page.goto(href)).status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page).toHaveTitle(/Jorvel docs/);
    await expect(page.locator('.docs-menu [aria-current="page"]')).toHaveAttribute('href', href);

    for (const img of await page.locator('article img').all()) {
      expect(await img.getAttribute('alt')).toBeTruthy();
      await img.scrollIntoViewIfNeeded();
      await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth > 0)).toBe(true);
      // The size written in the page is the picture's own, so the page doesn't jump.
      const [natural, written] = await img.evaluate((el) => [
        [el.naturalWidth, el.naturalHeight],
        [Number(el.getAttribute('width')), Number(el.getAttribute('height'))],
      ]);
      expect(written, await img.getAttribute('src')).toEqual(natural);
    }

    const previous = page.locator('.docs-previous');
    const next = page.locator('.docs-next');
    await expect(previous).toHaveCount(index === 0 ? 0 : 1);
    await expect(next).toHaveCount(index === PAGES.length - 1 ? 0 : 1);
    if (index > 0) await expect(previous).toHaveAttribute('href', PAGES[index - 1].href);
    if (index < PAGES.length - 1) await expect(next).toHaveAttribute('href', PAGES[index + 1].href);
  });

for (const width of [320, 390, 860, 1440])
  test(`at ${width}px no docs page scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    for (const { href } of PAGES) {
      await page.goto(href);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), href).toBeLessThanOrEqual(width);
    }
  });

test('every link inside the docs leads somewhere, headings included', async ({ page }) => {
  test.slow(); // it opens every page, then every heading linked to
  const links = new Set();
  for (const { href } of PAGES) {
    await page.goto(href);
    for (const link of await page.locator('.docs a[href^="/"], .docs a[href^="#"]').all()) {
      const target = await link.getAttribute('href');
      links.add(target.startsWith('#') ? `${href}${target}` : target);
    }
  }
  for (const link of links) {
    const [path, anchor] = link.split('#');
    expect((await page.request.get(path)).status(), link).toBe(200);
    if (!anchor) continue;
    await page.goto(path);
    await expect(page.locator(`[id="${anchor}"]`), link).toHaveCount(1);
  }
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
])
  test(`at ${width}px the top bar stays while the page scrolls`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/docs/arc-send');
    await page.evaluate(() => scrollTo({ top: document.body.scrollHeight, behavior: 'instant' }));
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(1000);
    await expect(page.locator('.docs-bar')).toBeInViewport({ ratio: 1 });
    expect((await page.locator('.docs-bar').boundingBox()).y).toBe(0);
  });

test('keeps the side menu against the left edge, under the top bar, as the page scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  await page.goto('/docs/arc-send');
  const bar = await page.locator('.docs-bar').boundingBox();
  expect([bar.x, bar.width]).toEqual([0, 1920]);
  for (const top of [0, 1500]) {
    await page.evaluate((y) => scrollTo({ top: y, behavior: 'instant' }), top);
    const menu = await page.locator('.docs-menu').boundingBox();
    expect([menu.x, menu.y, menu.height]).toEqual([0, bar.height, 900 - bar.height]);
  }
});

test('lands a link to a heading below the top bar', async ({ page }) => {
  await page.goto('/docs/arc-send#withdraw-from-gateway');
  const heading = page.locator('#withdraw-from-gateway');
  await expect(heading).toBeInViewport();
  const below = (await page.locator('.docs-bar').boundingBox()).height;
  await expect.poll(async () => (await heading.boundingBox()).y).toBeGreaterThanOrEqual(below);
});

test('has a dotted background', async ({ page }) => {
  await page.goto('/docs');
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundImage)).toContain('radial-gradient');
});

test('does not fetch the landing page’s pictures for someone reading the docs', async ({ page }) => {
  const pictures = [];
  page.on('request', (request) => request.url().includes('/images/') && pictures.push(request.url()));
  await page.goto('/docs', { waitUntil: 'networkidle' });
  await page.getByRole('link', { name: 'Jorvel, home page' }).hover();
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1000);
  expect(pictures).toEqual([]);
});

test('goes from one page to the next', async ({ page }) => {
  await page.goto('/docs');
  await page.locator('.docs-next').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('1. Install');
  await page.locator('.docs-menu').getByRole('link', { name: 'Arc Send' }).click();
  await expect(page.locator('.docs-menu [aria-current="page"]')).toHaveText('Arc Send');
  await page.getByRole('link', { name: 'Jorvel, home page' }).click();
  await expect(page).toHaveURL('/');
});

test('copies a code block', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/docs/install');
  const block = page.locator('.docs-code').first();
  // The button does nothing until the page has become interactive, so try until it answers.
  await expect(async () => {
    await block.getByRole('button').click();
    await expect(block.getByRole('button')).toHaveText('Copied', { timeout: 1000 });
  }).toPass();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.startsWith('git clone https://github.com/davedumto/jorvel\n')).toBe(true);
  expect(copied.endsWith('npm pack')).toBe(true);
});

for (const width of [360, 390, 1440])
  test(`at ${width}px the landing page opens the docs in a new tab, from its menu and footer`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await expect(page.locator('.footer').getByRole('link', { name: 'Docs' })).toHaveAttribute('href', '/docs');
    const inMenu = page.locator('.nav').getByRole('link', { name: 'Docs' });
    await expect(inMenu).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const [bar, button] = await Promise.all(['.nav-bar', '.nav-cta'].map((s) => page.locator(s).boundingBox()));
    expect(button.x + button.width).toBeLessThan(bar.x + bar.width);
    for (const link of [inMenu, page.locator('.footer').getByRole('link', { name: 'Docs' })]) {
      const [tab] = await Promise.all([context.waitForEvent('page'), link.click()]);
      await expect(tab).toHaveURL('/docs');
      await tab.close();
    }
    await expect(page).toHaveURL('/'); // the landing page stays where it was
  });

test('offers the same example workflows as the package', () => {
  for (const name of ['order.json', 'payment.json'])
    expect(read(`public/docs/examples/${name}`), name).toBe(read(`../examples/${name}`));
});

test('offers a table file with the columns the order workflow asks for', () => {
  const note = JSON.parse(read('../examples/order.json')).nodes.find((node) => node.type.endsWith('stickyNote'));
  const columns = note.parameters.content.match(/text columns: ([^.]+)\./)[1].split(', ');
  expect(read('public/docs/examples/jorvel_orders.csv').trim().split(',')).toEqual(columns);
});

test('names only nodes that the example workflows have', () => {
  const names = ['order.json', 'payment.json'].flatMap((name) => JSON.parse(read(`../examples/${name}`)).nodes.map((node) => node.name));
  const page = source('/docs/take-payments');
  for (const name of ['Shop settings', 'Order form', 'New order', 'Arc Payment Trigger', 'Send refund', 'Deliver product', 'Handled payments', 'Open orders', 'Mark paid', 'Refund lookup', 'Record payment']) {
    expect(page, name).toContain(`**${name}**`);
    expect(names, name).toContain(name);
  }
});

test('has no picture that no page shows', () => {
  const pages = PAGES.map(({ href }) => source(href)).join('');
  const shown = [...pages.matchAll(/<Shot name="([^"]+)"/g)].map(([, name]) => `${name}.jpg`);
  expect(readdirSync(file('public/docs')).filter((name) => name.endsWith('.jpg')).sort()).toEqual(shown.sort());
});

test('shows buyer code that Node can parse', ({}, testInfo) => {
  const code = source('/docs/pay-to-run').match(/```js\n([\s\S]*?)```/)[1];
  const script = testInfo.outputPath('pay.mjs');
  writeFileSync(script, code);
  execFileSync(process.execPath, ['--check', script]);
});
