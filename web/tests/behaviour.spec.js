import { expect, test } from '@playwright/test';

const PANELS = '.journey-panel';
const openPanel = (page) =>
  page.locator(PANELS).evaluateAll((panels) => panels.map((p) => p.classList.contains('is-open')));
const expandedPanel = (page) =>
  page.locator(`${PANELS} button`).evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-expanded') === 'true'));
const only = (index) => [0, 1, 2, 3].map((i) => i === index);
const scrollToSection = (page, id) =>
  page.evaluate((target) => document.getElementById(target).scrollIntoView({ behavior: 'instant' }), id);

let problems;
test.beforeEach(async ({ page }) => {
  problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => ['error', 'warning'].includes(message.type()) && problems.push(message.text()));
  page.on('response', (response) => response.status() >= 400 && problems.push(`${response.status()} ${response.url()}`));
});
test.afterEach(() => expect(problems).toEqual([]));

test('has its title, description, icon and sharing image', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Jorvel: get paid, the rest falls into place');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'Jorvel connects USDC and EURC payments on Arc to your workflow app, starting with n8n.',
  );
  await expect(page.locator('.hero-text')).toHaveText('Jorvel connects USDC and EURC payments on Arc to your workflow app, starting with n8n.');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/brand/jorvel-symbol-light.svg');
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', /\/brand\/og-image-1200x630\.png$/);
});

test('has every section, in order', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Get paid.The rest falls into place.');
  await expect(page.getByRole('heading', { level: 2, includeHidden: true })).toHaveText([
    'Three jobs you can hand over.',
    'From first paymentto final receipt.',
    'Watch it happen.',
    'Your moneynever touchesJorvel.',
    'Four ways to use it.',
    'Go first.',
    'You’re onthe list.',
  ]);
  await expect(page.locator('.job')).toHaveCount(3);
  await expect(page.locator(PANELS)).toHaveCount(4);
  await expect(page.locator('.case')).toHaveCount(4);
});

for (const [name, width, links] of [
  ['desktop', 1440, true],
  ['tablet', 1024, true],
  ['narrow tablet', 1000, false],
  ['phone', 390, false],
  ['small phone', 320, false],
])
  test(`${name}: fits the screen, ${links ? 'with' : 'without'} the menu links`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await expect(page.locator('.nav-link').first()).toBeVisible({ visible: links });
    await expect(page.locator('.nav-cta')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });

const navBoxes = (page) =>
  page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const [bar, logo, button, hero] = ['.nav-bar', '.nav-logo svg', '.nav-cta', '.hero'].map(box);
    return {
      logo: [Math.round(logo.width), Math.round(logo.height)],
      buttonHeight: Math.round(button.height),
      // Space around the button inside the bar: above, right and below.
      aroundButton: [button.top - bar.top, bar.right - button.right, bar.bottom - button.bottom].map(Math.round),
      logoToButton: Math.round(button.left - logo.right),
      // Space around the bar inside the hero panel: above, left and right.
      aroundBar: [bar.top - hero.top, bar.left - hero.left, hero.right - bar.right].map(Math.round),
    };
  });

for (const width of [320, 360, 390, 430, 600, 820])
  test(`at ${width}px the menu bar holds a small logo and the button, evenly spaced`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    const nav = await navBoxes(page);
    expect(nav.logo).toEqual([104, 28]);
    expect(nav.buttonHeight).toBe(44); // still big enough to tap
    expect(nav.aroundButton).toEqual([8, 8, 8]);
    expect(nav.aroundBar).toEqual([8, 8, 8]);
    expect(nav.logoToButton).toBeGreaterThanOrEqual(12);
  });

for (const width of [821, 1440])
  test(`at ${width}px the menu bar keeps the full-size logo`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    expect((await navBoxes(page)).logo).toEqual([134, 36]);
  });

for (const [width, height] of [
  [1440, 900],
  [1332, 800],
  [1280, 660],
  [390, 844],
  [360, 640],
])
  test(`at ${width}x${height} the hero text is spaced out and clear of the picture`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    const gaps = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const [title, text, buttons] = ['.hero-title', '.hero-text', '.hero-actions'].map(box);
      // A line of the chain drawn over the picture, which marks where the picture's blocks sit.
      const chain = box(`.flow-${window.innerWidth <= 820 ? 'phone' : 'desktop'} .pulse-2`);
      return { titleToText: text.top - title.bottom, textToButtons: buttons.top - text.bottom, buttonsToChain: chain.top - buttons.bottom };
    });
    expect(gaps.titleToText).toBeGreaterThanOrEqual(22);
    expect(gaps.textToButtons).toBeGreaterThanOrEqual(32);
    expect(gaps.buttonsToChain).toBeGreaterThanOrEqual(64);
  });

const weights = (page, selector) =>
  page.locator(selector).evaluateAll((elements) => [...new Set(elements.map((el) => Number(getComputedStyle(el).fontWeight)))]);

test('sets reading text in the regular weight', async ({ page }) => {
  await page.goto('/');
  for (const selector of [
    '.hero-text',
    '.job-text',
    '.journey-label > span',
    '.demo-text',
    '.money-text',
    '.fact-label',
    '.money-node-label',
    '.case-note',
    '.case-steps li > span:last-child',
    '.pilot-text',
    '.pilot-thanks-text',
    '.field-label',
    '.field-legend',
    '.field-input',
    '.field-error',
    '.radio-option',
    '.footer-tagline',
    '.footer-link',
    '.flow-desktop text > tspan:not(.flow-name)',
  ])
    expect(await weights(page, selector), selector).toEqual([400]);
});

test('keeps headings, names, buttons and the menu bold', async ({ page }) => {
  await page.goto('/');
  for (const [selector, weight] of [
    ['.hero-title', 800],
    ['.section-title', 800],
    ['.job-title', 800],
    ['.case-title', 800],
    ['.journey-label b', 800],
    ['.money-node-label b', 750],
    ['.flow-name', 750],
    ['.footer-heading', 700],
    ['.built-with', 800],
    ['.nav-link', 600],
    ['.nav-cta', 700],
    ['.button-link', 650],
    ['.pilot-submit', 700],
  ])
    expect(await weights(page, selector), selector).toEqual([weight]);
});

test('makes no claim that the product cannot back', async ({ page }) => {
  await page.goto('/');
  const text = await page.locator('.page').textContent();
  for (const claim of [
    '[YOUR', // placeholders
    'No programming',
    '2.4 s', // never measured
    '3 to 4 seconds', // never measured
    'Recorded on', // there is no recording
    'Watch the demo',
    'pay your wallet directly', // pay-per-run earnings go to Circle Gateway first
  ])
    expect(text, claim).not.toContain(claim);
  expect(text).toContain('isn’t released yet');
  await expect(page.locator('.demo-play')).toBeDisabled();
});

test('loads every asset without errors', async ({ page }) => {
  await page.goto('/');
  // Scroll through, so lazy pictures load too.
  for (const id of ['does', 'journey', 'demo', 'money', 'cases', 'pilot']) await scrollToSection(page, id);
  for (const img of await page.locator('img[loading="lazy"]').all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth > 0)).toBe(true);
  }
  await expect
    .poll(() => page.evaluate(() => [...document.images].every((img) => img.complete && img.naturalWidth > 0)))
    .toBe(true);
  expect(await page.evaluate(() => document.fonts.check('800 20px Archivo'))).toBe(true);
  for (const path of ['/brand/og-image-1200x630.png', '/brand/jorvel-symbol-light.svg', '/fonts/OFL.txt'])
    expect((await page.request.get(path)).status(), path).toBe(200);
});

for (const [name, width, file] of [
  ['desktop', 1440, 'hero-desktop.jpg'],
  ['phone', 390, 'hero-phone.jpg'],
])
  test(`${name}: shows the ${file} hero picture`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await expect.poll(() => page.locator('.hero-image').evaluate((img) => img.currentSrc)).toContain(file);
  });

test('underlines the menu link of the section in view', async ({ page }) => {
  await page.goto('/');
  const current = page.locator('.nav-link[aria-current]');
  await expect(current).toHaveCount(0);
  for (const [id, labels] of [
    ['does', ['What it does']],
    ['journey', []], // sections with no link underline nothing
    ['demo', ['Demo']],
    ['cases', []],
    ['pilot', []],
  ]) {
    await scrollToSection(page, id);
    await expect(current, id).toHaveText(labels);
  }
});

test('links only away from the page in its footer, not to sections above it', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.footer-link')).toHaveText(['Docs', 'GitHub']);
  await expect(page.locator('.footer a[href^="#"]')).toHaveCount(0);
});

test('keeps the menu to three links and the button', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.nav nav a')).toHaveText(['What it does', 'Demo', 'Docs', 'Join the pilot']);
});

test('opens the journey panel that is clicked, hovered or tabbed to', async ({ page }) => {
  await page.goto('/');
  await scrollToSection(page, 'journey');
  expect(await openPanel(page)).toEqual(only(2));
  const buttons = page.locator(`${PANELS} button`);
  await buttons.nth(0).click();
  expect(await openPanel(page)).toEqual(only(0));
  expect(await expandedPanel(page)).toEqual(only(0));
  await page.locator(PANELS).nth(3).hover();
  expect(await openPanel(page)).toEqual(only(3));
  await buttons.nth(0).focus();
  await page.keyboard.press('Tab');
  expect(await openPanel(page)).toEqual(only(1));
  expect(await expandedPanel(page)).toEqual(only(1));
});

test('slides each headline up when its section arrives', async ({ page }) => {
  await page.goto('/');
  const journey = page.locator('#journey');
  await expect(journey).toHaveClass(/is-waiting/);
  await scrollToSection(page, 'journey');
  await expect(journey).toHaveClass(/is-revealed/);
  await expect(journey).not.toHaveClass(/is-waiting/);
});

test('pins the "Three jobs" scene and moves it with the scroll', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.page')).toHaveClass(/is-pinned/);
  await scrollToSection(page, 'journey'); // past the end of the scene
  await expect(page.locator('.job').nth(2)).toHaveCSS('opacity', '1');
  await expect(page.locator('.job').nth(0)).toHaveCSS('opacity', '0');
});

test('with reduced motion, stacks the jobs and hides nothing', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('.page')).not.toHaveClass(/is-pinned/);
  await expect(page.locator('.is-waiting')).toHaveCount(0);
  for (const job of await page.locator('.job').all()) await expect(job).toHaveCSS('opacity', '1');
});

// `|| 0` turns the -0 that rounding can give into 0.
const sectionTop = (page, id) => page.evaluate((t) => Math.round(document.getElementById(t).getBoundingClientRect().top) || 0, id);
const scrollPosition = (page) => page.evaluate(() => Math.round(window.scrollY));
const wired = (page) => expect(page.locator('.page')).toHaveClass(/is-pinned/);

test.describe('links to a section', () => {
  for (const [id, top] of [
    ['does', 0],
    ['journey', 0],
    ['demo', 0],
    ['money', 0],
    ['cases', 0],
    ['pilot', 12],
  ])
    test(`a link straight to #${id} lands on it`, async ({ page }) => {
      await page.goto(`/#${id}`);
      await wired(page);
      await expect.poll(() => sectionTop(page, id)).toBe(top);
    });

  test('lands at the end of the page on a screen too tall to put #pilot at the top', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1800 });
    await page.goto('/#pilot');
    await wired(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight - Math.round(scrollY))).toBe(0);
    expect(await sectionTop(page, 'pilot')).toBeGreaterThan(12);
  });

  test('keeps the reading position on reload', async ({ page }) => {
    await page.goto('/#cases');
    await wired(page);
    await page.evaluate(() => scrollBy({ top: 300, behavior: 'instant' }));
    const before = await scrollPosition(page);
    await page.reload();
    await wired(page);
    await expect.poll(() => scrollPosition(page)).toBe(before);
  });

  test('does not pull back a visitor who scrolled before the script ran', async ({ page }) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route('**/_next/static/**/*.js', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto('/#cases', { waitUntil: 'commit' });
    await expect.poll(() => sectionTop(page, 'cases').catch(() => null)).toBe(0);
    await page.evaluate(() => scrollTo({ top: 200, behavior: 'instant' }));
    release();
    await wired(page);
    await page.waitForTimeout(300);
    expect(await scrollPosition(page)).toBe(200);
  });

  for (const hash of ['#nothing-here', '#', '#%E2%9C%93'])
    test(`ignores the address ending in "${hash}"`, async ({ page }) => {
      await page.goto(`/${hash}`);
      await wired(page);
      expect(await scrollPosition(page)).toBe(0);
    });
});
