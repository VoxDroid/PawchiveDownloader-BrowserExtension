import type { BrowserContext, Locator, Page, Route, Worker } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CREATOR_URL,
  expect,
  KEMONO_POST_URL,
  POST_URL,
  recordedDownloads,
  test,
} from './fixtures';

/**
 * End-to-end flows of the in-page panel: post, creator and card features,
 * the activity list, and how the panel copes with errors. Everything runs
 * against the mocked sites of fixtures.ts; downloads are recorded, never
 * written.
 */

// The service worker's `chrome` global, as far as these tests use it.
interface Store {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
interface FakeItem {
  id: number;
  state: string;
}
declare const chrome: {
  downloads: {
    download: (options: { url: string; filename: string }) => Promise<number>;
    search: (query: { id?: number }) => Promise<unknown[]>;
    erase: (query: unknown) => Promise<number[]>;
    cancel: (id: number) => Promise<void>;
  };
  storage: { sync: Store; local: Store };
  alarms: { get: (name: string) => Promise<unknown> };
  runtime: { sendMessage: (message: unknown, ...rest: unknown[]) => Promise<unknown> };
  tabs: {
    query: (query: { url: string }) => Promise<Array<{ id?: number }>>;
    sendMessage: (tabId: number, message: unknown) => Promise<unknown>;
  };
};
/** What fakeDownloads keeps on the service worker's global object. */
interface FakeState {
  __downloads: Array<{ url: string; filename: string }>;
  __fake: { hold: boolean; fail: string | null; items: Map<number, FakeItem> };
  __zipSpecs: Array<{ entries: Array<{ name: string; url?: string; text?: string }> }>;
}

const POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as Record<
  string,
  unknown
>;
const API = 'https://pawchive.pw/api/v1/patreon/user/2581747';
const POST_TITLE = '[RE4R] EARLY ACCESS: Neverness to Everness - Elyms';
const FOLDER =
  'Pawchive/Histy (patreon)/2026-11-17 [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms [175580645]';
const ARCHIVE =
  'Pawchive/Histy (patreon)/Histy - 2026-11-17 [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms [175580645].zip';
const PNG_DATA =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// ------------------------------------------------------------------ helpers

/**
 * Downloads that finish (or stay running, or fail) like real ones would.
 * The fixture only records chrome.downloads.download; the engine then asks
 * chrome.downloads.search how the download went, finds nothing and counts
 * it as cancelled. This answers "complete" (or "in progress" while held),
 * and rejects downloads whose URL matches `fail`, still recording them.
 */
async function fakeDownloads(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const g = globalThis as unknown as FakeState;
    const items = new Map<number, FakeItem>();
    g.__fake = { hold: false, fail: null, items };
    let next = 5000;
    chrome.downloads.download = async (options) => {
      g.__downloads.push(options);
      if (g.__fake.fail && new RegExp(g.__fake.fail).test(options.url))
        throw new Error('Download failed: NETWORK_FAILED');
      const id = next++;
      items.set(id, { id, state: g.__fake.hold ? 'in_progress' : 'complete' });
      return id;
    };
    chrome.downloads.search = async (query) =>
      [...items.values()]
        .filter((item) => query.id === undefined || item.id === query.id)
        .map((item) => ({
          id: item.id,
          state: item.state,
          bytesReceived: 100,
          totalBytes: 100,
          exists: true,
        }));
    chrome.downloads.erase = async () => [];
    chrome.downloads.cancel = async (id) => {
      const item = items.get(id);
      if (item) item.state = 'interrupted';
    };
  });
}

/** Changes how the fake downloads behave from now on. */
async function setFake(worker: Worker, patch: { hold?: boolean; fail?: string | null }) {
  await worker.evaluate((p) => {
    Object.assign((globalThis as unknown as FakeState).__fake, p);
  }, patch);
}

/**
 * ZIP archives are built in Chrome's offscreen document, which Playwright
 * does not see, so its requests would bypass the mocked sites. Every file
 * the archive asks for is swapped for a tiny data: URL before the request
 * leaves the service worker; the spec as planned is kept for checking.
 */
async function offlineZip(worker: Worker): Promise<void> {
  await worker.evaluate((png) => {
    const g = globalThis as unknown as FakeState;
    g.__zipSpecs = [];
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message: unknown, ...rest: unknown[]) => {
      const msg = message as {
        target?: string;
        type?: string;
        spec?: FakeState['__zipSpecs'][number];
      };
      if (msg?.target === 'offscreen' && msg.type === 'zip:run' && msg.spec) {
        g.__zipSpecs.push(JSON.parse(JSON.stringify(msg.spec)));
        const entries = msg.spec.entries.map((e) => (e.url ? { ...e, url: png } : e));
        return send({ ...msg, spec: { ...msg.spec, entries } }, ...rest);
      }
      return send(message, ...rest);
    };
  }, PNG_DATA);
}

async function zipSpecs(worker: Worker): Promise<FakeState['__zipSpecs']> {
  return worker.evaluate(() => (globalThis as unknown as FakeState).__zipSpecs);
}

/**
 * Changes settings the way the dashboard does, once the background has
 * started (it sets its alarms then), so each test starts from a settled
 * extension. The last test covers a change made during startup.
 */
async function setSettings(worker: Worker, patch: Record<string, unknown>): Promise<void> {
  await backgroundReady(worker);
  await worker.evaluate(async (p) => {
    const { settings = {} } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...(settings as object), ...p } });
  }, patch);
}

async function backgroundReady(worker: Worker): Promise<void> {
  await expect
    .poll(() => worker.evaluate(async () => Boolean(await chrome.alarms.get('watch-check'))))
    .toBe(true);
}

async function localValue(worker: Worker, key: string): Promise<unknown> {
  return worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
}

/** Sends a message from the background to every Pawchive tab. */
async function tellTabs(worker: Worker, message: { type: string }): Promise<void> {
  await worker.evaluate(async (m) => {
    for (const tab of await chrome.tabs.query({ url: 'https://pawchive.pw/*' }))
      if (tab.id !== undefined) await chrome.tabs.sendMessage(tab.id, m);
  }, message);
}

async function filenames(worker: Worker): Promise<string[]> {
  return (await recordedDownloads(worker)).map((d) => d.filename);
}

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** Answers the API for one post of Histy with `body`. */
async function servePost(context: BrowserContext, postId: string, body: unknown): Promise<void> {
  await context.route(new RegExp(`/api/v1/patreon/user/2581747/post/${postId}$`), (route) =>
    json(route, body),
  );
}

function panelOf(page: Page) {
  const ui = page.locator('pawchive-downloader');
  return { ui, panel: ui.getByRole('complementary', { name: 'Pawchive Downloader' }) };
}

async function openPanel(page: Page, url: string) {
  await page.goto(url);
  const { ui, panel } = panelOf(page);
  await ui.locator('button.fab').click();
  await expect(panel).toBeVisible();
  return { ui, panel };
}

async function openPost(context: BrowserContext, url = POST_URL) {
  const page = await context.newPage();
  const { ui, panel } = await openPanel(page, url);
  return { page, ui, panel };
}

async function openCreator(context: BrowserContext, url = CREATOR_URL) {
  const page = await context.newPage();
  const { ui, panel } = await openPanel(page, url);
  return { page, ui, panel };
}

/** The job's card in the panel's activity list. */
function jobCard(panel: Locator, title: string | RegExp): Locator {
  return panel
    .locator('section.jobs article.job')
    .filter({ has: panel.page().locator('.title', { hasText: title }) });
}

async function expectStatus(card: Locator, status: string): Promise<void> {
  await expect(card.locator('.status')).toHaveText(status, { timeout: 30_000 });
}

// -------------------------------------------------------------- post page

test.describe('post page', () => {
  test('file type chips filter the grid and selection tools act on the files shown', async ({
    context,
  }) => {
    const { panel } = await openPost(context);
    const tiles = panel.locator('.tile');
    await expect(tiles).toHaveCount(5);
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();
    const images = panel.getByRole('button', { name: 'Images 3' });
    const videos = panel.getByRole('button', { name: 'Videos 1' });
    const archives = panel.getByRole('button', { name: 'Archives 1' });
    await expect(archives).toBeVisible();

    // Chips add up: images, then videos too.
    await images.click();
    await expect(images).toHaveAttribute('aria-pressed', 'true');
    await expect(tiles).toHaveCount(3);
    await videos.click();
    await expect(tiles).toHaveCount(4);

    // "Select none" only touches what is shown: the archive stays picked.
    await panel.getByRole('button', { name: 'Select none' }).click();
    await expect(panel.getByText('1 of 5 selected')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Download 1 file' })).toBeVisible();
    await panel.getByRole('button', { name: 'Select all' }).click();
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();

    // Invert works on the whole post, hidden files included.
    await panel.getByRole('button', { name: 'Invert selection' }).click();
    await expect(panel.getByText('0 of 5 selected')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Save post text only' })).toBeEnabled();

    await images.click();
    await videos.click();
    await expect(tiles).toHaveCount(5);
    await expect(images).toHaveAttribute('aria-pressed', 'false');

    // Click one, shift-click another: the range in between.
    await tiles.nth(0).click();
    await expect(tiles.nth(0)).toHaveAttribute('aria-selected', 'true');
    await tiles.nth(3).click({ modifiers: ['Shift'] });
    await expect(panel.getByText('4 of 5 selected')).toBeVisible();
    await expect(tiles.nth(4)).toHaveAttribute('aria-selected', 'false');
    await panel.getByRole('button', { name: 'Invert selection' }).click();
    await expect(panel.getByText('1 of 5 selected')).toBeVisible();
    await expect(tiles.nth(4)).toHaveAttribute('aria-selected', 'true');
    // Keyboard selection on a focused tile.
    await tiles.nth(4).focus();
    await tiles.nth(4).press('Space');
    await expect(panel.getByText('0 of 5 selected')).toBeVisible();
  });

  test('with no file picked and the text unticked there is nothing to save', async ({
    context,
    worker,
  }) => {
    const { ui, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Select none' }).click();
    await panel.getByRole('checkbox', { name: /Save post text/ }).click();
    await expect(panel.getByRole('checkbox', { name: /Save post text/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await panel.getByRole('button', { name: 'Save post text only' }).click();
    await expect(
      ui.getByText('Pick a file or tick Save post text: there is nothing to save.'),
    ).toBeVisible();
    await expect(panel.locator('section.jobs')).toHaveCount(0);
    expect(await recordedDownloads(worker)).toHaveLength(0);
  });

  test('the Text tab shows the post text and tags, and copies it', async ({ context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: 'https://pawchive.pw',
    });
    const { page, ui, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await expect(panel.getByRole('radio', { name: '5 files' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await panel.getByRole('radio', { name: 'Text', exact: true }).click();
    await expect(panel.locator('.tile')).toHaveCount(0);
    const text = panel.locator('pre');
    await expect(text).toContainText(
      'This mod replaces Leon with Elyms from Neverness to Everness.',
    );
    await expect(text).toContainText('Mod by me (Histy).');
    await expect(panel.locator('.tags span', { hasText: 'mod' })).toBeVisible();
    await expect(panel.locator('.tags span', { hasText: 're4' })).toBeVisible();

    await panel.getByRole('button', { name: 'Copy' }).click();
    await expect(ui.getByText('Copied to clipboard')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      'This mod replaces Leon',
    );
    // Back to the files, the selection is as it was.
    await panel.getByRole('radio', { name: '5 files' }).click();
    await expect(panel.locator('.tile')).toHaveCount(5);
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();
  });

  test('downloads every file and the text, then marks the files as saved', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const { ui, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();

    const card = jobCard(panel, POST_TITLE);
    await expectStatus(card, 'Completed');
    await expect(card).toContainText('6 of 6 done');
    expect((await filenames(worker)).sort()).toEqual(
      [
        `${FOLDER}/01_Screenshot (1790).png`,
        `${FOLDER}/02_Screenshot (1793).png`,
        `${FOLDER}/03_word.png`,
        `${FOLDER}/04_Neverness to Everness - Elyms.rar`,
        `${FOLDER}/05_trailer.mp4`,
        `${FOLDER}/content.txt`,
      ].sort(),
    );
    const downloads = await recordedDownloads(worker);
    expect(downloads.find((d) => d.filename.endsWith('.mp4'))?.url).toMatch(
      /^https:\/\/n2\.pawchive\.pw\/data\/2aa\/11\/.+\.mp4\?f=trailer\.mp4$/,
    );
    expect(downloads.find((d) => d.filename.endsWith('content.txt'))?.url).toMatch(/^data:text/);

    // Every tile now says it was saved; hiding saved files empties the grid.
    await expect(panel.locator('.tile .tag.ok')).toHaveCount(5);
    await expect(panel.locator('.tile .tag.ok').first()).toHaveText('Saved');
    const hide = panel.getByRole('button', { name: 'Hide files already downloaded' });
    await hide.click();
    await expect(hide).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.locator('.tile')).toHaveCount(0);
    await hide.click();
    await expect(panel.locator('.tile')).toHaveCount(5);
  });

  test('a second download with "Skip files I already have" skips the saved files', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    const skip = panel.getByRole('checkbox', { name: /Skip files I already have/ });
    await expect(skip).toHaveAttribute('aria-checked', 'true');
    const download = panel.getByRole('button', { name: 'Download 5 files' });
    await download.click();
    await expectStatus(jobCard(panel, POST_TITLE).first(), 'Completed');
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(6);
    await expect(panel.locator('.tile .tag.ok')).toHaveCount(5);

    // Same files again: all skipped, nothing downloaded, not even the text.
    await download.click();
    const cards = jobCard(panel, POST_TITLE);
    await expect(cards).toHaveCount(2);
    const second = cards.first();
    await expectStatus(second, 'Completed');
    await expect(second).toContainText('0 of 5 done');
    await expect(second).toContainText('5 skipped');
    expect(await recordedDownloads(worker)).toHaveLength(6);

    // Without skipping, they download again.
    await skip.click();
    await expect(skip).toHaveAttribute('aria-checked', 'false');
    await download.click();
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(12);
    await expectStatus(jobCard(panel, POST_TITLE).first(), 'Completed');
    await expect(jobCard(panel, POST_TITLE).first()).toContainText('6 of 6 done');
  });

  test('ZIP mode saves one archive named after the post, with videos next to it', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await offlineZip(worker);
    const { ui, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    const zip = panel.getByRole('radio', { name: 'ZIP archive' });
    await zip.click();
    await expect(zip).toHaveAttribute('aria-checked', 'true');
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();

    const card = jobCard(panel, POST_TITLE);
    await expectStatus(card, 'Completed');
    await expect(card.locator('.sub')).toContainText('ZIP');
    const downloads = await recordedDownloads(worker);
    const archives = downloads.filter((d) => d.filename.endsWith('.zip'));
    expect(archives).toHaveLength(1);
    expect(archives[0]!.filename).toBe(ARCHIVE);
    expect(archives[0]!.url).toMatch(/^blob:chrome-extension:\/\//);
    // Videos are saved separately by default (zipVideosSeparately).
    expect(downloads.map((d) => d.filename).sort()).toEqual(
      [ARCHIVE, `${FOLDER}/05_trailer.mp4`].sort(),
    );
    const [spec] = await zipSpecs(worker);
    expect(spec!.entries.map((e) => e.name).sort()).toEqual(
      [
        '01_Screenshot (1790).png',
        '02_Screenshot (1793).png',
        '03_word.png',
        '04_Neverness to Everness - Elyms.rar',
        'content.txt',
      ].sort(),
    );
  });

  test('a text-only post says it has no files and saves only its text', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await servePost(context, '175000001', {
      ...POST,
      id: '175000001',
      title: 'Text only',
      file: {},
      attachments: [],
    });
    const { ui, panel } = await openPost(
      context,
      'https://pawchive.pw/patreon/user/2581747/post/175000001',
    );
    await expect(panel.getByText('This post has no files')).toBeVisible();
    await expect(panel.getByText('You can still save its text.')).toBeVisible();
    await expect(panel.getByRole('radio', { name: '0 files' })).toBeVisible();
    await expect(panel.locator('.tile')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: /^(Images|Videos|Archives)/ })).toHaveCount(0);
    const save = panel.getByRole('button', { name: 'Save post text only' });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(ui.getByText('Added 0 files to the queue')).toBeVisible();
    await expectStatus(jobCard(panel, 'Text only'), 'Completed');
    expect(await filenames(worker)).toEqual([
      'Pawchive/Histy (patreon)/2026-11-17 Text only [175000001]/content.txt',
    ]);
  });

  test('a post with neither files nor text has nothing to download', async ({
    context,
    worker,
  }) => {
    await servePost(context, '175000002', {
      ...POST,
      id: '175000002',
      title: 'Empty post',
      content: '',
      tags: [],
      file: {},
      attachments: [],
    });
    const { panel } = await openPost(
      context,
      'https://pawchive.pw/patreon/user/2581747/post/175000002',
    );
    await expect(panel.getByText('This post has no files')).toBeVisible();
    await expect(panel.getByText('You can still save its text.')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Save post text only' })).toBeDisabled();
    // No text to save: the option is not offered.
    await expect(panel.getByRole('checkbox', { name: /Save post text/ })).toHaveCount(0);
    await panel.getByRole('radio', { name: 'Text', exact: true }).click();
    await expect(panel.getByText('This post has no text')).toBeVisible();
    expect(await recordedDownloads(worker)).toHaveLength(0);
  });

  test('the star adds the post to favorites and takes it off again', async ({
    context,
    worker,
  }) => {
    const { page, ui, panel } = await openPost(context);
    const add = panel.getByRole('button', { name: 'Add to favorites' });
    await add.click();
    await expect(ui.getByText('Added to favorites')).toBeVisible();
    const remove = panel.getByRole('button', { name: 'Remove from favorites' });
    await expect(remove).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(async () => (await localValue(worker, 'favorites')) as Array<{ title: string }>)
      .toEqual([
        expect.objectContaining({
          kind: 'post',
          service: 'patreon',
          creatorId: '2581747',
          postId: '175580645',
          title: POST_TITLE,
        }),
      ]);

    // Still a favorite after a reload.
    await page.reload();
    const again = panelOf(page);
    await again.ui.locator('button.fab').click();
    await again.panel.getByRole('button', { name: 'Remove from favorites' }).click();
    await expect(again.ui.getByText('Removed from favorites')).toBeVisible();
    await expect(again.panel.getByRole('button', { name: 'Add to favorites' })).toBeVisible();
    await expect.poll(() => localValue(worker, 'favorites')).toEqual([]);
  });

  test('the categories setting decides what is picked at first and what a quick download takes', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await setSettings(worker, { categories: { archive: false } });
    const { ui, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await expect(panel.getByText('4 of 5 selected')).toBeVisible();
    await expect(panel.locator('.tile[title="Neverness to Everness - Elyms.rar"]')).toHaveAttribute(
      'aria-selected',
      'false',
    );

    // The keyboard shortcut's quick download (sent by the background).
    await tellTabs(worker, { type: 'panel:quick-download' });
    await expect(ui.getByText('Added 4 files to the queue')).toBeVisible();
    await expectStatus(jobCard(panel, POST_TITLE), 'Completed');
    const names = await filenames(worker);
    expect(names).toHaveLength(5);
    expect(names.some((n) => n.endsWith('.rar'))).toBe(false);
    expect(names).toContain(`${FOLDER}/content.txt`);
  });

  test('a very long title stays inside the panel on a narrow screen', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const title = `${'An extraordinarily long post title that keeps going '.repeat(8)}END`;
    await servePost(context, '175580645', { ...POST, title });
    const page = await context.newPage();
    await page.setViewportSize({ width: 360, height: 720 });
    const { panel } = await openPanel(page, POST_URL);
    const heading = panel.locator('h2.title');
    await expect(heading).toHaveAttribute('title', title);
    // Once it has slid in, the panel fits the window.
    await expect
      .poll(async () => {
        const b = (await panel.boundingBox())!;
        return b.x >= 0 && b.x + b.width <= 360;
      })
      .toBe(true);
    const box = (await panel.boundingBox())!;
    // Clamped to two lines, not pushing the files out of view.
    const headingBox = (await heading.boundingBox())!;
    expect(headingBox.x + headingBox.width).toBeLessThanOrEqual(box.x + box.width);
    expect(headingBox.height).toBeLessThan(80);
    await expect(panel.locator('.tile').first()).toBeVisible();
    const button = panel.getByRole('button', { name: 'Download 5 files' });
    const buttonBox = (await button.boundingBox())!;
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(box.x + box.width);
    const overflow = await panel.locator('.view').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    // The saved folder name is shortened to something a disk accepts.
    await button.click();
    await panel.getByRole('button', { name: /^Activity/ }).click();
    const card = jobCard(panel, /An extraordinarily long post title/);
    await expectStatus(card, 'Completed');
    const cardBox = (await card.boundingBox())!;
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(box.x + box.width);
    for (const name of await filenames(worker))
      for (const segment of name.split('/')) expect(segment.length).toBeLessThanOrEqual(255);
  });
});

// ----------------------------------------------------------- the activity

test.describe('activity in the panel', () => {
  test('a job can be paused and resumed, and then finishes', async ({ context, worker }) => {
    await fakeDownloads(worker);
    await setFake(worker, { hold: true });
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    const card = jobCard(panel, POST_TITLE);
    await expectStatus(card, 'Downloading');
    await expect(panel.locator('.jobs-toggle .count')).toHaveText('1');

    await card.getByRole('button', { name: 'Pause' }).click();
    await expectStatus(card, 'Paused');
    await expect(card.getByRole('button', { name: 'Pause' })).toHaveCount(0);
    const before = (await recordedDownloads(worker)).length;

    await setFake(worker, { hold: false });
    await card.getByRole('button', { name: 'Resume' }).click();
    await expectStatus(card, 'Completed');
    await expect(card).toContainText('6 of 6 done');
    expect((await recordedDownloads(worker)).length).toBeGreaterThan(before);
    // Nothing live any more: the count is gone, the finished job stays a while.
    await expect(panel.locator('.jobs-toggle .count')).toHaveCount(0);
  });

  test('a job can be cancelled and then removed from the list', async ({ context, worker }) => {
    await fakeDownloads(worker);
    await setFake(worker, { hold: true });
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    const card = jobCard(panel, POST_TITLE);
    await expectStatus(card, 'Downloading');
    await card.getByRole('button', { name: 'Cancel' }).click();
    await expectStatus(card, 'Cancelled');
    await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible();
    await card.getByRole('button', { name: 'Remove' }).click();
    await expect(card).toHaveCount(0);
    await expect(panel.locator('section.jobs')).toHaveCount(0);
  });

  test('the activity list folds away', async ({ context, worker }) => {
    await fakeDownloads(worker);
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    const toggle = panel.getByRole('button', { name: /Activity/ });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expectStatus(jobCard(panel, POST_TITLE), 'Completed');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(panel.locator('section.jobs article.job')).toHaveCount(0);
    await toggle.click();
    await expect(panel.locator('section.jobs article.job')).toHaveCount(1);
  });

  test('clicking Download again while the job runs does not queue it twice', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await setFake(worker, { hold: true });
    const { ui, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    const download = panel.getByRole('button', { name: 'Download 5 files' });
    await download.click();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();
    await expectStatus(jobCard(panel, POST_TITLE), 'Downloading');
    await download.click();
    await expect(ui.getByText('This download is already in the queue.')).toBeVisible();
    await expect(jobCard(panel, POST_TITLE)).toHaveCount(1);
  });

  test('a failed download marks the job failed, and Retry gets the file', async ({
    context,
    worker,
  }) => {
    await setSettings(worker, { maxRetries: 0 });
    await fakeDownloads(worker);
    await setFake(worker, { fail: '/280/57/' });
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    // Only the archive, without the text.
    await panel.getByRole('button', { name: 'Select none' }).click();
    await panel.locator('.tile[title="Neverness to Everness - Elyms.rar"]').click();
    await panel.getByRole('checkbox', { name: /Save post text/ }).click();
    await panel.getByRole('button', { name: 'Download 1 file' }).click();

    const card = jobCard(panel, POST_TITLE);
    await expectStatus(card, 'Failed');
    await expect(card).toContainText('1 failed');
    await expect(panel.locator('.tile .tag.ok')).toHaveCount(0);

    await setFake(worker, { fail: null });
    await card.getByRole('button', { name: 'Retry' }).click();
    await expectStatus(card, 'Completed');
    await expect(card).toContainText('1 of 1 done');
    const downloads = await recordedDownloads(worker);
    expect(downloads).toHaveLength(2);
    expect(downloads.every((d) => d.filename.endsWith('Elyms.rar'))).toBe(true);
    await expect(panel.locator('.tile .tag.ok')).toHaveCount(1);
  });

  test('one failed file of several completes the job with errors, and Retry fixes it', async ({
    context,
    worker,
  }) => {
    await setSettings(worker, { maxRetries: 0 });
    await fakeDownloads(worker);
    await setFake(worker, { fail: '/280/57/' });
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    const card = jobCard(panel, POST_TITLE);
    await expectStatus(card, 'Completed with errors');
    await expect(card).toContainText('5 of 6 done');
    await expect(card).toContainText('1 failed');
    await setFake(worker, { fail: null });
    await card.getByRole('button', { name: 'Retry' }).click();
    await expectStatus(card, 'Completed');
    await expect(card).toContainText('6 of 6 done');
  });
});

// ----------------------------------------------------------- creator page

test.describe('creator page', () => {
  test('filters the loaded post list by title, ID and date, and selects posts', async ({
    context,
  }) => {
    const { panel } = await openCreator(context);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    const summary = panel.locator('.summary');
    await expect(summary).toContainText('Posts selected: 2 of 2, files: 10');
    const rows = panel.locator('.post-row');
    await expect(rows).toHaveCount(2);

    const search = panel.getByRole('searchbox', { name: 'Filter by title or ID' });
    await search.fill('second');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Second post');
    await expect(summary).toContainText('Posts selected: 1 of 1, files: 5');
    await panel.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(rows).toHaveCount(2);

    // The text-only post is hidden until "Only posts with files" is off.
    await search.fill('175000001');
    await expect(panel.getByText('No posts match these filters')).toBeVisible();
    await panel.getByRole('button', { name: 'Filters' }).click();
    await panel.getByRole('checkbox', { name: 'Only posts with files' }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Text only');
    await expect(summary).toContainText('Posts selected: 0 of 1, files: 0');
    await search.fill('');
    await panel.getByRole('checkbox', { name: 'Only posts with files' }).click();
    await expect(rows).toHaveCount(2);

    // Dates: every post is from 2026-11-17.
    const from = panel.locator('input[type="date"]').first();
    await from.pressSequentially('11182026');
    await expect(from).toHaveValue('2026-11-18');
    await expect(panel.getByText('No posts match these filters')).toBeVisible();
    await from.press('ArrowLeft');
    await from.press('ArrowDown');
    await expect(from).toHaveValue('2026-11-17');
    await expect(rows).toHaveCount(2);

    // Select all, none, one.
    const all = panel.getByRole('checkbox', { name: 'Select all' });
    await expect(all).toHaveAttribute('aria-checked', 'true');
    await all.click();
    await expect(summary).toContainText('Posts selected: 0 of 2, files: 0');
    await expect(panel.getByRole('button', { name: 'Download 0 posts' })).toBeDisabled();
    await rows.nth(1).click();
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(all).toHaveAttribute('aria-checked', 'mixed');
    await expect(panel.getByRole('button', { name: 'Download 1 post' })).toBeEnabled();
    await all.click();
    await expect(summary).toContainText('Posts selected: 2 of 2, files: 10');
  });

  test('downloads the selected posts of the list and marks them as saved', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const { page, ui, panel } = await openCreator(context);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.summary')).toContainText('Posts selected: 2 of 2, files: 10');
    // The second post has the same files: without skipping, both are saved whole.
    await panel.getByRole('checkbox', { name: /Skip files I already have/ }).click();
    await panel.getByRole('button', { name: 'Download 2 posts' }).click();
    await expect(ui.getByText('Added 2 posts to the queue')).toBeVisible();
    const card = jobCard(panel, 'Histy');
    await expectStatus(card, 'Completed');
    await expect(card).toContainText('12 of 12 done');
    const names = await filenames(worker);
    expect(names).toHaveLength(12);
    expect(names.filter((n) => n.includes('[175580645]/'))).toHaveLength(6);
    expect(names.filter((n) => n.includes('Second post [175180194]/'))).toHaveLength(6);

    // The list and the site's own cards show what was saved.
    await expect(panel.locator('.post-row .known')).toHaveCount(2);
    await expect(page.locator('article.post-card .pdl-card-mark')).toHaveCount(2);
    await expect(page.locator('article.post-card[data-id="175580645"] .pdl-card-mark')).toHaveText(
      'Saved',
    );
    await expect(page.locator('article.post-card[data-id="175000001"] .pdl-card-mark')).toHaveCount(
      0,
    );
    await panel.getByRole('button', { name: 'Filters' }).click();
    await panel.getByRole('checkbox', { name: 'Hide downloaded posts' }).click();
    await expect(panel.getByText('No posts match these filters')).toBeVisible();
  });

  test('downloads posts picked on the page, then leaves select mode', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await servePost(context, '175180194', { ...POST, id: '175180194', title: 'Second post' });
    const { page, ui, panel } = await openCreator(context);
    // The mock's cards are one line high, so their boxes would overlap.
    await page.addStyleTag({ content: 'article.post-card { display: block; height: 120px; }' });
    const toggle = panel.getByRole('switch', { name: 'Select posts on the page' });
    await expect(panel.getByText('3 posts on this page')).toBeVisible();
    await toggle.click();
    await expect(page.locator('html')).toHaveClass(/pdl-selecting/);

    await panel.getByRole('button', { name: 'Select all', exact: true }).click();
    await expect(panel.getByText('3 selected')).toBeVisible();
    await panel.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(panel.getByText('0 selected')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Download 0 posts' })).toBeDisabled();

    // The card's own box toggles it too.
    await page.locator('article.post-card').nth(0).click();
    await page.locator('article.post-card[data-id="175180194"] .pdl-card-check').click();
    await expect(panel.getByText('2 selected')).toBeVisible();
    await expect(page.locator('article.post-card.pdl-selected')).toHaveCount(2);
    await panel.getByRole('button', { name: 'Download 2 posts' }).click();
    await expect(ui.getByText('Added 2 posts to the queue')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('html')).not.toHaveClass(/pdl-selecting/);
    await expect(page.locator('article.post-card.pdl-selected')).toHaveCount(0);

    // The background looks the posts up, then saves them.
    const card = jobCard(panel, '2 posts');
    await expectStatus(card, 'Completed');
    const names = await filenames(worker);
    expect(names.filter((n) => n.includes('[175580645]/'))).toHaveLength(6);
    // The second post shares every file with the first: only its text is new.
    const second = names.filter((n) => n.includes('[175180194]/'));
    expect(second.map((n) => n.split('/').at(-1))).toEqual(['content.txt']);
    await expect(card).toContainText('5 skipped');
  });

  test('"Download all posts" queues the whole creator before the list is loaded', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const { ui, panel } = await openCreator(context);
    await panel.getByRole('checkbox', { name: /Skip files I already have/ }).click();
    await panel.getByRole('button', { name: 'Download all posts' }).click();
    await expect(ui.getByText('Queued every post from Histy')).toBeVisible();
    const card = jobCard(panel, 'Histy');
    await expectStatus(card, 'Completed');
    const names = await filenames(worker);
    expect(names.filter((n) => n.includes('[175580645]/'))).toHaveLength(6);
    expect(names.filter((n) => n.includes('[175180194]/'))).toHaveLength(6);
    expect(names.filter((n) => n.includes('[175000001]/'))).toEqual([
      'Pawchive/Histy (patreon)/2026-11-17 Text only [175000001]/content.txt',
    ]);
  });

  test('Watch follows the creator and a second click stops it', async ({ context, worker }) => {
    const { page, ui, panel } = await openCreator(context);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText('Watching Histy')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Watching' })).toBeVisible();
    await expect
      .poll(async () => ((await localValue(worker, 'watchlist')) as Array<{ key: string }>).length)
      .toBe(1);
    const [entry] = (await localValue(worker, 'watchlist')) as Array<Record<string, unknown>>;
    expect(entry).toMatchObject({ service: 'patreon', creatorId: '2581747', name: 'Histy' });

    await page.reload();
    const again = panelOf(page);
    await again.ui.locator('button.fab').click();
    const watching = again.panel.getByRole('button', { name: 'Watching' });
    await expect(watching).toBeVisible();
    await watching.click();
    await expect(again.ui.getByText('Stopped watching Histy')).toBeVisible();
    await expect(again.panel.getByRole('button', { name: 'Watch', exact: true })).toBeVisible();
    await expect.poll(() => localValue(worker, 'watchlist')).toEqual([]);
  });

  test('the creator can be starred as a favorite', async ({ context, worker }) => {
    const { ui, panel } = await openCreator(context);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await panel.getByRole('button', { name: 'Add to favorites' }).click();
    await expect(ui.getByText('Added to favorites')).toBeVisible();
    await expect
      .poll(() => localValue(worker, 'favorites'))
      .toEqual([
        expect.objectContaining({ kind: 'creator', creatorId: '2581747', title: 'Histy' }),
      ]);
  });

  test('an empty creator has nothing to pick and nothing to download', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const api = 'https://pawchive.pw/api/v1/patreon/user/555';
    await context.route(`${api}/profile`, (route) =>
      json(route, { id: '555', name: 'Nobody', service: 'patreon' }),
    );
    await context.route(`${api}/links`, (route) => json(route, []));
    await context.route(new RegExp(`^${api}/posts`), (route) => json(route, []));
    const { ui, panel } = await openCreator(context, 'https://pawchive.pw/patreon/user/555');
    await expect(panel.getByRole('heading', { name: 'Nobody' })).toBeVisible();
    await expect(panel.getByText('There are no posts on this page')).toBeVisible();
    await expect(panel.getByRole('switch', { name: 'Select posts on the page' })).toBeDisabled();

    // Everything, before loading: the job finds nothing and says so.
    await panel.getByRole('button', { name: 'Download all posts' }).click();
    await expect(ui.getByText('Queued every post from Nobody')).toBeVisible();
    const card = jobCard(panel, 'Nobody');
    await expectStatus(card, 'Completed');
    await expect(card).toContainText('No posts matched, so nothing was downloaded.');

    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.summary')).toContainText('Posts selected: 0 of 0, files: 0');
    await expect(panel.getByRole('heading', { name: 'No posts here' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Download 0 posts' })).toBeDisabled();
    expect(await recordedDownloads(worker)).toHaveLength(0);
  });
});

// ---------------------------------------------------------- errors

const FAILURES: Array<{
  name: string;
  answer: (route: Route) => Promise<void>;
  message: string;
}> = [
  {
    name: 'a server error (500)',
    answer: (route) => json(route, { error: 'boom' }, 500),
    message: 'The server had a problem (HTTP 500)',
  },
  {
    name: 'not found (404)',
    answer: (route) => json(route, { error: 'missing' }, 404),
    message: 'Not on the server (HTTP 404)',
  },
  {
    name: 'a rate limit (429)',
    answer: (route) =>
      route.fulfill({
        status: 429,
        headers: { 'Retry-After': '1' },
        contentType: 'application/json',
        body: '{}',
      }),
    message: 'The server asked to slow down (HTTP 429)',
  },
  {
    name: 'no connection',
    answer: (route) => route.abort('internetdisconnected'),
    message: 'Could not reach the server. Check the internet connection.',
  },
  {
    name: 'an answer that is not JSON',
    answer: (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<html>Down</html>' }),
    message: 'The site sent an answer that could not be read. Try again later.',
  },
];

test.describe('errors on a post page', () => {
  for (const failure of FAILURES) {
    test(`${failure.name} is explained, and Retry loads the post`, async ({ context }) => {
      let broken = true;
      await context.route(new RegExp(`^${API}/post/175580645$`), (route) =>
        broken ? failure.answer(route) : route.fallback(),
      );
      const { panel } = await openPost(context);
      await expect(panel.getByText('Could not load this post')).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByText(failure.message)).toBeVisible();
      await expect(
        panel.getByRole('button', { name: /^(Download \d|Save post text)/ }),
      ).toHaveCount(0);
      broken = false;
      await panel.getByRole('button', { name: 'Retry' }).click();
      await expect(panel.locator('.tile')).toHaveCount(5, { timeout: 20_000 });
      await expect(panel.getByText('Could not load this post')).toHaveCount(0);
    });
  }
});

test("the site's own scripts cannot press anything in the panel", async ({ context, worker }) => {
  await fakeDownloads(worker);
  const { page, panel } = await openPost(context);
  const button = panel.getByRole('button', { name: 'Download 5 files' });
  await expect(button).toBeVisible();
  await page.evaluate(() => {
    // In the page's own world, as any script there runs.
    const script = document.createElement('script');
    script.textContent = `
      const root = document.querySelector('pawchive-downloader').shadowRoot;
      for (const b of root.querySelectorAll('button')) b.click();`;
    document.body.append(script);
  });
  await page.waitForTimeout(500);
  await expect(button).toBeEnabled();
  expect(await recordedDownloads(worker)).toHaveLength(0);
  await expect(panel.locator('section.jobs')).toHaveCount(0);
  // The person at the screen can. A double press on the links saves one list.
  await panel.getByRole('button', { name: 'Save file links' }).dblclick();
  await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(1);
  await page.waitForTimeout(500);
  expect(await recordedDownloads(worker)).toHaveLength(1);
});

test.describe('errors on a creator page', () => {
  test('a list that cannot be loaded anew stays, and it is said why', async ({ context }) => {
    let broken = false;
    await context.route(new RegExp(`^${API}/posts\\?`), (route) =>
      broken ? json(route, {}, 503) : route.fallback(),
    );
    const { ui, panel } = await openCreator(context);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.post-row')).toHaveCount(2);
    broken = true;
    await panel.getByRole('button', { name: 'Reload posts' }).click();
    await expect(ui.getByText('The server had a problem (HTTP 503)')).toBeVisible({
      timeout: 20_000,
    });
    await expect(panel.locator('.post-row')).toHaveCount(2);
    await expect(panel.getByRole('button', { name: 'Reload posts' })).toBeEnabled();
  });

  test('fits the narrowest phones', async ({ context }) => {
    const { page, panel } = await openCreator(context);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.post-row')).toHaveCount(2);
    await page.setViewportSize({ width: 320, height: 640 });
    for (const what of ['.view', 'header'])
      await expect
        .poll(() =>
          panel
            .locator(what)
            .first()
            .evaluate((el) => el.scrollWidth - el.clientWidth),
        )
        .toBeLessThanOrEqual(0);
  });

  for (const failure of FAILURES) {
    test(`${failure.name} while loading posts is explained, and Retry loads them`, async ({
      context,
    }) => {
      let broken = true;
      await context.route(new RegExp(`^${API}/posts\\?`), (route) =>
        broken ? failure.answer(route) : route.fallback(),
      );
      const { panel } = await openCreator(context);
      await panel.getByRole('button', { name: 'Load posts' }).click();
      await expect(panel.getByText(failure.message)).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByText('Choose posts to download')).toBeVisible();
      broken = false;
      await panel.getByRole('button', { name: 'Retry' }).click();
      await expect(panel.locator('.summary')).toContainText('Posts selected: 2 of 2, files: 10', {
        timeout: 20_000,
      });
    });
  }

  test('a creator whose profile cannot be loaded is shown by its ID', async ({ context }) => {
    await context.route(`${API}/profile`, (route) => json(route, {}, 404));
    const { panel } = await openCreator(context);
    await expect(panel.getByRole('heading', { name: '2581747' })).toBeVisible();
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.summary')).toContainText('Posts selected: 2 of 2, files: 10');
  });
});

// ---------------------------------------------------- cards on the host page

test.describe('cards on the site', () => {
  /** Opens the post (marking it read), saves its archive, and waits for the job. */
  async function saveArchive(context: BrowserContext): Promise<void> {
    const { page, panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Select none' }).click();
    await panel.locator('.tile[title="Neverness to Everness - Elyms.rar"]').click();
    await panel.getByRole('checkbox', { name: /Save post text/ }).click();
    await panel.getByRole('button', { name: 'Download 1 file' }).click();
    await expectStatus(jobCard(panel, POST_TITLE), 'Completed');
    await page.close();
  }

  test('show "Saved" and "Seen" on posts downloaded and opened before', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await saveArchive(context);
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    const card = (id: string) => page.locator(`article.post-card[data-id="${id}"]`);
    await expect(card('175580645').locator('.pdl-card-mark')).toHaveText('Saved');
    await expect(card('175580645').locator('.pdl-card-read')).toHaveText('Seen');
    await expect(card('175180194').locator('.pdl-card-mark, .pdl-card-read')).toHaveCount(0);
    await expect(card('175000001').locator('.pdl-card-mark, .pdl-card-read')).toHaveCount(0);
    // One mark each, however often the page re-renders.
    await expect(page.locator('.pdl-card-mark')).toHaveCount(1);
    await expect(page.locator('.pdl-card-read')).toHaveCount(1);

    // Turning the settings off takes the marks away at once.
    await setSettings(worker, { markDownloaded: false, readMarkers: false });
    await expect(page.locator('.pdl-card-mark, .pdl-card-read')).toHaveCount(0);
    await setSettings(worker, { markDownloaded: true });
    await expect(card('175580645').locator('.pdl-card-mark')).toHaveText('Saved');
    await expect(page.locator('.pdl-card-read')).toHaveCount(0);
  });

  test('show nothing when the marker settings are off', async ({ context, worker }) => {
    await fakeDownloads(worker);
    await setSettings(worker, { markDownloaded: false, readMarkers: false });
    await saveArchive(context);
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    await expect(page.locator('article.post-card.pdl-card')).toHaveCount(3);
    await expect(page.locator('.pdl-card-mark, .pdl-card-read')).toHaveCount(0);
    // With read markers off, opening a post is not remembered either.
    expect((await localValue(worker, 'reads')) ?? []).toEqual([]);
  });

  test('select boxes are left off when card selection is turned off', async ({
    context,
    worker,
  }) => {
    await setSettings(worker, { cardSelectors: false });
    const { page, panel } = await openCreator(context);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await expect(panel.getByRole('switch', { name: 'Select posts on the page' })).toHaveCount(0);
    await expect(page.locator('.pdl-card-mark, .pdl-card-read')).toHaveCount(0);
  });
});

// ------------------------------------------------- floating button and keys

test.describe('low windows', () => {
  test('the choices and the activity fold away, and say what is in them', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await setFake(worker, { hold: true });
    const { page, panel } = await openPost(context);
    // With room, both are open.
    await expect(panel.getByRole('checkbox', { name: 'Skip files I already have' })).toBeVisible();
    await page.setViewportSize({ width: 1366, height: 650 });
    const choices = panel.getByRole('button', { name: /^Separate files/ });
    await expect(choices).toHaveText('Separate files, Save post text, Skip files I already have');
    await expect(choices).toHaveAttribute('aria-expanded', 'false');
    await choices.click();
    await panel.getByRole('radio', { name: 'ZIP archive' }).click();
    await panel.getByRole('checkbox', { name: 'Save post text' }).click();
    const zip = panel.getByRole('button', { name: /^ZIP archive/ });
    await expect(zip).toHaveText('ZIP archive, Skip files I already have');
    await zip.click();
    await expect(panel.getByRole('radio', { name: 'ZIP archive' })).toHaveCount(0);

    // Opened in a low window, the activity is one line with the progress.
    await page.reload();
    await page.locator('pawchive-downloader').locator('button.fab').click();
    await panel.getByRole('button', { name: /^Download \d+ files/ }).click();
    const activity = panel.getByRole('button', { name: /^Activity/ });
    await expect(activity).toHaveText(/^Activity\s*1\s*\d+%\s*$/);
    await expect(panel.locator('article.job')).toHaveCount(0);
    await activity.click();
    await expect(panel.locator('article.job')).toHaveCount(1);
    await expect(activity).toHaveText(/^Activity\s*1\s*$/);
  });
});

test.describe('floating button and keyboard', () => {
  test('the button opens and closes the panel, and Escape closes it', async ({ context }) => {
    const page = await context.newPage();
    await page.goto(POST_URL);
    const { ui, panel } = panelOf(page);
    const fab = ui.locator('button.fab');
    await fab.click();
    await expect(panel).toBeVisible();
    // The button sits under the panel's side while it is open.
    await expect(fab).toHaveCount(0);
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await fab.click();
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(fab).toBeVisible();
  });

  test('the keyboard goes along between the button and the panel', async ({ context }) => {
    const page = await context.newPage();
    await page.goto(POST_URL);
    const { ui, panel } = panelOf(page);
    const fab = ui.locator('button.fab');
    await fab.focus();
    await page.keyboard.press('Enter');
    await expect(panel).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('button', { name: 'Downloads', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(fab).toBeFocused();
  });

  test('Escape closes the panel after a click inside it', async ({ context }) => {
    const { page, panel } = await openCreator(context);
    await panel.getByRole('heading', { name: 'Histy' }).click();
    const toggle = panel.getByRole('switch', { name: 'Select posts on the page' });
    await toggle.click();
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(panel).toBeVisible();
    await toggle.focus();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
  });

  test('Escape leaves select mode before it closes the panel', async ({ context }) => {
    const { page, panel } = await openCreator(context);
    const toggle = panel.getByRole('switch', { name: 'Select posts on the page' });
    await toggle.click();
    await page.locator('article.post-card').nth(1).click();
    await expect(page.locator('article.post-card.pdl-selected')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('html')).not.toHaveClass(/pdl-selecting/);
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
  });

  test('with the floating button turned off, the panel still opens from the browser', async ({
    context,
    worker,
  }) => {
    await setSettings(worker, { showFloatingButton: false });
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    const { ui, panel } = panelOf(page);
    await expect(ui.locator('#pdl-shell')).toBeAttached();
    await expect(ui.locator('button.fab')).toHaveCount(0);

    // The toolbar button and keyboard shortcut open it through the background.
    await tellTabs(worker, { type: 'panel:open' });
    await expect(panel).toBeVisible();
    // Select mode brings the button back with the count; leaving hides it.
    await panel.getByRole('switch', { name: 'Select posts on the page' }).click();
    await page.locator('article.post-card').nth(0).click();
    await page.locator('article.post-card').nth(1).click();
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(ui.locator('button.fab .badge')).toHaveText('2');
    await page.keyboard.press('Escape');
    await expect(ui.locator('button.fab')).toHaveCount(0);

    await tellTabs(worker, { type: 'panel:toggle' });
    await expect(panel).toBeVisible();
    await tellTabs(worker, { type: 'panel:toggle' });
    await expect(panel).toHaveCount(0);
    // Turned back on, it shows without a reload.
    await setSettings(worker, { showFloatingButton: true });
    await expect(ui.locator('button.fab')).toBeVisible();
  });
});

// ----------------------------------------------------------------- Kemono

test.describe('Kemono', () => {
  test('when the media server is down, thumbnails can be saved instead, or nothing', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    // The background checks the media server with one tiny request.
    await context.route(/^https:\/\/kemono\.cr\/data\//, (route) => route.abort('timedout'));
    const page = await context.newPage();
    const { ui, panel } = await openPanel(page, KEMONO_POST_URL);
    await expect(panel.getByText('Kemono set')).toBeVisible();
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('checkbox', { name: /Save post text/ }).click();

    const dialog = ui.getByRole('dialog', { name: 'Kemono cannot send full files right now' });
    const button = panel.getByRole('button', { name: 'Download 5 files' });
    await button.press('Enter');
    // While it asks, the button waits, and keeps the keyboard where it is.
    await button.press('Enter');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog).toContainText('kemono.cr');
    // All of it is in reach on a phone held sideways, too.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 800, height: 360 });
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(size);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();
    await expect(panel.locator('section.jobs')).toHaveCount(0);
    expect(await recordedDownloads(worker)).toHaveLength(0);

    // Asked again (the server is remembered as down), thumbnails this time.
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /Download thumbnails instead/ }).click();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();
    await expectStatus(jobCard(panel, 'Kemono set'), 'Completed');
    const downloads = (await recordedDownloads(worker)).filter(
      (d) => !d.filename.endsWith('links.txt'),
    );
    // Only images have thumbnails: three of them, the rest is skipped.
    expect(downloads).toHaveLength(3);
    for (const d of downloads) {
      expect(d.url).toMatch(/\/thumbnail\/data\//);
      expect(d.filename).toMatch(/^Kemono\/Kemo \(fanbox\)\/.+_preview\.\w+$/);
    }
  });

  test('a Kemono post without outside links has no links tab', async ({ context }) => {
    await context.route(/^https:\/\/kemono\.cr\/api\/v1\/fanbox\/user\/9\/post\/77$/, (route) =>
      json(route, {
        post: { ...POST, id: '77', user: '9', service: 'fanbox', title: 'Plain Kemono post' },
      }),
    );
    const page = await context.newPage();
    const { panel } = await openPanel(page, KEMONO_POST_URL);
    await expect(panel.getByText('Plain Kemono post')).toBeVisible();
    await expect(panel.locator('.tabs').getByRole('radio')).toHaveCount(2);
    await expect(panel.getByRole('radio', { name: /link/ })).toHaveCount(0);
  });
});

// ------------------------------------------------------------ known bugs

test.describe('background settings', () => {
  // The background follows setting changes from its first read of them on: a
  // change saved while the rest of its startup runs still applies (here
  // maxRetries 0, so the failing file fails at once instead of retrying).
  test('a setting saved while the background starts is applied to downloads', async ({
    context,
    worker,
  }) => {
    // Straight away, without waiting for the background (unlike setSettings).
    await worker.evaluate(async () => {
      const { settings = {} } = await chrome.storage.sync.get('settings');
      await chrome.storage.sync.set({ settings: { ...(settings as object), maxRetries: 0 } });
    });
    await fakeDownloads(worker);
    await setFake(worker, { fail: '/280/57/' });
    const { panel } = await openPost(context);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await panel.getByRole('button', { name: 'Select none' }).click();
    await panel.locator('.tile[title="Neverness to Everness - Elyms.rar"]').click();
    await panel.getByRole('checkbox', { name: /Save post text/ }).click();
    await panel.getByRole('button', { name: 'Download 1 file' }).click();
    // With no retries the job fails at once; the default would take a minute.
    await expect(jobCard(panel, POST_TITLE).locator('.status')).toHaveText('Failed', {
      timeout: 5_000,
    });
    expect(await recordedDownloads(worker)).toHaveLength(1);
  });
});
