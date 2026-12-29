import type { BrowserContext, Page, Route, Worker } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fakeApp, paired } from './fake-app';
import { CREATOR_URL, expect, POST_URL, test } from './fixtures';

/**
 * Tag links, the links of embedded videos and posts the site adds late, all
 * against the mocked site of fixtures.ts.
 */

// The service worker's `chrome` global, as far as these tests use it.
declare const chrome: {
  storage: {
    sync: { set(items: object): Promise<void> };
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: object): Promise<void>;
    };
  };
  alarms: { get(name: string): Promise<unknown> };
  runtime: { sendMessage(message: unknown): Promise<unknown> };
  contextMenus: { onClicked: { dispatch(info: object, tab: unknown): void } };
};

const POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as object;
const API = 'https://pawchive.pw/api/v1/patreon/user/2581747';
const TAG_URL = `${CREATOR_URL}?tag=wip`;
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Pawchive's lists write a post's tags as one string.
const listed = (id: string, title: string, tags: string) => ({ ...POST, id, title, tags });
const TAGGED = [listed('1', 'Sketch one', '{wip}'), listed('2', 'Sketch two', '{WIP,"new one"}')];
const ALL = [...TAGGED, listed('3', 'Finished piece', '{done}')];

/** Histy's posts by tag, with a note of what the list was asked with. */
async function serveTags(context: BrowserContext, hold?: Promise<void>): Promise<string[]> {
  const asked: string[] = [];
  await context.route(new RegExp(`^${API}/posts\\?`), async (route) => {
    const url = new URL(route.request().url());
    const tag = url.searchParams.get('tag');
    asked.push(url.search);
    if (tag === 'wip') await hold;
    return json(route, tag === 'wip' ? TAGGED : tag ? [] : ALL);
  });
  await context.route(new RegExp(`^${API}/post/[123]$`), (route) => {
    const id = route.request().url().split('/').pop()!;
    // A single post has its tags as an array.
    return json(route, { ...ALL[Number(id) - 1], tags: ['wip'] });
  });
  return asked;
}

async function openPanel(context: BrowserContext, url: string) {
  const page = await context.newPage();
  await page.goto(url);
  const ui = page.locator('pawchive-downloader');
  await ui.locator('button.fab').click();
  const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
  await expect(panel).toBeVisible();
  return { page, ui, panel };
}

async function ready(worker: Worker): Promise<void> {
  await expect
    .poll(() => worker.evaluate(async () => Boolean(await chrome.alarms.get('watch-check'))))
    .toBe(true);
}

const stored = <T>(worker: Worker, key: string) =>
  worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key) as Promise<T>;

async function dashboard(context: BrowserContext, extensionId: string, route: string) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html#${route}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  return page;
}

async function send<T>(page: Page, type: string, body: object = {}): Promise<T> {
  const reply = (await page.evaluate((m) => chrome.runtime.sendMessage(m), {
    type,
    ...body,
  })) as { ok: boolean; data: T };
  expect(reply.ok).toBe(true);
  return reply.data;
}

const titles = async (page: Page) =>
  (await send<Array<{ title: string }>>(page, 'jobs:list')).map((j) => j.title);

const toast = (page: Page, text: string) =>
  page.locator('.toast').filter({ hasText: text }).first();

test.describe('a tag page', () => {
  test('lists and downloads only the tag, until all posts are asked for', async ({
    context,
    worker,
    extensionId,
  }) => {
    await ready(worker);
    const asked = await serveTags(context);
    const { ui, panel } = await openPanel(context, TAG_URL);
    await expect(panel.getByText('Only posts tagged wip')).toBeVisible();
    await panel.getByRole('button', { name: 'Load posts' }).click();
    const rows = panel.locator('.post-row');
    await expect(rows).toHaveCount(2);
    expect(asked).toEqual(['?o=0&tag=wip']);

    await panel.getByRole('button', { name: 'Take all posts' }).click();
    await expect(panel.getByText('All posts, not only those tagged wip')).toBeVisible();
    await expect(rows).toHaveCount(3);
    expect(asked.at(-1)).toBe('?o=0');

    await panel.getByRole('button', { name: 'Only this tag' }).click();
    await expect(rows).toHaveCount(2);

    // Closed and opened again, the list is as it was.
    await panel.getByRole('button', { name: 'Close' }).click();
    await expect(panel).toBeHidden();
    await ui.locator('button.fab').click();
    await expect(rows).toHaveCount(2);
    expect(asked).toHaveLength(3);

    await panel.getByRole('button', { name: 'Download 2 posts' }).click();
    await expect(ui.getByText('Added 2 posts to the queue')).toBeVisible();
    const page = await dashboard(context, extensionId, 'downloads');
    expect(await titles(page)).toEqual(['Histy #wip']);
  });

  test('queues the tag before the list is loaded, and stars and watches it', async ({
    context,
    worker,
    extensionId,
  }) => {
    await ready(worker);
    const asked = await serveTags(context);
    const { ui, panel } = await openPanel(context, TAG_URL);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();

    await panel.getByRole('button', { name: 'Take all posts' }).click();
    await expect(panel.getByRole('button', { name: 'Download all posts' })).toBeVisible();
    await panel.getByRole('button', { name: 'Only this tag' }).click();
    expect(asked).toEqual([]);

    await panel.getByRole('button', { name: 'Add to favorites' }).click();
    await expect
      .poll(() => stored(worker, 'favorites'))
      .toEqual([expect.objectContaining({ key: 'c:patreon:2581747?wip', tag: 'wip' })]);

    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText('Watching Histy #wip')).toBeVisible();
    await expect
      .poll(() => stored(worker, 'watchlist'))
      .toEqual([expect.objectContaining({ key: 'patreon:2581747?wip', tag: 'wip' })]);

    await panel.getByRole('button', { name: 'Download all tagged posts' }).click();
    await expect(ui.getByText('Queued every post from Histy #wip')).toBeVisible();
    await expect.poll(() => asked).toContain('?o=0&tag=wip');
    const page = await dashboard(context, extensionId, 'favorites');
    expect(await titles(page)).toEqual(['Histy #wip']);

    // The dashboard shows the tag and downloads it the same way.
    const row = page.locator('li.row');
    await expect(row).toContainText('#wip');
    await row.getByRole('button', { name: 'Download' }).click();
    await expect(toast(page, 'queue')).toBeVisible();
    // (Its name is looked up first.)
    await expect.poll(async () => [...new Set(await titles(page))]).toEqual(['Histy #wip']);
  });

  test('can be taken whole while the tag is still being looked up', async ({ context }) => {
    let release = () => {};
    await serveTags(context, new Promise<void>((done) => (release = done)));
    const { panel } = await openPanel(context, TAG_URL);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await panel.getByRole('button', { name: 'Take all posts' }).click();
    await expect(panel.locator('.post-row')).toHaveCount(3);
    release();
    await expect(panel.locator('.post-row')).toHaveCount(3);
  });

  test('is downloaded as the tag from the popup', async ({ context, worker, extensionId }) => {
    await ready(worker);
    await serveTags(context);
    const site = await context.newPage();
    await site.goto(TAG_URL);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await site.bringToFront();
    await popup.reload();
    await expect(popup.getByText('Only posts tagged wip')).toBeVisible();
    await popup.getByRole('button', { name: 'Download tagged posts' }).click();
    await expect(toast(popup, 'Queued every post from Histy #wip')).toBeVisible();
    await expect.poll(() => titles(popup)).toEqual(['Histy #wip']);
  });

  test('a menu link downloads the tag', async ({ context, worker, extensionId }) => {
    await ready(worker);
    await serveTags(context);
    const page = await dashboard(context, extensionId, 'downloads');
    await worker.evaluate(
      (linkUrl) =>
        chrome.contextMenus.onClicked.dispatch(
          { menuItemId: 'download-creator-link', linkUrl },
          undefined,
        ),
      TAG_URL,
    );
    await expect.poll(() => titles(page)).toEqual(['Histy #wip']);
  });
});

test.describe('following a tag', () => {
  const keys = async (worker: Worker) =>
    ((await stored<Array<{ key: string }>>(worker, 'watchlist')) ?? []).map((e) => e.key);

  test('the panel watches what is shown', async ({ context, worker }) => {
    await ready(worker);
    await serveTags(context);
    const { ui, panel } = await openPanel(context, TAG_URL);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    const watch = panel.getByRole('button', { name: 'Watch', exact: true });
    const watching = panel.getByRole('button', { name: 'Watching' });

    await watch.click();
    await expect(watching).toBeVisible();
    // All posts are another entry, not followed yet.
    await panel.getByRole('button', { name: 'Take all posts' }).click();
    await watch.click();
    await expect(watching).toBeVisible();
    await expect.poll(() => keys(worker)).toEqual(['patreon:2581747?wip', 'patreon:2581747']);

    await panel.getByRole('button', { name: 'Only this tag' }).click();
    await watching.click();
    await expect(ui.getByText('Stopped watching Histy #wip')).toBeVisible();
    await expect(watch).toBeVisible();
    await expect.poll(() => keys(worker)).toEqual(['patreon:2581747']);
  });

  test('a menu link and the popup follow the tag', async ({ context, worker, extensionId }) => {
    await ready(worker);
    await serveTags(context);
    await worker.evaluate(
      (linkUrl) =>
        chrome.contextMenus.onClicked.dispatch(
          { menuItemId: 'watch-creator-link', linkUrl },
          undefined,
        ),
      TAG_URL,
    );
    await expect.poll(() => keys(worker)).toEqual(['patreon:2581747?wip']);

    const site = await context.newPage();
    // The same tag in other letters is the same entry.
    await site.goto(`${CREATOR_URL}?tag=WIP`);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await site.bringToFront();
    await popup.reload();
    await popup.getByRole('button', { name: 'Watching' }).click();
    await expect.poll(() => keys(worker)).toEqual([]);
    await popup.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(popup.getByRole('button', { name: 'Watching' })).toBeVisible();
    await expect.poll(() => keys(worker)).toEqual(['patreon:2581747?WIP']);
  });

  test('the watchlist checks, downloads and exports the tag', async ({
    context,
    worker,
    extensionId,
  }) => {
    await ready(worker);
    const asked = await serveTags(context);
    const page = await dashboard(context, extensionId, 'watchlist');
    const field = page.getByRole('textbox', { name: 'Creator link' });
    const add = page.getByRole('button', { name: 'Watch', exact: true });
    await field.fill(TAG_URL);
    await add.click();
    await expect(toast(page, 'Added 1 creator')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Histy #wip' })).toHaveAttribute('href', TAG_URL);
    await field.fill(`${CREATOR_URL}?tag=Wip`);
    await add.click();
    await expect(toast(page, 'already watched')).toBeVisible();

    // The first check only notes what is there; then one post counts as unseen.
    type Entry = { seenIds: string[]; lastCheckedAt: number | null };
    await expect
      .poll(async () => (await stored<Entry[]>(worker, 'watchlist'))[0]!.seenIds)
      .toEqual(['1', '2']);
    await worker.evaluate(async () => {
      const list = (await chrome.storage.local.get('watchlist')).watchlist as Entry[];
      await chrome.storage.local.set({ watchlist: [{ ...list[0], seenIds: ['1'] }] });
    });
    await page.getByRole('button', { name: 'Check all now' }).click();
    await expect(toast(page, 'Found 1 new post')).toBeVisible();
    expect(asked.every((query) => query === '?o=0&tag=wip')).toBe(true);

    await page.getByRole('button', { name: 'Download 1 new post' }).click();
    await expect.poll(() => titles(page)).toEqual(['Histy #wip']);

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export' }).click();
    expect(readFileSync(await (await download).path(), 'utf8')).toBe(`${TAG_URL}\n`);

    // Automatic downloads take the found posts of the tag only.
    await send(page, 'watch:update', {
      key: 'patreon:2581747?wip',
      patch: { autoDownload: true },
    });
    await worker.evaluate(async () => {
      const list = (await chrome.storage.local.get('watchlist')).watchlist as Entry[];
      await chrome.storage.local.set({ watchlist: [{ ...list[0], seenIds: ['2'] }] });
    });
    await send(page, 'watch:check');
    await expect.poll(() => titles(page)).toEqual(['Histy #wip', 'Histy #wip']);

    await page.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(toast(page, 'Stopped watching Histy #wip')).toBeVisible();
  });

  test('tells a current app the tag, and an older one nothing', async ({ context, worker }) => {
    await ready(worker);
    await serveTags(context);
    const app = await fakeApp(context, { version: '2.0.0' });
    await paired(worker, app);
    await worker.evaluate(() => chrome.storage.sync.set({ settings: { sendToApp: true } }));
    const told = () => app.calls.filter((c) => c.path === '/v1/watch').map((c) => c.body);

    const { ui, panel } = await openPanel(context, TAG_URL);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText('needs an update to follow a tag')).toBeVisible();
    expect(told()).toEqual([]);

    app.version = '2.5.0';
    await panel.getByRole('button', { name: 'Watching' }).click();
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText('Also watching in Pawchive Downloader')).toBeVisible();
    expect(told()).toEqual([
      {
        service: 'patreon',
        creatorId: '2581747',
        name: 'Histy',
        tag: 'wip',
        at: expect.any(Number),
      },
    ]);
  });
});

test.describe('a tag page with the desktop app', () => {
  async function withApp(context: BrowserContext, worker: Worker) {
    await ready(worker);
    const app = await fakeApp(context, { version: '2.0.0' });
    await paired(worker, app);
    await worker.evaluate(() => chrome.storage.sync.set({ settings: { sendToApp: true } }));
    const sent = () =>
      app.calls.filter((c) => c.path === '/v1/jobs' && c.method === 'POST').map((c) => c.body);
    return { app, sent };
  }

  test('names the posts to an app that would take them all', async ({ context, worker }) => {
    await serveTags(context);
    const { sent } = await withApp(context, worker);
    const { ui, panel } = await openPanel(context, TAG_URL);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await panel.getByRole('button', { name: 'Download all tagged posts' }).click();
    await expect(ui.getByText('Sent to Pawchive Downloader')).toBeVisible();
    expect(sent()).toEqual([
      expect.objectContaining({
        kind: 'refs',
        title: 'Histy #wip',
        refs: [
          { service: 'patreon', creatorId: '2581747', postId: '1' },
          { service: 'patreon', creatorId: '2581747', postId: '2' },
        ],
      }),
    ]);
  });

  test('gets what is started anywhere, while it runs', async ({ context, worker, extensionId }) => {
    await serveTags(context);
    const { app, sent } = await withApp(context, worker);
    app.version = '2.5.0';
    const site = await context.newPage();
    await site.goto(POST_URL);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await site.bringToFront();
    await popup.reload();
    await popup.getByRole('button', { name: 'Download this post' }).click();
    await expect(toast(popup, 'Sent to Pawchive Downloader')).toBeVisible();
    app.duplicate = true;
    await popup.getByRole('button', { name: 'Download this post' }).click();
    await expect(toast(popup, 'already has this download')).toBeVisible();
    app.duplicate = false;

    const favorites = await context.newPage();
    await favorites.goto(`chrome-extension://${extensionId}/options.html#favorites`);
    await send(favorites, 'favorites:import', { text: TAG_URL });
    await favorites.reload();
    await favorites.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(toast(favorites, 'Sent to Pawchive Downloader')).toBeVisible();
    app.duplicate = true;
    await favorites.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(toast(favorites, 'already has this download')).toBeVisible();

    const link = (url: string) =>
      worker.evaluate(
        (linkUrl) =>
          chrome.contextMenus.onClicked.dispatch(
            { menuItemId: 'download-creator-link', linkUrl },
            undefined,
          ),
        url,
      );
    await link(CREATOR_URL);
    await expect.poll(() => sent().length).toBe(5);
    expect(sent().at(-1)).toMatchObject({ kind: 'creator', creatorId: '2581747' });
    expect(await send(favorites, 'jobs:list')).toEqual([]);

    // Closed, the extension does it itself.
    app.running = false;
    await link(CREATOR_URL);
    await expect
      .poll(async () => ((await send(favorites, 'jobs:list')) as object[]).length)
      .toBe(1);
  });

  test('downloads itself when the tag has nothing to name', async ({ context, worker }) => {
    await serveTags(context);
    const { sent } = await withApp(context, worker);
    const { ui, panel } = await openPanel(context, `${CREATOR_URL}?tag=none`);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await panel.getByRole('button', { name: 'Download all tagged posts' }).click();
    await expect(ui.getByText("did not get this tag's posts")).toBeVisible();
    expect(sent()).toEqual([]);
  });

  test('names a creator without a profile by ID', async ({ context, worker, extensionId }) => {
    await serveTags(context);
    const { sent } = await withApp(context, worker);
    await context.route(`${API}/profile`, (route) => json(route, {}, 404));
    const page = await dashboard(context, extensionId, 'downloads');
    await send(page, 'bridge:send', {
      request: { kind: 'creator', service: 'patreon', creatorId: '2581747', tag: 'wip' },
    });
    expect(sent()).toEqual([expect.objectContaining({ title: '2581747 #wip' })]);
  });
});

test('an embedded video is listed with the links, under its name', async ({ context }) => {
  await context.route(new RegExp(`${API}/post/175580645$`), (route) =>
    json(route, {
      ...POST,
      embed: { url: 'https://youtu.be/abc123', subject: 'Making of', description: '' },
    }),
  );
  const { panel } = await openPanel(context, POST_URL);
  await panel.getByRole('radio', { name: '1 link' }).click();
  const row = panel.locator('.links-view .row');
  await expect(row.locator('.host')).toHaveText('Making of');
  await expect(row.locator('.url')).toHaveText('https://youtu.be/abc123');
});

test.describe('posts the site adds late', () => {
  const OLD = '2026-11-01T10:00:00';
  const NEW = '2026-11-05T10:00:00';
  const entry = {
    key: 'patreon:111',
    service: 'patreon',
    creatorId: '111',
    name: 'Mira',
    addedAt: 1,
    lastCheckedAt: 1,
    seenIds: Array.from({ length: 50 }, (_, i) => String(1000 + i)),
    newPosts: [],
    error: null,
    autoDownload: false,
    updated: OLD,
  };

  /** A creator with a full first page, and a late post on the second. */
  async function serveDeep(context: BrowserContext, second: number): Promise<void> {
    const post = (id: string, added: string) => ({ ...POST, id, user: '111', added });
    await context.route(
      /^https:\/\/pawchive\.pw\/api\/v1\/patreon\/user\/111\/(profile|posts)/,
      (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/profile'))
          return json(route, { id: '111', name: 'Mira', service: 'patreon', updated: NEW });
        if (url.searchParams.get('o') === '0')
          return json(
            route,
            entry.seenIds.map((id) => post(id, OLD)),
          );
        return json(route, [post('7', NEW), post('8', OLD)], second);
      },
    );
  }

  async function check(context: BrowserContext, worker: Worker, extensionId: string) {
    await ready(worker);
    await worker.evaluate((e) => chrome.storage.local.set({ watchlist: [e] }), entry);
    const page = await dashboard(context, extensionId, 'downloads');
    const { found } = await send<{ found: number }>(page, 'watch:check');
    const [after] = await stored<Array<Record<string, unknown>>>(worker, 'watchlist');
    return { found, after: after!, page };
  }

  test('are found on the next page', async ({ context, worker, extensionId }) => {
    await serveDeep(context, 200);
    const { found, after } = await check(context, worker, extensionId);
    expect(found).toBe(1);
    expect(after.newPosts).toEqual([expect.objectContaining({ id: '7' })]);
    expect(after.updated).toBe(NEW);
  });

  test('are looked for again after a failure', async ({ context, worker, extensionId }) => {
    await serveDeep(context, 404);
    const { found, after, page } = await check(context, worker, extensionId);
    expect(found).toBe(0);
    expect(after).toMatchObject({ updated: OLD, error: null });
    const logs = await send<Array<{ message: string }>>(page, 'logs:list');
    expect(logs.map((l) => l.message)).toContain('Could not look for late posts of Mira');
  });
});
