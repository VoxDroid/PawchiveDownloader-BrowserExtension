/** The large videos and archives Pawchive keeps for some weeks only. */
import type { BrowserContext } from '@playwright/test';
import { paired } from './fake-app';
import { CREATOR_URL, POST_URL, expect, recordedDownloads, test } from './fixtures';
import {
  API,
  json,
  backgroundReady,
  setSettings,
  setLocal,
  openDashboard,
  POST,
  popupOver,
  intercept,
  send,
  logs,
  calls,
  openPanel,
  watched,
  oldApp,
} from './next-helpers';

declare const chrome: {
  notifications: {
    create: (id: string, options: { message: string }) => Promise<string>;
  };
  contextMenus: { onClicked: { dispatch(info: object): void } };
};

// -------------------------------------------------- large temporary files

/** A post with a large video (with its link) and an archive (without one yet). */
async function serveLarge(context: BrowserContext): Promise<void> {
  const far = Math.floor(Date.now() / 1000) + 90_000;
  const attachments = [
    {
      name: 'clip.mp4',
      deferred: true,
      temp_download_url: `https://t2.pawchive.pw/d/ab/clip.mp4?e=${far}&s=x`,
    },
    { name: 'pack.zip', deferred: true },
  ];
  await context.route(`${API}/post/175580645`, (route) =>
    json(route, { ...POST, content: '<p>Big</p>', file: {}, attachments }),
  );
}

test.describe('large files that are there for some weeks only', () => {
  test('are listed with what they are, and downloaded', async ({ context, worker }) => {
    await serveLarge(context);
    const { ui, panel } = await openPanel(context, POST_URL);
    await expect(
      panel.getByText('2 large files are on Pawchive for a few weeks only.'),
    ).toBeVisible();
    await expect(panel.getByText('They are downloaded first.')).toBeVisible();
    await expect(panel.locator('.tile .tag.relay')).toHaveAttribute(
      'data-tip',
      'Pawchive keeps this large file for a few weeks only',
    );
    await expect(panel.locator('.tile .tag.warn')).toHaveAttribute('data-tip', /no link to it/);
    await panel.getByRole('button', { name: 'Hide files already downloaded' }).click();
    await panel.getByRole('button', { name: 'Download 2 files' }).click();
    await expect(ui.getByText('Added 2 files to the queue')).toBeVisible();
    await expect
      .poll(async () => (await recordedDownloads(worker)).map((d) => d.url))
      .toContainEqual(expect.stringContaining('/d/ab/clip.mp4'));

    await setSettings(worker, { previewOnly: 'skip' });
    await expect(panel.getByText('so they are left out.')).toBeVisible();
  });

  test('stay with the browser when the app is too old for them', async ({ context, worker }) => {
    await serveLarge(context);
    const app = await oldApp(context);
    await setSettings(worker, { sendToApp: true });
    await paired(worker, app);
    const { ui, panel } = await openPanel(context, POST_URL);
    await panel.getByRole('button', { name: 'Download 2 files' }).click();
    await expect(ui.getByText('too old for the large files in this download')).toBeVisible();
    expect(calls(app, '/v1/jobs')).toEqual([]);
  });

  test('are said to be left out when an old app reads the posts itself', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await oldApp(context);
    await setSettings(worker, { sendToApp: true });
    await paired(worker, app);
    const said = 'leaves out large files';

    const { ui, panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Download all posts' }).click();
    await expect(ui.getByText(said)).toBeVisible();

    const popup = await popupOver(context, extensionId, CREATOR_URL);
    await popup.getByRole('button', { name: 'Download all posts' }).click();
    await expect(popup.getByText(said)).toBeVisible();

    const page = await openDashboard(context, extensionId, 'settings');
    // Settings names every way that misses them, and the one that does not.
    const which = page.locator('#s-app').getByText(said);
    for (const way of [
      'Download all posts',
      'Select posts on the page',
      'the popup',
      'the right-click menu',
      'Download again of whole posts',
      'favorites and new posts',
      'downloaded by the extension instead',
    ])
      await expect(which).toContainText(way);
    await send(page, 'jobs:start', {
      request: { kind: 'creator', service: 'patreon', creatorId: '2581747' },
    });
    expect(await logs(page)).toContain(
      'The desktop app is too old for the large temporary files of Pawchive',
    );
    // A current app takes them: nothing to say.
    app.version = '2.7.0';
    expect(
      await send(page, 'jobs:start', {
        request: { kind: 'creator', service: 'patreon', creatorId: '11' },
      }),
    ).toEqual({ duplicate: false, inApp: true });
  });

  test('are told of by a notification where no page is open', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await oldApp(context);
    await setSettings(worker, { sendToApp: true });
    await paired(worker, app);
    await worker.evaluate(() => {
      const notes: string[] = [];
      (globalThis as unknown as { __notes: string[] }).__notes = notes;
      chrome.notifications.create = async (_id: string, options: { message: string }) => {
        notes.push(options.message);
        return '';
      };
    });
    const notes = () =>
      worker.evaluate(() => (globalThis as unknown as { __notes: string[] }).__notes);
    const said = expect.stringContaining('leaves out large files');

    // From the right-click menu, a post and a creator.
    for (const [menuItemId, linkUrl] of [
      ['download-post-link', POST_URL],
      ['download-creator-link', CREATOR_URL],
    ]) {
      const before = (await notes()).length;
      await worker.evaluate((info) => chrome.contextMenus.onClicked.dispatch(info), {
        menuItemId,
        linkUrl,
      });
      await expect.poll(async () => (await notes()).length).toBe(before + 1);
    }
    expect(await notes()).toContainEqual(said);

    // New posts that download by themselves.
    await setLocal(worker, {
      watchlist: [watched('2581747', 'Histy', { autoDownload: true, seenIds: ['175000001'] })],
    });
    const page = await openDashboard(context, extensionId, 'downloads');
    const before = (await notes()).length;
    await send(page, 'watch:check');
    await expect.poll(async () => (await notes()).slice(before)).toContainEqual(said);
  });

  test('are said to be left out from the dashboard too', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const large = { duplicate: false, inApp: true, large: true };
    const said = 'leaves out large files';
    await setLocal(worker, {
      favorites: [
        {
          key: 'c:patreon:1',
          kind: 'creator',
          service: 'patreon',
          creatorId: '1',
          postId: null,
          title: 'Ann',
          note: '',
          addedAt: 1,
        },
      ],
      watchlist: [
        watched('1', 'Ann', { newPosts: [{ id: '5', title: 'New', published: null, files: 1 }] }),
      ],
    });
    const favorites = await openDashboard(context, extensionId, 'favorites', (p) =>
      intercept(p, { 'jobs:start': { data: large } }),
    );
    await favorites.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(favorites.getByText(said)).toBeVisible();

    const watching = await openDashboard(context, extensionId, 'watchlist', (p) =>
      intercept(p, { 'watch:download-new': { data: large } }),
    );
    await watching.getByRole('button', { name: 'Download 1 new post' }).click();
    await expect(watching.getByText(said)).toBeVisible();

    const entry = {
      id: 'h',
      title: 'Old one',
      subtitle: '',
      creator: null,
      mode: 'individual',
      status: 'done',
      createdAt: 1,
      startedAt: 1,
      finishedAt: 2,
      postCount: 1,
      files: { done: 1, failed: 0, skipped: 0 },
      bytes: 1,
      folder: '',
      refs: [{ service: 'patreon', creatorId: '1', postId: '5' }],
      errors: [],
    };
    const history = await openDashboard(context, extensionId, 'history', (p) =>
      intercept(p, {
        'history:list': { data: [entry] },
        'history:requeue': { data: large },
      }),
    );
    await history.getByRole('button', { name: 'Download again' }).click();
    await expect(history.getByText(said)).toBeVisible();
  });
});
