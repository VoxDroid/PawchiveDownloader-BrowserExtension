import type { BrowserContext, Page, Worker } from '@playwright/test';
import { expect, POST_URL, recordedDownloads, test } from './fixtures';

/** A file its server says it does not have is not asked for again. */

declare const chrome: {
  downloads: {
    search: (query: { id?: number }) => Promise<unknown[]>;
    download: (options: { url: string }) => Promise<number>;
  };
  storage: { local: { get(key: string): Promise<Record<string, unknown>> } };
  runtime: { sendMessage(message: unknown): Promise<unknown> };
};

const FILE = /^https:\/\/n1\.pawchive\.pw\/data\/.*64bb473/;

/** Every download of the first picture breaks off, as for a 404. */
async function breakDownloads(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const urls = new Map<number, string>();
    const record = chrome.downloads.download;
    chrome.downloads.download = async (options) => {
      const id = await record(options);
      urls.set(id, options.url);
      return id;
    };
    chrome.downloads.search = async ({ id }) => {
      const url = urls.get(id!);
      if (!url) return [];
      const state = url.includes('n1.pawchive.pw/data/264/bb/64bb473')
        ? { state: 'interrupted', error: 'SERVER_BAD_CONTENT' }
        : { state: 'complete' };
      return [{ id, bytesReceived: 1, totalBytes: 1, exists: true, ...state }];
    };
  });
}

async function send<T>(page: Page, type: string, body: object = {}): Promise<T> {
  const reply = (await page.evaluate((m) => chrome.runtime.sendMessage(m), {
    type,
    ...body,
  })) as { ok: boolean; data: T };
  expect(reply.ok).toBe(true);
  return reply.data;
}

interface Item {
  status: string;
  skipReason?: string;
  error?: string;
}

async function downloadPost(context: BrowserContext) {
  const page = await context.newPage();
  await page.goto(POST_URL);
  const ui = page.locator('pawchive-downloader');
  await ui.locator('button.fab').click();
  const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
  await panel.getByRole('button', { name: /^Download \d+ files$/ }).click();
  await expect(ui.getByText(/Added \d+ files/)).toBeVisible();
  await page.close();
}

test('a missing file is remembered, skipped, and asked for on Retry', async ({
  context,
  worker,
  extensionId,
}) => {
  // Each file waits its turn, one a second, twice over.
  test.setTimeout(150_000);
  let status = 404;
  let asked = 0;
  await context.route(FILE, (route) => {
    asked += 1;
    return status ? route.fulfill({ status, body: '' }) : route.abort('failed');
  });
  await breakDownloads(worker);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html#downloads`);

  const jobs = () =>
    send<Array<{ id: string; status: string; stats: { gone: number } }>>(page, 'jobs:list');
  const settled = async (count: number) => {
    await expect
      .poll(async () => (await jobs()).filter((j) => j.status === 'done').length, {
        timeout: 30_000,
      })
      .toBe(count);
    return (await jobs()).at(-1)!;
  };

  await downloadPost(context);
  await settled(1);
  const gone = () =>
    worker.evaluate(async () => (await chrome.storage.local.get('gone')).gone as unknown[]);
  // The preview was saved instead, as before.
  await expect.poll(gone).toHaveLength(1);
  expect((await recordedDownloads(worker)).map((d) => d.url).join()).toContain('/thumbnail/');
  expect(asked).toBe(1);

  await send(page, 'history:clear', { forgetFiles: true });
  await downloadPost(context);
  await settled(2);
  // Not asked for again.
  expect(asked).toBe(1);

  // Without the preview it is skipped, and says why.
  await page.evaluate(() =>
    (
      globalThis as unknown as {
        chrome: { storage: { sync: { set(items: object): Promise<void> } } };
      }
    ).chrome.storage.sync.set({ settings: { thumbnailFallback: false, skipDownloaded: false } }),
  );
  await downloadPost(context);
  const job = await settled(3);
  expect(job.stats.gone).toBe(1);
  const detail = await send<{ items: Item[] }>(page, 'jobs:detail', { jobId: job.id });
  expect(detail.items.filter((i) => i.skipReason === 'gone')).toHaveLength(1);
  await page.reload();
  const card = page.locator('article.job').filter({ hasText: '1 skipped' });
  await card.getByRole('button', { name: /^Show \d+ items$/ }).click();
  await expect(page.getByText('No longer on the site')).toBeVisible();

  // Retry asks again; a server that is not reached says nothing new.
  status = 0;
  await card.getByRole('button', { name: 'Retry' }).click();
  await expect.poll(() => asked).toBe(2);
});

/** Downloads the picture once, so that it is remembered as gone. */
async function loseFile(context: BrowserContext, worker: Worker, extensionId: string) {
  const asked = { times: 0 };
  await context.route(FILE, (route) => {
    asked.times += 1;
    return route.fulfill({ status: 404, body: '' });
  });
  await breakDownloads(worker);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html#downloads`);
  await downloadPost(context);
  await expect.poll(() => done(page), { timeout: 30_000 }).toBe(1);
  expect(asked.times).toBe(1);
  return { asked, page };
}

const done = async (page: Page) =>
  (await send<Array<{ status: string }>>(page, 'jobs:list')).filter((j) => j.status === 'done')
    .length;

test('"Download again" from the history asks for a missing file again', async ({
  context,
  worker,
  extensionId,
}) => {
  test.setTimeout(150_000);
  const { asked, page } = await loseFile(context, worker, extensionId);
  const history = () => send<Array<{ id: string }>>(page, 'history:list');
  await expect.poll(async () => (await history()).length).toBe(1);
  await send(page, 'history:requeue', { id: (await history())[0]!.id });
  await expect.poll(() => asked.times, { timeout: 30_000 }).toBe(2);
});

test('unticking "Skip files I already have" asks for a missing file again', async ({
  context,
  worker,
  extensionId,
}) => {
  test.setTimeout(150_000);
  const { asked, page } = await loseFile(context, worker, extensionId);
  // Downloaded as usual it is not asked for.
  await downloadPost(context);
  await expect.poll(() => done(page), { timeout: 30_000 }).toBe(2);
  expect(asked.times).toBe(1);

  const site = await context.newPage();
  await site.goto(POST_URL);
  const ui = site.locator('pawchive-downloader');
  await ui.locator('button.fab').click();
  const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
  await panel.getByRole('checkbox', { name: /Skip files I already have/ }).click();
  await panel.getByRole('button', { name: /^Download \d+ files$/ }).click();
  await expect.poll(() => asked.times, { timeout: 30_000 }).toBe(2);
});
