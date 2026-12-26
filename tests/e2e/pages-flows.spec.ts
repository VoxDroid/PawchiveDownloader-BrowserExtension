/**
 * What the dashboard and the toolbar popup do when things are not the happy
 * path: the background or the browser saying no, pickers closed without a
 * file, a second tab that is behind, and the desktop app's pairing and queue.
 *
 * Downloads never reach the disk (see the `worker` fixture) and the desktop
 * app is a fake one, so no real app or site is ever reached.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContext, Locator, Page, Worker } from '@playwright/test';
import { fakeApp, paired } from './fake-app';
import { CREATOR_URL, expect, POST_URL, test as base } from './fixtures';

// The `chrome` global of extension pages and the service worker, as far as
// these tests use it.
declare const chrome: {
  runtime: {
    sendMessage: (message: unknown) => Promise<unknown>;
    connect: (info: unknown) => unknown;
    getPlatformInfo: () => Promise<unknown>;
  };
  storage: {
    sync: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: object) => Promise<void>;
    };
    local: { get: (key: string) => Promise<Record<string, unknown>> };
  };
  downloads: Record<string, unknown>;
  permissions: { contains: unknown; request: unknown };
  commands: { getAll: unknown };
  tabs: { query: unknown; sendMessage: unknown; create: unknown; reload: unknown };
};

/**
 * No request of these tests may reach a desktop app really running on this
 * computer. A fake app registered later answers before this does.
 */
const test = base.extend({
  context: async ({ context }, use) => {
    await context.route(/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//, (route) =>
      route.abort('connectionrefused'),
    );
    await use(context);
  },
});

const BASE_POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as {
  id: string;
  title: string;
  user: string;
};
const SECOND_POST = '175180194';

// ------------------------------------------------------------------ helpers

/** How an extension page's request to the background is answered instead. */
type Rule =
  /** The background reports an error. */
  | { fail: string }
  /** Sending itself throws, with something that is no Error. */
  | { throws: string }
  /** A made up answer. */
  | { data: unknown }
  /** Held back until `release` is called, then asked for real. */
  | { hold: true };

interface Wrapped {
  __rules: Record<string, Rule>;
  __sent: Array<Record<string, unknown>>;
  __held: Array<() => void>;
  __offline: boolean;
}

/**
 * Records what the page asks the background and lets a test answer some of it.
 * A rule is named by the request's type, or `type:jobId` for one job only.
 */
async function interceptMessages(page: Page, rules: Record<string, Rule> = {}): Promise<void> {
  await page.addInitScript((initial) => {
    const w = window as unknown as Wrapped;
    w.__rules = initial as Wrapped['__rules'];
    w.__sent = [];
    w.__held = [];
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (message: unknown) => {
      const m = message as { type: string; jobId?: string };
      w.__sent.push(m as unknown as Record<string, unknown>);
      const rule = w.__rules[`${m.type}:${m.jobId}`] ?? w.__rules[m.type];
      if (!rule) return real(message);
      if ('fail' in rule) return { ok: false, error: rule.fail };
      if ('data' in rule) return { ok: true, data: rule.data };
      if ('throws' in rule) return Promise.reject(rule.throws);
      await new Promise<void>((done) => w.__held.push(done));
      return real(message);
    };
  }, rules);
}

const setRules = (page: Page, rules: Record<string, Rule>) =>
  page.evaluate((r) => void ((window as unknown as Wrapped).__rules = r), rules);

const release = (page: Page) =>
  page.evaluate(() => (window as unknown as Wrapped).__held.splice(0).forEach((done) => done()));

const sent = (page: Page, type: string) =>
  page.evaluate((t) => (window as unknown as Wrapped).__sent.filter((m) => m.type === t), type);

const dashboardUrl = (extensionId: string, route = '') =>
  `chrome-extension://${extensionId}/options.html${route && `#${route}`}`;

const popupUrl = (extensionId: string) => `chrome-extension://${extensionId}/popup.html`;

async function openDashboard(
  context: BrowserContext,
  extensionId: string,
  route: string,
  prepare?: (page: Page) => Promise<unknown>,
): Promise<Page> {
  const page = await context.newPage();
  await prepare?.(page);
  await page.goto(dashboardUrl(extensionId, route));
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  return page;
}

/** Opens the popup as if over `url`: the popup reads the active tab of its window. */
async function popupOver(
  context: BrowserContext,
  extensionId: string,
  url: string,
  prepare?: (page: Page) => Promise<unknown>,
): Promise<{ site: Page; popup: Page }> {
  const site = await context.newPage();
  await site.goto(url);
  const popup = await context.newPage();
  await prepare?.(popup);
  await popup.goto(popupUrl(extensionId));
  await site.bringToFront();
  await popup.reload();
  return { site, popup };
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

/** Records what the engine asked for and says every download finished. */
async function finishDownloads(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const g = globalThis as unknown as {
      __downloads: Array<{ filename: string }>;
      __folderOpened: number;
    };
    g.__folderOpened = 0;
    chrome.downloads.search = async (query: { id?: number }) =>
      g.__downloads
        .map((d, i) => ({
          id: i + 1001,
          filename: d.filename,
          state: 'complete',
          bytesReceived: 100,
          totalBytes: 100,
          exists: true,
        }))
        .filter((d) => query.id === undefined || d.id === query.id);
    chrome.downloads.show = () => undefined;
    chrome.downloads.showDefaultFolder = () => void (g.__folderOpened += 1);
  });
}

const foldersOpened = (worker: Worker) =>
  worker.evaluate(() => (globalThis as unknown as { __folderOpened: number }).__folderOpened);

interface JobLite {
  id: string;
  status: string;
}

async function queuePost(page: Page, postId = BASE_POST.id, options: object = {}): Promise<string> {
  const { jobId } = await send<{ jobId: string }>(page, 'jobs:create', {
    request: {
      kind: 'refs',
      refs: [{ service: 'patreon', creatorId: BASE_POST.user, postId }],
      options: { skipDownloaded: false, ...options },
    },
  });
  await expect
    .poll(
      async () => (await send<JobLite[]>(page, 'jobs:list')).find((j) => j.id === jobId)?.status,
      { timeout: 30_000 },
    )
    .toBe('done');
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

/** A history entry as a backup file holds it. */
function entry(id: string, over: object = {}) {
  return {
    id,
    title: `Entry ${id}`,
    subtitle: '',
    creator: { service: 'patreon', id: BASE_POST.user, name: 'Histy' },
    mode: 'individual',
    status: 'done',
    createdAt: Date.now() - 60_000,
    startedAt: Date.now() - 50_000,
    finishedAt: Date.now() - 40_000,
    postCount: 1,
    files: { done: 2, failed: 0, skipped: 0 },
    bytes: 2048,
    folder: `Pawchive/${id}`,
    refs: [{ service: 'patreon', creatorId: BASE_POST.user, postId: BASE_POST.id }],
    errors: [],
    ...over,
  };
}

/** Fills the history the way a user moving computers would: from a backup. */
async function restoreHistory(page: Page, history: object[]): Promise<void> {
  const result = await send<{ ok: boolean; history: number }>(page, 'backup:restore', {
    text: JSON.stringify({ format: 'pawchive-downloader-extension-backup', version: 1, history }),
  });
  expect(result).toMatchObject({ ok: true, history: history.length });
}

const toast = (page: Page, text: string | RegExp) =>
  page.locator('.toast').filter({ hasText: text }).first();

const textFile = (name: string, text: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
});

/** Clicks what opens a file picker and returns the picker. */
async function picker(page: Page, click: () => Promise<void>) {
  const chooser = page.waitForEvent('filechooser');
  await click();
  return chooser;
}

/**
 * A tab the extension opens may load before the test's routes are on it, so
 * the address asked for is recorded and no tab is opened.
 */
async function recordOpenedTabs(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __opened: string[] };
    w.__opened = [];
    chrome.tabs.create = async ({ url }: { url: string }) => void w.__opened.push(url);
  });
}

const openedTabs = (page: Page) =>
  page.evaluate(() => (window as unknown as { __opened: string[] }).__opened);

const storedSettings = async (page: Page) =>
  ((await page.evaluate(() => chrome.storage.sync.get('settings'))).settings ?? {}) as Record<
    string,
    unknown
  >;

/** A job as the background pushes it to the pages. */
function summary(id: string, status: string, createdAt: number, over: object = {}) {
  return {
    id,
    title: `Job ${id}`,
    subtitle: '',
    creator: null,
    status,
    mode: 'individual',
    createdAt,
    startedAt: createdAt,
    finishedAt: null,
    postCount: 1,
    stats: {
      total: 4,
      done: 1,
      failed: 0,
      skipped: 0,
      cancelled: 0,
      active: 0,
      bytes: 0,
      totalBytes: 0,
      partial: 0,
    },
    scan: null,
    error: null,
    speed: 0,
    current: [],
    ...over,
  };
}

// ------------------------------------------------------------- the frame

test.describe('dashboard frame', () => {
  test('a link with no page or an unknown one opens Downloads', async ({
    context,
    extensionId,
  }) => {
    for (const route of ['', 'nonsense']) {
      const page = await openDashboard(context, extensionId, route);
      await expect(page.getByRole('heading', { level: 1, name: 'Downloads' })).toBeVisible();
      await expect(page).toHaveTitle('Downloads - Pawchive Downloader');
      await page.close();
    }
  });

  test('choosing the page already open adds no step to go back over', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'history');
    const nav = page.getByRole('navigation', { name: 'Pawchive Downloader' });
    const steps = () => page.evaluate(() => history.length);
    const before = await steps();
    await nav.getByRole('link', { name: 'History' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'History' })).toBeVisible();
    expect(await steps()).toBe(before);
    await nav.getByRole('link', { name: 'Logs' }).click();
    expect(await steps()).toBe(before + 1);
  });

  test('says it is reconnecting while the background cannot be reached', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'downloads', (p) =>
      p.addInitScript(() => {
        const w = window as unknown as Wrapped;
        w.__offline = true;
        const connect = chrome.runtime.connect.bind(chrome.runtime);
        chrome.runtime.connect = (info: unknown) => {
          if (w.__offline) throw new Error('Could not establish connection');
          return connect(info);
        };
      }),
    );
    const nav = page.getByRole('navigation', { name: 'Pawchive Downloader' });
    await expect(nav.getByText('Reconnecting...')).toBeVisible();
    await page.evaluate(() => void ((window as unknown as Wrapped).__offline = false));
    await expect(nav.getByText('Connected')).toBeVisible({ timeout: 30_000 });
  });

  test('the About page names the version and opens its links', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await context.newPage();
    await recordOpenedTabs(page);
    await page.goto(dashboardUrl(extensionId, 'about'));
    const version = await worker.evaluate(
      () =>
        (
          globalThis as unknown as {
            chrome: { runtime: { getManifest: () => { version: string } } };
          }
        ).chrome.runtime.getManifest().version,
    );
    await expect(page.locator('.hero .meta')).toHaveText(`v${version}, Chromium, MIT`);
    for (const name of ['Source code', 'Report a problem', 'KemonoDownloader'])
      await page.locator('.links').getByRole('button', { name }).click();
    expect(await openedTabs(page)).toEqual([
      'https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension',
      'https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/issues/new/choose',
      'https://github.com/VoxDroid/KemonoDownloader',
    ]);
  });
});

// ------------------------------------------------------------- downloads

test.describe('downloads page', () => {
  test('newest job first, its title opens the files, skipped ones say why', async ({
    context,
    worker,
    extensionId,
  }) => {
    await finishDownloads(worker);
    await mockSecondPost(context);
    const page = await openDashboard(context, extensionId, 'downloads');
    await queuePost(page);
    await queuePost(page, SECOND_POST);
    const cards = page.locator('article.job');
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('Second post');

    // The same post again, leaving out what is saved already.
    await queuePost(page, BASE_POST.id, { skipDownloaded: true });
    await expect(cards).toHaveCount(3);
    const card = cards.first();
    await expect(card).toContainText(BASE_POST.title);
    await card.getByRole('button', { name: BASE_POST.title }).click();
    await expect(card.locator('.item.skipped').first()).toContainText('Already downloaded');
    await card.getByRole('button', { name: BASE_POST.title }).click();
    await expect(card.locator('.item')).toHaveCount(0);
  });

  test("a slow answer for a closed job does not fill another one's list", async ({
    context,
    worker,
    extensionId,
  }) => {
    await finishDownloads(worker);
    await mockSecondPost(context);
    const page = await openDashboard(context, extensionId, 'downloads', interceptMessages);
    const first = await queuePost(page);
    await queuePost(page, SECOND_POST);
    await setRules(page, { [`jobs:detail:${first}`]: { hold: true } });

    const cards = page.locator('article.job');
    const old = cards.filter({ hasText: BASE_POST.title });
    const newer = cards.filter({ hasText: 'Second post' });
    await old.getByRole('button', { name: /Show \d+ items/ }).click();
    await expect(old.getByText('Loading...')).toBeVisible();
    await newer.getByRole('button', { name: /Show \d+ items/ }).click();
    // Each row's path says which post the file belongs to.
    const rows = newer.locator('.item-main > .truncate');
    await expect(rows.first()).toHaveAttribute('title', /Second post/);
    await release(page);
    // The late answer is for the job no longer open.
    await page.waitForTimeout(500);
    const paths = await rows.evaluateAll((spans) =>
      spans.map((span) => span.getAttribute('title') ?? ''),
    );
    expect(paths.filter((path) => !path.includes('Second post'))).toEqual([]);
  });

  test('when the background cannot answer, the page says so and stays usable', async ({
    context,
    worker,
    extensionId,
  }) => {
    await finishDownloads(worker);
    const setup = await openDashboard(context, extensionId, 'downloads');
    await queuePost(setup);
    await setup.close();

    const page = await openDashboard(context, extensionId, 'downloads', (p) =>
      interceptMessages(p, { 'jobs:detail': { fail: 'gone' } }),
    );
    const card = page.locator('article.job');
    await card.getByRole('button', { name: /Show \d+ items/ }).click();
    await expect(card.getByText('Loading...')).toBeVisible();
    await card.getByRole('button', { name: 'Hide items' }).click();

    // Once it answers again, opening the list works.
    await setRules(page, { 'app:show-file': { fail: 'no file manager' } });
    await card.getByRole('button', { name: /Show \d+ items/ }).click();
    await card
      .locator('.item.done')
      .first()
      .getByRole('button', { name: 'Show in folder' })
      .click();
    await expect(toast(page, 'That file is no longer where it was saved.')).toBeVisible();
  });

  test('a job that comes without a list of files says there is nothing to show', async ({
    context,
    worker,
    extensionId,
  }) => {
    await finishDownloads(worker);
    const page = await openDashboard(context, extensionId, 'downloads', interceptMessages);
    const id = await queuePost(page);
    await setRules(page, { 'jobs:detail': { data: { id } } });
    const card = page.locator('article.job');
    await card.getByRole('button', { name: /Show \d+ items/ }).click();
    await expect(card.getByText('Nothing to show')).toBeVisible();
  });

  test('the thank-you card shows after a few downloads and stays dismissed', async ({
    context,
    extensionId,
  }) => {
    const setup = await openDashboard(context, extensionId, 'history');
    await restoreHistory(
      setup,
      [1, 2, 3, 4, 5, 6].map((n) => entry(`s${n}`)),
    );
    await setup.close();

    // Without the count there is no card, and the page is as usual.
    const blind = await openDashboard(context, extensionId, 'downloads', (p) =>
      interceptMessages(p, { 'history:stats': { fail: 'no database' } }),
    );
    await expect(blind.getByRole('heading', { name: 'The queue is empty' })).toBeVisible();
    await expect.poll(async () => (await sent(blind, 'history:stats')).length).toBe(1);
    await blind.waitForTimeout(500);
    await expect(blind.locator('.support')).toHaveCount(0);
    await blind.close();

    const page = await openDashboard(context, extensionId, 'downloads');
    const card = page.locator('.support');
    await expect(card).toContainText('Enjoying Pawchive Downloader?');
    await card.getByRole('button', { name: "Don't show this again" }).click();
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'The queue is empty' })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator('.support')).toHaveCount(0);
  });
});

// --------------------------------------------------------------- history

test.describe('history page', () => {
  test('rows tell what went wrong, and search copes without a creator', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'history');
    await restoreHistory(page, [
      entry('partly', {
        files: { done: 1, failed: 2, skipped: 3 },
        errors: [
          'boom',
          'a.png: HTTP 404',
          'b: odd',
          'c.png: SERVER_UNAUTHORIZED',
          'd.png: SERVER_FORBIDDEN',
          'e.png: The server sent a web page instead of the file',
        ],
      }),
      entry('broke', { status: 'failed', files: { done: 0, failed: 1, skipped: 0 } }),
      entry('stopped', { status: 'cancelled' }),
      entry('nameless', { title: '', creator: null, startedAt: null }),
    ]);
    await page.reload();

    const row = (folder: string) =>
      page.locator('article.row').filter({ hasText: `Entry ${folder}` });
    await expect(row('partly').locator('.status')).toHaveText('Completed with errors');
    await expect(row('partly')).toContainText('2 failed');
    await expect(row('partly')).toContainText('3 skipped');
    await row('partly').locator('summary').click();
    await expect(row('partly')).toContainText('a.png: Not on the server (HTTP 404)');
    await expect(row('partly')).toContainText('b: odd');
    await expect(row('partly')).toContainText(/c\.png: Access denied.*401/);
    await expect(row('partly')).toContainText(/d\.png: Access denied.*403/);
    await expect(row('partly')).toContainText('e.png: The server did not send the file.');
    await expect(row('broke').locator('.status')).toHaveText('Failed');
    await expect(row('stopped').locator('.status')).toHaveText('Cancelled');
    await expect(page.locator('article.row').filter({ hasText: 'Untitled' })).toHaveCount(1);

    // The entry with no title or creator is found by its folder.
    await page.getByRole('searchbox').fill('nameless');
    await expect(page.locator('article.row')).toHaveCount(1);
    await expect(page.locator('article.row')).toContainText('Untitled');
  });

  test('a long history shows the first sixty and the rest on request', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'history');
    await restoreHistory(
      page,
      Array.from({ length: 70 }, (_, i) => entry(`n${i}`, { finishedAt: Date.now() - i * 1000 })),
    );
    await page.reload();
    await expect(page.locator('article.row')).toHaveCount(60);
    await page.getByRole('button', { name: 'Show 10 more' }).click();
    await expect(page.locator('article.row')).toHaveCount(70);
    await expect(page.getByRole('button', { name: /Show \d+ more/ })).toHaveCount(0);
  });

  test('turning recording off elsewhere brings up the banner', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'history');
    await expect(page.getByText('History recording is turned off.')).toHaveCount(0);
    await worker.evaluate(async () => {
      const stored = (await chrome.storage.sync.get('settings')).settings as object | undefined;
      await chrome.storage.sync.set({ settings: { ...stored, recordHistory: false } });
    });
    await expect(page.getByText('History recording is turned off.')).toBeVisible();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await expect(page.getByText('History recording is turned off.')).toHaveCount(0);
  });

  test('downloading again says so when it cannot be done', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'history', interceptMessages);
    await restoreHistory(page, [entry('old')]);
    await page.reload();
    const row = page.locator('article.row');
    await expect(row).toHaveCount(1);

    // Removed in another tab since this one was drawn.
    const other = await openDashboard(context, extensionId, 'history');
    await send(other, 'history:remove', { ids: ['old'] });
    await row.getByRole('button', { name: 'Download again' }).click();
    await expect(toast(page, 'This download cannot be repeated.')).toBeVisible();

    await page.locator('.toast button.close').click();
    await expect(page.locator('.toast')).toHaveCount(0);
    await setRules(page, { 'history:requeue': { fail: 'HTTP 503' } });
    await row.getByRole('button', { name: 'Download again' }).click();
    await expect(toast(page, 'The server had a problem (HTTP 503)')).toBeVisible();
    expect(await send<unknown[]>(page, 'jobs:list')).toHaveLength(0);
  });

  test('a folder that cannot be shown offers the downloads folder', async ({
    context,
    worker,
    extensionId,
  }) => {
    await finishDownloads(worker);
    const page = await openDashboard(context, extensionId, 'history', (p) =>
      interceptMessages(p, { 'app:show-file': { fail: 'no file manager' } }),
    );
    await restoreHistory(page, [
      entry('bare', { finishedAt: 2000 }),
      entry('filed', { finishedAt: 1000, firstFile: 'Pawchive/filed/a.png' }),
    ]);
    await page.reload();

    for (const [name, asked] of [
      // Nothing was recorded to look for, so nothing is asked.
      ['bare', 0],
      ['filed', 1],
    ] as const) {
      await page
        .locator('article.row')
        .filter({ hasText: `Entry ${name}` })
        .getByRole('button', { name: 'Show in folder' })
        .click();
      const message = toast(page, 'The files were moved or deleted.');
      await message.getByRole('button', { name: 'Open downloads folder' }).click();
      expect(await sent(page, 'app:show-file')).toHaveLength(asked);
      await expect(page.locator('.toast')).toHaveCount(0);
    }
    await expect.poll(() => foldersOpened(worker)).toBe(2);
  });
});

// ------------------------------------------------------------- favorites

test.describe('favorites page', () => {
  test('downloading a creator queues all of their posts', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'favorites', interceptMessages);
    await send(page, 'favorites:import', { text: CREATOR_URL });
    await page.reload();
    await setRules(page, { 'jobs:start': { data: { duplicate: false, inApp: false } } });
    await page.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(toast(page, 'Queued 1 download')).toBeVisible();
    expect(await sent(page, 'jobs:start')).toEqual([
      {
        type: 'jobs:start',
        request: { kind: 'creator', service: 'patreon', creatorId: BASE_POST.user },
      },
    ]);
  });

  test('a note left as it was is not saved again', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'favorites', interceptMessages);
    await send(page, 'favorites:import', { text: POST_URL });
    await page.reload();
    const note = page.getByRole('textbox', { name: 'A note for yourself' });
    await note.fill('keep');
    await note.press('Enter');
    await expect.poll(async () => (await sent(page, 'favorites:update')).length).toBe(1);
    // A second change event with the same text, as autofill tools send.
    await note.dispatchEvent('change');
    await page.waitForTimeout(300);
    expect(await sent(page, 'favorites:update')).toHaveLength(1);
  });

  test('a list that cannot be read shows as empty', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'favorites', (p) =>
      interceptMessages(p, { 'favorites:list': { fail: 'storage broke' } }),
    );
    await expect(page.getByRole('heading', { name: 'No favorites yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Export' })).toBeDisabled();
  });
});

// ------------------------------------------------------------- watchlist

test.describe('watchlist page', () => {
  test('pressing Enter in an empty link field adds nothing', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'watchlist', interceptMessages);
    const field = page.getByRole('textbox', { name: 'Creator link' });
    await field.fill('   ');
    await field.press('Enter');
    await page.waitForTimeout(300);
    expect(await sent(page, 'watch:import')).toHaveLength(0);
    await expect(page.locator('.toast')).toHaveCount(0);
  });

  test('a tab that is behind does not queue the new posts twice', async ({
    context,
    extensionId,
  }) => {
    const posts = [{ id: BASE_POST.id, title: 'Old post' }];
    await context.route(
      new RegExp(`^https://pawchive\\.pw/api/v1/patreon/user/${BASE_POST.user}/posts`),
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            Number(new URL(route.request().url()).searchParams.get('o') ?? 0) > 0
              ? []
              : [...posts].reverse().map((p) => ({ ...BASE_POST, ...p })),
          ),
        }),
    );
    const front = await openDashboard(context, extensionId, 'watchlist');
    await send(front, 'watch:import', { lines: [CREATOR_URL] });
    await expect
      .poll(
        async () =>
          (await send<Array<{ lastCheckedAt: number | null }>>(front, 'watch:list'))[0]
            ?.lastCheckedAt ?? null,
      )
      .not.toBeNull();
    posts.push({ id: '180000001', title: '' });
    await send(front, 'watch:check', {});

    // Without the live connection this tab never hears what the other does.
    const behind = await openDashboard(context, extensionId, 'watchlist', (p) =>
      p.addInitScript(() => {
        chrome.runtime.connect = () => {
          throw new Error('Could not establish connection');
        };
      }),
    );
    // A post without a title is listed by its number.
    await behind.getByRole('button', { name: /1 new, Show new posts/ }).click();
    await expect(behind.locator('.posts a')).toHaveText('180000001');

    // Dealt with elsewhere meanwhile; this tab still offers the download.
    await send(front, 'watch:mark-seen', {});
    await behind.getByRole('button', { name: 'Download 1 new post' }).click();
    await expect(behind.getByRole('button', { name: 'Download 1 new post' })).toHaveCount(0);
    await expect(behind.locator('.toast')).toHaveCount(0);
    expect(await send<unknown[]>(behind, 'jobs:list')).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ logs

test.describe('logs page', () => {
  test('following can be switched off, and lines can be copied', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'logs', (p) =>
      p.addInitScript(() => {
        navigator.clipboard.writeText = async (text: string) => {
          (window as unknown as { __clipboard: string }).__clipboard = text;
        };
      }),
    );
    const addLines = async (count: number) => {
      for (let i = 0; i < count; i++) await send(page, 'history:clear', { forgetFiles: false });
    };
    const list = page.locator('.console .viewport');
    const top = () => list.evaluate((el) => el.scrollTop);

    await addLines(40);
    await expect.poll(top).toBeGreaterThan(0);

    await page.getByRole('switch', { name: 'Follow new lines' }).click();
    await page.waitForTimeout(800);
    await list.evaluate((el) => (el.scrollTop = 0));
    await addLines(5);
    await page.waitForTimeout(800);
    expect(await top()).toBe(0);

    await page.getByRole('button', { name: 'Copy' }).click();
    await expect(toast(page, 'Copied to clipboard')).toBeVisible();
    const copied = await page.evaluate(
      () => (window as unknown as { __clipboard: string }).__clipboard,
    );
    expect(copied.split('\n').filter((l) => l.includes('History cleared'))).toHaveLength(45);
  });

  test('a line written while the page loads is there, once', async ({ context, extensionId }) => {
    // The old lines come late, so new ones are written meanwhile.
    const page = await openDashboard(context, extensionId, 'logs', (p) =>
      p.addInitScript(() => {
        const real = chrome.runtime.sendMessage.bind(chrome.runtime) as (
          message: unknown,
        ) => Promise<unknown>;
        const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
        const clear = { type: 'history:clear', forgetFiles: false };
        chrome.runtime.sendMessage = (async (message: { type?: string }) => {
          if (message.type !== 'logs:list') return real(message);
          await wait(1000);
          await real(clear); // comes both ways
          const answer = await real(message);
          await real(clear); // comes only by itself
          await wait(500);
          return answer;
        }) as typeof chrome.runtime.sendMessage;
      }),
    );
    await expect(page.locator('.line').filter({ hasText: 'History cleared' })).toHaveCount(2);
    await page.waitForTimeout(500);
    await expect(page.locator('.line').filter({ hasText: 'History cleared' })).toHaveCount(2);
  });

  test('an error line shows its cause on hover', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'logs');
    await send(page, 'history:clear', { forgetFiles: false });
    await expect(send(page, 'favorites:import', { text: 5 })).rejects.toThrow();
    const failed = page.locator('.line.error');
    await expect(failed).toContainText('Request favorites:import failed');
    const detail = (await failed.locator('.detail').textContent())!.trim();
    expect(detail).not.toBe('');
    await expect(failed).toHaveAttribute('title', detail);
    // A line with no more to tell shows itself.
    await expect(page.locator('.line.info').filter({ hasText: 'History cleared' })).toHaveAttribute(
      'title',
      'History cleared',
    );
  });
});

// -------------------------------------------------------------- settings

test.describe('settings page', () => {
  test('asks for access to the site when it is missing', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings', (p) =>
      p.addInitScript(() => {
        const w = window as unknown as { __grant: boolean | null };
        w.__grant = null;
        chrome.permissions.contains = async () => false;
        chrome.permissions.request = async () => {
          if (w.__grant === null) throw new Error('dismissed');
          return w.__grant;
        };
      }),
    );
    const banner = page.locator('.access');
    await expect(banner).toContainText('cannot reach pawchive.pw yet');
    // Closing the browser's question leaves the banner there.
    await banner.getByRole('button', { name: 'Allow access' }).click();
    await page.waitForTimeout(300);
    await expect(banner).toBeVisible();
    await page.evaluate(() => void ((window as unknown as { __grant: boolean }).__grant = true));
    await banner.getByRole('button', { name: 'Allow access' }).click();
    await expect(banner).toHaveCount(0);
  });

  test('stays whole when the browser will not answer about itself', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings', (p) =>
      p.addInitScript(() => {
        chrome.commands.getAll = async () => {
          throw new Error('no commands here');
        };
        chrome.permissions.contains = async () => {
          throw new Error('no permissions here');
        };
        chrome.tabs.create = async () => {
          throw new Error('not allowed');
        };
      }),
    );
    const shortcuts = page.locator('#s-shortcuts');
    await expect(shortcuts.locator('kbd')).toHaveCount(0);
    // Not knowing is no reason to ask for access.
    await expect(page.locator('.access')).toHaveCount(0);
    await shortcuts.getByRole('button', { name: 'Open browser settings' }).click();
    await expect(
      toast(page, "Open your browser's extension shortcut settings to change them."),
    ).toBeVisible();
  });

  test('an empty file is no settings file', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings');
    const data = page.locator('#s-data');
    const file = await picker(page, () =>
      data.getByRole('button', { name: 'Import', exact: true }).click(),
    );
    await file.setFiles(textFile('empty.json', ''));
    await expect(
      toast(page, 'That file does not contain Pawchive Downloader settings.'),
    ).toBeVisible();
  });

  test('closing a file picker without a file changes nothing', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'settings', interceptMessages);
    const restore = page.locator('#s-data').getByRole('button', { name: 'Restore' });
    const closed = await picker(page, () => restore.click());
    await closed.element().dispatchEvent('cancel');
    const emptied = await picker(page, () => restore.click());
    await emptied.setFiles([]);
    // A real file afterwards is the only thing restored.
    const chosen = await picker(page, () => restore.click());
    await chosen.setFiles(textFile('not-a-backup.json', '{}'));
    await expect(toast(page, 'That file is not a Pawchive Downloader backup')).toBeVisible();
    expect(await sent(page, 'backup:restore')).toEqual([{ type: 'backup:restore', text: '{}' }]);
    await expect(page.locator('.toast')).toHaveCount(1);

    for (const [route, type] of [
      ['watchlist', 'watch:import'],
      ['favorites', 'favorites:import'],
    ] as const) {
      await page.locator(`nav.frame a[href="#${route}"]`).click();
      const button = page.getByRole('button', { name: 'Import' });
      const dismissed = await picker(page, () => button.click());
      await dismissed.element().dispatchEvent('cancel');
      const file = await picker(page, () => button.click());
      await file.setFiles(textFile('links.txt', CREATOR_URL));
      await expect.poll(async () => (await sent(page, type)).length).toBe(1);
    }
  });

  test('a saved file is let go of once the browser has had time to take it', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId, 'settings', async (p) => {
      await p.clock.install();
      await p.addInitScript(() => {
        const w = window as unknown as { __revoked: string[] };
        w.__revoked = [];
        const revoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = (url: string) => {
          w.__revoked.push(url);
          revoke(url);
        };
      });
    });
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save backup' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/^pawchive-downloader-backup-.*\.json$/);
    const revoked = () =>
      page.evaluate(() => (window as unknown as { __revoked: string[] }).__revoked);
    expect(await revoked()).not.toContain(download.url());
    await page.clock.fastForward(11_000);
    await expect.poll(revoked).toContain(download.url());
  });
});

// ----------------------------------------------------------- desktop app

test.describe('desktop app settings', () => {
  /** The settings page, with the question for access to 127.0.0.1 answered. */
  const open = (context: BrowserContext, extensionId: string, rules: Record<string, Rule> = {}) =>
    openDashboard(context, extensionId, 'settings', async (p) => {
      await interceptMessages(p, rules);
      await p.addInitScript(() => {
        chrome.permissions.request = async () => true;
      });
    });

  test('pair with the code, send downloads to the app, unpair', async ({
    context,
    extensionId,
  }) => {
    const app = await fakeApp(context);
    const page = await open(context, extensionId);
    const section = page.locator('#s-app');
    await expect(
      section.getByText('Pawchive Downloader 2.0.0 is running, but not paired yet'),
    ).toBeVisible();
    await expect(section.getByRole('link', { name: 'Get Pawchive Downloader' })).toHaveCount(0);

    const code = section.getByRole('textbox', { name: 'Pairing code' });
    await code.pressSequentially('000000');
    await code.press('Enter');
    await expect(toast(page, 'That code is wrong or has expired.')).toBeVisible();
    // The code stays, to be corrected.
    await expect(code).toHaveValue('000000');

    await code.fill('123 456');
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(toast(page, 'Paired with Pawchive Downloader')).toBeVisible();
    await expect(section.locator('.status')).toContainText('Paired with Pawchive Downloader 2.0.0');
    await expect(code).toHaveCount(0);
    expect(app.calls.filter((c) => c.path === '/v1/pair').at(-1)?.body).toMatchObject({
      code: '123456',
    });

    const toApp = section.getByRole('switch', { name: 'Send downloads to the app' });
    await toApp.click();
    await expect.poll(async () => (await storedSettings(page)).sendToApp).toBe(true);

    await section.getByRole('button', { name: 'Unpair' }).click();
    await expect(section.getByText('is running, but not paired yet')).toBeVisible();
    // Nothing is sent to an app no longer paired.
    await expect.poll(async () => (await storedSettings(page)).sendToApp).toBe(false);
    expect(app.calls.some((c) => c.path === '/v1/unpair')).toBe(true);
    // The field is fresh for the next pairing.
    await expect(code).toHaveValue('');
  });

  test('unpairing with sending already off leaves the settings alone', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await fakeApp(context);
    await paired(worker, app);
    const page = await open(context, extensionId);
    const section = page.locator('#s-app');
    await section.getByRole('button', { name: 'Unpair' }).click();
    await expect(section.getByText('is running, but not paired yet')).toBeVisible();
    expect((await storedSettings(page)).sendToApp).toBeUndefined();
  });

  test('an app that is only closed stays paired, and can be unpaired', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await fakeApp(context, { running: false });
    await paired(worker, app);
    const page = await open(context, extensionId);
    const section = page.locator('#s-app');
    await expect(section.getByText('Pawchive Downloader is not running')).toBeVisible();
    await expect(section.getByRole('switch', { name: 'Send downloads to the app' })).toBeVisible();
    await expect(section.getByRole('textbox', { name: 'Pairing code' })).toHaveCount(0);
    await section.getByRole('button', { name: 'Unpair' }).click();
    await expect(section.getByRole('textbox', { name: 'Pairing code' })).toBeVisible();
  });

  test('a browser removed in the app can be paired again at once', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await fakeApp(context, { version: '2.5.0' });
    await paired(worker, app);
    // The app has no proof for a browser it does not know any more.
    app.token = 'another';
    const page = await open(context, extensionId);
    const section = page.locator('#s-app');
    await expect(section.getByText('2.5.0 is running, but not paired yet')).toBeVisible();
    await expect(section.getByRole('button', { name: 'Unpair' })).toBeVisible();
    const code = section.getByRole('textbox', { name: 'Pairing code' });
    await code.fill('123456');
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(section.locator('.status')).toContainText('Paired with Pawchive Downloader 2.5.0');
    await expect(code).toHaveCount(0);
  });

  test('pairing with an app that is not there says so', async ({ context, extensionId }) => {
    const app = await fakeApp(context, { running: false });
    const page = await open(context, extensionId);
    const section = page.locator('#s-app');
    await expect(section.getByText('Pawchive Downloader is not running')).toBeVisible();
    await section.getByRole('textbox', { name: 'Pairing code' }).fill('123456');
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(toast(page, 'Pawchive Downloader is not running')).toBeVisible();

    // The same when the background itself fails.
    await page.locator('.toast button.close').click();
    await expect(page.locator('.toast')).toHaveCount(0);
    app.running = true;
    // Another program answers as the app: the code goes to neither.
    await setRules(page, { 'bridge:pair': { data: { ok: false, code: 'crowded' } } });
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(toast(page, 'More than one program')).toBeVisible();
    await setRules(page, { 'bridge:pair': { fail: 'broken' } });
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(toast(page, 'Pawchive Downloader is not running')).toBeVisible();
  });

  test('two programs answering as the app get no code, and it is said', async ({
    context,
    extensionId,
  }) => {
    const app = await fakeApp(context);
    // Another one, on the next port.
    await context.route(/^http:\/\/127\.0\.0\.1:49518\//, (route) =>
      route.fulfill({
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ app: 'Pawchive Downloader', version: '2.0.0', paired: false }),
      }),
    );
    const page = await open(context, extensionId);
    const section = page.locator('#s-app');
    const code = section.getByRole('textbox', { name: 'Pairing code' });
    await code.fill('123456');
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(toast(page, 'More than one program on this computer answers')).toBeVisible();
    expect(app.calls.filter((c) => c.path === '/v1/pair')).toEqual([]);
  });

  test('a refused question for access does not stop the pairing', async ({
    context,
    extensionId,
  }) => {
    await fakeApp(context);
    const page = await openDashboard(context, extensionId, 'settings', (p) =>
      p.addInitScript(() => {
        chrome.permissions.request = async () => {
          throw new Error('must be called during a user gesture');
        };
      }),
    );
    const section = page.locator('#s-app');
    await section.getByRole('textbox', { name: 'Pairing code' }).fill('123456');
    await section.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(section.getByRole('button', { name: 'Unpair' })).toBeVisible();
  });

  test('names the app without a version when none is known', async ({ context, extensionId }) => {
    const status = { running: true, paired: false, port: 49517, version: null, pairedAt: null };
    const page = await open(context, extensionId, { 'bridge:status': { data: status } });
    const text = page.locator('#s-app .status .what');
    await expect(text).toHaveText(/^\s*Pawchive Downloader\s+is running, but not paired yet\s*$/);
    await setRules(page, { 'bridge:status': { data: { ...status, paired: true } } });
    await page.locator('#s-app').getByRole('button', { name: 'Check again' }).click();
    await expect(text).toHaveText(/^\s*Paired with Pawchive Downloader\s*$/);
  });

  test('keeps looking while the app cannot be asked about, until checked again', async ({
    context,
    extensionId,
  }) => {
    await fakeApp(context);
    const page = await open(context, extensionId, { 'bridge:status': { fail: 'not yet' } });
    const section = page.locator('#s-app');
    await expect(section.getByText('Looking for Pawchive Downloader')).toBeVisible();
    await setRules(page, {});
    await section.getByRole('button', { name: 'Check again' }).click();
    await expect(section.getByText('is running, but not paired yet')).toBeVisible();
  });
});

// ----------------------------------------------------------------- popup

test.describe('popup', () => {
  /** A popup whose live job list the test pushes itself. */
  const fakeLive = (page: Page) =>
    page.addInitScript(() => {
      const w = window as unknown as { __push: (jobs: unknown[]) => void };
      chrome.runtime.connect = () => ({
        onMessage: {
          addListener: (listener: (event: unknown) => void) => {
            w.__push = (jobs) => listener({ type: 'jobs', jobs });
          },
        },
        onDisconnect: { addListener: () => undefined },
      });
    });
  const push = (page: Page, jobs: object[]) =>
    page.evaluate(
      (list) => (window as unknown as { __push: (j: unknown[]) => void }).__push(list),
      jobs,
    );

  test('lists four jobs: those at work first, then those waiting, with the total speed', async ({
    context,
    extensionId,
  }) => {
    const { popup } = await popupOver(context, extensionId, POST_URL, fakeLive);
    await expect(popup.locator('.ctx')).toBeVisible();
    await push(popup, [
      summary('done', 'done', 60),
      summary('running', 'running', 10, { speed: 2 * 1024 * 1024 }),
      summary('queued', 'queued', 20),
      summary('cancelled', 'cancelled', 50),
      summary('paused', 'paused', 30),
      summary('resolving', 'resolving', 5),
    ]);
    const titles = popup.locator('.jobs article.job .title');
    await expect(titles).toHaveText(['Job running', 'Job resolving', 'Job paused', 'Job queued']);
    await expect(popup.locator('.jobs-head')).toContainText(/2 running, 2(\.\d+)? MB\/s/);

    // With less going on, the newest finished ones fill the list.
    await push(popup, [
      summary('old', 'failed', 1),
      summary('new', 'done', 40),
      summary('going', 'running', 2),
    ]);
    await expect(titles).toHaveText(['Job going', 'Job new', 'Job old']);
    await expect(popup.locator('.jobs-head')).toContainText('1 running');
    await expect(popup.locator('.jobs-head')).not.toContainText('/s');
  });

  test('on a list of posts there is only the panel to open', async ({ context, extensionId }) => {
    const { popup } = await popupOver(context, extensionId, 'https://pawchive.pw/posts');
    await expect(popup.getByText('Post list')).toBeVisible();
    await expect(popup.getByRole('button', { name: 'Open panel' })).toBeVisible();
    await expect(popup.getByRole('button', { name: /^Download (this|all)/ })).toHaveCount(0);
    await expect(popup.getByRole('button', { name: 'Watch', exact: true })).toHaveCount(0);
  });

  test('does one thing at a time', async ({ context, extensionId }) => {
    const { popup } = await popupOver(context, extensionId, POST_URL, (p) =>
      interceptMessages(p, { 'jobs:start': { hold: true } }),
    );
    await popup.getByRole('button', { name: 'Download this post' }).click();
    await popup.getByRole('button', { name: 'Watch', exact: true }).click();
    expect(await sent(popup, 'watch:add')).toHaveLength(0);
    await setRules(popup, { 'watch:add': { fail: 'HTTP 503' } });
    await release(popup);
    await expect(toast(popup, 'Added the post to the queue')).toBeVisible();
    await popup.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(toast(popup, 'The server had a problem (HTTP 503)')).toBeVisible();
  });

  test('on a page it may not read, offers to open Pawchive', async ({ context, extensionId }) => {
    await context.route('https://example.com/', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>x</p>' }),
    );
    const { popup } = await popupOver(context, extensionId, 'https://example.com/');
    await expect(popup.getByRole('heading', { name: 'Not on Pawchive' })).toBeVisible();
    await expect(popup.getByRole('button', { name: 'Open Pawchive' })).toBeVisible();
  });

  test('the coffee button opens Ko-fi', async ({ context, extensionId }) => {
    const popup = await context.newPage();
    await recordOpenedTabs(popup);
    await popup.goto(popupUrl(extensionId));
    await popup.getByRole('button', { name: 'Support on Ko-fi' }).click();
    expect(await openedTabs(popup)).toEqual(['https://ko-fi.com/izeno']);
  });

  test('watching from a creator page keeps the creator’s name', async ({
    context,
    extensionId,
  }) => {
    const { popup } = await popupOver(context, extensionId, CREATOR_URL);
    await popup.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(popup.getByRole('button', { name: 'Watching', exact: true })).toBeVisible();
    const list = await send<Array<{ name: string }>>(popup, 'watch:list');
    expect(list.map((e) => e.name)).toEqual(['Histy']);
    // From a post, whose page has the title of the post, as well.
    await send(popup, 'watch:remove', { key: 'patreon:2581747' });
    const other = await popupOver(context, extensionId, POST_URL);
    await other.popup.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(other.popup.getByRole('button', { name: 'Watching', exact: true })).toBeVisible();
    const again = await send<Array<{ name: string }>>(popup, 'watch:list');
    expect(again.map((e) => e.name)).toEqual(['Histy']);
    // Opened again, it knows the creator is watched.
    await popup.reload();
    await expect(popup.getByRole('button', { name: 'Watching', exact: true })).toBeVisible();
  });

  test('names the creator as the site at hand titles its pages', async ({
    context,
    extensionId,
  }) => {
    let title = '';
    await context.route(/^https:\/\/(kemono\.cr|pawchive\.pw)\/patreon\/user\/77$/, (route) =>
      route.fulfill({ contentType: 'text/html', body: `<title>${title}</title>` }),
    );
    for (const [site, written, heading, name] of [
      ['kemono.cr', '"Teo C" from "Patreon" | Kemono', '"Teo C" from "Patreon"', 'Teo C'],
      ['pawchive.pw', 'Posts of Teo from Patreon #art', 'Posts of Teo from Patreon #art', 'Teo'],
      ['pawchive.pw', 'Something else', 'Something else', 'Something else'],
    ] as const) {
      title = written;
      const { popup } = await popupOver(
        context,
        extensionId,
        `https://${site}/patreon/user/77`,
        (p) => interceptMessages(p, { 'jobs:start': { data: { duplicate: false, inApp: false } } }),
      );
      await expect(popup.locator('.ctx-title')).toHaveText(heading);
      await popup.getByRole('button', { name: 'Download all posts' }).click();
      await expect(toast(popup, `Queued every post from ${name}`)).toBeVisible();
    }
  });

  test('a second click before the button is busy asks only once', async ({
    context,
    extensionId,
  }) => {
    const { popup } = await popupOver(context, extensionId, POST_URL, (p) =>
      interceptMessages(p, { 'jobs:start': { hold: true } }),
    );
    const button = popup.getByRole('button', { name: 'Download this post' });
    await button.evaluate((b: HTMLButtonElement) => {
      b.click();
      b.click();
    });
    expect(await sent(popup, 'jobs:start')).toHaveLength(1);
    await release(popup);
    await expect(toast(popup, 'Added the post to the queue')).toBeVisible();
  });

  test('shows why a download could not be queued', async ({ context, extensionId }) => {
    const { popup } = await popupOver(context, extensionId, POST_URL, (p) =>
      interceptMessages(p, { 'jobs:start': { fail: 'The queue is full' } }),
    );
    const button = popup.getByRole('button', { name: 'Download this post' });
    await button.click();
    await expect(toast(popup, 'The queue is full')).toBeVisible();
    await setRules(popup, { 'jobs:start': { throws: 'Extension context invalidated' } });
    await button.click();
    await expect(toast(popup, 'Extension context invalidated')).toBeVisible();
  });

  test('still works when the watchlist and the platform cannot be read', async ({
    context,
    extensionId,
  }) => {
    const { popup } = await popupOver(context, extensionId, CREATOR_URL, async (p) => {
      await interceptMessages(p, { 'watch:list': { fail: 'storage broke' } });
      await p.addInitScript(() => {
        chrome.runtime.getPlatformInfo = async () => {
          throw new Error('unknown platform');
        };
      });
    });
    await expect(popup.getByRole('button', { name: 'Watch', exact: true })).toBeVisible();
    // Taken for a computer: the popup keeps its own width.
    await expect(popup.locator('.popup')).toHaveCSS('width', '400px');
  });

  test('a tab without an id has no panel to open', async ({ context, extensionId }) => {
    const popup = await context.newPage();
    await interceptMessages(popup);
    await popup.addInitScript((url) => {
      chrome.tabs.query = async () => [{ url, title: 'A post | Pawchive' }];
    }, POST_URL);
    await popup.goto(popupUrl(extensionId));
    await popup.getByRole('button', { name: 'Open panel' }).click();
    await popup.waitForTimeout(500);
    expect(popup.isClosed()).toBe(false);
  });

  test('a page older than the extension is to be loaded again first', async ({
    context,
    extensionId,
  }) => {
    const { popup } = await popupOver(context, extensionId, POST_URL, (p) =>
      p.addInitScript(() => {
        chrome.tabs.sendMessage = async () => {
          throw new Error('Receiving end does not exist');
        };
        chrome.tabs.reload = async (id: unknown) => {
          localStorage.setItem('reloaded', typeof id);
        };
      }),
    );
    await popup.getByRole('button', { name: 'Open panel' }).click();
    await expect(toast(popup, 'This page was open before the extension was ready')).toBeVisible();
    const closed = popup.waitForEvent('close');
    await popup.getByRole('button', { name: 'Reload page' }).click();
    await closed;
    const page = await context.newPage();
    await page.goto(popupUrl(extensionId));
    expect(await page.evaluate(() => localStorage.getItem('reloaded'))).toBe('number');
  });
});

// --------------------------------------------------------- the app's queue

test.describe('popup: the desktop app queue', () => {
  const stats = (over: object) => ({
    total: 4,
    done: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    active: 0,
    bytes: 0,
    totalBytes: 0,
    partial: 0,
    ...over,
  });
  const appJobs = () => [
    summary('a', 'running', 1, { speed: 1024 * 1024, stats: stats({ done: 1, skipped: 1 }) }),
    summary('b', 'queued', 2, { stats: stats({ total: 0 }) }),
    summary('c', 'paused', 3),
    summary('d', 'failed', 11),
    summary('e', 'done', 10),
  ];

  test('shows what the app is doing and controls it', async ({ context, worker, extensionId }) => {
    const app = await fakeApp(context, { jobs: appJobs() });
    await paired(worker, app);
    const popup = await context.newPage();
    await popup.goto(popupUrl(extensionId));

    const section = popup.locator('.app-jobs');
    await expect(section.getByRole('heading', { name: 'In Pawchive Downloader' })).toBeVisible();
    // Four of them: going ones first, then the newest of the rest.
    await expect(section.locator('.title')).toHaveText(['Job c', 'Job b', 'Job a', 'Job d']);
    const row = (id: string) => section.locator('.row').filter({ hasText: `Job ${id}` });
    await expect(row('a').locator('.sub')).toHaveText(/^\s*Downloading, 1\/4, 1(\.\d+)? MB\/s\s*$/);
    await expect(row('a').locator('.bar > span')).toHaveAttribute('style', /width: 50%/);
    await expect(row('b').locator('.sub')).toHaveText(/^\s*Queued, 0\/0\s*$/);
    await expect(row('b').locator('.bar > span')).toHaveAttribute('style', /width: 0%/);

    const acted = () => app.calls.filter((c) => c.method === 'POST').map((c) => c.path);
    await row('a').getByRole('button', { name: 'Pause' }).click();
    await row('b').getByRole('button', { name: 'Pause' }).click();
    await row('c').getByRole('button', { name: 'Resume' }).click();
    await row('d').getByRole('button', { name: 'Retry' }).click();
    await expect
      .poll(acted)
      .toEqual(['/v1/jobs/a/pause', '/v1/jobs/b/pause', '/v1/jobs/c/resume', '/v1/jobs/d/retry']);

    // A refused action is not an error for the popup: it reads the list again.
    app.failWith['/v1/jobs/a/pause'] = 500;
    await row('a').getByRole('button', { name: 'Pause' }).click();
    await expect.poll(() => acted().length).toBe(5);
    await expect(popup.locator('.toast')).toHaveCount(0);
    await expect(row('a')).toContainText('Downloading');
    app.jobs = [summary('a', 'done', 1)];
    await expect(section.locator('.title')).toHaveText(['Job a']);
    // Done: nothing left to do with it.
    await expect(row('a').getByRole('button')).toHaveCount(0);

    // The list keeps itself up to date while the popup is open.
    app.jobs = [summary('later', 'running', 20)];
    await expect(section.locator('.title')).toHaveText(['Job later']);
  });

  test('keeps every button within reach, however long both queues are', async ({
    context,
    worker,
    extensionId,
  }) => {
    const broken = summary('app-9', 'done', 90);
    broken.stats.failed = 2;
    const app = await fakeApp(context, { jobs: [...appJobs(), broken] });
    await paired(worker, app);
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 400, height: 600 });
    await popup.goto(popupUrl(extensionId));
    const rows = popup.locator('.app-jobs .row');
    await expect(rows).toHaveCount(4);
    await expect(popup.locator('.app-jobs')).toContainText('Completed with errors');
    const box = async (what: string) => (await popup.locator(what).boundingBox())!;
    const footer = await box('footer');
    expect(footer.y + footer.height).toBeLessThanOrEqual(600);
    const queues = await box('.queues');
    expect(queues.height).toBeGreaterThanOrEqual(120);
    await rows.last().scrollIntoViewIfNeeded();
    const last = (await rows.last().boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(queues.y + queues.height + 1);
  });

  test('leaves the queue out when it cannot be read', async ({ context, worker, extensionId }) => {
    const app = await fakeApp(context, { jobs: appJobs() });
    await paired(worker, app);
    const popup = await context.newPage();
    await interceptMessages(popup);
    await popup.goto(popupUrl(extensionId));
    await expect(popup.locator('.app-jobs .row')).toHaveCount(4);
    await setRules(popup, { 'bridge:jobs': { fail: 'broken' } });
    await expect(popup.locator('.app-jobs')).toHaveCount(0);

    // Nor when even the pairing cannot be asked about.
    const blind = await context.newPage();
    await interceptMessages(blind, { 'bridge:status': { fail: 'broken' } });
    await blind.goto(popupUrl(extensionId));
    await expect.poll(async () => (await sent(blind, 'bridge:status')).length).toBe(1);
    await blind.waitForTimeout(500);
    await expect(blind.locator('.app-jobs')).toHaveCount(0);
    expect(await sent(blind, 'bridge:jobs')).toHaveLength(0);
  });
});

// ------------------------------------------------- what goes wrong is said

test.describe('what goes wrong', () => {
  test('is said on every page, and the page goes on', async ({ context, extensionId }) => {
    const down = { fail: 'HTTP 503' };
    const page = await openDashboard(context, extensionId, 'watchlist', interceptMessages);
    const said = toast(page, 'The server had a problem (HTTP 503)');
    const fails = async (rule: string, act: () => Promise<unknown>) => {
      await setRules(page, { [rule]: down });
      await act();
      await expect(said).toBeVisible();
      await said.getByRole('button', { name: 'Close' }).click();
      await expect(said).toHaveCount(0);
      await setRules(page, {});
    };
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const load = async (name: string) =>
      (await picker(page, () => button(name).click())).setFiles(textFile('l.txt', CREATOR_URL));

    await page.getByRole('textbox', { name: 'Creator link' }).fill(CREATOR_URL);
    await fails('watch:import', () => button('Watch').click());
    await fails('watch:import', () => load('Import'));
    await button('Watch').click();
    await expect(page.locator('article.card')).toHaveCount(1);
    await fails('watch:check', () => button('Check all now').click());
    await setRules(page, { 'watch:check': { data: { found: 0, failed: 1 } } });
    await button('Check all now').click();
    await expect(toast(page, 'Could not check 1 creator')).toBeVisible();
    // Some of a list may not be found out.
    const data = { added: 0, failed: 2, error: 'Failed to fetch' };
    await setRules(page, { 'watch:import': { data } });
    await load('Import');
    await expect(toast(page, '2 links could not be added')).toBeVisible();
    await page.getByRole('textbox', { name: 'Creator link' }).fill('x');
    await setRules(page, { 'watch:import': { data: { added: 0, failed: 1 } } });
    await button('Watch').click();
    await expect(toast(page, '1 link could not be added')).toBeVisible();
    await fails('watch:remove', async () => {
      await button('Remove').click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    });

    await page.locator('nav.frame a[href="#favorites"]').click();
    const field = page
      .getByRole('textbox', { name: 'Post or creator link' })
      .or(page.getByPlaceholder(/Paste/));
    await field.first().fill(CREATOR_URL);
    await fails('favorites:import', () => button('Add to favorites').click());
    await fails('favorites:import', () => load('Import'));
    await button('Add to favorites').click();
    await expect(page.locator('li.row')).toHaveCount(1);
    await fails('jobs:start', () => button('Download').click());
    const note = page.locator('li.row').getByRole('textbox');
    await note.fill('for later');
    await fails('favorites:update', () => note.blur());
    await fails('favorites:remove', () => button('Remove from favorites').click());
    await button('Remove from favorites').click();
    await fails('favorites:restore', () => button('Undo').click());
    await field.first().fill(CREATOR_URL);
    await button('Add to favorites').click();
    await expect(page.locator('li.row')).toHaveCount(1);
    await page.getByRole('searchbox').fill('nothing like it');
    await expect(page.getByRole('heading', { name: 'Nothing matches your search' })).toBeVisible();

    await restoreHistory(page, [entry('old')]);
    await page.locator('nav.frame a[href="#history"]').click();
    await expect(page.locator('article.row')).toHaveCount(1);
    await fails('history:remove', () => button('Remove').click());
    const dialog = page.getByRole('dialog');
    await button('Clear history').click();
    await fails('history:clear', () =>
      dialog.getByRole('button', { name: 'Clear history' }).click(),
    );
    await expect(dialog.getByRole('button', { name: 'Clear history' })).toBeEnabled();
  });
});

test('new posts that cannot be queued stay, and it is said why', async ({
  context,
  extensionId,
}) => {
  const watched = {
    key: 'patreon:7',
    service: 'patreon',
    creatorId: '7',
    name: 'Histy',
    addedAt: 1,
    lastCheckedAt: 1,
    seenIds: ['1'],
    newPosts: [{ id: '2', title: 'Fresh', published: null }],
    error: null,
    autoDownload: false,
  };
  const page = await openDashboard(context, extensionId, 'watchlist', (p) =>
    interceptMessages(p, {
      'watch:list': { data: [watched] },
      'watch:download-new': { fail: 'HTTP 503' },
    }),
  );
  await page.getByRole('button', { name: /^Download 1 new post/ }).click();
  await expect(toast(page, 'The server had a problem (HTTP 503)')).toBeVisible();
  await expect(page.locator('article.card')).toHaveCount(1);
});

test('"Download again" goes to the app when downloads are sent there', async ({
  context,
  extensionId,
}) => {
  const page = await openDashboard(context, extensionId, 'history', interceptMessages);
  await restoreHistory(page, [entry('old')]);
  await page.reload();
  for (const [duplicate, words] of [
    [false, 'Sent to Pawchive Downloader'],
    [true, 'Pawchive Downloader already has this download'],
  ] as const) {
    await setRules(page, { 'history:requeue': { data: { duplicate, inApp: true } } });
    await page.getByRole('button', { name: 'Download again' }).click();
    await expect(toast(page, words)).toBeVisible();
  }
});

test('what is ticked for clearing the history is not kept for the next time', async ({
  context,
  extensionId,
}) => {
  const page = await openDashboard(context, extensionId, 'history');
  await restoreHistory(page, [entry('old')]);
  await page.reload();
  const open = page.getByRole('button', { name: 'Clear history' }).first();
  await open.click();
  const dialog = page.getByRole('dialog');
  const box = dialog.getByRole('checkbox');
  // The keyboard gets to it, and ticks it.
  for (let i = 0; i < 4 && !(await box.evaluate((el) => el === document.activeElement)); i += 1)
    await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await open.click();
  await expect(box).not.toBeChecked();
});

test("the popup's footer shrinks a long word instead of breaking it", async ({
  context,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 400, height: 600 });
  await page.goto(popupUrl(extensionId));
  await page.evaluate(() => chrome.storage.sync.set({ settings: { language: 'de' } }));
  const label = page.locator('footer [data-fit]').nth(1);
  await expect(label).toHaveText('Beobachtungsliste');
  expect((await label.boundingBox())!.height).toBeLessThan(30);
});

test('the popup shows its own queue as well as a long one of the app', async ({
  context,
  worker,
  extensionId,
}) => {
  const stats = { total: 4, done: 0, failed: 0, skipped: 0, cancelled: 0, active: 0 };
  const jobs = (ids: string[]) =>
    ids.map((id, i) =>
      summary(id, 'queued', i, { stats: { ...stats, bytes: 0, totalBytes: 0, partial: 0 } }),
    );
  const app = await fakeApp(context, { jobs: jobs(['a', 'b', 'c', 'd', 'e']) });
  await paired(worker, app);
  const popup = await context.newPage();
  // The browser's own queue, as the background would push it.
  await popup.addInitScript(
    (own) => {
      chrome.runtime.connect = () => ({
        onMessage: {
          addListener: (listener: (event: unknown) => void) =>
            void setTimeout(() => listener({ type: 'jobs', jobs: own })),
        },
        onDisconnect: { addListener: () => undefined },
      });
    },
    jobs(['w', 'x', 'y', 'z']),
  );
  await popup.setViewportSize({ width: 400, height: 600 });
  await popup.goto(popupUrl(extensionId));
  const own = popup.locator('.jobs article.job');
  const theirs = popup.locator('.app-jobs .row');
  await expect(own).toHaveCount(4);
  await expect(theirs).toHaveCount(4);
  const queues = popup.locator('.queues');
  const within = async (row: Locator) => {
    const box = (await row.boundingBox())!;
    const frame = (await queues.boundingBox())!;
    return box.y >= frame.y - 1 && box.y + box.height <= frame.y + frame.height + 1;
  };
  // Each is reached by turning the wheel, one queue after the other.
  await queues.hover();
  for (const row of [...(await own.all()), ...(await theirs.all())]) {
    await expect
      .poll(async () => {
        if (await within(row)) return true;
        await popup.mouse.wheel(0, 60);
        return false;
      })
      .toBe(true);
  }
  const footer = (await popup.locator('footer').boundingBox())!;
  expect(footer.y + footer.height).toBeLessThanOrEqual(600);
});
