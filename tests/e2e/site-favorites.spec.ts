/** Bringing in the favorites of a site's account. */
import type { BrowserContext } from '@playwright/test';
import { paired } from './fake-app';
import { expect, test } from './fixtures';
import {
  SITE,
  json,
  backgroundReady,
  local,
  openDashboard,
  setLocal,
  calls,
  openPanel,
  unanswered,
  FEATURES,
  newApp,
} from './next-helpers';

// --------------------------------------------------- favorites of the account

interface Account {
  artist: { status: number; body: unknown };
  post: { status: number; body: unknown };
  hold?: Promise<void>;
}

const ARTISTS = [
  { id: '21', name: 'Ann', service: 'patreon' },
  { id: '22', name: 'Ben', service: 'fanbox' },
  { id: '23', name: 'Server', service: 'discord' },
];
const POSTS = [{ id: '31', user: '21', service: 'patreon', title: 'Spring' }];

/** The account interface of the fake Pawchive. */
async function serveAccount(context: BrowserContext): Promise<Account> {
  const account: Account = { artist: { status: 401, body: {} }, post: { status: 401, body: {} } };
  await context.route(/^https:\/\/pawchive\.pw\/api\/v1\/account\/favorites/, async (route) => {
    await account.hold;
    const type = new URL(route.request().url()).searchParams.get('type') as 'artist' | 'post';
    const { status, body } = account[type];
    if (typeof body === 'string')
      return route.fulfill({ status, contentType: 'text/html', body }).catch(() => undefined);
    return json(route, body, status).catch(() => undefined);
  });
  return account;
}

async function openFavorites(context: BrowserContext) {
  const opened = await openPanel(context, `${SITE}/account/favorites`);
  await opened.panel.getByRole('button', { name: 'Favorites from this site' }).click();
  await expect(
    opened.panel.getByRole('heading', { name: 'Your favorites on Pawchive' }),
  ).toBeVisible();
  const read = opened.panel.getByRole('button', { name: 'Read my favorites' });
  return { ...opened, read };
}

test.describe("the favorites of a site's account", () => {
  test('are said to be had from the Favorites page', async ({ context, extensionId }) => {
    const page = await openDashboard(context, extensionId, 'favorites');
    await expect(page.getByText('press the star at the top')).toBeVisible();
  });

  test('are read only when asked, and say why they cannot be', async ({ context, worker }) => {
    await backgroundReady(worker);
    const account = await serveAccount(context);
    let asked = 0;
    context.on('request', (r) => void (r.url().includes('/account/favorites?') && asked++));
    const { panel, read } = await openFavorites(context);
    expect(asked).toBe(0);
    await read.click();
    await expect(panel.getByRole('alert')).toContainText('You are not signed in on Pawchive');
    for (const [status, body] of [
      [404, {}],
      [200, '<html></html>'],
      [200, { error: 'no' }],
    ] as const) {
      account.artist = account.post = { status, body };
      await read.click();
      await expect(panel.getByRole('alert')).toContainText('did not give a list of favorites');
    }
    account.artist = account.post = { status: 400, body: {} };
    await read.click();
    await expect(panel.getByRole('alert')).toContainText('HTTP 400');

    account.artist = account.post = { status: 200, body: [] };
    await read.click();
    await expect(panel.getByText('This account has no favorites on Pawchive.')).toBeVisible();

    // Away and back: the panel shows the page again.
    await panel.getByRole('button', { name: 'Favorites from this site' }).click();
    await expect(panel.getByRole('heading', { name: 'Open a post or a creator' })).toBeVisible();
  });

  test('can be picked, and put on the watchlist or the favorites here', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const account = await serveAccount(context);
    account.artist = { status: 200, body: ARTISTS };
    account.post = { status: 200, body: POSTS };
    const { ui, panel, read, page } = await openFavorites(context);
    await read.click();
    await expect(panel.getByText('Found: 2 creators, 1 post')).toBeVisible();
    await expect(panel.getByText('1 Discord server is left out')).toBeVisible();

    const all = panel.getByRole('checkbox', { name: 'Select all' });
    const add = (n: number) => panel.getByRole('button', { name: `Add chosen (${n})` });
    await expect(add(3)).toBeEnabled();
    await all.click();
    await expect(add(0)).toBeDisabled();
    await all.click();
    await panel.getByRole('checkbox', { name: /Ben/ }).click();
    await expect(all).toHaveAttribute('aria-checked', 'mixed');
    await panel.getByRole('checkbox', { name: /Ben/ }).click();
    await add(3).click();
    await expect(ui.getByText('Added: 3. Already there: 0.')).toBeVisible();
    await add(3).click();
    await expect(ui.getByText('Added: 0. Already there: 3.')).toBeVisible();

    await panel.getByRole('radio', { name: 'Watchlist' }).click();
    await expect(panel.getByText('Posts cannot be watched.')).toBeVisible();
    await panel.getByRole('checkbox', { name: /Ben/ }).click();
    await add(1).click();
    await expect(ui.getByText('Added: 1. Already there: 0.')).toBeVisible();
    await panel.getByRole('checkbox', { name: /Ben/ }).click();
    await add(2).click();
    await expect(ui.getByText('Added: 1. Already there: 1.')).toBeVisible();
    await add(2).click();
    await expect(ui.getByText('Added: 0. Already there: 2.')).toBeVisible();
    expect(await local(worker, 'watchlist')).toMatchObject([{ name: 'Ann' }, { name: 'Ben' }]);
    expect(await local(worker, 'favorites')).toHaveLength(3);

    // Paired, what is watched here goes to the app as well.
    const app = await newApp(context);
    await paired(worker, app);
    await setLocal(worker, { watchlist: [] });
    await add(2).click();
    await expect(ui.getByText('Also watching in Pawchive Downloader')).toBeVisible();
    expect(calls(app, '/v1/watch')).toHaveLength(2);

    await unanswered(page, extensionId, ['sitefav:add']);
    await add(2).click();
    await expect(ui.getByText('Extension context invalidated')).toBeVisible();
  });

  test('can go to the desktop app', async ({ context, worker }) => {
    await backgroundReady(worker);
    const app = await newApp(context);
    await paired(worker, app);
    const account = await serveAccount(context);
    account.artist = { status: 200, body: ARTISTS };
    account.post = { status: 404, body: {} };
    const { ui, panel, read } = await openFavorites(context);
    await read.click();
    await expect(panel.getByText('The favorite posts could not be read.')).toBeVisible();
    await panel.getByRole('radio', { name: 'Desktop app' }).click();
    const add = panel.getByRole('button', { name: 'Add chosen (2)' });
    await add.click();
    await expect(ui.getByText('Added: 2. Already there: 0.')).toBeVisible();
    expect(calls(app, '/v1/favorites')).toEqual([
      {
        favorites: [
          { service: 'patreon', creatorId: '21', postId: null, title: 'Ann' },
          { service: 'fanbox', creatorId: '22', postId: null, title: 'Ben' },
        ],
      },
    ]);

    app.features = [];
    await add.click();
    await expect(ui.getByText('cannot take favorites. Update the app.')).toBeVisible();
    app.running = false;
    await add.click();
    await expect(ui.getByText('Start Pawchive Downloader, then try again.')).toBeVisible();

    await panel.getByRole('radio', { name: 'Watchlist' }).click();
    await add.click();
    await expect(ui.getByText('gets this change when it runs')).toBeVisible();
    app.running = true;
    app.features = FEATURES;
    await add.click();
    await expect(ui.getByText('Also watching in Pawchive Downloader')).toBeVisible();
    app.failWith['/v1/watch'] = 400;
    await add.click();
    await expect(ui.getByText('did not accept this, or only a part of it')).toBeVisible();
    delete app.failWith['/v1/watch'];

    // What the app does not accept is not counted as there already.
    await panel.getByRole('radio', { name: 'Favorites' }).click();
    app.skips = 1;
    await add.click();
    await expect(
      ui.getByText('Added: 1. Already there: 0. Not accepted by the app: 1.'),
    ).toBeVisible();

    // The app forgot this browser, and runs: starting it would not help.
    const start = ui.getByText('Start Pawchive Downloader, then try again.');
    // (The one said above must be gone, or it would pass for this one.)
    await expect(start).toHaveCount(0, { timeout: 30_000 });
    const gone = ui.getByText('no longer knows this browser. Pair again in Settings.');
    app.forgot = true;
    await add.click();
    await expect(gone).toBeVisible();
    await panel.getByRole('radio', { name: 'Watchlist' }).click();
    await expect(gone).toHaveCount(0, { timeout: 30_000 });
    await add.click();
    await expect(gone).toBeVisible();

    // One that says so to the token: the pairing is gone here, too.
    await expect(gone).toHaveCount(0, { timeout: 30_000 });
    app.forgot = false;
    app.failWith['/v1/watch'] = 401;
    await add.click();
    await expect(gone).toBeVisible();
    await expect(start).toHaveCount(0);
  });

  test('keeps to what it could read, and stops when the page is left', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const account = await serveAccount(context);
    account.artist = { status: 404, body: {} };
    account.post = { status: 200, body: POSTS };
    const first = await openFavorites(context);
    await first.read.click();
    await expect(first.panel.getByText('The favorite creators could not be read.')).toBeVisible();
    await expect(first.panel.getByText('Found: 0 creators, 1 post')).toBeVisible();

    const second = await openFavorites(context);
    await unanswered(second.page, extensionId, ['bridge:status']);
    await second.panel.getByRole('button', { name: 'Favorites from this site' }).click();
    await second.panel.getByRole('button', { name: 'Favorites from this site' }).click();
    let release!: () => void;
    account.hold = new Promise<void>((done) => (release = done));
    await second.read.click();
    await expect(
      second.panel.getByRole('button', { name: 'Reading your favorites' }),
    ).toBeVisible();
    await second.panel.getByRole('button', { name: 'Favorites from this site' }).click();
    release();
    await expect(
      second.panel.getByRole('heading', { name: 'Open a post or a creator' }),
    ).toBeVisible();
  });
});
