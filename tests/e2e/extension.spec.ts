import { readFileSync } from 'node:fs';
import {
  CREATOR_URL,
  expect,
  KEMONO_POST_URL,
  POST_URL,
  recordedDownloads,
  test,
} from './fixtures';

test.describe('in-page panel', () => {
  test("lists a post's files and downloads the selection", async ({ context, worker }) => {
    const page = await context.newPage();
    await page.goto(POST_URL);
    const ui = page.locator('pawchive-downloader');
    const fab = ui.locator('button.fab');
    await expect(fab).toBeVisible();
    await fab.click();

    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await expect(
      panel.getByText('[RE4R] EARLY ACCESS: Neverness to Everness - Elyms'),
    ).toBeVisible();
    await expect(panel.locator('.tile')).toHaveCount(5);
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();

    // Keep only the archive.
    await panel.getByRole('button', { name: 'Archives 1' }).click();
    await expect(panel.locator('.tile')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Invert selection' }).click();
    await panel.getByRole('checkbox', { name: /Save post text/ }).click();
    await panel.locator('.tile').first().click();
    await panel.getByRole('button', { name: 'Download 1 file' }).click();
    await expect(ui.getByText('Added 1 file to the queue')).toBeVisible();

    await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(1);
    const [download] = await recordedDownloads(worker);
    expect(download!.url).toMatch(/^https:\/\/n4\.pawchive\.pw\/data\/280\/57\//);
    expect(download!.filename).toBe(
      'Pawchive/Histy (patreon)/2026-11-17 [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms [175580645]/04_Neverness to Everness - Elyms.rar',
    );
  });

  test('an ad that takes the first press on the page does not get those on the panel', async ({
    context,
  }) => {
    // As the ads on the sites do: the first press goes to them and nobody else.
    const ad = `<script>
      window.heard = [];
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
        window.addEventListener(type, (event) => {
          window.heard.push(type);
          event.preventDefault();
          event.stopImmediatePropagation();
        }, true);
    </script>`;
    await context.route(POST_URL, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>Post</title>${ad}</head><body></body></html>`,
      }),
    );
    const page = await context.newPage();
    const heard = () => page.evaluate(() => (window as unknown as { heard: string[] }).heard);
    await page.goto(POST_URL);
    const ui = page.locator('pawchive-downloader');
    await ui.locator('button.fab').click();
    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await expect(panel.locator('.tile')).toHaveCount(5);
    const text = panel.getByRole('checkbox', { name: /Save post text/ });
    await expect(text).toBeChecked();
    await text.click();
    await expect(text).not.toBeChecked();
    expect(await heard()).toEqual([]);
    // The page keeps its own presses.
    await page.mouse.click(20, 20);
    expect(await heard()).toContain('click');
  });

  test('tooltips in the panel are not cut off by it', async ({ context }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1100, height: 760 });
    await page.goto(POST_URL);
    const ui = page.locator('pawchive-downloader');
    await ui.locator('button.fab').click();
    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await expect(panel.locator('.tile')).toHaveCount(5);
    // The rightmost button with a tooltip, against the window's edge.
    const anchors = panel.locator('[data-tip]');
    let anchor = anchors.first();
    let right = -1;
    for (let i = 0; i < (await anchors.count()); i++) {
      const b = await anchors.nth(i).boundingBox();
      if (b && b.x + b.width > right) {
        right = b.x + b.width;
        anchor = anchors.nth(i);
      }
    }
    await anchor.hover();
    const tip = ui.locator('.tooltip.visible');
    await expect(tip).toHaveText((await anchor.getAttribute('data-tip')) ?? '');
    const box = (await tip.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(1100);
    expect(box.x).toBeGreaterThanOrEqual(0);
    // Floats outside the panel's scroll area rather than inside it.
    const style = await tip.evaluate((el) => getComputedStyle(el).position);
    expect(style).toBe('fixed');
  });

  test('selects posts on a creator page and loads the post list', async ({ context }) => {
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    const ui = page.locator('pawchive-downloader');
    await ui.locator('button.fab').click();
    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();

    // Selection boxes on the site's own cards.
    await panel.getByRole('switch', { name: 'Select posts on the page' }).click();
    await page.locator('article.post-card').nth(0).click();
    await page
      .locator('article.post-card')
      .nth(2)
      .click({ modifiers: ['Shift'] });
    await expect(panel.getByText('3 selected')).toBeVisible();
    await expect(page.locator('article.post-card.pdl-selected')).toHaveCount(3);

    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.getByText('Posts selected: 2 of 2, files: 10')).toBeVisible();
    await panel.getByRole('button', { name: 'Filters' }).click();
    await panel.getByRole('checkbox', { name: 'Only posts with files' }).click();
    await expect(panel.getByText('Posts selected: 2 of 3, files: 10')).toBeVisible();
  });

  test('finds posts without a title by the "Untitled" they are listed as', async ({ context }) => {
    const post = JSON.parse(readFileSync('tests/fixtures/post-full.json', 'utf8'));
    await context.route(
      (url) => url.hostname === 'pawchive.pw' && url.pathname.endsWith('/posts'),
      (route) =>
        route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify(
            Number(new URL(route.request().url()).searchParams.get('o') ?? 0) > 0
              ? []
              : [
                  { ...post, id: '501', title: '' },
                  { ...post, id: '502', title: 'Named post' },
                ],
          ),
        }),
    );
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    const ui = page.locator('pawchive-downloader');
    await ui.locator('button.fab').click();
    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await panel.getByRole('button', { name: 'Load posts' }).click();
    const rows = panel.locator('.post-row');
    await expect(rows).toHaveCount(2);
    await panel.getByPlaceholder('Filter by title or ID').fill('untitled');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Untitled');
    await panel.getByPlaceholder('Filter by title or ID').fill('502');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Named post');
  });
});

test.describe('extension pages', () => {
  test('dashboard navigation and live language switching', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/options.html#settings`);
    await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();

    await page.getByRole('combobox', { name: 'Language' }).selectOption('de');
    await expect(page.getByRole('heading', { name: 'Einstellungen', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'Verlauf' }).click();
    await expect(page.getByRole('heading', { name: 'Verlauf', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'Einstellungen' }).click();
    await page.getByRole('combobox', { name: 'Sprache' }).selectOption('en');
    await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  });

  test('theme choice applies to the page', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/options.html#settings`);
    await page.getByRole('button', { name: 'Light' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });

  test('a hand-drawn look redraws every surface and Standard brings it back', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/options.html#settings`);
    const html = page.locator('html');
    await expect(page.locator('main svg.hand:not(.mini *)')).toHaveCount(0);
    await page.getByRole('button', { name: 'Riso print' }).click();
    await expect(html).toHaveAttribute('data-look', 'riso');
    await expect(html).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('#app')).toHaveAttribute('data-look', 'riso');
    await expect(
      page.getByText('Riso print brings its own colors.', { exact: false }),
    ).toBeVisible();
    expect(await page.locator('main svg.hand:not(.mini *)').count()).toBeGreaterThan(5);

    // The in-page panel and the popup follow the setting.
    const site = await context.newPage();
    await site.goto(POST_URL);
    const ui = site.locator('pawchive-downloader');
    const shell = ui.locator('#pdl-shell');
    await expect(shell).toHaveAttribute('data-look', 'riso');
    await ui.locator('button.fab').click();
    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await expect(panel.locator('.tile')).toHaveCount(5);
    expect(await panel.locator('svg.hand').count()).toBeGreaterThan(5);
    // Riso draws the tiles with its blue ink.
    await expect(panel.locator('.tile').first()).toHaveCSS('border-top-color', 'rgb(36, 26, 124)');
    // Shades of the accent come from the look's accent inside the page's shadow root too.
    expect(
      await shell.evaluate((el) => getComputedStyle(el).getPropertyValue('--accent-softer')),
    ).toContain('#33259c');
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(popup.locator('html')).toHaveAttribute('data-look', 'riso');

    await page.getByRole('button', { name: 'Neon' }).click();
    await expect(html).toHaveAttribute('data-look', 'neon');
    // The Standard swatch shows the plain outline whatever look is on.
    const standard = page.getByRole('button', { name: 'Standard' });
    await expect(standard.locator('svg')).toHaveCount(1);
    await expect(standard.locator('svg.hand')).toHaveCount(0);
    await expect(html).toHaveAttribute('data-theme', 'midnight');
    await expect(shell).toHaveAttribute('data-look', 'neon');
    await standard.click();
    await expect(html).toHaveAttribute('data-look', 'standard');
    await expect(page.locator('main svg.hand:not(.mini *)')).toHaveCount(0);
    await expect(shell).toHaveAttribute('data-look', 'standard');
    await expect(panel.locator('svg.hand')).toHaveCount(0);
    await expect(popup.locator('html')).toHaveAttribute('data-look', 'standard');
  });

  test('tooltips float above everything and stay inside the window', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 900, height: 700 });
    await page.goto(`chrome-extension://${extensionId}/options.html#settings`);
    const anchor = page.locator('[data-tip]').first();
    // Scrolling hides tooltips: bring the anchor into view and let the scroll
    // event pass before pointing at it.
    await anchor.scrollIntoViewIfNeeded();
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await anchor.hover();
    const tip = page.locator('.tooltip.visible');
    await expect(tip).toHaveText((await anchor.getAttribute('data-tip')) ?? '');
    const box = (await tip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(900);
  });

  test('popup shows the empty state off site', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(page.getByText('Pawchive Downloader').first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Downloads' })).toBeVisible();
  });
});

test.describe('Kemono', () => {
  test('works on Kemono with its links tab, and saves into the Kemono folder', async ({
    context,
    worker,
  }) => {
    const page = await context.newPage();
    await page.goto(KEMONO_POST_URL);
    const ui = page.locator('pawchive-downloader');
    await ui.locator('button.fab').click();
    const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
    await expect(panel.getByText('Kemono set')).toBeVisible();
    // The creator, the service and the site are shown separately.
    await expect(panel.getByText(/Kemo, fanbox, Kemono/)).toBeVisible();

    // Outside links and passwords have their own tab.
    await panel.getByRole('radio', { name: /1 link/ }).click();
    await expect(panel.getByText('https://mega.nz/folder/abc#key')).toBeVisible();
    await expect(panel.getByText('cat123')).toBeVisible();
    await panel.getByRole('radio', { name: /\d+ files/ }).click();

    await panel.getByRole('button', { name: 'Archives 1' }).click();
    await panel.getByRole('button', { name: 'Invert selection' }).click();
    await panel.locator('.tile').first().click();
    await panel.getByRole('button', { name: 'Download 1 file' }).click();
    // The media server answers in this mock; if the check ever times out
    // offline, queue the full files anyway.
    const dialog = ui.getByRole('dialog');
    const queued = ui.getByText(/Added 1 file to the queue/);
    await expect(dialog.or(queued)).toBeVisible({ timeout: 15_000 });
    if (await dialog.isVisible())
      await dialog.getByRole('button', { name: /Queue the full files/ }).click();

    await expect
      .poll(async () => (await recordedDownloads(worker)).map((d) => d.filename).join('\n'))
      .toContain('Kemono/Kemo (fanbox)/');
    const downloads = await recordedDownloads(worker);
    const file = downloads.find((d) => d.filename.endsWith('.rar'));
    expect(file?.url).toMatch(/^https:\/\/kemono\.cr\/data\//);
    // links.txt is saved next to it.
    expect(downloads.some((d) => d.filename.endsWith('/links.txt'))).toBe(true);
  });
});
