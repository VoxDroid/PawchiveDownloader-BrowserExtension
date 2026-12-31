/** Watching and stopping reach the desktop app. */
import { paired } from './fake-app';
import { CREATOR_URL, expect, test } from './fixtures';
import {
  SITE,
  backgroundReady,
  setSettings,
  local,
  setLocal,
  alarm,
  dashboard,
  openDashboard,
  popupOver,
  intercept,
  send,
  logs,
  calls,
  openPanel,
  watched,
  newApp,
  oldApp,
  stopWorker,
} from './next-helpers';

declare const chrome: {
  contextMenus: { onClicked: { dispatch(info: object, tab?: object): void } };
  storage: { sync: { set(items: object): Promise<void> } };
};

// ------------------------------------------------------ watching in the app

test.describe('watching and the desktop app', () => {
  test('every way of watching reaches it, at once or when it runs', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await newApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    const page = await openDashboard(context, extensionId, 'downloads');
    const creator = { service: 'patreon', creatorId: '2581747', name: 'Histy' };

    expect(await send(page, 'watch:add', creator)).toMatchObject({ app: 'sent' });
    // Watched already: nothing to tell.
    expect(await send(page, 'watch:add', creator)).not.toHaveProperty('app');
    const told = { ...creator, at: expect.any(Number) };
    expect(calls(app, '/v1/watch')).toEqual([told]);

    app.running = false;
    expect(await send(page, 'watch:remove', { key: 'patreon:2581747' })).toEqual({
      app: 'waiting',
    });
    expect(await send(page, 'watch:remove', { key: 'patreon:2581747' })).toEqual({});
    expect(await send(page, 'watch:add', creator)).toMatchObject({ app: 'waiting' });
    expect(await send(page, 'app:watches')).toEqual({
      waiting: 1,
      blocked: [],
      offer: 0,
      later: 0,
    });
    // Sent by the minute's alarm, once: the newest change of the creator.
    app.running = true;
    await alarm(worker);
    await expect.poll(() => local(worker, 'appPending')).toEqual([]);
    expect(calls(app, '/v1/watch')).toHaveLength(2);
    expect(calls(app, '/v1/unwatch')).toEqual([]);

    expect(await send(page, 'watch:remove', { key: 'patreon:2581747' })).toEqual({ app: 'sent' });
    expect(calls(app, '/v1/unwatch')).toEqual([
      { service: 'patreon', creatorId: '2581747', at: expect.any(Number) },
    ]);

    // The right-click menu, an import and a restored backup.
    await worker.evaluate(
      (linkUrl) =>
        chrome.contextMenus.onClicked.dispatch({ menuItemId: 'watch-creator-link', linkUrl }),
      `${SITE}/patreon/user/2581747`,
    );
    await expect.poll(() => calls(app, '/v1/watch').length).toBe(3);
    // Watched already, the menu tells nothing twice.
    await worker.evaluate(
      (linkUrl) =>
        chrome.contextMenus.onClicked.dispatch({ menuItemId: 'watch-creator-link', linkUrl }),
      `${SITE}/patreon/user/2581747`,
    );
    expect(await send(page, 'watch:import', { lines: [`${SITE}/patreon/user/11`] })).toMatchObject({
      added: 1,
      app: 'sent',
    });
    // One taken off again while the import still looks up others is not told.
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    await context.route(/\/api\/v1\/patreon\/user\/16\/profile$/, async (route) => {
      await held;
      await route.fallback();
    });
    const lines = ['15', '16'].map((id) => `${SITE}/patreon/user/${id}`);
    const importing = send(page, 'watch:import', { lines });
    await expect
      .poll(async () => JSON.stringify(await local(worker, 'watchlist')))
      .toContain('"15"');
    await send(page, 'watch:remove', { key: 'patreon:15' });
    release();
    expect(await importing).toMatchObject({ added: 2, app: 'sent' });
    const heard = calls(app, '/v1/watch').splice(4) as Array<{ creatorId: string }>;
    expect(heard.map((c) => c.creatorId)).toEqual(['16']);
    const backup = await send<{ watchlist: unknown[] }>(page, 'backup:create');
    backup.watchlist.push(watched('12', 'Restored'));
    await send(page, 'backup:restore', { text: JSON.stringify(backup) });
    await expect.poll(() => calls(app, '/v1/watch').length).toBe(6);

    // Switched off, nothing more is told.
    await setSettings(worker, { watchInApp: false });
    await expect
      .poll(async () => (await local(worker, 'appOffer')) as object)
      .toMatchObject({
        since: null,
      });
    expect(await send(page, 'watch:remove', { key: 'patreon:12' })).toEqual({});
    expect(await send(page, 'app:watches')).toMatchObject({ offer: 0 });
  });

  test('what an older app cannot do waits for a newer one', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await oldApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    const page = await openDashboard(context, extensionId, 'downloads');
    const creator = { service: 'patreon', creatorId: '2581747', name: 'Histy' };

    expect(await send(page, 'watch:add', { ...creator, tag: 'mod' })).toMatchObject({
      app: 'old-app',
    });
    await send(page, 'watch:add', creator);
    expect(await send(page, 'watch:remove', { key: 'patreon:2581747' })).toEqual({
      app: 'old-app',
    });
    expect(await send(page, 'app:watches')).toEqual({
      waiting: 2,
      blocked: ['Histy #mod', 'Histy'],
      offer: 0,
      later: 0,
    });
    await page.goto(dashboard(extensionId, 'watchlist'));
    await expect(page.getByText('2 watch changes are waiting')).toBeVisible();
    await expect(page.getByText('take the changes for: Histy #mod, Histy')).toBeVisible();

    // An app that answers with errors is tried again, then given up.
    app.failWith['/v1/watch'] = 500;
    expect(await send(page, 'watch:add', { ...creator, creatorId: '13' })).toMatchObject({
      app: 'waiting',
    });
    app.failWith['/v1/watch'] = 400;
    await alarm(worker);
    await expect.poll(() => logs(page)).toContain('Not told Pawchive Downloader: watch Histy');
    // One that forgot this browser: nothing is promised.
    app.failWith['/v1/watch'] = 401;
    expect(await send(page, 'watch:add', { ...creator, creatorId: '14' })).not.toHaveProperty(
      'app',
    );
  });

  test('the dashboard, popup and panel say what reached it', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await newApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    const also = 'Also watching in Pawchive Downloader';
    const stopped = 'Also stopped in Pawchive Downloader';
    const later = 'gets this change when it runs';

    const page = await openDashboard(context, extensionId, 'watchlist');
    await page.getByRole('textbox', { name: 'Creator link' }).fill(`${SITE}/patreon/user/2581747`);
    await page.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(page.getByText(also)).toBeVisible();
    await page.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByText(stopped)).toBeVisible();

    const popup = await popupOver(context, extensionId, CREATOR_URL);
    await popup.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(popup.getByText(also)).toBeVisible();
    app.running = false;
    await popup.getByRole('button', { name: 'Watching' }).click();
    await expect(popup.getByText(later)).toBeVisible();

    app.running = true;
    const { ui, panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText(also)).toBeVisible();
    await panel.getByRole('button', { name: 'Watching' }).click();
    await expect(ui.getByText(stopped)).toBeVisible();

    // One that proves itself, but cannot stop watching yet.
    app.version = '2.6.0';
    app.features = [];
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await panel.getByRole('button', { name: 'Watching' }).click();
    await expect(ui.getByText('cannot stop watching from here')).toBeVisible();
  });

  test('one that no longer knows this browser is not said to be closed, and a stop is kept', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await newApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    const page = await openDashboard(context, extensionId, 'watchlist');
    const link = page.getByRole('textbox', { name: 'Creator link' });
    const watch = page.getByRole('button', { name: 'Watch', exact: true });
    await link.fill(`${SITE}/patreon/user/2581747`);
    await watch.click();
    await expect(page.getByText('Also watching in Pawchive Downloader')).toBeVisible();

    // Removed in the app's settings, while the app runs.
    app.forgot = true;
    const before = Date.now();
    await page.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    const gone = 'Pawchive Downloader no longer knows this browser. Pair again in Settings';
    await expect(page.getByText(`${gone}, and it stops watching too.`)).toBeVisible();
    await expect(page.getByText('gets this change when it runs')).toHaveCount(0);
    const after = Date.now();
    await link.fill(`${SITE}/patreon/user/11`);
    await watch.click();
    await expect(page.getByText(`${gone}.`, { exact: true })).toBeVisible();
    await send(page, 'sitefav:add', {
      items: [
        { kind: 'creator', service: 'patreon', creatorId: '12', postId: null, name: 'Picked' },
      ],
      list: 'watch',
      where: 'app',
    });
    expect(calls(app, '/v1/unwatch')).toEqual([]);

    // Paired again: the stop and the one picked by hand are still to be told;
    // the other watch is offered with the rest.
    await send(page, 'bridge:pair', { code: app.code });
    expect(await local(worker, 'appPending')).toMatchObject([
      { op: 'unwatch', creatorId: '2581747' },
      { op: 'watch', creatorId: '12', byHand: true },
    ]);
    await alarm(worker);
    await expect.poll(() => local(worker, 'appPending')).toEqual([]);
    // With the time it was stopped, not the time it got through.
    const [stop] = calls(app, '/v1/unwatch') as Array<{ creatorId: string; at: number }>;
    expect(stop!.creatorId).toBe('2581747');
    expect(stop!.at).toBeGreaterThanOrEqual(before);
    expect(stop!.at).toBeLessThanOrEqual(after);
    expect(await send(page, 'app:watches')).toMatchObject({ waiting: 0, offer: 1 });

    // The pairing ends with a 401 to a stop, and the creator is watched again
    // while there is none: that stop is no longer meant.
    const back = { service: 'patreon', creatorId: '13', name: 'Back' };
    await send(page, 'watch:add', back);
    app.failWith['/v1/unwatch'] = 401;
    await send(page, 'watch:remove', { key: 'patreon:13' });
    delete app.failWith['/v1/unwatch'];
    await send(page, 'watch:add', back);
    expect(await local(worker, 'appPending')).toMatchObject([{ op: 'unwatch', creatorId: '13' }]);
    await send(page, 'bridge:pair', { code: app.code });
    expect(await local(worker, 'appPending')).toEqual([]);

    // Ended here, nothing is kept for another pairing.
    app.running = false;
    await send(page, 'watch:remove', { key: 'patreon:11' });
    expect(await local(worker, 'appPending')).toHaveLength(1);
    await send(page, 'bridge:unpair');
    expect(await local(worker, 'appPending')).toEqual([]);
  });

  test('an app too old to follow a tag is said to be so', async ({ context, worker }) => {
    const app = await oldApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    const { ui, panel } = await openPanel(context, `${CREATOR_URL}?tag=mod`);
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText('needs an update to follow a tag')).toBeVisible();
  });

  test('creators watched before are offered once', async ({ context, worker, extensionId }) => {
    const app = await newApp(context);
    await backgroundReady(worker);
    await setLocal(worker, { watchlist: [watched('1', 'Ann'), watched('2', 'Ben')] });
    await paired(worker, app);
    const page = await openDashboard(context, extensionId, 'watchlist');
    const offer = page.getByText('You watch 2 creators here.');
    await expect(offer).toBeVisible();
    await page.getByRole('button', { name: 'Add to the app' }).click();
    await expect(page.getByText('Also watching in Pawchive Downloader')).toBeVisible();
    await expect(offer).toHaveCount(0);
    expect(calls(app, '/v1/watch')).toHaveLength(2);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(offer).toHaveCount(0);

    // Pairing anew offers again. No means no, and says where to do it later.
    await send(page, 'bridge:unpair');
    expect(await send(page, 'app:watches')).toEqual({
      waiting: 0,
      blocked: [],
      offer: 0,
      later: 0,
    });
    expect(await send(page, 'bridge:pair', { code: app.code })).toMatchObject({ ok: true });
    await page.goto(dashboard(extensionId, 'watchlist'));
    await expect(page.getByText('do this later under Settings > Desktop app')).toBeVisible();
    await page.getByRole('button', { name: 'No, do not add' }).click();
    await expect(offer).toHaveCount(0);
    expect(calls(app, '/v1/watch')).toHaveLength(2);
    // It is not asked again, here or there, but can be done in the settings.
    const left = page.getByText('2 creators you watched before are not added');
    await expect(left).toHaveCount(0);
    await page.goto(dashboard(extensionId, 'settings'));
    await expect(left).toBeVisible();
    await expect(offer).toHaveCount(0);
    await page.getByRole('button', { name: 'Add to the app' }).click();
    await expect(left).toHaveCount(0);
    await expect.poll(() => calls(app, '/v1/watch').length).toBe(4);

    const toggle = page.getByRole('switch', { name: 'Watch in the app too' });
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    // On again: what was watched meanwhile can be added.
    await toggle.click();
    await expect(offer).toBeVisible();

    const failing = await openDashboard(context, extensionId, 'settings', (p) =>
      intercept(p, { 'app:offer': { fail: 'Storage is full' } }),
    );
    await failing.getByRole('button', { name: 'Add to the app' }).click();
    await expect(failing.getByText('Storage is full')).toBeVisible();
    const broken = await openDashboard(context, extensionId, 'watchlist', (p) =>
      intercept(p, { 'app:watches': { fail: 'No' } }),
    );
    await expect(broken.getByRole('button', { name: 'Add to the app' })).toHaveCount(0);
  });

  test('the switch flipped while the worker sleeps is not missed', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await newApp(context);
    await backgroundReady(worker);
    await setLocal(worker, { watchlist: [watched('1', 'Ann')] });
    await paired(worker, app);
    const page = await openDashboard(context, extensionId, 'downloads');
    const flip = (watchInApp: boolean) =>
      page.evaluate((on) => chrome.storage.sync.set({ settings: { watchInApp: on } }), watchInApp);

    // Waiting for the app: a creator watched here, and one picked for the app
    // from a site's favorites.
    app.running = false;
    await send(page, 'watch:add', { service: 'patreon', creatorId: '2', name: 'Ben' });
    const picked = { kind: 'creator', service: 'patreon', creatorId: '3', postId: null };
    const items = [{ ...picked, name: 'Cay' }];
    await send(page, 'sitefav:add', { items, list: 'watch', where: 'app' });
    await send(page, 'app:offer', { add: false });
    expect(await send(page, 'app:watches')).toMatchObject({ waiting: 2 });

    // Off while the worker sleeps: only what was picked for the app is sent.
    await stopWorker(context, worker, page);
    await flip(false);
    await expect.poll(() => local(worker, 'appOffer')).toEqual({ since: null, done: false });
    app.running = true;
    await alarm(worker);
    await expect.poll(() => local(worker, 'appPending')).toEqual([]);
    expect(calls(app, '/v1/watch')).toEqual([
      { service: 'patreon', creatorId: '3', name: 'Cay', at: expect.any(Number) },
    ]);

    // On again while it sleeps: what was watched before is offered anew.
    await stopWorker(context, worker, page);
    await flip(true);
    await expect.poll(() => send(page, 'app:watches')).toMatchObject({ offer: 2 });
  });

  test('a switch that changed with nothing listening is acted on at the start', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await newApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    const page = await openDashboard(context, extensionId, 'downloads');
    app.running = false;
    await send(page, 'watch:add', { service: 'patreon', creatorId: '2', name: 'Ben' });
    await setSettings(worker, { watchInApp: false });
    await expect.poll(() => local(worker, 'appPending')).toEqual([]);
    // As if the change had passed unseen: off, but last acted on as on.
    const stale = { op: 'watch', service: 'patreon', creatorId: '2', name: 'Ben', at: Date.now() };
    await setLocal(worker, { appSwitch: true, appPending: [stale] });
    app.running = true;
    await stopWorker(context, worker, page);
    await alarm(worker);
    await send(page, 'bridge:status');
    await expect.poll(() => local(worker, 'appPending')).toEqual([]);
    expect(await local(worker, 'appSwitch')).toBe(false);
    expect(calls(app, '/v1/watch')).toEqual([]);
  });
});
