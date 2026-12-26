/**
 * End-to-end flows of the dashboard (options page) and the toolbar popup:
 * every page, its edge cases, and how the two talk to the background.
 *
 * Downloads never reach the disk: the `worker` fixture records
 * chrome.downloads.download calls, and `fakeDownloads` below answers the
 * engine's questions about those recorded downloads (finished, still running
 * or failed), so jobs move through their states on demand. Files the pages
 * save themselves (exports, backups) are caught as Playwright downloads.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContext, Download, Locator, Page, Worker } from '@playwright/test';
import { CREATOR_URL, expect, POST_URL, recordedDownloads, test as base } from './fixtures';

// The `chrome` global of extension pages and the service worker, as far as
// these tests use it.
declare const chrome: {
  runtime: { sendMessage: (message: unknown) => Promise<unknown> };
  storage: {
    sync: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: object) => Promise<void>;
    };
  };
  downloads: Record<string, unknown>;
};

/** What `fakeDownloads` keeps on the service worker's global object. */
interface FakeDownloads {
  __downloads: Array<{ url: string; filename: string }>;
  __dl: { state: 'complete' | 'in_progress'; exists: boolean; fail: string | null };
  __shown: number[];
  __folderOpened: number;
}

const POST_TITLE = '[RE4R] EARLY ACCESS: Neverness to Everness - Elyms';
const SECOND_POST = '175180194';
const BASE_POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as {
  id: string;
  title: string;
  user: string;
  published: string;
};

/**
 * The extension under test must never reach the desktop app (it listens on
 * 127.0.0.1) or outside sites the pages link to.
 */
const test = base.extend({
  context: async ({ context }, use) => {
    await context.route(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//, (route) =>
      route.abort('connectionrefused'),
    );
    await context.route(/^https:\/\/([a-z0-9-]+\.)*(ko-fi\.com|github\.com)\//, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>stub</p>' }),
    );
    await use(context);
  },
});

// ------------------------------------------------------------------ helpers

/**
 * Answers the engine's chrome.downloads.search calls for recorded downloads
 * (the fixture hands out ids from 1001), and records "show in folder" calls
 * instead of opening the file manager.
 */
async function fakeDownloads(
  worker: Worker,
  options: Partial<FakeDownloads['__dl']> = {},
): Promise<void> {
  await worker.evaluate((options) => {
    const g = globalThis as unknown as FakeDownloads;
    g.__dl = { state: 'complete', exists: true, fail: null, ...options };
    g.__shown = [];
    g.__folderOpened = 0;
    const make = (id: number) => {
      const filename = g.__downloads[id - 1001]?.filename ?? '';
      const failed = g.__dl.fail !== null && new RegExp(g.__dl.fail).test(filename);
      return {
        id,
        filename,
        state: failed ? 'interrupted' : g.__dl.state,
        error: failed ? 'FILE_ACCESS_DENIED' : undefined,
        bytesReceived: 100,
        totalBytes: 100,
        exists: g.__dl.exists,
      };
    };
    chrome.downloads.search = async (query: {
      id?: number;
      filenameRegex?: string;
      exists?: boolean;
    }) => {
      let list = g.__downloads.map((_, i) => make(i + 1001));
      if (query.id !== undefined) list = list.filter((d) => d.id === query.id);
      if (query.filenameRegex) {
        const re = new RegExp(query.filenameRegex);
        list = list.filter((d) => re.test(d.filename));
      }
      if (query.exists !== undefined) list = list.filter((d) => d.exists === query.exists);
      return list;
    };
    chrome.downloads.erase = async () => [];
    chrome.downloads.cancel = async () => undefined;
    chrome.downloads.show = (id: number) => void g.__shown.push(id);
    chrome.downloads.showDefaultFolder = () => void (g.__folderOpened += 1);
  }, options);
}

async function setDownloads(worker: Worker, options: Partial<FakeDownloads['__dl']>) {
  await worker.evaluate((options) => {
    const g = globalThis as unknown as FakeDownloads;
    Object.assign(g.__dl, options);
  }, options);
}

const fake = <K extends keyof FakeDownloads>(worker: Worker, key: K) =>
  worker.evaluate((key) => (globalThis as unknown as FakeDownloads)[key], key);

const dashboardUrl = (extensionId: string, route: string) =>
  `chrome-extension://${extensionId}/options.html#${route}`;

const HEADINGS: Record<string, string> = {
  downloads: 'Downloads',
  history: 'History',
  watchlist: 'Watchlist',
  favorites: 'Favorites',
  logs: 'Logs',
  settings: 'Settings',
};

async function openDashboard(
  context: BrowserContext,
  extensionId: string,
  route: string,
): Promise<Page> {
  const page = await context.newPage();
  await page.goto(dashboardUrl(extensionId, route));
  if (HEADINGS[route])
    await expect(page.getByRole('heading', { level: 1, name: HEADINGS[route] })).toBeVisible();
  return page;
}

/** Sends a request to the background from an extension page, as the UIs do. */
async function send<T = unknown>(page: Page, type: string, body: object = {}): Promise<T> {
  const reply = (await page.evaluate(
    (message) => chrome.runtime.sendMessage(message),
    JSON.parse(JSON.stringify({ type, ...body })),
  )) as { ok: true; data: T } | { ok: false; error: string } | undefined;
  if (!reply?.ok) throw new Error(`${type} failed: ${reply ? reply.error : 'no answer'}`);
  return reply.data;
}

interface JobLite {
  id: string;
  title: string;
  status: string;
  stats: { total: number; done: number; failed: number; active: number };
}

const jobs = (page: Page) => send<JobLite[]>(page, 'jobs:list');

function queuePost(page: Page, postId = BASE_POST.id, options: object = {}) {
  return send<{ jobId: string; duplicate: boolean }>(page, 'jobs:create', {
    request: {
      kind: 'refs',
      refs: [{ service: 'patreon', creatorId: BASE_POST.user, postId }],
      options: { skipDownloaded: false, ...options },
    },
  });
}

async function waitForJob(page: Page, jobId: string, status: string | RegExp): Promise<void> {
  await expect
    .poll(async () => (await jobs(page)).find((j) => j.id === jobId)?.status ?? 'missing', {
      timeout: 30_000,
    })
    .toMatch(status);
}

/** Queues the fixture post and waits until every file of it is saved. */
async function finishedJob(page: Page, postId = BASE_POST.id): Promise<string> {
  const { jobId } = await queuePost(page, postId);
  await waitForJob(page, jobId, 'done');
  return jobId;
}

/** Serves the second post under its own id and title. */
async function mockSecondPost(context: BrowserContext): Promise<void> {
  await context.route(
    new RegExp(`^https://pawchive\\.pw/api/v1/patreon/user/${BASE_POST.user}/post/${SECOND_POST}`),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...BASE_POST, id: SECOND_POST, title: 'Second post' }),
      }),
  );
}

interface MockCreator {
  posts: Array<{ id: string; title: string }>;
  /** HTTP status the post list answers with instead of the posts. */
  failWith: number | null;
}

/**
 * Serves a creator's profile and first page of posts. The returned object is
 * live: push to `posts` to publish a post, set `failWith` to break the list.
 */
async function mockCreator(
  context: BrowserContext,
  creatorId: string,
  name: string,
  posts = [
    { id: '175580645', title: POST_TITLE },
    { id: SECOND_POST, title: 'Second post' },
  ],
): Promise<MockCreator> {
  const state: MockCreator = { posts: [...posts], failWith: null };
  await context.route(
    new RegExp(`^https://pawchive\\.pw/api/v1/patreon/user/${creatorId}/(profile|posts)`),
    async (route) => {
      const url = new URL(route.request().url());
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname.endsWith('/profile'))
        return json({ id: creatorId, name, service: 'patreon' });
      if (state.failWith !== null) return json({ error: 'nope' }, state.failWith);
      if (Number(url.searchParams.get('o') ?? 0) > 0) return json([]);
      return json(
        [...state.posts]
          .reverse()
          .map((p) => ({ ...BASE_POST, id: p.id, title: p.title, user: creatorId })),
      );
    },
  );
  return state;
}

async function waitForBaseline(page: Page, key: string): Promise<void> {
  await expect
    .poll(
      async () =>
        (await send<Array<{ key: string; lastCheckedAt: number | null }>>(page, 'watch:list')).find(
          (e) => e.key === key,
        )?.lastCheckedAt ?? null,
    )
    .not.toBeNull();
}

const toast = (page: Page, text: string | RegExp) =>
  page.locator('.toast').filter({ hasText: text }).first();

/** Closes every toast, so the next one is told apart from earlier ones. */
async function dismissToasts(page: Page): Promise<void> {
  await page
    .locator('.toast button.close')
    .evaluateAll((buttons) => buttons.forEach((b) => (b as HTMLButtonElement).click()));
  await expect(page.locator('.toast')).toHaveCount(0);
}

/** Picks a file in the next file chooser the click opens. */
async function chooseFile(
  page: Page,
  click: () => Promise<void>,
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await click();
  await (await chooser).setFiles(file);
}

/** Clicks and returns the file the page saved, with its text. */
async function savedFile(
  page: Page,
  click: () => Promise<void>,
): Promise<{ name: string; text: string; download: Download }> {
  const pending = page.waitForEvent('download');
  await click();
  const download = await pending;
  const path = await download.path();
  return { name: download.suggestedFilename(), text: readFileSync(path, 'utf8'), download };
}

const today = () => new Date().toISOString().slice(0, 10);

const storedSettings = async (page: Page) =>
  ((await page.evaluate(() => chrome.storage.sync.get('settings'))).settings ?? {}) as Record<
    string,
    unknown
  >;

/** Opens the popup as if over `url`: the popup reads the active tab of its window. */
async function popupOver(
  context: BrowserContext,
  extensionId: string,
  url: string,
): Promise<{ site: Page; popup: Page }> {
  const site = await context.newPage();
  await site.goto(url);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await site.bringToFront();
  await popup.reload();
  return { site, popup };
}

const jsonFile = (name: string, body: unknown) => ({
  name,
  mimeType: 'application/json',
  buffer: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
});

const textFile = (name: string, text: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
});

// ---------------------------------------------------------------- downloads

test.describe('dashboard: downloads', () => {
  test('starts empty, without figures and with nothing to clear', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'downloads');
    await expect(page.getByRole('heading', { name: 'The queue is empty' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear finished' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Pause all' })).toHaveCount(0);
    // Figures come with the first download.
    await expect(page.locator('.stat')).toHaveCount(0);
  });

  test('a finished job shows its items, and can be cleared', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId, 'downloads');
    await finishedJob(page);

    const card = page.locator('article.job').filter({ hasText: POST_TITLE });
    await expect(card).toContainText('Completed');
    await expect(card).toContainText('6 of 6 done');
    await expect(
      page.locator('.stat').filter({ hasText: 'Finished' }).locator('.value'),
    ).toHaveText('1');
    // Finished: no pause or cancel, but it can be removed; nothing failed, so no retry.
    await expect(card.getByRole('button', { name: 'Pause' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Remove' })).toBeVisible();

    // Expand: every item, each saved one with a "show in folder" button.
    await card.getByRole('button', { name: 'Show 6 items' }).click();
    const items = card.locator('.item');
    await expect(items).toHaveCount(6);
    await expect(card.locator('.item.done')).toHaveCount(6);
    await expect(items.filter({ hasText: 'Neverness to Everness - Elyms.rar' })).toBeVisible();
    await card.getByRole('radio', { name: 'Failed only' }).click();
    await expect(card.getByText('Nothing to show')).toBeVisible();
    await card.getByRole('radio', { name: 'All items' }).click();

    // Show in folder finds the recorded download and asks the browser to show it.
    await items
      .filter({ hasText: 'Elyms.rar' })
      .getByRole('button', { name: 'Show in folder' })
      .click();
    const rar = (await recordedDownloads(worker)).findIndex((d) => d.filename.endsWith('.rar'));
    await expect.poll(() => fake(worker, '__shown')).toEqual([rar + 1001]);
    // A file moved away since: said so.
    await setDownloads(worker, { exists: false });
    await items
      .filter({ hasText: 'Elyms.rar' })
      .getByRole('button', { name: 'Show in folder' })
      .click();
    await expect(toast(page, 'That file is no longer where it was saved.')).toBeVisible();

    await card.getByRole('button', { name: 'Hide items' }).click();
    await expect(card.locator('.item')).toHaveCount(0);

    await page.getByRole('button', { name: 'Clear finished' }).click();
    await expect(card).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'The queue is empty' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear finished' })).toBeDisabled();
  });

  test('a job cancelled before anything was found can be tried again', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, { state: 'complete' });
    const page = await openDashboard(context, extensionId, 'downloads');
    // The site takes its time until the job is cancelled.
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    const slow = /^https:\/\/pawchive\.pw\/api\/v1\/patreon\/user\//;
    await context.route(slow, async (route) => {
      await waiting;
      await route.fallback();
    });
    const { jobId } = await queuePost(page);
    await waitForJob(page, jobId, 'resolving');
    const card = page.locator('article.job');
    await card.getByRole('button', { name: 'Cancel' }).click();
    await waitForJob(page, jobId, 'cancelled');
    answer();
    await card.getByRole('button', { name: 'Retry' }).click();
    await waitForJob(page, jobId, 'done');
    await expect(card).toContainText('6 of 6 done');
  });

  test('pause, resume, cancel, retry and remove a running job', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, { state: 'in_progress' });
    const page = await openDashboard(context, extensionId, 'downloads');
    const { jobId } = await queuePost(page);
    const card = page.locator('article.job').filter({ hasText: POST_TITLE });
    await expect(card).toContainText('Downloading');
    await expect(page.locator('.stat').filter({ hasText: 'Active' }).locator('.value')).toHaveText(
      '1',
    );
    // The running count shows on the nav and in its footer.
    const nav = page.getByRole('navigation', { name: 'Pawchive Downloader' });
    await expect(nav.getByRole('link', { name: /Downloads/ }).locator('.badge')).toHaveText('1');
    await expect(nav.getByText('1 download running')).toBeVisible();

    await card.getByRole('button', { name: 'Pause' }).click();
    await expect(card).toContainText('Paused');
    await waitForJob(page, jobId, 'paused');
    await expect(card.getByRole('button', { name: 'Resume' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resume all' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pause all' })).toHaveCount(0);

    await card.getByRole('button', { name: 'Resume' }).click();
    await waitForJob(page, jobId, /running|queued/);
    await expect(card.getByRole('button', { name: 'Pause' })).toBeVisible();

    await card.getByRole('button', { name: 'Cancel' }).click();
    await waitForJob(page, jobId, /cancelled|done/);
    await expect(card).toContainText(/Cancelled|Completed/);
    await expect(nav.getByRole('link', { name: /Downloads/ }).locator('.badge')).toHaveCount(0);

    // Cancelled files can be tried again; this time they finish.
    await setDownloads(worker, { state: 'complete' });
    await card.getByRole('button', { name: 'Retry' }).click();
    await waitForJob(page, jobId, 'done');
    await expect(card).toContainText('Completed');
    await expect(card).toContainText('6 of 6 done');

    await card.getByRole('button', { name: 'Remove' }).click();
    await expect(card).toHaveCount(0);
    expect(await jobs(page)).toHaveLength(0);
  });

  test('a failed file: retry button, failed-only items, and its error', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, { fail: '\\.rar$' });
    const page = await openDashboard(context, extensionId, 'downloads');
    const { jobId } = await queuePost(page);
    await waitForJob(page, jobId, 'done');
    const card = page.locator('article.job').filter({ hasText: POST_TITLE });
    await expect(card).toContainText('Completed with errors');
    await expect(card).toContainText('1 failed');
    await card.getByRole('button', { name: 'Show 6 items' }).click();
    await card.getByRole('radio', { name: 'Failed only' }).click();
    await expect(card.locator('.item')).toHaveCount(1);
    await expect(card.locator('.item.failed')).toContainText('Neverness to Everness - Elyms.rar');
    await expect(card.locator('.item.failed')).toContainText('The folder does not take files.');
    // A failed file has nothing to show in the folder.
    await expect(card.locator('.item.failed').getByRole('button')).toHaveCount(0);

    await setDownloads(worker, { fail: null });
    await card.getByRole('button', { name: 'Retry' }).click();
    await expect(card).toContainText('6 of 6 done');
    await expect(card).not.toContainText('failed');
  });

  test('the All, Active and Finished filter and Pause all / Resume all', async ({
    context,
    worker,
    extensionId,
  }) => {
    await mockSecondPost(context);
    await fakeDownloads(worker, { state: 'in_progress' });
    const page = await openDashboard(context, extensionId, 'downloads');
    // One job cancelled (finished), one still running.
    const first = await queuePost(page);
    await waitForJob(page, first.jobId, 'running');
    await send(page, 'jobs:action', { jobId: first.jobId, action: 'cancel' });
    await waitForJob(page, first.jobId, /cancelled|done/);
    const second = await queuePost(page, SECOND_POST);
    await waitForJob(page, second.jobId, 'running');

    const cards = page.locator('article.job');
    const filter = page.locator('.toolbar');
    await expect(cards).toHaveCount(2);
    // Running jobs come first.
    await expect(cards.first()).toContainText('Second post');
    await filter.getByRole('radio', { name: 'Active' }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Second post');
    await filter.getByRole('radio', { name: 'Finished' }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(POST_TITLE);
    await filter.getByRole('radio', { name: 'All' }).click();
    await expect(cards).toHaveCount(2);

    await page.getByRole('button', { name: 'Pause all' }).click();
    await waitForJob(page, second.jobId, 'paused');
    await expect(page.getByRole('button', { name: 'Pause all' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Resume all' }).click();
    await waitForJob(page, second.jobId, /running|queued/);
    await expect(page.getByRole('button', { name: 'Pause all' })).toBeVisible();

    // Clear finished keeps the running job.
    await page.getByRole('button', { name: 'Clear finished' }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Second post');
    await filter.getByRole('radio', { name: 'Finished' }).click();
    await expect(page.getByRole('heading', { name: 'No downloads of this kind' })).toBeVisible();
  });
});

// ------------------------------------------------------------------ history

test.describe('dashboard: history', () => {
  test('empty state with disabled exports', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'history');
    await expect(page.getByRole('heading', { name: 'No history yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'CSV' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'JSON' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Clear history' })).toBeDisabled();
  });

  test('a finished job: entry, stats, search and the status filter', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, { fail: '\\.rar$' });
    await mockSecondPost(context);
    const page = await openDashboard(context, extensionId, 'history');
    await finishedJob(page);
    await setDownloads(worker, { fail: null });
    await finishedJob(page, SECOND_POST);

    const rows = page.locator('article.row');
    await expect(rows).toHaveCount(2);
    const partial = rows.filter({ hasText: POST_TITLE });
    await expect(partial).toContainText('Histy');
    await expect(partial).toContainText('5 files');
    await expect(partial).toContainText('1 failed');
    await expect(partial).toHaveClass(/bad/);
    // Its error is listed.
    await partial.getByText('Show 1 error').click();
    await expect(partial.locator('details li')).toContainText('The folder does not take files.');

    const stat = (label: string) =>
      page.locator('.stat').filter({ hasText: label }).locator('.value');
    await expect(stat('Downloads')).toHaveText('2');
    // The post with a file that failed does not count as saved.
    await expect(stat('Posts saved')).toHaveText('1');
    expect(Number(await stat('Files remembered').textContent())).toBeGreaterThan(0);

    const search = page.getByRole('searchbox', { name: 'Search by title, creator or folder' });
    await search.fill('second');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Second post');
    // Creator names and folders are searched too.
    await search.fill('histy');
    await expect(rows).toHaveCount(2);
    await search.fill('no such thing');
    await expect(page.getByRole('heading', { name: 'Nothing matches your search' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'CSV' })).toBeDisabled();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(rows).toHaveCount(2);

    await page.getByRole('radio', { name: 'Complete' }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Second post');
    await page.getByRole('radio', { name: 'Issues' }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(POST_TITLE);
    await page.getByRole('radio', { name: 'All' }).click();
    await expect(rows).toHaveCount(2);
  });

  test('download again queues the entry once, even on a double click', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId, 'history');
    await finishedJob(page);
    await send(page, 'jobs:clear-finished');
    await setDownloads(worker, { state: 'in_progress' });

    const row = page.locator('article.row').filter({ hasText: POST_TITLE });
    await row.getByRole('button', { name: 'Download again' }).dblclick();
    await expect(toast(page, `Queued "${POST_TITLE}" again`)).toBeVisible();
    await expect.poll(async () => (await jobs(page)).length).toBe(1);
    // Clicked again while it runs: already in the queue.
    await row.getByRole('button', { name: 'Download again' }).click();
    await expect(toast(page, 'This download is already in the queue.')).toBeVisible();
    expect(await jobs(page)).toHaveLength(1);
  });

  test('show in folder, and the downloads folder when the files are gone', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId, 'history');
    await finishedJob(page);
    const row = page.locator('article.row').filter({ hasText: POST_TITLE });
    await row.getByRole('button', { name: 'Show in folder' }).click();
    await expect.poll(async () => (await fake(worker, '__shown')).length).toBe(1);

    await setDownloads(worker, { exists: false });
    await row.getByRole('button', { name: 'Show in folder' }).click();
    const missing = toast(page, 'The files were moved or deleted.');
    await expect(missing).toBeVisible();
    await missing.getByRole('button', { name: 'Open downloads folder' }).click();
    await expect.poll(() => fake(worker, '__folderOpened')).toBe(1);
  });

  test('remove one entry, and clear (cancel keeps, confirm clears)', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    await mockSecondPost(context);
    const page = await openDashboard(context, extensionId, 'history');
    await finishedJob(page);
    await finishedJob(page, SECOND_POST);
    const rows = page.locator('article.row');
    await expect(rows).toHaveCount(2);

    await rows.filter({ hasText: 'Second post' }).getByRole('button', { name: 'Remove' }).click();
    await expect(rows).toHaveCount(1);
    await page.reload();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(POST_TITLE);

    await page.getByRole('button', { name: 'Clear history' }).click();
    const dialog = page.getByRole('dialog', { name: 'Clear the download history?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(rows).toHaveCount(1);

    // Escape closes it too.
    await page.getByRole('button', { name: 'Clear history' }).click();
    await dialog.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: 'Clear history' }).click();
    await dialog.getByRole('checkbox', { name: /Also forget which files/ }).check();
    await dialog.getByRole('button', { name: 'Clear history' }).click();
    await expect(toast(page, 'History cleared')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No history yet' })).toBeVisible();
    const stats = await send<{ files: number; posts: number; history: number }>(
      page,
      'history:stats',
    );
    expect(stats).toEqual({ files: 0, posts: 0, history: 0 });
  });

  test('CSV and JSON exports of what is shown', async ({ context, worker, extensionId }) => {
    await fakeDownloads(worker);
    await mockSecondPost(context);
    const page = await openDashboard(context, extensionId, 'history');
    await finishedJob(page);
    await finishedJob(page, SECOND_POST);
    await expect(page.locator('article.row')).toHaveCount(2);

    const csv = await savedFile(page, () => page.getByRole('button', { name: 'CSV' }).click());
    expect(csv.name).toBe(`pawchive-history-${today()}.csv`);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'finished,title,creator,service,status,mode,posts,files_done,files_failed,files_skipped,bytes,folder',
    );
    expect(lines).toHaveLength(3);
    expect(csv.text).toContain(POST_TITLE);
    expect(csv.text).toContain(',Histy,patreon,done,individual,1,6,0,0,');

    // Only what the search leaves.
    await page
      .getByRole('searchbox', { name: 'Search by title, creator or folder' })
      .fill('second');
    const json = await savedFile(page, () => page.getByRole('button', { name: 'JSON' }).click());
    expect(json.name).toBe(`pawchive-history-${today()}.json`);
    const entries = JSON.parse(json.text) as Array<{ title: string; files: { done: number } }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ title: 'Second post', files: { done: 6 } });
  });

  test('recording off shows a banner that turns it back on', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'history');
    await page.goto(dashboardUrl(extensionId, 'settings'));
    await page.getByRole('switch', { name: 'Keep download history' }).click();
    await expect(page.getByRole('switch', { name: 'Keep download history' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await page.getByRole('link', { name: 'History' }).click();
    const banner = page.getByText('History recording is turned off.');
    await expect(banner).toBeVisible();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await expect(banner).toHaveCount(0);
    expect((await storedSettings(page)).recordHistory).toBe(true);
  });
});

// ---------------------------------------------------------------- watchlist

test.describe('dashboard: watchlist', () => {
  test('adding creators by link: valid, post link, invalid, duplicate, unknown', async ({
    context,
    extensionId,
  }) => {
    await mockCreator(context, BASE_POST.user, 'Histy');
    await context.route(/^https:\/\/pawchive\.pw\/api\/v1\/patreon\/user\/404404\/profile/, (r) =>
      r.fulfill({ status: 404, contentType: 'application/json', body: '{}' }),
    );
    const page = await openDashboard(context, extensionId, 'watchlist');
    await expect(page.getByRole('heading', { name: 'Not watching anyone yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check all now' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Export' })).toBeDisabled();
    await expect(page.getByText('Checked automatically: Every 6 hours')).toBeVisible();

    const input = page.getByRole('textbox', { name: 'Creator link' });
    const add = page.getByRole('button', { name: 'Watch', exact: true });
    await expect(add).toBeDisabled();
    await input.fill('   ');
    await expect(add).toBeDisabled();

    await input.fill('https://example.com/not/a/creator');
    await add.click();
    await expect(toast(page, /not a Pawchive creator or post link/)).toBeVisible();
    await expect(input).toHaveValue('https://example.com/not/a/creator');

    await input.fill(CREATOR_URL);
    await input.press('Enter');
    await expect(toast(page, 'Added 1 creator')).toBeVisible();
    await expect(input).toHaveValue('');
    const card = page.locator('article.card').filter({ hasText: 'Histy' });
    await expect(card).toBeVisible();
    await expect(card.getByRole('link', { name: 'Histy' })).toHaveAttribute('href', CREATOR_URL);

    // The same creator again, now through one of its posts: already watched.
    await page.locator('.toast').first().getByRole('button', { name: 'Close' }).click();
    await input.fill(POST_URL);
    await add.click();
    await expect(toast(page, /already watched/)).toBeVisible();
    await expect(page.locator('article.card')).toHaveCount(1);

    // A creator the site does not know is not added.
    await input.fill('https://pawchive.pw/patreon/user/404404');
    await add.click();
    await expect(toast(page, /already watched/)).toBeVisible();
    await expect(page.locator('article.card')).toHaveCount(1);

    // The first check only records what is there.
    await waitForBaseline(page, `patreon:${BASE_POST.user}`);
    await page.reload();
    await expect(card).toContainText(/checked/);
    await expect(card).not.toContainText('not checked yet');
    await expect(card.locator('.expander')).toHaveCount(0);
  });

  test('a creator is dropped once that is confirmed', async ({ context, extensionId }) => {
    await mockCreator(context, BASE_POST.user, 'Histy');
    const page = await openDashboard(context, extensionId, 'watchlist');
    await send(page, 'watch:import', { lines: [CREATOR_URL] });
    await waitForBaseline(page, `patreon:${BASE_POST.user}`);
    await page.reload();
    const card = page.locator('article.card').filter({ hasText: 'Histy' });
    const asked = page.getByRole('dialog', { name: 'Stop watching Histy?' });
    await card.getByRole('button', { name: 'Remove' }).click();
    await asked.getByRole('button', { name: 'Cancel' }).click();
    await expect(asked).toHaveCount(0);
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: 'Remove' }).click();
    await asked.getByRole('button', { name: 'Remove' }).click();
    await expect(toast(page, 'Histy')).toBeVisible();
    await expect(card).toHaveCount(0);
  });

  test('check now finds new posts: badges, list, mark seen, download new', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, { state: 'in_progress' });
    const histy = await mockCreator(context, BASE_POST.user, 'Histy');
    const page = await openDashboard(context, extensionId, 'watchlist');
    await send(page, 'watch:import', { lines: [CREATOR_URL] });
    await waitForBaseline(page, `patreon:${BASE_POST.user}`);
    await page.reload();
    const card = page.locator('article.card').filter({ hasText: 'Histy' });

    // Nothing new yet.
    await card.getByRole('button', { name: 'Check now' }).click();
    await expect(toast(page, 'No new posts')).toBeVisible();

    histy.posts.push({ id: '180000001', title: 'Brand new outfit' });
    histy.posts.push({ id: '180000002', title: 'Another one' });
    await card.getByRole('button', { name: 'Check now' }).click();
    await expect(toast(page, 'Found 2 new posts')).toBeVisible();
    await expect(card.locator('.expander')).toContainText('2 new');
    const nav = page.getByRole('navigation', { name: 'Pawchive Downloader' });
    await expect(nav.getByRole('link', { name: /Watchlist/ }).locator('.badge')).toHaveText('2');

    await card.getByRole('button', { name: 'Show new posts' }).click();
    await expect(card.getByRole('link', { name: 'Brand new outfit' })).toHaveAttribute(
      'href',
      'https://pawchive.pw/patreon/user/2581747/post/180000001',
    );
    await expect(card.getByRole('link', { name: 'Another one' })).toBeVisible();
    await card.getByRole('button', { name: 'Hide new posts' }).click();
    await expect(card.getByRole('link', { name: 'Another one' })).toHaveCount(0);

    // Mark as seen clears the count everywhere.
    await card.getByRole('button', { name: 'Mark as seen' }).click();
    await expect(card.locator('.expander')).toHaveCount(0);
    await expect(nav.getByRole('link', { name: /Watchlist/ }).locator('.badge')).toHaveCount(0);
    await expect(card.getByRole('button', { name: /Download \d+ new post/ })).toHaveCount(0);

    // A later post: downloaded with one click.
    histy.posts.push({ id: '180000003', title: 'Third' });
    await page.getByRole('button', { name: 'Check all now' }).click();
    await expect(toast(page, 'Found 1 new post')).toBeVisible();
    await card.getByRole('button', { name: 'Download 1 new post' }).dblclick();
    await expect(toast(page, 'Added 1 post to the queue')).toBeVisible();
    await expect(card.locator('.expander')).toHaveCount(0);
    await expect.poll(async () => (await jobs(page)).length).toBe(1);
    await expect(nav.getByRole('link', { name: /Downloads/ }).locator('.badge')).toHaveText('1');
  });

  test('automatic download of new posts', async ({ context, worker, extensionId }) => {
    await fakeDownloads(worker, { state: 'in_progress' });
    const histy = await mockCreator(context, BASE_POST.user, 'Histy');
    const page = await openDashboard(context, extensionId, 'watchlist');
    await send(page, 'watch:import', { lines: [CREATOR_URL] });
    await waitForBaseline(page, `patreon:${BASE_POST.user}`);
    await page.reload();
    const card = page.locator('article.card').filter({ hasText: 'Histy' });
    const auto = card.getByRole('switch', { name: 'Download new posts automatically' });
    await expect(auto).toHaveAttribute('aria-checked', 'false');
    await auto.click();
    await expect(auto).toHaveAttribute('aria-checked', 'true');
    await page.reload();
    await expect(auto).toHaveAttribute('aria-checked', 'true');

    histy.posts.push({ id: '180000001', title: 'Brand new outfit' });
    await card.getByRole('button', { name: 'Check now' }).click();
    await expect(toast(page, 'Found 1 new post')).toBeVisible();
    // Queued at once, so not left as new.
    await expect.poll(async () => (await jobs(page)).length).toBe(1);
    await expect(card.locator('.expander')).toHaveCount(0);
  });

  test('a failing creator shows its error while the others are still checked', async ({
    context,
    extensionId,
  }) => {
    const histy = await mockCreator(context, BASE_POST.user, 'Histy');
    const other = await mockCreator(context, '777', 'Other Artist', [{ id: '1', title: 'Old' }]);
    const page = await openDashboard(context, extensionId, 'watchlist');
    await send(page, 'watch:import', {
      lines: [CREATOR_URL, 'https://pawchive.pw/patreon/user/777'],
    });
    await waitForBaseline(page, `patreon:${BASE_POST.user}`);
    await waitForBaseline(page, 'patreon:777');

    other.failWith = 403;
    histy.posts.push({ id: '180000001', title: 'Brand new outfit' });
    await page.reload();
    await page.getByRole('button', { name: 'Check all now' }).click();
    await expect(toast(page, 'Found 1 new post')).toBeVisible();
    const broken = page.locator('article.card').filter({ hasText: 'Other Artist' });
    await expect(broken.locator('.error')).toContainText('HTTP 403');
    const fine = page.locator('article.card').filter({ hasText: 'Histy' });
    await expect(fine.locator('.expander')).toContainText('1 new');
    await expect(fine.locator('.error')).toHaveCount(0);
    // Creators with new posts are listed first.
    await expect(page.locator('article.card').first()).toContainText('Histy');

    // Back up: the error goes, and nothing old counts as new.
    other.failWith = null;
    await broken.getByRole('button', { name: 'Check now' }).click();
    await expect(toast(page, 'No new posts')).toBeVisible();
    await expect(broken.locator('.error')).toHaveCount(0);
    await expect(broken.locator('.expander')).toHaveCount(0);
  });

  test('a creator that failed its first check gets a clean baseline later', async ({
    context,
    extensionId,
  }) => {
    const other = await mockCreator(context, '777', 'Other Artist', [{ id: '1', title: 'Old' }]);
    other.failWith = 403;
    const page = await openDashboard(context, extensionId, 'watchlist');
    await page
      .getByRole('textbox', { name: 'Creator link' })
      .fill('https://pawchive.pw/patreon/user/777');
    await page.getByRole('button', { name: 'Watch', exact: true }).click();
    await waitForBaseline(page, 'patreon:777');
    await page.reload();
    const card = page.locator('article.card').filter({ hasText: 'Other Artist' });
    await expect(card.locator('.error')).toContainText('HTTP 403');

    other.failWith = null;
    other.posts.push({ id: '2', title: 'Newer' });
    await card.getByRole('button', { name: 'Check now' }).click();
    await expect(toast(page, 'No new posts')).toBeVisible();
    await expect(card.locator('.error')).toHaveCount(0);
    await expect(card.locator('.expander')).toHaveCount(0);
  });

  test('import a list file, export it, and remove creators', async ({ context, extensionId }) => {
    await mockCreator(context, BASE_POST.user, 'Histy');
    await mockCreator(context, '777', 'Other Artist', [{ id: '1', title: 'Old' }]);
    const page = await openDashboard(context, extensionId, 'watchlist');
    await chooseFile(
      page,
      () => page.getByRole('button', { name: 'Import' }).click(),
      textFile(
        'watchlist.txt',
        [
          CREATOR_URL,
          'garbage line',
          '',
          'https://pawchive.pw/patreon/user/777',
          POST_URL, // the same creator as the first line
          'https://example.com/patreon/user/1',
        ].join('\r\n'),
      ),
    );
    await expect(toast(page, 'Added 2 creators')).toBeVisible();
    await expect(page.locator('article.card')).toHaveCount(2);

    // The same file again adds nothing.
    await chooseFile(
      page,
      () => page.getByRole('button', { name: 'Import' }).click(),
      textFile('watchlist.txt', CREATOR_URL),
    );
    await expect(toast(page, 'Added 0 creators')).toBeVisible();
    await expect(page.locator('article.card')).toHaveCount(2);

    // Not a text file: refused.
    await chooseFile(page, () => page.getByRole('button', { name: 'Import' }).click(), {
      name: 'picture.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    });
    await expect(toast(page, 'This file is not a text file')).toBeVisible();

    const file = await savedFile(page, () => page.getByRole('button', { name: 'Export' }).click());
    expect(file.name).toBe(`pawchive-watchlist-${today()}.txt`);
    expect(file.text.trim().split('\n').sort()).toEqual(
      [CREATOR_URL, 'https://pawchive.pw/patreon/user/777'].sort(),
    );

    await page
      .locator('article.card')
      .filter({ hasText: 'Other Artist' })
      .getByRole('button', { name: 'Remove' })
      .click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('article.card')).toHaveCount(1);
    await page
      .locator('article.card')
      .filter({ hasText: 'Histy' })
      .getByRole('button', { name: 'Remove' })
      .click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('heading', { name: 'Not watching anyone yet' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Not watching anyone yet' })).toBeVisible();
  });

  test('the schedule line follows the interval setting', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page
      .getByRole('combobox', { name: 'Check watched creators', exact: true })
      .selectOption('0');
    await page.getByRole('link', { name: 'Watchlist' }).click();
    await expect(
      page.getByText('Automatic checks are off. Change this in Settings.'),
    ).toBeVisible();
  });
});

// ---------------------------------------------------------------- favorites

test.describe('dashboard: favorites', () => {
  test('paste links: posts, creators, duplicates and garbage', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'favorites');
    await expect(page.getByRole('heading', { name: 'No favorites yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Export' })).toBeDisabled();
    const input = page.getByRole('textbox', { name: 'Post or creator link' });
    const add = page.getByRole('button', { name: 'Add to favorites' });
    await expect(add).toBeDisabled();

    await input.fill('just words, https://example.com/patreon/user/1 and nothing else');
    await add.click();
    await expect(toast(page, 'No Pawchive post or creator links found.')).toBeVisible();
    await expect(input).not.toHaveValue('');

    // Mixed text: two links (one twice) among other words.
    await input.fill(`look ${POST_URL} and ${CREATOR_URL} also ${POST_URL} junk`);
    await input.press('Enter');
    await expect(toast(page, 'Added 2 favorites')).toBeVisible();
    await expect(input).toHaveValue('');
    const rows = page.locator('li.row');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: /Post\s*Pawchive\s*patreon/ })).toBeVisible();
    await expect(rows.filter({ hasText: /Creator\s*Pawchive\s*patreon/ })).toBeVisible();
    await expect(page.getByRole('link', { name: BASE_POST.id })).toHaveAttribute('href', POST_URL);

    // Already there: nothing added, and it says so.
    await input.fill(CREATOR_URL);
    await add.click();
    await expect(toast(page, 'Those are in your favorites already.')).toBeVisible();
    await expect(rows).toHaveCount(2);

    // Kemono links are favorites too, on their own site.
    await input.fill('https://kemono.cr/fanbox/user/9/post/77');
    await add.click();
    await expect(toast(page, 'Added 1 favorite')).toBeVisible();
    await expect(rows.filter({ hasText: /Post\s*Kemono\s*fanbox/ })).toBeVisible();

    // Filter by kind.
    await page.getByRole('radio', { name: 'Creators' }).click();
    await expect(rows).toHaveCount(1);
    await page.getByRole('radio', { name: 'Posts' }).click();
    await expect(rows).toHaveCount(2);
    const all = page.getByRole('radio', { name: 'All' });
    await all.click();
    await expect(rows).toHaveCount(3);
    // The one that is chosen stays so.
    await expect(all).toBeChecked();
    await all.click();
    await expect(all).toBeChecked();
    await expect(rows).toHaveCount(3);
  });

  test('import a file with titles, search, notes, export, remove', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'favorites');
    await chooseFile(
      page,
      () => page.getByRole('button', { name: 'Import' }).click(),
      textFile(
        'favorites.txt',
        `${POST_URL}\tElyms mod\n${CREATOR_URL}\tHisty the modder\nnot a link\tignored\n`,
      ),
    );
    await expect(toast(page, 'Added 2 favorites')).toBeVisible();
    const rows = page.locator('li.row');
    await expect(rows).toHaveCount(2);
    await expect(page.getByRole('link', { name: 'Elyms mod' })).toHaveAttribute('href', POST_URL);
    await expect(page.getByRole('link', { name: 'Histy the modder' })).toHaveAttribute(
      'href',
      CREATOR_URL,
    );

    // An empty file adds nothing.
    await chooseFile(
      page,
      () => page.getByRole('button', { name: 'Import' }).click(),
      textFile('empty.txt', ''),
    );
    await expect(toast(page, 'Added 0 favorites')).toBeVisible();

    // A note is kept and searched.
    const note = rows
      .filter({ hasText: 'Elyms mod' })
      .getByRole('textbox', { name: 'A note for yourself' });
    await note.fill('password in the readme');
    await note.press('Tab');
    await expect
      .poll(
        async () =>
          (await send<Array<{ title: string; note: string }>>(page, 'favorites:list')).find(
            (f) => f.title === 'Elyms mod',
          )?.note,
      )
      .toBe('password in the readme');
    await page.reload();
    await expect(note).toHaveValue('password in the readme');

    const search = page.getByRole('searchbox', { name: 'Search titles and notes' });
    await search.fill('readme');
    await expect(rows).toHaveCount(1);
    await search.fill('MODDER');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Histy the modder');
    await search.fill('nothing like it');
    await expect(rows).toHaveCount(0);
    await search.fill('');
    await expect(rows).toHaveCount(2);

    const file = await savedFile(page, () => page.getByRole('button', { name: 'Export' }).click());
    expect(file.name).toBe(`pawchive-favorites-${today()}.txt`);
    expect(file.text).toBe(`${POST_URL}\tElyms mod\n${CREATOR_URL}\tHisty the modder\n`);
    await expect(toast(page, 'Saved 2 favorites')).toBeVisible();

    await rows
      .filter({ hasText: 'Elyms mod' })
      .getByRole('button', { name: 'Remove from favorites' })
      .click();
    await expect(toast(page, 'Removed from favorites')).toBeVisible();
    await expect(rows).toHaveCount(1);
    // A slip of the finger is no loss: it comes back as it was, where it was.
    const undo = page.getByRole('button', { name: 'Undo' });
    await undo.click();
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText('Elyms mod');
    await expect(rows.first().getByRole('textbox', { name: 'A note for yourself' })).toHaveValue(
      'password in the readme',
    );
    await rows
      .filter({ hasText: 'Histy the modder' })
      .getByRole('button', { name: 'Remove from favorites' })
      .click();
    await expect(rows).toHaveCount(1);
    await undo.last().click();
    await expect(rows.last()).toContainText('Histy the modder');
    await rows.first().getByRole('button', { name: 'Remove from favorites' }).click();
    await expect(rows).toHaveCount(1);
    await rows.first().getByRole('button', { name: 'Remove from favorites' }).click();
    await expect(page.getByRole('heading', { name: 'No favorites yet' })).toBeVisible();
  });

  test('download a favorite queues it once', async ({ context, worker, extensionId }) => {
    await fakeDownloads(worker, { state: 'in_progress' });
    const page = await openDashboard(context, extensionId, 'favorites');
    await send(page, 'favorites:import', { text: `${POST_URL}\tElyms mod` });
    await page.reload();
    const row = page.locator('li.row').filter({ hasText: 'Elyms mod' });
    await row.getByRole('button', { name: 'Download' }).dblclick();
    await expect(toast(page, 'Queued 1 download')).toBeVisible();
    await expect.poll(async () => (await jobs(page)).length).toBe(1);
    await row.getByRole('button', { name: 'Download' }).click();
    await expect(toast(page, 'This download is already in the queue.')).toBeVisible();
    expect(await jobs(page)).toHaveLength(1);
    expect((await jobs(page))[0]!.title).toBe('Elyms mod');
  });
});

// --------------------------------------------------------------------- logs

test.describe('dashboard: logs', () => {
  test('lines appear live, filter by level and text, save, and clear', async ({
    context,
    extensionId,
  }) => {
    await mockCreator(context, BASE_POST.user, 'Histy');
    const other = await mockCreator(context, '777', 'Other Artist', [{ id: '1', title: 'Old' }]);
    other.failWith = 403;
    const page = await openDashboard(context, extensionId, 'logs');
    const lines = page.locator('.console .line');

    // Actions elsewhere show up here as they happen.
    await send(page, 'watch:import', { lines: [CREATOR_URL] });
    await expect(lines.filter({ hasText: 'Watching Histy' })).toBeVisible();
    await send(page, 'watch:import', { lines: ['https://pawchive.pw/patreon/user/777'] });
    const warning = lines.filter({ hasText: 'Could not check Other Artist' });
    await expect(warning).toBeVisible();
    await expect(warning.locator('.lvl')).toHaveText('warn');

    // Level chips.
    const chip = (name: string) => page.getByRole('button', { name: new RegExp(`^${name}`) });
    await expect(chip('Warnings')).toHaveAttribute('aria-pressed', 'true');
    await expect(chip('Debug')).toHaveAttribute('aria-pressed', 'false');
    await chip('Warnings').click();
    await expect(warning).toHaveCount(0);
    await expect(lines.filter({ hasText: 'Watching Histy' })).toBeVisible();
    await chip('Info').click();
    await expect(lines.filter({ hasText: 'Watching Histy' })).toHaveCount(0);
    await chip('Warnings').click();
    await chip('Info').click();
    await expect(warning).toBeVisible();

    // Text search.
    const search = page.getByRole('searchbox', { name: 'Search logs' });
    await search.fill('other artist');
    await expect(lines.filter({ hasText: 'Watching Histy' })).toHaveCount(0);
    await expect(lines.filter({ hasText: 'Other Artist' }).first()).toBeVisible();

    const file = await savedFile(page, () =>
      page.locator('header').getByRole('button', { name: 'Save' }).click(),
    );
    expect(file.name).toBe(`pawchive-downloader-${today()}.log`);
    expect(file.text).toContain('Other Artist');
    expect(file.text).not.toContain('Watching Histy');
    await search.fill('');

    // The times are written as the chosen language writes them.
    const time = lines.first().locator('.time');
    await expect(time).toHaveText(/^\d\d:\d\d:\d\d$/);
    await page.evaluate(() => chrome.storage.sync.set({ settings: { language: 'ko' } }));
    await expect(time).toHaveText(/^\d+시 \d+분 \d+초$/);
    await page.evaluate(() => chrome.storage.sync.set({ settings: { language: 'auto' } }));
    await expect(time).toHaveText(/^\d\d:\d\d:\d\d$/);

    // The level recorded is a setting.
    await page.getByRole('combobox', { name: 'Record' }).selectOption('debug');
    await expect.poll(async () => (await storedSettings(page)).logLevel).toBe('debug');
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Record' })).toHaveValue('debug');

    await page.locator('header').getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByText('No log lines')).toBeVisible();
    await expect(page.locator('header').getByRole('button', { name: 'Clear' })).toBeDisabled();
    await page.reload();
    await expect(page.getByText('No log lines')).toBeVisible();
  });
});

// ----------------------------------------------------------------- settings

test.describe('dashboard: settings', () => {
  test('every control saves and is still set after a reload', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const select = (name: string) => page.getByRole('combobox', { name, exact: true });
    const sw = (name: string) => page.getByRole('switch', { name, exact: true });
    const radio = (group: string, name: string) =>
      page.getByRole('radiogroup', { name: group, exact: true }).getByRole('radio', { name });

    const selects: Array<[string, string]> = [
      ['Time between requests', '3000'],
      ['Retries per file', '0'],
      ['If a file already exists', 'overwrite'],
      ['Preview-only files', 'skip'],
      ['Post text', 'both'],
      ['Try failed files again', '0'],
      ['Largest archive', '500'],
      ['Save files larger than this separately', '1024'],
      ['Button position', 'top-left'],
      ['Notifications', 'errors'],
      ['Check watched creators', '1440'],
    ];
    const switches = [
      'Skip files already downloaded',
      'Save metadata',
      'Save links and passwords',
      'Save comments',
      'Save announcements',
      'Save thumbnails when files are missing',
      'Save videos next to the archive',
      'Floating download button',
      'Selection on post lists',
      'Mark downloaded posts',
      'Mark posts you opened',
      'Blur previews',
      'Private notifications',
      'Keep download history',
    ];
    const before: Record<string, string | null> = {};
    for (const name of switches) before[name] = await sw(name).getAttribute('aria-checked');

    await page.getByRole('button', { name: 'Forest' }).click();
    await page.getByRole('button', { name: '#ff6b8b' }).click();
    await radio('Animations', 'Reduced').click();
    await radio('Default format', 'ZIP archive').click();
    await radio('Simultaneous downloads', '5').click();
    await radio('Panel side', 'Left').click();
    for (const [name, value] of selects) await select(name).selectOption(value);
    for (const name of switches) await sw(name).click();
    await page.getByRole('button', { name: 'Archives', exact: true }).click();
    await page.getByRole('button', { name: 'Videos', exact: true }).click();

    await expect
      .poll(async () => {
        const s = await storedSettings(page);
        return [s.theme, s.accent, s.zipMaxSizeMb, s.recordHistory, s.watchIntervalMinutes];
      })
      .toEqual(['forest', '#ff6b8b', 500, false, 1440]);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'forest');
    await expect(page.locator('button.accent.active')).toHaveAttribute('aria-label', '#ff6b8b');
    await expect(radio('Animations', 'Reduced')).toHaveAttribute('aria-checked', 'true');
    await expect(radio('Default format', 'ZIP archive')).toHaveAttribute('aria-checked', 'true');
    await expect(radio('Simultaneous downloads', '5')).toHaveAttribute('aria-checked', 'true');
    await expect(radio('Panel side', 'Left')).toHaveAttribute('aria-checked', 'true');
    for (const [name, value] of selects) await expect(select(name)).toHaveValue(value);
    for (const name of switches)
      await expect(sw(name), name).toHaveAttribute(
        'aria-checked',
        before[name] === 'true' ? 'false' : 'true',
      );
    await expect(page.getByRole('button', { name: 'Archives', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(page.getByRole('button', { name: 'Videos', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(page.getByRole('button', { name: 'Images', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const stored = await storedSettings(page);
    expect(stored).toMatchObject({
      theme: 'forest',
      reduceMotion: 'on',
      downloadMode: 'zip',
      concurrency: 5,
      requestIntervalMs: 3000,
      maxRetries: 0,
      conflictAction: 'overwrite',
      previewOnly: 'skip',
      saveContent: 'both',
      autoRetryMinutes: 0,
      zipSeparateOverMb: 1024,
      buttonCorner: 'top-left',
      panelSide: 'left',
      notifications: 'errors',
      categories: { archive: false, video: false, image: true },
    });
  });

  // Two saves started together both read the old settings; they run one
  // after the other so the second does not write back what the first changed.
  test('two quick changes in a row are both kept', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    // Two switches flipped in the same moment, as a fast double tap would.
    await page.evaluate(() => {
      for (const name of ['Save metadata', 'Save comments'])
        document
          .querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${name}"]`)!
          .click();
    });
    await expect
      .poll(async () => {
        const s = await storedSettings(page);
        return [s.saveMetadata, s.saveComments];
      })
      .toEqual([true, true]);
    await page.reload();
    await expect(page.getByRole('switch', { name: 'Save metadata', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByRole('switch', { name: 'Save comments', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  test('the look, theme and accent say which of them is chosen', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const groups = [
      page.locator('.themes.looks button'),
      page.locator('button.theme-swatch[data-preview]'),
      page.locator('button.accent:not(.custom)'),
    ];
    for (const group of groups) {
      const chosen = group.and(page.locator('[aria-pressed="true"]'));
      const others = group.and(page.locator('[aria-pressed="false"]'));
      const all = await group.count();
      await expect(chosen).toHaveCount(1);
      await expect(others).toHaveCount(all - 1);
      // (The first of each is the one to begin with.)
      await group.nth(2).click();
      await expect(group.nth(2)).toHaveAttribute('aria-pressed', 'true');
      await expect(chosen).toHaveCount(1);
      await expect(others).toHaveCount(all - 1);
      await group.first().click();
    }
  });

  test('a custom accent color, and the look and language persist', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page.locator('input[type="color"]').fill('#123456');
    await expect.poll(async () => (await storedSettings(page)).accent).toBe('#123456');
    await expect(page.locator('button.accent.active')).toHaveCount(0);

    await page.getByRole('button', { name: 'Night ink' }).click();
    await expect(
      page.getByText('Night ink brings its own colors.', { exact: false }),
    ).toBeVisible();
    await page.getByRole('combobox', { name: 'Language' }).selectOption('fr');
    await expect(page.getByRole('heading', { level: 1, name: 'Paramètres' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Paramètres' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-look', 'ink');
    await expect(page.locator('input[type="color"]')).toHaveValue('#123456');
    await expect(page.locator('html')).toHaveAttribute('lang', /fr/);
    // Back to the browser's language.
    await page.locator('select').first().selectOption('auto');
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  });

  test('templates: invalid ones show an error and are not saved; presets and tokens', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const folder = page.getByRole('textbox', { name: 'Folder', exact: true });
    const file = page.getByRole('textbox', { name: 'File name', exact: true });
    const zip = page.getByRole('textbox', { name: 'ZIP name', exact: true });
    const example = page.locator('.example code').first();
    const original = await file.inputValue();
    const originalFolder = await folder.inputValue();
    await expect(example).toHaveText(
      'Pawchive/Histy (patreon)/2026-11-17 Early access_ new outfit pack [175580645]/03_Screenshot (1790).png',
    );

    const cases: Array<[string, string]> = [
      ['{bogus}_{filename}', 'Contains an unknown token.'],
      ['../{filename}', 'Folders cannot go up with "..".'],
      ['{filename', 'A brace is not closed.'],
      ['', 'This cannot be empty.'],
    ];
    for (const [value, error] of cases) {
      await file.fill(value);
      await expect(page.getByText(error)).toBeVisible();
      await expect(file).toHaveAttribute('aria-invalid', 'true');
      await file.press('Enter');
      await file.blur();
    }
    expect((await storedSettings(page)).fileTemplate).toBeUndefined();
    await page.reload();
    await expect(file).toHaveValue(original);
    await expect(file).toHaveAttribute('aria-invalid', 'false');

    // The folder may be empty (files land in the downloads folder itself),
    // but cannot climb out of it.
    await folder.fill('{creator}/../..');
    await expect(page.getByText('Folders cannot go up with "..".')).toBeVisible();
    await folder.press('Enter');
    await page.reload();
    await expect(folder).toHaveValue(originalFolder);

    // Valid edits save on Enter and on leaving the field, and update the example.
    await file.fill('{post_id}-{filename}');
    await file.press('Enter');
    await expect
      .poll(async () => (await storedSettings(page)).fileTemplate)
      .toBe('{post_id}-{filename}');
    await expect(example).toHaveText(/\/175580645-Screenshot \(1790\)\.png$/);
    await zip.fill('{post_id} archive');
    await zip.blur();
    await expect
      .poll(async () => (await storedSettings(page)).archiveTemplate)
      .toBe('{post_id} archive');
    await expect(page.locator('.example code').nth(1)).toHaveText(/\/175580645 archive\.zip$/);

    // Presets.
    const fileField = page.locator('.template').filter({ has: file });
    await fileField.getByRole('button', { name: 'Content hash' }).click();
    await expect(file).toHaveValue('{hash}.{ext}');
    await expect(fileField.getByRole('button', { name: 'Content hash' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const folderField = page.locator('.template').filter({ has: folder });
    await folderField.getByRole('button', { name: 'One folder' }).click();
    await expect(folder).toHaveValue('{site}');
    await expect(example).toHaveText(/^Pawchive\/[0-9a-f]{64}\.png$/);

    // Tokens are added to the end.
    await fileField.getByRole('button', { name: 'Show tokens' }).click();
    await fileField.getByRole('button', { name: /^\{post_id\}/ }).click();
    await expect(file).toHaveValue('{hash}.{ext}{post_id}');
    await fileField.getByRole('button', { name: 'Hide tokens' }).click();
    await expect(fileField.getByRole('button', { name: /^\{post_id\}/ })).toHaveCount(0);

    await page.reload();
    await expect(file).toHaveValue('{hash}.{ext}{post_id}');
    await expect(folder).toHaveValue('{site}');
    await expect(zip).toHaveValue('{post_id} archive');
  });

  test('export settings, then import them back', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page.getByRole('button', { name: 'Plum' }).click();
    await page
      .getByRole('radiogroup', { name: 'Simultaneous downloads' })
      .getByRole('radio', { name: '2' })
      .click();
    await expect.poll(async () => (await storedSettings(page)).concurrency).toBe(2);

    const data = page.locator('#s-data');
    const file = await savedFile(page, () =>
      data.getByRole('button', { name: 'Export', exact: true }).click(),
    );
    expect(file.name).toBe(`pawchive-downloader-settings-${today()}.json`);
    const exported = JSON.parse(file.text) as { app: string; settings: Record<string, unknown> };
    expect(exported.app).toBe('pawchive-downloader');
    expect(exported.settings).toMatchObject({ theme: 'plum', concurrency: 2 });

    // Change things, then bring the file back.
    await page.getByRole('button', { name: 'Ember' }).click();
    await expect.poll(async () => (await storedSettings(page)).theme).toBe('ember');
    await chooseFile(
      page,
      () => data.getByRole('button', { name: 'Import', exact: true }).click(),
      jsonFile('settings.json', file.text),
    );
    await expect(toast(page, 'Settings imported')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'plum');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'plum');
    await expect(
      page.getByRole('radiogroup', { name: 'Simultaneous downloads' }).getByRole('radio', {
        name: '2',
      }),
    ).toHaveAttribute('aria-checked', 'true');
  });

  test('importing a damaged, foreign, non-JSON, binary or oversized file', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const importButton = page
      .locator('#s-data')
      .getByRole('button', { name: 'Import', exact: true });
    const pick = (file: { name: string; mimeType: string; buffer: Buffer }) =>
      chooseFile(page, () => importButton.click(), file);

    // Hand-edited: bad values fall back, good ones apply, unknown keys are dropped.
    await pick(
      jsonFile('edited.json', {
        settings: {
          theme: 'neon-pink',
          concurrency: 99,
          requestIntervalMs: 10,
          accent: 'red',
          fileTemplate: '../{bogus}',
          downloadMode: 'zip',
          panelSide: 'left',
          evil: '<script>',
        },
      }),
    );
    await expect(toast(page, 'Settings imported')).toBeVisible();
    await expect
      .poll(async () => {
        const s = await storedSettings(page);
        return [s.theme, s.concurrency, s.requestIntervalMs, s.accent, s.downloadMode, s.panelSide];
      })
      .toEqual(['midnight', 5, 1000, '#8b7cf6', 'zip', 'left']);
    const stored = await storedSettings(page);
    expect(stored.fileTemplate).toBe('{index:2}_{filename}');
    expect(stored).not.toHaveProperty('evil');

    const failed = 'That file does not contain Pawchive Downloader settings.';
    for (const [name, body] of [
      ['broken.json', '{"settings": {"theme": "plum"'],
      ['favorites.json', '["https://pawchive.pw/patreon/user/1"]'],
      ['other.json', '{"hello": "world"}'],
      ['null.json', 'null'],
    ] as const) {
      await dismissToasts(page);
      await pick(jsonFile(name, body));
      await expect(toast(page, failed), name).toBeVisible();
    }
    await expect.poll(async () => (await storedSettings(page)).theme).toBe('midnight');

    await pick({
      name: 'image.json',
      mimeType: 'application/json',
      buffer: Buffer.from([1, 0, 2]),
    });
    await expect(toast(page, 'This file is not a text file')).toBeVisible();

    await pick({
      name: 'huge.json',
      mimeType: 'application/json',
      buffer: Buffer.alloc(8 * 1024 * 1024 + 1, 0x20),
    });
    await expect(toast(page, 'The file is too big to open (8 MB at most)')).toBeVisible();
    // Nothing of those changed the settings.
    expect(await storedSettings(page)).toMatchObject({ downloadMode: 'zip', panelSide: 'left' });
  });

  test('reset settings: cancel keeps them, confirm restores the defaults', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page.getByRole('button', { name: 'Graphite' }).click();
    await page.getByRole('switch', { name: 'Save metadata', exact: true }).click();
    await expect.poll(async () => (await storedSettings(page)).theme).toBe('graphite');

    const resetButton = page.locator('#s-data').getByRole('button', { name: 'Reset settings' });
    const dialog = page.getByRole('dialog', { name: 'Reset all settings?' });
    await resetButton.click();
    await expect(dialog).toContainText('Every setting goes back to its default.');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect((await storedSettings(page)).theme).toBe('graphite');

    // The keyboard goes round in the dialog, and back to the button after it.
    await resetButton.press('Enter');
    const confirm = dialog.getByRole('button', { name: 'Reset settings' });
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(confirm).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(confirm).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(resetButton).toBeFocused();

    // A click on the backdrop cancels too.
    await resetButton.click();
    await page.locator('.scrim').click({ position: { x: 5, y: 5 } });
    await expect(dialog).toHaveCount(0);

    await resetButton.click();
    await dialog.getByRole('button', { name: 'Reset settings' }).click();
    await expect(toast(page, 'Settings reset')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'midnight');
    await expect(page.getByRole('switch', { name: 'Save metadata', exact: true })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(await storedSettings(page)).toMatchObject({ theme: 'midnight', saveMetadata: false });
  });

  test('backup: save, restore what is missing, and refuse damaged files', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    await mockCreator(context, BASE_POST.user, 'Histy');
    const page = await openDashboard(context, extensionId, 'settings');
    await send(page, 'favorites:import', { text: `${POST_URL}\tElyms mod` });
    await send(page, 'watch:import', { lines: [CREATOR_URL] });
    await finishedJob(page);
    await page.getByRole('button', { name: 'Plum' }).click();
    await expect.poll(async () => (await storedSettings(page)).theme).toBe('plum');

    const data = page.locator('#s-data');
    const backup = await savedFile(page, () =>
      data.getByRole('button', { name: 'Save backup' }).click(),
    );
    await expect(toast(page, 'Backup saved')).toBeVisible();
    expect(backup.name).toBe(`pawchive-downloader-backup-${today()}.json`);
    const parsed = JSON.parse(backup.text) as {
      format: string;
      settings: { theme: string };
      watchlist: unknown[];
      favorites: Array<{ title: string }>;
      history: Array<{ title: string }>;
    };
    expect(parsed.format).toBe('pawchive-downloader-extension-backup');
    expect(parsed.settings.theme).toBe('plum');
    expect(parsed.watchlist).toHaveLength(1);
    expect(parsed.favorites.map((f) => f.title)).toEqual(['Elyms mod']);
    expect(parsed.history.map((h) => h.title)).toEqual([POST_TITLE]);

    // Lose it all, then restore.
    const favorites = await send<Array<{ key: string }>>(page, 'favorites:list');
    await send(page, 'favorites:remove', { keys: favorites.map((f) => f.key) });
    await send(page, 'watch:remove', { key: `patreon:${BASE_POST.user}` });
    await send(page, 'history:clear', { forgetFiles: true });
    await page.getByRole('button', { name: 'Ember' }).click();
    await expect.poll(async () => (await storedSettings(page)).theme).toBe('ember');

    const restore = () => data.getByRole('button', { name: 'Restore' }).click();
    await chooseFile(page, restore, jsonFile('backup.json', backup.text));
    await expect(
      toast(page, 'Restored. Watched creators: 1, favorites: 1, downloads: 1.'),
    ).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'plum');
    expect(await send<unknown[]>(page, 'favorites:list')).toHaveLength(1);
    expect(await send<unknown[]>(page, 'watch:list')).toHaveLength(1);
    expect(await send<unknown[]>(page, 'history:list')).toHaveLength(1);

    // The same backup again adds nothing.
    await dismissToasts(page);
    await chooseFile(page, restore, jsonFile('backup.json', backup.text));
    await expect(
      toast(page, 'Restored. Watched creators: 0, favorites: 0, downloads: 0.'),
    ).toBeVisible();

    // Damaged or foreign files are refused and change nothing.
    for (const body of [
      '{"format": "pawchive-downloader-extension-backup"',
      '{"format": "x"}',
      'hello',
    ]) {
      await dismissToasts(page);
      await chooseFile(page, restore, jsonFile('bad.json', body));
      await expect(toast(page, 'That file is not a Pawchive Downloader backup')).toBeVisible();
    }

    // Hand-edited: broken entries are dropped, sound ones restored, and the
    // pages still work.
    await dismissToasts(page);
    await chooseFile(
      page,
      restore,
      jsonFile('edited.json', {
        format: 'pawchive-downloader-extension-backup',
        settings: { theme: 'nope' },
        watchlist: [{ service: 'bad service!', creatorId: '1' }, { service: 'patreon' }, 5],
        favorites: [
          { kind: 'creator', service: 'fanbox', creatorId: '42', title: 'Fanbox artist' },
          { kind: 'post', service: 'patreon', creatorId: '1' },
          null,
        ],
        history: [{ id: 'h1', title: 'Old download', files: { done: 'many' }, refs: 'x' }, {}],
        reads: 'nope',
      }),
    );
    await expect(
      toast(page, 'Restored. Watched creators: 0, favorites: 1, downloads: 1.'),
    ).toBeVisible();
    await page.getByRole('link', { name: 'Favorites' }).click();
    await expect(page.getByRole('link', { name: 'Fanbox artist' })).toBeVisible();
    await page.getByRole('link', { name: 'History' }).click();
    await expect(page.locator('article.row').filter({ hasText: 'Old download' })).toBeVisible();
    await page.getByRole('link', { name: 'Watchlist' }).click();
    await expect(page.locator('article.card')).toHaveCount(1);
  });

  test('every page opens at its top', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page.setViewportSize({ width: 1100, height: 500 });
    const y = () => page.evaluate(() => window.scrollY);
    const down = async () => {
      await page.evaluate(() => window.scrollTo(0, 1200));
      await expect.poll(y).toBeGreaterThan(100);
    };
    await down();
    await page.getByRole('link', { name: 'About' }).click();
    await expect.poll(y).toBe(0);
    await page.getByRole('link', { name: 'Settings' }).click();
    await down();
    // The popup opens a page of a dashboard that is already there like this.
    await page.evaluate(() => (location.hash = 'about'));
    await expect.poll(y).toBe(0);
  });

  test('jump links scroll to their section', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page.setViewportSize({ width: 1100, height: 700 });
    const jump = page.locator('nav.jump');
    for (const [label, id] of [
      ['Data', 's-data'],
      ['Keyboard shortcuts', 's-shortcuts'],
      ['File names', 's-naming'],
      ['Appearance', 's-appearance'],
    ] as const) {
      await jump.getByRole('link', { name: label, exact: true }).click();
      await expect(page.locator(`#${id} h2`)).toBeInViewport();
    }
    // The page stays on Settings.
    await expect(page).toHaveURL(/#settings$/);
  });

  test('keyboard shortcuts are listed and the browser page opens', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const section = page.locator('#s-shortcuts');
    await expect(section.getByText('Open or close the panel')).toBeVisible();
    await expect(section.getByText('Download the post you are viewing')).toBeVisible();
    // (A browser just started may still be setting them: coming back to the
    // page reads them again.)
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      // (Neither may be one the browser keeps for itself.)
      await expect(section.locator('.keys')).toHaveText(['AltShiftS', 'AltShiftO'], {
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });
    // One that was taken away in the browser's settings is not set.
    await page.evaluate(async () => {
      const { commands } = (
        globalThis as unknown as {
          chrome: { commands: { getAll(): Promise<Array<{ shortcut: string }>> } };
        }
      ).chrome;
      const all = await commands.getAll();
      commands.getAll = () => Promise.resolve(all.map((c) => ({ ...c, shortcut: '' })));
      window.dispatchEvent(new Event('focus'));
    });
    await expect(section.getByText('Not set')).toHaveCount(2);
    await expect(section.locator('.keys')).toHaveCount(0);

    const opened = context.waitForEvent('page');
    await section.getByRole('button', { name: 'Open browser settings' }).click();
    expect((await opened).url()).toMatch(/^chrome:\/\/extensions\/shortcuts/);
  });

  test('the desktop app section without the app: unpaired, and a bad code is refused', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const section = page.locator('#s-app');
    await expect(section.getByText('Pawchive Downloader is not running')).toBeVisible();
    await expect(section.getByRole('link', { name: 'Get Pawchive Downloader' })).toHaveAttribute(
      'href',
      'https://github.com/VoxDroid/PawchiveDownloader',
    );
    await expect(section.getByRole('button', { name: 'Unpair' })).toHaveCount(0);
    await expect(section.getByRole('switch', { name: 'Send downloads to the app' })).toHaveCount(0);

    await section.getByRole('button', { name: 'Check again' }).click();
    await expect(section.getByText('Pawchive Downloader is not running')).toBeVisible();

    // Not six digits: refused before anything is sent.
    await section.getByRole('textbox', { name: 'Pairing code' }).fill('12a4');
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(toast(page, 'That code is wrong or has expired.')).toBeVisible();
    const status = await send<{ paired: boolean }>(page, 'bridge:status');
    expect(status.paired).toBe(false);
  });
});

// -------------------------------------------------------------------- popup

test.describe('popup', () => {
  test('on a post: download it (once), watch its creator, and open the panel', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, { state: 'in_progress' });
    const { site, popup } = await popupOver(context, extensionId, POST_URL);
    await expect(popup.getByText('Post', { exact: true })).toBeVisible();
    await expect(popup.locator('.ctx-title')).toHaveText(POST_TITLE);
    await expect(popup.getByText('Nothing downloaded yet. Open a post to start.')).toBeVisible();

    await popup.getByRole('button', { name: 'Download this post' }).click();
    await expect(toast(popup, 'Added the post to the queue')).toBeVisible();
    const card = popup.locator('article.job');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(POST_TITLE);
    await expect(popup.getByText('1 running')).toBeVisible();
    await popup.getByRole('button', { name: 'Download this post' }).click();
    await expect(toast(popup, 'This download is already in the queue.')).toBeVisible();
    expect(await jobs(popup)).toHaveLength(1);

    // The job's controls work from the popup.
    await card.getByRole('button', { name: 'Pause' }).click();
    await expect(card).toContainText('Paused');
    await card.getByRole('button', { name: 'Resume' }).click();
    await expect(card.getByRole('button', { name: 'Pause' })).toBeVisible();
    await card.getByRole('button', { name: 'Cancel' }).click();
    await expect(card).toContainText(/Cancelled|Completed/);
    await expect(popup.getByText('1 running')).toHaveCount(0);

    const watch = popup.getByRole('button', { name: 'Watch', exact: true });
    await watch.click();
    await expect(popup.getByRole('button', { name: 'Watching' })).toBeVisible();
    await expect
      .poll(async () => (await send<Array<{ key: string }>>(popup, 'watch:list')).map((e) => e.key))
      .toEqual(['patreon:2581747']);
    await popup.reload();
    await expect(popup.getByRole('button', { name: 'Watching' })).toBeVisible();
    await popup.getByRole('button', { name: 'Watching' }).click();
    await expect(watch).toBeVisible();
    expect(await send<unknown[]>(popup, 'watch:list')).toHaveLength(0);

    await popup.getByRole('button', { name: 'Open panel' }).click();
    await expect(
      site
        .locator('pawchive-downloader')
        .getByRole('complementary', { name: 'Pawchive Downloader' }),
    ).toBeVisible();
  });

  test('on a creator page: download all posts', async ({ context, worker, extensionId }) => {
    await fakeDownloads(worker, { state: 'in_progress' });
    const { popup } = await popupOver(context, extensionId, CREATOR_URL);
    await expect(popup.getByText('Creator', { exact: true })).toBeVisible();
    await expect(popup.locator('.ctx-title')).toHaveText('Posts of Histy');
    await popup.getByRole('button', { name: 'Download all posts' }).click();
    await expect(toast(popup, 'Queued every post from Histy')).toBeVisible();
    await expect.poll(async () => (await jobs(popup)).length).toBe(1);
  });

  test('off the site: opening Pawchive', async ({ context, extensionId }) => {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(popup.getByRole('heading', { name: 'Not on Pawchive' })).toBeVisible();
    const opened = context.waitForEvent('page');
    await popup.getByRole('button', { name: 'Open Pawchive' }).click();
    const site = await opened;
    await expect(site).toHaveURL('https://pawchive.pw/posts');
  });

  test('header and footer buttons open dashboard pages and the folder', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    await openDashboard(context, extensionId, 'about');
    const openFrom = async (name: string, route: string) => {
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      // The popup closes itself, sometimes before the click is reported back.
      await popup
        .getByRole('button', { name, exact: true })
        .click()
        .catch((error: unknown) => {
          if (!popup.isClosed()) throw error;
        });
      // The open dashboard tab is reused and switched to the page.
      await expect
        .poll(() =>
          context
            .pages()
            .filter((p) => p.url().includes('/options.html'))
            .some((p) => p.url().endsWith(`#${route}`)),
        )
        .toBe(true);
      if (!popup.isClosed()) await popup.close();
    };
    await openFrom('Downloads', 'downloads');
    await openFrom('Settings', 'settings');
    await openFrom('History', 'history');
    await openFrom('Watchlist', 'watchlist');
    // No new dashboard tabs: the existing ones were reused.
    const dashboards = context.pages().filter((p) => p.url().includes('/options.html'));
    expect(dashboards.length).toBeLessThanOrEqual(2);

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.getByRole('button', { name: 'Folder' }).click();
    await expect.poll(() => fake(worker, '__folderOpened')).toBe(1);
  });

  test('new posts from watched creators: note in the popup opens the watchlist', async ({
    context,
    extensionId,
  }) => {
    const histy = await mockCreator(context, BASE_POST.user, 'Histy');
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(popup.locator('.news')).toHaveCount(0);
    await send(popup, 'watch:import', { lines: [CREATOR_URL] });
    await waitForBaseline(popup, `patreon:${BASE_POST.user}`);
    histy.posts.push({ id: '180000001', title: 'Brand new outfit' });
    histy.posts.push({ id: '180000002', title: 'Another' });
    histy.posts.push({ id: '180000003', title: 'And another' });
    await send(popup, 'watch:check', {});

    // Live: the open popup shows it without a reload.
    const note = popup.getByRole('button', { name: '3 new posts from creators you watch' });
    await expect(note).toBeVisible();
    await note.click();
    await expect
      .poll(() => context.pages().some((p) => p.url().endsWith('/options.html#watchlist')))
      .toBe(true);
    const dashboard = context.pages().find((p) => p.url().endsWith('/options.html#watchlist'))!;
    await expect(dashboard.getByRole('heading', { level: 1, name: 'Watchlist' })).toBeVisible();
    await expect(
      dashboard.locator('article.card').filter({ hasText: 'Histy' }).locator('.expander'),
    ).toContainText('3 new');

    // Seen in the dashboard: the popup's note goes away.
    const fresh = await context.newPage();
    await fresh.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(fresh.locator('.news')).toBeVisible();
    await dashboard
      .locator('article.card')
      .filter({ hasText: 'Histy' })
      .getByRole('button', { name: 'Mark as seen' })
      .click();
    await expect(fresh.locator('.news')).toHaveCount(0);
  });
});

// ------------------------------------------------------------ narrow window

test.describe('dashboard in a narrow window', () => {
  test('the nav becomes a top bar and every page stays usable', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 600, height: 900 });
    await page.goto(dashboardUrl(extensionId, 'downloads'));
    const nav = page.getByRole('navigation', { name: 'Pawchive Downloader' });
    await expect(page.getByRole('heading', { level: 1, name: 'Downloads' })).toBeVisible();

    // A bar across the top, its links in one row, the footer hidden.
    const navBox = (await nav.boundingBox())!;
    expect(navBox.y).toBe(0);
    expect(navBox.width).toBeGreaterThanOrEqual(590);
    expect(navBox.height).toBeLessThan(200);
    const heading = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    expect(heading.y).toBeGreaterThan(navBox.y + navBox.height - 1);
    const links = nav.getByRole('link');
    const first = (await links.first().boundingBox())!;
    const last = (await links.last().boundingBox())!;
    expect(Math.abs(first.y - last.y)).toBeLessThan(2);
    await expect(nav.locator('.nav-foot')).toBeHidden();

    for (const route of ['history', 'watchlist', 'favorites', 'logs', 'settings', 'about']) {
      const link = nav.locator(`a[href="#${route}"]`);
      await link.click();
      await expect(link).toHaveAttribute('aria-current', 'page');
      await expect(page).toHaveURL(new RegExp(`#${route}$`));
      // The open tab is scrolled into the strip's view.
      await expect(link).toBeInViewport();
      // Nothing sticks out sideways.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        route,
      ).toBe(true);
    }

    // Settings controls still work at this width.
    await nav.locator('a[href="#settings"]').click();
    await page.getByRole('button', { name: 'Light' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });

  test('the section names of Settings scroll with the wheel and arrows', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    await page.setViewportSize({ width: 500, height: 640 });
    const bar = page.locator('.jump .row');
    const at = () => bar.evaluate((e) => Math.round(e.scrollLeft));
    const back = page.locator('.jump .before');
    const on = page.locator('.jump .after');
    await expect(on).toBeVisible();
    await expect(back).toBeHidden();

    // The wheel, turned twice in a row: both turns count.
    // (In one step: on a busy computer they would come too far apart.)
    await bar.evaluate((e) => {
      const turn = () => new WheelEvent('wheel', { deltaY: 100, cancelable: true });
      e.dispatchEvent(turn());
      e.dispatchEvent(turn());
    });
    await expect.poll(at).toBe(200);
    await bar.hover();
    await expect(back).toBeVisible();
    // Sideways, the browser moves it; with Ctrl held it is no turn for the bar.
    await page.mouse.wheel(40, 0);
    await expect.poll(at).toBe(240);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Control');
    expect(await at()).toBe(240);

    // The arrows go on to the end and back.
    await expect(async () => {
      if (await on.isVisible()) await on.click();
      await expect(on).toBeHidden({ timeout: 500 });
    }).toPass();
    await expect(page.locator('.jump').getByRole('link', { name: 'Data' })).toBeInViewport({
      ratio: 0.95,
    });
    await expect(async () => {
      if (await back.isVisible()) await back.click();
      await expect(back).toBeHidden({ timeout: 500 });
    }).toPass();

    // Reading on brings the name of the part into view.
    await page.locator('#s-shortcuts').evaluate((e) => e.scrollIntoView());
    const current = page.locator('.jump [aria-current]');
    await expect(current).toHaveText('Keyboard shortcuts');
    await expect(current).toBeInViewport({ ratio: 0.95 });

    // With room beside the page there is a list, and the wheel moves the page.
    await page.setViewportSize({ width: 1280, height: 700 });
    await expect(page.locator('.jump .end')).toHaveCount(0);
    const top = () => page.evaluate(() => window.scrollY);
    const before = await top();
    await bar.hover();
    await page.mouse.wheel(0, -100);
    await expect.poll(top).toBeLessThan(before);
  });
});

// --------------------------------------------------- what is there to be seen

/** A history entry finished so long ago. */
async function oneDownload(page: Page, ago: number): Promise<void> {
  const at = Date.now() - ago;
  const history = [
    {
      id: 'old',
      title: 'Sketches',
      subtitle: '',
      creator: null,
      mode: 'individual',
      status: 'done',
      createdAt: at,
      finishedAt: at,
      postCount: 1,
      files: { done: 1, failed: 0, skipped: 0 },
      bytes: 1,
      folder: 'Pawchive/Sketches',
      refs: [],
      errors: [],
    },
  ];
  await send(page, 'backup:restore', {
    text: JSON.stringify({
      format: 'pawchive-downloader-extension-backup',
      version: 1,
      history,
    }),
  });
}

test('a watched creator’s name is whole where there is room for it', async ({
  context,
  extensionId,
}) => {
  const name = 'Wilhelmina Featherstonehaugh Illustrations';
  const page = await openDashboard(context, extensionId, 'watchlist');
  await page.evaluate(async (name) => {
    const entry = {
      key: 'patreon:501',
      service: 'patreon',
      creatorId: '501',
      name,
      addedAt: 1,
      lastCheckedAt: 2,
      seenIds: ['9'],
      // Something to download takes room on the line.
      newPosts: [{ id: '9', title: 'New', published: null, files: 1 }],
      error: null,
      autoDownload: false,
    };
    const { local } = (
      globalThis as unknown as {
        chrome: { storage: { local: { set(items: object): Promise<void> } } };
      }
    ).chrome.storage;
    await local.set({ watchlist: [entry] });
  }, name);
  // Wide, and so narrow that the name goes on in a second line.
  for (const width of [1920, 1280, 420]) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload();
    const shown = page.locator('article.card .name');
    await expect(shown).toHaveText(name);
    const cut = await shown.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(cut, `${width} wide`).toBeLessThanOrEqual(0);
  }
});

test('a dialog scrolls in a low window and keeps its buttons on the screen', async ({
  context,
  extensionId,
}) => {
  const page = await openDashboard(context, extensionId, 'history');
  await oneDownload(page, 60_000);
  await page.evaluate(() => chrome.storage.sync.set({ settings: { language: 'de' } }));
  await page.reload();
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('header button.danger').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 360, height: 320 });
  const buttons = dialog.locator('.actions button');
  await expect(buttons).toHaveCount(2);
  for (const part of [dialog.getByRole('heading'), buttons.first(), buttons.last()])
    await expect(part).toBeInViewport({ ratio: 1 });
  const body = dialog.locator('.body');
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // What is below is reached by scrolling.
  const box = dialog.getByRole('checkbox');
  await body.hover();
  await page.mouse.wheel(0, 1000);
  await expect(box).toBeInViewport({ ratio: 1 });
});

/** How far the words of a button stand out from what is painted behind them. */
const contrast = (button: Locator) =>
  button.evaluate((el) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const paint = canvas.getContext('2d', { willReadFrequently: true })!;
    const chain: Element[] = [];
    for (let at: Element | null = el; at; at = at.parentElement) chain.unshift(at);
    const fill = (color: string) => {
      paint.fillStyle = color;
      paint.fillRect(0, 0, 1, 1);
    };
    const light = () => {
      const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
    };
    fill('white');
    for (const node of chain) fill(getComputedStyle(node).backgroundColor);
    const behind = light();
    fill(getComputedStyle(el.querySelector('.label') ?? el).color);
    const words = light();
    return Math.max(behind, words) / Math.min(behind, words);
  });

test('"Clear history" can be read in every light theme', async ({ context, extensionId }) => {
  const page = await openDashboard(context, extensionId, 'history');
  await oneDownload(page, 60_000);
  for (const theme of ['light', 'paper', 'mint']) {
    await page.evaluate(
      (theme) => chrome.storage.sync.set({ settings: { theme, reduceMotion: 'on' } }),
      theme,
    );
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const button = page.locator('header button.danger');
    await expect(button).toBeEnabled();
    await expect.poll(() => contrast(button), { message: theme }).toBeGreaterThanOrEqual(4.5);
    await button.hover();
    await page.waitForTimeout(400);
    expect(await contrast(button), theme).toBeGreaterThanOrEqual(4.5);
    await button.click();
    const confirm = page.getByRole('dialog').locator('.actions button.danger');
    await page.mouse.move(0, 0);
    await expect.poll(() => contrast(confirm), { message: theme }).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press('Escape');
  }
});

test('a time such as "seconds ago" goes on while the page is open', async ({
  context,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(dashboardUrl(extensionId, 'history'));
  await oneDownload(page, 10_000);
  await page.reload();
  const row = page.locator('article.row');
  await expect(row).toContainText(/seconds? ago/);
  await page.clock.fastForward('05:00');
  await expect(row).toContainText('5 minutes ago');
});
