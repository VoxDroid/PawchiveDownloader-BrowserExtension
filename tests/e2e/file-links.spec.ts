import type { BrowserContext, Route, Worker } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CREATOR_URL, expect, POST_URL, recordedDownloads, test } from './fixtures';

/** Saving the addresses of files for another download manager. */

interface RawPost {
  id: string;
  title: string;
  file: object;
  attachments: Array<{ name: string; path: string; server: string; preview_only?: boolean }>;
}

const POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as RawPost;
const API = 'https://pawchive.pw/api/v1/patreon/user/2581747';
const PREVIEW = {
  name: 'gone.png',
  path: `/2cc/dd/ccdd${'1'.repeat(60)}.png`,
  server: 'https://n1.pawchive.pw',
  preview_only: true,
};
const EXTRA = {
  name: 'extra.png',
  path: `/2ee/ff/eeff${'2'.repeat(60)}.png`,
  server: 'https://n1.pawchive.pw',
};
const OTHER = {
  name: 'other.png',
  path: `/2aa/bb/aabb${'3'.repeat(60)}.png`,
  server: 'https://n1.pawchive.pw',
};
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function openPanel(context: BrowserContext, url: string) {
  const page = await context.newPage();
  await page.goto(url);
  const ui = page.locator('pawchive-downloader');
  await ui.locator('button.fab').click();
  const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
  await expect(panel).toBeVisible();
  return { page, ui, panel };
}

/** The text files saved so far: their name and their lines. */
async function saved(worker: Worker) {
  return (await recordedDownloads(worker)).map((d) => ({
    name: d.filename,
    lines: Buffer.from(d.url.split(',')[1]!, 'base64').toString('utf8').split('\n'),
  }));
}

test('a post saves the links of the picked files, without the preview-only ones', async ({
  context,
  worker,
}) => {
  await context.route(`${API}/post/175580645`, (route) =>
    json(route, { ...POST, attachments: [...POST.attachments, PREVIEW] }),
  );
  const { ui, panel } = await openPanel(context, POST_URL);
  const save = panel.getByRole('button', { name: 'Save file links' });
  await save.click();
  await expect(
    ui.getByText('Left out 1 preview-only file, which has no lasting address.'),
  ).toBeVisible();
  const [file] = await saved(worker);
  expect(file!.name).toBe('Histy - [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms.txt');
  // Every line an address, and a final line break.
  expect(file!.lines.pop()).toBe('');
  expect(file!.lines.length).toBeGreaterThan(3);
  for (const line of file!.lines) expect(line).toMatch(/^https:\/\/n\d\.pawchive\.pw\/data\/\S+$/);
  expect(file!.lines.join()).not.toContain('gone.png');

  // Only the preview-only file picked: nothing to save.
  await panel.getByRole('button', { name: 'Select none' }).click();
  await expect(save).toBeDisabled();
  await panel.getByRole('option', { name: /gone\.png/ }).click();
  await save.click();
  await expect(ui.getByText('There are no file links to save.')).toBeVisible();
  expect(await saved(worker)).toHaveLength(1);

  // The browser refusing the file is said.
  await worker.evaluate(() => {
    const { chrome } = globalThis as unknown as {
      chrome: { downloads: { download: () => Promise<number> } };
    };
    chrome.downloads.download = () => Promise.reject(new Error('No room left'));
  });
  await panel.getByRole('button', { name: 'Select all' }).click();
  await save.click();
  await expect(ui.getByText('No room left')).toBeVisible();
});

test('a post without a title or a creator name is named by its ids', async ({
  context,
  worker,
}) => {
  await context.route(`${API}/post/175580645`, (route) => json(route, { ...POST, title: '' }));
  await context.route(`${API}/profile`, (route) => json(route, {}, 404));
  const { ui, panel } = await openPanel(context, POST_URL);
  await panel.getByRole('button', { name: 'Save file links' }).click();
  await expect(ui.getByText(/^Saved \d+ file links\.$/)).toBeVisible();
  expect((await saved(worker))[0]!.name).toBe('2581747 - 175580645.txt');
});

test.describe("a creator's posts", () => {
  /** A list with a post that lacks a file, read in full when its links are saved. */
  async function serve(context: BrowserContext, full: (route: Route) => unknown) {
    await context.route(new RegExp(`^${API}/posts\\?`), (route) =>
      json(route, [
        { ...POST, id: '1', title: 'Short', attachments: [{ name: 'extra.png' }] },
        { ...POST, id: '2', title: 'Whole', attachments: [] },
      ]),
    );
    await context.route(`${API}/post/1`, full);
    const opened = await openPanel(context, CREATOR_URL);
    await opened.panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(opened.panel.locator('.post-row')).toHaveCount(2);
    return { ...opened, save: opened.panel.getByRole('button', { name: 'Save file links' }) };
  }

  test('are read in full where the list lacks files', async ({ context, worker }) => {
    const { ui, save } = await serve(context, (route) =>
      json(route, { ...POST, id: '1', attachments: [EXTRA] }),
    );
    await save.click();
    await expect(ui.getByText('Saved 2 file links.')).toBeVisible();
    const [file] = await saved(worker);
    expect(file!.name).toBe('Histy.txt');
    expect(file!.lines.join()).toContain('extra.png');
  });

  test('of the picked posts are saved, and no others', async ({ context, worker }) => {
    await context.route(new RegExp(`^${API}/posts\\?`), (route) =>
      json(route, [
        { ...POST, id: '1', title: 'Picked', file: EXTRA, attachments: [] },
        { ...POST, id: '2', title: 'Left', file: PREVIEW, attachments: [OTHER] },
      ]),
    );
    const { ui, panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    const rows = panel.locator('.post-row');
    await expect(rows).toHaveCount(2);
    await panel.getByRole('checkbox', { name: 'Select all' }).click();
    await rows.filter({ hasText: 'Picked' }).click();
    await panel.getByRole('button', { name: 'Save file links' }).click();
    await expect(ui.getByText('Saved 1 file link.')).toBeVisible();
    const [file] = await saved(worker);
    expect(file!.lines).toEqual([expect.stringContaining(EXTRA.path), '']);
  });

  test('are read in full where the list cuts the text short', async ({ context, worker }) => {
    await context.route(new RegExp(`^${API}/posts\\?`), (route) =>
      json(route, [
        {
          ...POST,
          id: '1',
          content: undefined,
          substring: 'A story that is long, '.repeat(3),
          attachments: [],
        },
      ]),
    );
    // A picture that is only in the text, further down than the list goes.
    await context.route(`${API}/post/1`, (route) =>
      json(route, {
        ...POST,
        id: '1',
        content: `<img src="/data${EXTRA.path}">`,
        attachments: [],
      }),
    );
    const { ui, panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.post-row')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Save file links' }).click();
    // The picture was found: named as left out, having no address on a server.
    await expect(ui.getByText(/Left out 1 preview-only file/)).toBeVisible();
    expect(await saved(worker)).toHaveLength(1);
  });

  test('save what there is when a post cannot be read, and say so', async ({ context }) => {
    const { ui, save } = await serve(context, (route) => json(route, {}, 404));
    await save.click();
    await expect(ui.getByText('1 post could not be read')).toBeVisible();
  });

  test('save nothing when stopped while reading', async ({ context, worker }) => {
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    const { panel, save } = await serve(context, async (route) => {
      await held;
      await json(route, POST);
    });
    await save.click();
    await expect(panel.getByText('Reading posts')).toBeVisible();
    await expect(panel.getByText('0 of 1')).toBeVisible();
    await expect(save).toBeDisabled();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByText('Reading posts')).toBeHidden();
    release();
    await expect(save).toBeEnabled();
    expect(await saved(worker)).toEqual([]);
  });
});
