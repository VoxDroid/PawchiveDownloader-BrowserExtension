/** Looking for a newer version of the extension. */
import type { BrowserContext } from '@playwright/test';
import { CREATOR_URL, expect, test } from './fixtures';
import {
  json,
  backgroundReady,
  setLocal,
  setSettings,
  local,
  stopWorker,
  alarm,
  dashboard,
  openDashboard,
  popupOver,
  intercept,
} from './next-helpers';

declare const chrome: {
  storage: { sync: { set(items: object): Promise<void> } };
};

const RELEASES =
  'https://api.github.com/repos/VoxDroid/PawchiveDownloader-BrowserExtension/releases/latest';

// -------------------------------------------------------------- new versions

/** GitHub, as far as the check asks it; Ko-fi as an empty page. */
async function serveReleases(context: BrowserContext) {
  const releases = {
    tag: 'v9.0.0',
    status: 200,
    asked: 0,
    sent: {} as Record<string, string>,
  };
  await context.route(RELEASES, async (route) => {
    releases.asked += 1;
    releases.sent = await route.request().allHeaders();
    return json(route, { tag_name: releases.tag }, releases.status);
  });
  await context.route('https://ko-fi.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Ko-fi</p>' }),
  );
  return releases;
}

test.describe('new versions', () => {
  test('are looked for only when asked', async ({ context, worker, extensionId }) => {
    const releases = await serveReleases(context);
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId, 'about');
    await alarm(worker);
    const check = page.getByRole('button', { name: 'Check now' });
    releases.tag = 'v1.0.0';
    expect(releases.asked).toBe(0);
    await check.click();
    await expect(page.getByText('You have the newest version.')).toBeVisible();
    // What GitHub gets to see is what the texts about it say, no more.
    expect(releases.sent).not.toHaveProperty('cookie');
    expect(releases.sent).not.toHaveProperty('referer');
    expect(releases.sent).not.toHaveProperty('authorization');
    expect(releases.sent['accept-language']).toBe('*');
    // These two go along: the texts name them.
    expect(releases.sent['user-agent']).toContain('Chrome');
    expect(releases.sent['origin']).toBe(`chrome-extension://${extensionId}`);
    releases.status = 500;
    await check.click();
    await expect(page.getByText('Could not look for a new version.')).toBeVisible();
    releases.status = 200;
    releases.tag = 'v9.0.0';
    await check.click();
    await expect(page.locator('.newer')).toContainText('Version 9.0.0 is available');
    const opened = context.waitForEvent('page');
    await page.getByRole('button', { name: 'Get it' }).click();
    await expect(await opened).toHaveURL('https://ko-fi.com/izeno');

    await page.reload();
    await expect(page.locator('.newer')).toContainText('9.0.0');
    await expect(page.locator('.nav-foot a.update')).toHaveText('Version 9.0.0 is available');
    const popup = await popupOver(context, extensionId, CREATOR_URL);
    const tab = context.waitForEvent('page');
    await popup.getByRole('button', { name: 'Version 9.0.0 is available' }).click();
    await expect(await tab).toHaveURL('https://ko-fi.com/izeno');

    const failing = await openDashboard(context, extensionId, 'about', (p) =>
      intercept(p, { 'update:check': { fail: 'No' } }),
    );
    await failing.getByRole('button', { name: 'Check now' }).click();
    await expect(failing.getByRole('button', { name: 'Check now' })).toBeEnabled();
  });

  test('are looked for once a day when that is switched on', async ({
    context,
    worker,
    extensionId,
  }) => {
    const releases = await serveReleases(context);
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId, 'about');
    const toggle = page.getByRole('switch', { name: 'Look for new versions' });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    // At once when it is switched on.
    await expect.poll(() => releases.asked).toBe(1);
    await alarm(worker);
    await setLocal(worker, { update: { latest: null, checkedAt: 1 } });
    await alarm(worker);
    await expect.poll(() => releases.asked).toBe(2);
    await page.goto(dashboard(extensionId, 'settings'));
    const setting = page.getByRole('switch', { name: 'Look for new versions' });
    await expect(setting).toBeChecked();
    await setting.click();
    await expect(setting).not.toBeChecked();
  });

  test('are asked about once, in the popup, and not the first time', async ({
    context,
    worker,
    extensionId,
  }) => {
    const releases = await serveReleases(context);
    await backgroundReady(worker);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    const question = popup.getByText('Ask GitHub once a day');
    const asked = () => local(worker, 'updateAsk');
    await expect.poll(asked).toBe('opened');
    await expect(question).toHaveCount(0);

    // The next time it asks, and nothing goes to GitHub before the yes.
    await popup.reload();
    await expect(question).toBeVisible();
    await alarm(worker);
    expect(releases.asked).toBe(0);
    await popup.getByRole('button', { name: 'Yes', exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect.poll(() => releases.asked).toBe(1);
    await popup.reload();
    await expect(popup.getByRole('heading', { name: 'Downloads' })).toBeVisible();
    await expect(question).toHaveCount(0);

    // "No" asks GitHub nothing, and is not asked again.
    await setSettings(worker, { checkUpdates: false });
    await setLocal(worker, { updateAsk: 'opened' });
    await popup.reload();
    await popup.getByRole('button', { name: 'No', exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect.poll(asked).toBe('answered');
    await popup.reload();
    await expect(popup.getByRole('heading', { name: 'Downloads' })).toBeVisible();
    await expect(question).toHaveCount(0);
    expect(releases.asked).toBe(1);

    // The switch used before the question came up answers it, also while the
    // worker sleeps, and it looks at once.
    await setLocal(worker, { updateAsk: 'opened' });
    await stopWorker(context, worker, popup);
    await popup.evaluate(() => chrome.storage.sync.set({ settings: { checkUpdates: true } }));
    await expect.poll(() => releases.asked).toBe(2);
    await expect.poll(asked).toBe('answered');
  });
});
