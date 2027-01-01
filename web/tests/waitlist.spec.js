import { createClient } from '@libsql/client';
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { POST } from '../app/api/waitlist/route.js';
import { TEST_DB } from '../playwright.config.js';
import { LIMITS } from '../lib/signup.js';

const address = () => `${randomUUID()}@example.com`;

async function stored(email) {
  const db = createClient({ url: TEST_DB });
  const { rows } = await db.execute({ sql: 'SELECT name, what, app FROM signups WHERE email = ?', args: [email] });
  db.close();
  return rows.map((row) => ({ ...row }));
}

const submit = (page) => page.locator('.pilot-submit').click();
const thanks = (page) => page.getByText('the list.');
const retry = (page) => page.getByText('That didn’t go through.');

async function fill(page, { name = 'Sam', email = address() } = {}) {
  await page.goto('/');
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Email').fill(email);
  return email;
}

test.describe('the form', () => {
  test('saves the signup and thanks the visitor, without leaving the page', async ({ page }) => {
    const email = address();
    await fill(page, { email: `  ${email.toUpperCase()} ` });
    await page.getByLabel('What would you automate first?').fill('Sell my templates');
    await page.getByLabel('n8n', { exact: true }).check();
    await submit(page);
    await expect(thanks(page)).toBeVisible();
    await expect(page.locator('.pilot-form')).toBeHidden();
    await expect(page.getByText('Go first.')).toBeHidden();
    expect(new URL(page.url()).search).toBe('');
    expect(await stored(email)).toEqual([{ name: 'Sam', what: 'Sell my templates', app: 'n8n' }]);
  });

  test('asks for a name and an email, and sends nothing without them', async ({ page }) => {
    let requests = 0;
    page.on('request', (request) => request.url().includes('/api/') && requests++);
    await page.goto('/');
    await submit(page);
    await expect(page.getByText('Add your name')).toBeVisible();
    await expect(page.getByText('Enter a full email address')).toBeVisible();
    await expect(page.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Email')).toHaveAttribute('aria-invalid', 'true');
    await expect(thanks(page)).toBeHidden();
    expect(requests).toBe(0);
  });

  for (const email of ['sam', 'sam@example', 'sam @example.com', '@example.com', 'a@@example.com', '   '])
    test(`refuses the email "${email}"`, async ({ page }) => {
      await fill(page, { email });
      await submit(page);
      await expect(page.getByText('Enter a full email address')).toBeVisible();
      await expect(page.getByText('Add your name')).toBeHidden();
    });

  test('refuses a name of only spaces, and clears the error once fixed', async ({ page }) => {
    await fill(page, { name: '   ' });
    await submit(page);
    await expect(page.getByText('Add your name')).toBeVisible();
    await page.getByLabel('Name').fill('Sam');
    await submit(page);
    await expect(thanks(page)).toBeVisible();
    await expect(page.getByText('Add your name')).toBeHidden();
  });

  for (const [what, fail] of [
    ['the server fails', (route) => route.fulfill({ status: 503 })],
    ['the network drops', (route) => route.abort()],
  ])
    test(`keeps what was typed and lets the visitor retry when ${what}`, async ({ page }) => {
      await page.route('**/api/waitlist', fail);
      const email = await fill(page);
      await submit(page);
      await expect(retry(page)).toBeVisible();
      await expect(thanks(page)).toBeHidden();
      await expect(page.getByLabel('Email')).toHaveValue(email);
      await page.unroute('**/api/waitlist');
      await submit(page);
      await expect(thanks(page)).toBeVisible();
      await expect(retry(page)).toBeHidden();
      expect(await stored(email)).toHaveLength(1);
    });

  test('sends once, however often the button is pressed', async ({ page }) => {
    let requests = 0;
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route('**/api/waitlist', async (route) => {
      requests++;
      await held;
      await route.continue();
    });
    await fill(page);
    await submit(page);
    await expect(page.locator('.pilot-submit')).toBeDisabled();
    await page.getByLabel('Name').press('Enter');
    release();
    await expect(thanks(page)).toBeVisible();
    expect(requests).toBe(1);
  });

  test('cannot be sent before the script has loaded', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.locator('.pilot-submit')).toBeDisabled();
    await expect(page.locator('.pilot-form')).toHaveAttribute('method', 'post');
    await context.close();
  });

  test('keeps its trap field out of sight and out of the tab order', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('input[name="hp"]')).not.toBeInViewport();
    await expect(page.locator('input[name="hp"]')).toHaveAttribute('tabindex', '-1');
  });
});

test.describe('the server', () => {
  const post = (request, data, headers = { 'content-type': 'application/json' }) =>
    request.post('/api/waitlist', { data: typeof data === 'string' ? data : JSON.stringify(data), headers });

  test('keeps one entry per address, and does not let a second try change it', async ({ request }) => {
    const email = address();
    expect((await post(request, { name: 'First', email })).status()).toBe(200);
    const again = await post(request, { name: 'Second', email: email.toUpperCase() });
    expect(again.status()).toBe(200);
    expect(await again.json()).toEqual({});
    expect(await stored(email)).toEqual([{ name: 'First', what: '', app: '' }]);
  });

  test('tells a bot that filled the trap all went well, and stores nothing', async ({ request }) => {
    const email = address();
    expect((await post(request, { name: 'Bot', email, hp: 'http://spam' })).status()).toBe(200);
    expect(await stored(email)).toEqual([]);
  });

  for (const [field, change] of [
    ['name', { name: '' }],
    ['name', { name: 'n'.repeat(LIMITS.name + 1) }],
    ['name', { name: ['Sam'] }],
    ['email', { email: 'nope' }],
    ['email', { email: `${'e'.repeat(LIMITS.email)}@example.com` }],
    ['what', { what: 'w'.repeat(LIMITS.what + 1) }],
    ['app', { app: 'zapier' }],
  ])
    test(`refuses a bad ${field}: ${JSON.stringify(change).slice(0, 30)}`, async ({ request }) => {
      const response = await post(request, { name: 'Sam', email: address(), ...change });
      expect(response.status()).toBe(400);
      expect(await response.json()).toEqual({ errors: { [field]: true } });
    });

  test('stores the longest values allowed, and quotes as typed', async ({ request }) => {
    const email = address();
    const signup = { name: `Robert'); DROP TABLE signups;--`, email, what: 'w'.repeat(LIMITS.what) };
    expect((await post(request, signup)).status()).toBe(200);
    expect(await stored(email)).toEqual([{ name: signup.name, what: signup.what, app: '' }]);
  });

  for (const [what, body, headers, status] of [
    ['a form post', 'name=Sam&email=sam@example.com', { 'content-type': 'application/x-www-form-urlencoded' }, 415],
    ['broken JSON', '{"name":', undefined, 400],
    ['JSON that is not an object', '"hello"', undefined, 400],
    ['nothing at all', 'null', undefined, 400],
    ['a huge body', JSON.stringify({ what: 'w'.repeat(20_000) }), undefined, 413],
  ])
    test(`answers ${status} to ${what}`, async ({ request }) => {
      expect((await post(request, body, headers)).status()).toBe(status);
    });

  test('answers only POST', async ({ request }) => {
    expect((await request.get('/api/waitlist')).status()).toBe(405);
  });

  // Called directly, with a database that has no table, to stand for one that is down.
  test('answers 503 when the database fails, without logging what was typed', async () => {
    const before = process.env.TURSO_DATABASE_URL;
    const log = console.error;
    const logged = [];
    process.env.TURSO_DATABASE_URL = ':memory:';
    console.error = (...parts) => logged.push(parts.join(' '));
    try {
      const request = new Request('http://localhost/api/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Private Name', email: 'private@example.com' }),
      });
      expect((await POST(request)).status).toBe(503);
    } finally {
      process.env.TURSO_DATABASE_URL = before;
      console.error = log;
    }
    expect(logged.join()).toContain('could not save');
    expect(logged.join()).not.toContain('private@example.com');
    expect(logged.join()).not.toContain('Private Name');
  });
});
