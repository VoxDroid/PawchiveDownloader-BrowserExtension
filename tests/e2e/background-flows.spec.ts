/**
 * End-to-end flows of the background service worker and of Chrome's offscreen
 * ZIP helper: the desktop app, the browser's own events (menus, shortcuts,
 * alarms, notifications), the requests the pages send, and what happens when
 * the worker is stopped and started again.
 */
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fakeApp, paired, type FakeApp } from './fake-app';
import { CREATOR_URL, expect, POST_URL, recordedDownloads, test as base } from './fixtures';

interface Port {
  postMessage(message: unknown): void;
  onMessage: { addListener(listener: (message: { type: string }) => void): void };
}

interface Dispatch<A extends unknown[]> {
  dispatch(...args: A): void;
}

// The `chrome` global of extension pages and the service worker, as far as
// these tests use it.
declare const chrome: {
  action: { getBadgeText(details: object): Promise<string> };
  alarms: {
    get(name: string): Promise<{ periodInMinutes?: number; scheduledTime: number } | undefined>;
    onAlarm: Dispatch<[{ name: string }]>;
  };
  commands: { onCommand: Dispatch<[string]> };
  contextMenus: { onClicked: Dispatch<[object, { id?: number }?]> };
  downloads: {
    download: (options: unknown) => Promise<number>;
    search: (query: { id?: number }) => Promise<unknown[]>;
    erase: () => Promise<unknown[]>;
    removeFile: (id: number) => Promise<void>;
    cancel: (id: number) => Promise<void>;
    onErased: Dispatch<[number]>;
    onChanged: Dispatch<[object]>;
  };
  extension: { getViews(): Array<Window & typeof globalThis> };
  notifications: {
    create: (id: string, options: { title: string; message: string }) => Promise<string>;
    clear: (id: string) => Promise<boolean>;
    onClicked: Dispatch<[string]>;
  };
  offscreen: { createDocument(options: object): Promise<void> };
  runtime: {
    id: string;
    sendMessage: (message: unknown) => Promise<unknown>;
    getPlatformInfo: () => Promise<unknown>;
    connect(info: { name: string }): Port;
    onConnect: { addListener(listener: (port: Port) => void): void };
    onInstalled: Dispatch<[{ reason: string }]>;
  };
  storage: {
    local: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: object) => Promise<void>;
    };
    sync: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: object) => Promise<void>;
      onChanged: { hasListeners(): boolean };
    };
  };
  tabs: { query: (info: object) => Promise<Array<{ id?: number; url?: string }>> };
  windows: { update: (id: number, info?: object) => Promise<unknown> };
};

/** What these tests keep on the service worker's global object. */
interface Kept {
  __downloads: Array<{
    url: string;
    filename: string;
    saveAs?: boolean;
    conflictAction?: string;
  }>;
  __dl: {
    state: 'complete' | 'in_progress';
    fail: string | null;
    sizes: boolean;
    mime?: string;
  };
  __deleted: number[];
  __notes: Array<{ id: string; title: string; message: string }>;
  __cleared: string[];
  __focused: number[];
  __later: Array<() => void>;
  __old?: boolean;
  __refused: string[];
}

const BASE_POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as {
  id: string;
  user: string;
  title: string;
};
const CREATOR_ID = BASE_POST.user;
const JSON_TYPE = 'application/json';

const test = base.extend({
  // No test may reach a real desktop app; the ones that need one fake it.
  context: async ({ context }, use) => {
    await context.route(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//, (route) =>
      route.abort('connectionrefused'),
    );
    await use(context);
  },
});

// ------------------------------------------------------------------ helpers

async function openDashboard(
  context: BrowserContext,
  extensionId: string,
  route = 'downloads',
): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html#${route}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  return page;
}

/** Sends any message as an extension page would, and returns the raw answer. */
const post = (page: Page, message: unknown): Promise<unknown> =>
  page.evaluate((message) => chrome.runtime.sendMessage(message), message);

/** Sends a request to the background and unwraps its reply. */
async function send<T = unknown>(page: Page, type: string, body: object = {}): Promise<T> {
  const reply = (await post(page, JSON.parse(JSON.stringify({ type, ...body })))) as
    { ok: true; data: T } | { ok: false; error: string } | undefined;
  if (!reply?.ok) throw new Error(`${type} failed: ${reply ? reply.error : 'no answer'}`);
  return reply.data;
}

interface JobDetail {
  title: string;
  status: string;
  items: Array<{ status: string; error?: string }>;
}

const jobList = (page: Page) =>
  send<Array<{ id: string; title: string; status: string }>>(page, 'jobs:list');

const detail = (page: Page, jobId: string) => send<JobDetail>(page, 'jobs:detail', { jobId });

const logs = async (page: Page) =>
  (await send<Array<{ message: string }>>(page, 'logs:list')).map((e) => e.message);

async function waitForJob(page: Page, jobId: string, status: string): Promise<void> {
  await expect
    .poll(async () => (await jobList(page)).find((j) => j.id === jobId)?.status, {
      timeout: 30_000,
    })
    .toBe(status);
}

/** Queues one post: its files only, no text or link files beside them. */
async function queue(page: Page, postId: string, options: object = {}): Promise<string> {
  const { jobId } = await send<{ jobId: string }>(page, 'jobs:create', {
    request: {
      kind: 'refs',
      refs: [{ service: 'patreon', creatorId: CREATOR_ID, postId }],
      options: { skipDownloaded: false, saveContent: 'none', saveLinks: false, ...options },
    },
  });
  return jobId;
}

/** Serves a post of Histy made of the named files. */
async function servePost(
  context: BrowserContext,
  postId: string,
  title: string,
  names: string[],
): Promise<void> {
  const attachments = names.map((name, i) => ({
    name,
    path: `/aa/bb/${postId}${String(i).padStart(64 - postId.length, '0')}.${name.split('.').pop()}`,
    server: 'https://n1.pawchive.pw',
  }));
  await context.route(
    new RegExp(`^https://pawchive\\.pw/api/v1/patreon/user/${CREATOR_ID}/post/${postId}$`),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: JSON_TYPE,
        body: JSON.stringify({ ...BASE_POST, id: postId, title, file: {}, attachments }),
      }),
  );
}

interface Creator {
  /** How often the post list was asked for. */
  asked: number;
  /** Answers to the post list wait for this. */
  hold: Promise<void>;
}

/** A creator of the fake site with one post, `500`. */
async function serveCreator(
  context: BrowserContext,
  creatorId: string,
  name: string,
  profileStatus = 200,
): Promise<Creator> {
  const creator: Creator = { asked: 0, hold: Promise.resolve() };
  await context.route(
    new RegExp(`^https://pawchive\\.pw/api/v1/patreon/user/${creatorId}/(profile|posts)`),
    async (route) => {
      const url = new URL(route.request().url());
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: JSON_TYPE, body: JSON.stringify(body) });
      if (url.pathname.endsWith('/profile'))
        return json({ id: creatorId, name, service: 'patreon' }, profileStatus);
      creator.asked += 1;
      await creator.hold;
      return json([{ ...BASE_POST, id: '500', title: 'New sketch', user: creatorId }]);
    },
  );
  return creator;
}

/** A watched creator as the extension stores one. */
const watched = (creatorId: string, name: string, newPosts: string[] = []) => ({
  key: `patreon:${creatorId}`,
  service: 'patreon',
  creatorId,
  name,
  addedAt: 1,
  lastCheckedAt: 1,
  seenIds: ['1'],
  newPosts: newPosts.map((id) => ({ id, title: `Post ${id}`, published: null, files: 1 })),
  error: null,
  autoDownload: false,
});

interface Watched {
  name: string;
  error: string | null;
  newPosts: Array<{ id: string }>;
}

const watchlist = (page: Page) => send<Watched[]>(page, 'watch:list');

const store = (worker: Worker, items: object) =>
  worker.evaluate((items) => chrome.storage.local.set(items), items);

const kept = <K extends keyof Kept>(worker: Worker, key: K) =>
  worker.evaluate((key) => (globalThis as unknown as Kept)[key], key);

/** Once the background has started, it has set its alarms. */
async function backgroundReady(worker: Worker): Promise<void> {
  await expect
    .poll(() => worker.evaluate(async () => Boolean(await chrome.alarms.get('watch-check'))))
    .toBe(true);
}

/** Changes settings the way the dashboard does, once the background has started. */
async function setSettings(worker: Worker, patch: object): Promise<void> {
  await backgroundReady(worker);
  await worker.evaluate(async (patch) => {
    const { settings = {} } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...(settings as object), ...patch } });
  }, patch);
}

/**
 * Answers the engine's questions about the recorded downloads (the fixture
 * hands out ids from 1001), so that they finish, run or fail like real ones.
 */
async function fakeDownloads(worker: Worker, options: Partial<Kept['__dl']> = {}): Promise<void> {
  await worker.evaluate((options) => {
    const g = globalThis as unknown as Kept;
    g.__dl = { state: 'complete', fail: null, sizes: true, ...options };
    chrome.downloads.search = async (query) =>
      g.__downloads
        .map((d, i) => {
          const failed = g.__dl.fail !== null && new RegExp(g.__dl.fail).test(d.filename);
          return {
            id: i + 1001,
            state: failed ? 'interrupted' : g.__dl.state,
            error: failed ? 'FILE_ACCESS_DENIED' : undefined,
            exists: true,
            mime: g.__dl.mime,
            ...(g.__dl.sizes ? { bytesReceived: 100, totalBytes: 100 } : {}),
          };
        })
        .filter((d) => query.id === undefined || d.id === query.id);
    chrome.downloads.erase = async () => [];
    chrome.downloads.cancel = async () => undefined;
  }, options);
}

/** Records notifications instead of showing them. */
async function fakeNotifications(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const g = globalThis as unknown as Kept;
    g.__notes = [];
    g.__cleared = [];
    chrome.notifications.create = async (id, options) => {
      g.__notes.push({ id, title: options.title, message: options.message });
      return id;
    };
    chrome.notifications.clear = async (id) => {
      g.__cleared.push(id);
      return true;
    };
  });
}

/** From now on this list cannot be written, as on a full disk. */
const refuse = (worker: Worker, list: string) =>
  worker.evaluate((list) => {
    const set = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = (items) =>
      list in items ? Promise.reject(new Error('Disk full')) : set(items);
  }, list);

const fire = (worker: Worker, alarm: string) =>
  worker.evaluate((name) => chrome.alarms.onAlarm.dispatch({ name }), alarm);

const badge = (worker: Worker) => worker.evaluate(() => chrome.action.getBadgeText({}));

const calls = (app: FakeApp, path: string) => app.calls.filter((c) => c.path === path);

// -------------------------------------------------------------- desktop app

test.describe('the desktop app', () => {
  test('pairing turns a wrong code down and tells a garbled answer apart from it', async ({
    context,
    extensionId,
  }) => {
    const app = await fakeApp(context);
    const page = await openDashboard(context, extensionId);

    expect(await send(page, 'bridge:pair', { code: '000000' })).toEqual({
      ok: false,
      code: 'bad-code',
    });

    // Something answers the pairing with what is not JSON.
    const garbled = 'http://127.0.0.1:49517/v1/pair';
    await context.route(garbled, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' },
        body: 'hello',
      }),
    );
    expect(await send(page, 'bridge:pair', { code: app.code })).toEqual({
      ok: false,
      code: 'http',
    });
    await context.unroute(garbled);

    // Or it breaks off.
    await context.route(garbled, (route) => route.abort('connectionreset'));
    expect(await send(page, 'bridge:pair', { code: app.code })).toEqual({
      ok: false,
      code: 'network',
    });
    await context.unroute(garbled);

    expect(await send(page, 'bridge:pair', { code: app.code })).toMatchObject({
      ok: true,
      paired: true,
      version: '2.0.0',
    });
    expect(await send(page, 'bridge:status')).toMatchObject({ paired: true, port: 49517 });
    expect(await logs(page)).toContain('Paired with Pawchive Downloader 2.0.0');
  });

  test('the app is told which browser it was paired from', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await fakeApp(context);
    const page = await openDashboard(context, extensionId);
    const browsers = [
      { agent: 'Mozilla/5.0 Chrome/130 Edg/130', brave: false, name: 'Edge' },
      { agent: 'Mozilla/5.0 Chrome/130 OPR/115', brave: false, name: 'Opera' },
      { agent: 'Mozilla/5.0 Chrome/130 Vivaldi/7.0', brave: false, name: 'Vivaldi' },
      // Brave calls itself Chrome, and is told apart by `navigator.brave`.
      { agent: 'Mozilla/5.0 Chrome/130', brave: false, name: 'Chrome' },
      { agent: 'Mozilla/5.0 Chrome/130', brave: true, name: 'Brave' },
    ];
    for (const browser of browsers) {
      await worker.evaluate(({ agent, brave }) => {
        Object.defineProperty(navigator, 'userAgent', { get: () => agent, configurable: true });
        if (brave) Object.defineProperty(navigator, 'brave', { value: {}, configurable: true });
      }, browser);
      await send(page, 'bridge:pair', { code: app.code });
      expect(calls(app, '/v1/pair').at(-1)?.body).toEqual({
        code: app.code,
        name: `${browser.name}: Pawchive Downloader`,
      });
    }
  });

  test('downloads and creators are handed to the app, and its queue is controlled', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await fakeApp(context, {
      jobs: [{ id: 'app-1', title: 'In the app', status: 'running' }],
    });
    const page = await openDashboard(context, extensionId);
    await backgroundReady(worker);

    // Unpaired: nothing to list.
    expect(await send(page, 'bridge:jobs')).toEqual([]);

    await paired(worker, app);
    const refs = [{ service: 'patreon', creatorId: CREATOR_ID, postId: BASE_POST.id }];
    const requests = [
      { request: { kind: 'refs', refs }, label: 'refs' },
      { request: { kind: 'refs', refs, title: 'Two sketches' }, label: 'Two sketches' },
      {
        request: { kind: 'creator', service: 'patreon', creatorId: CREATOR_ID },
        label: CREATOR_ID,
      },
    ];
    for (const { request, label } of requests) {
      // (This app is too old for the large temporary files, and says so where
      // it reads the posts itself.)
      expect(await send(page, 'bridge:send', { request })).toEqual({
        ok: true,
        jobId: 'app-1',
        duplicate: false,
        large: true,
      });
      expect(await logs(page)).toContain(`Sent "${label}" to the desktop app`);
    }
    expect(calls(app, '/v1/jobs').map((c) => (c.body as { kind: string }).kind)).toEqual([
      'refs',
      'refs',
      'creator',
    ]);

    expect(await send(page, 'bridge:jobs')).toMatchObject([{ id: 'app-1', title: 'In the app' }]);
    await send(page, 'bridge:action', { jobId: 'app-1', action: 'pause' });
    expect(calls(app, '/v1/jobs/app-1/pause')).toHaveLength(1);
    expect(
      await send(page, 'bridge:watch', {
        service: 'patreon',
        creatorId: CREATOR_ID,
        name: 'Histy',
      }),
    ).toEqual({ ok: true, added: true });

    // The app is closed: said so, without an error.
    app.running = false;
    expect(await send(page, 'bridge:send', { request: requests[0]!.request })).toEqual({
      ok: false,
      code: 'not-running',
    });

    app.running = true;
    await send(page, 'bridge:unpair');
    expect(calls(app, '/v1/unpair')).toHaveLength(1);
    expect(await send(page, 'bridge:status')).toMatchObject({ paired: false, pairedAt: null });
    expect(await logs(page)).toContain('Unpaired from the desktop app');
  });

  test('once a minute a paired browser says hello, so the app shows it as connected', async ({
    context,
    worker,
  }) => {
    const app = await fakeApp(context);
    await backgroundReady(worker);
    await paired(worker, app);
    await fire(worker, 'auto-retry');
    // Once to ask who is there, then with the token, which names this browser.
    await expect.poll(() => calls(app, '/v1/hello').length).toBe(2);
  });
});

// ------------------------------------------------------------ notifications

test.describe('notifications', () => {
  test('follow the chosen level, and private ones name no post', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await servePost(context, '602', 'Broken sketches', ['b.png']);
    await fakeDownloads(worker, { fail: 'b\\.png$' });
    await fakeNotifications(worker);
    const page = await openDashboard(context, extensionId);
    const finish = async (postId: string, status: string) =>
      waitForJob(page, await queue(page, postId), status);

    await setSettings(worker, { notifications: 'none', maxRetries: 0 });
    await finish('601', 'done');
    await finish('602', 'failed');
    expect(await kept(worker, '__notes')).toEqual([]);

    await setSettings(worker, { notifications: 'errors' });
    await finish('601', 'done');
    expect(await kept(worker, '__notes')).toEqual([]);
    await finish('602', 'failed');
    expect(await kept(worker, '__notes')).toMatchObject([{ title: 'Failed: Broken sketches' }]);

    await setSettings(worker, { notifications: 'all', privateNotifications: true });
    await finish('601', 'done');
    expect((await kept(worker, '__notes'))[1]).toMatchObject({
      title: 'Finished: A download',
      message: '1 file saved.',
    });
  });

  test('a notification the system refuses is only noted in the log', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker);
    await setSettings(worker, { logLevel: 'debug' });
    await worker.evaluate(() => {
      chrome.notifications.create = () => Promise.reject(new Error('Not allowed'));
    });
    const page = await openDashboard(context, extensionId);
    await waitForJob(page, await queue(page, '601'), 'done');
    await expect.poll(() => logs(page)).toContain('Notification failed');
  });

  test('clicking one opens the page it is about, in the dashboard already open', async ({
    context,
    worker,
  }) => {
    await backgroundReady(worker);
    await fakeNotifications(worker);
    const dashboards = () =>
      context
        .pages()
        .map((p) => p.url())
        .filter((url) => url.includes('/options.html'));
    const click = (id: string) =>
      worker.evaluate((id) => chrome.notifications.onClicked.dispatch(id), id);

    await click('watch:1');
    await expect.poll(dashboards).toEqual([expect.stringContaining('#watchlist')]);
    await click('job:abc');
    await expect.poll(dashboards).toEqual([expect.stringContaining('#downloads')]);
    expect(await kept(worker, '__cleared')).toEqual(['watch:1', 'job:abc']);

    // A browser that gives a tab without a window: the tab is still switched.
    await worker.evaluate(() => {
      const g = globalThis as unknown as Kept;
      g.__focused = [];
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (await query(info)).map(({ id, url }) => ({ id, url }));
      chrome.windows.update = async (id) => void g.__focused.push(id);
    });
    await click('watch:2');
    await expect.poll(dashboards).toEqual([expect.stringContaining('#watchlist')]);
    expect(await kept(worker, '__focused')).toEqual([]);
  });

  test('only a first install opens the welcome page, not an update', async ({
    context,
    worker,
  }) => {
    await backgroundReady(worker);
    const before = context.pages().length;
    await worker.evaluate(() => chrome.runtime.onInstalled.dispatch({ reason: 'update' }));
    // Anything opened by the event would be there once the browser answers again.
    await worker.evaluate(() => chrome.tabs.query({}));
    expect(context.pages()).toHaveLength(before);
  });
});

// ---------------------------------------------------------------- downloads

test.describe('downloads', () => {
  test('with "ask every time" the browser shows its Save as dialog', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    await waitForJob(page, await queue(page, '601', { conflictAction: 'prompt' }), 'done');
    expect(await kept(worker, '__downloads')).toMatchObject([
      { saveAs: true, conflictAction: 'uniquify' },
    ]);
  });

  test('a web page sent in place of a file is deleted, and the file counts as failed', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker, { mime: 'text/html' });
    await setSettings(worker, { maxRetries: 0, thumbnailFallback: false });
    await worker.evaluate(() => {
      const g = globalThis as unknown as Kept;
      g.__deleted = [];
      chrome.downloads.removeFile = async (id) => void g.__deleted.push(id);
    });
    const page = await openDashboard(context, extensionId);
    const id = await queue(page, '601');
    await waitForJob(page, id, 'failed');
    expect((await detail(page, id)).items).toMatchObject([
      { status: 'failed', error: 'The server sent a web page instead of the file' },
    ]);
    expect(await kept(worker, '__deleted')).toEqual([1001]);
  });

  test('a download the browser reports without sizes still finishes', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker, { sizes: false });
    const page = await openDashboard(context, extensionId);
    await waitForJob(page, await queue(page, '601'), 'done');
  });

  test("a download removed from the browser's list counts as cancelled there", async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker, { state: 'in_progress' });
    const page = await openDashboard(context, extensionId);
    const jobId = await queue(page, '601');
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(1);
    // Fired again until the engine waits on the download it has just started.
    await expect
      .poll(async () => {
        await worker.evaluate(() => chrome.downloads.onErased.dispatch(1001));
        return (await detail(page, jobId)).items;
      })
      .toMatchObject([{ status: 'cancelled', error: 'Cancelled in the browser' }]);
  });

  test('a download the browser gives up on says why', async ({ context, worker, extensionId }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker, { state: 'in_progress' });
    const page = await openDashboard(context, extensionId);
    const jobId = await queue(page, '601');
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(1);
    // The disk refuses the file; told until the engine waits on the download.
    await worker.evaluate(() => ((globalThis as unknown as Kept).__dl.fail = '.'));
    await expect
      .poll(async () => {
        await worker.evaluate(() =>
          chrome.downloads.onChanged.dispatch({
            id: 1001,
            state: { current: 'interrupted' },
            error: { current: 'FILE_ACCESS_DENIED' },
          }),
        );
        return (await detail(page, jobId)).items;
      })
      .toMatchObject([{ status: 'failed', error: 'FILE_ACCESS_DENIED' }]);
  });

  test('a queue that cannot be saved is said on the page and by the browser', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeNotifications(worker);
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    await refuse(worker, 'jobs');
    await send(page, 'jobs:clear-finished');
    const said = 'The queue could not be saved. Is the disk full?';
    await expect(page.getByText(said)).toBeVisible();
    await expect.poll(() => kept(worker, '__notes')).toHaveLength(1);
    expect((await kept(worker, '__notes'))[0]!.message).toContain(said);
  });

  test('a download that belongs to nothing in the queue is ended', async ({ worker }) => {
    await backgroundReady(worker);
    // What a server answered only after the worker that had asked for it was stopped.
    await worker.evaluate(() => {
      const g = globalThis as unknown as { __ended: number[] };
      g.__ended = [];
      const { id } = chrome.runtime;
      const items = [
        { id: 7, byExtensionId: id, url: 'https://n1.pawchive.pw/data/a.png' },
        { id: 8, byExtensionId: 'another', url: 'https://n1.pawchive.pw/data/b.png' },
        { id: 9, byExtensionId: id, url: 'data:text/plain,links' },
      ];
      chrome.downloads.search = async (query) => ('state' in query ? items : []);
      chrome.downloads.cancel = async (id) => void g.__ended.push(id);
      chrome.downloads.erase = async () => [];
    });
    await fire(worker, 'auto-retry');
    await expect
      .poll(() => worker.evaluate(() => (globalThis as unknown as { __ended: number[] }).__ended))
      .toEqual([7]);
  });

  test('a file recorded without a browser download still counts as downloaded', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId);
    // Makes the database, then adds a record that has no download id.
    await send(page, 'history:stats');
    await page.evaluate(
      () =>
        new Promise<void>((done, fail) => {
          const open = indexedDB.open('pawchive-downloader');
          open.onsuccess = () => {
            const tx = open.result.transaction('files', 'readwrite');
            tx.objectStore('files').put({
              hash: 'old-hash',
              post: 'patreon:1:2',
              path: 'a',
              at: 1,
            });
            tx.oncomplete = () => done();
            tx.onerror = () => fail(tx.error);
          };
        }),
    );
    expect(await send(page, 'history:known-hashes', { hashes: ['old-hash', 'other'] })).toEqual([
      'old-hash',
    ]);
  });

  test('a request the site fails is retried, and the log says so', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    let failures = 1;
    await context.route(/\/api\/v1\/patreon\/user\/\d+\/post\/601$/, (route) =>
      failures-- > 0 ? route.fulfill({ status: 500, body: 'oops' }) : route.fallback(),
    );
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    await waitForJob(page, await queue(page, '601'), 'done');
    expect(await logs(page)).toContainEqual(
      expect.stringMatching(
        /^Retrying \/api\/v1\/patreon\/user\/2581747\/post\/601 \(HTTP 500, attempt 1\) in \d+ s$/,
      ),
    );
  });

  test('failed files are tried again by themselves, unless that is turned off', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '602', 'Broken sketches', ['b.png']);
    await fakeDownloads(worker, { fail: 'b\\.png$' });
    await setSettings(worker, { maxRetries: 0, autoRetryMinutes: 0 });
    const page = await openDashboard(context, extensionId);
    const jobId = await queue(page, '602');
    await waitForJob(page, jobId, 'failed');
    // The download works again, and an hour passes.
    await worker.evaluate(() => {
      (globalThis as unknown as Kept).__dl.fail = null;
      const now = Date.now.bind(Date);
      Date.now = () => now() + 3_600_000;
    });
    await fire(worker, 'auto-retry');
    expect((await detail(page, jobId)).status).toBe('failed');

    await setSettings(worker, { autoRetryMinutes: 30 });
    await fire(worker, 'auto-retry');
    await waitForJob(page, jobId, 'done');
    expect(await recordedDownloads(worker)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- watchlist

test.describe('watchlist', () => {
  test('the badge counts new posts, and stops counting at 99', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const posts = (count: number) => Array.from({ length: count }, (_, i) => String(i + 10));
    for (const [count, text] of [
      [3, '3'],
      [120, '99+'],
      [0, ''],
    ] as const) {
      await store(worker, { watchlist: [watched('111', 'Mira', posts(count))] });
      await send(page, 'watch:update', { key: 'patreon:111', patch: { name: 'Mira' } });
      await expect.poll(() => badge(worker)).toBe(text);
    }
  });

  test('checks asked for at once run once, and a creator added meanwhile is checked after', async ({
    context,
    worker,
    extensionId,
  }) => {
    const mira = await serveCreator(context, '111', 'Mira');
    const nolan = await serveCreator(context, '222', 'Nolan');
    await backgroundReady(worker);
    await store(worker, { watchlist: [watched('111', 'Mira')] });
    const page = await openDashboard(context, extensionId);
    let release = () => {};
    mira.hold = new Promise((done) => (release = done));

    const first = send<{ found: number }>(page, 'watch:check');
    await expect.poll(() => mira.asked).toBe(1);
    const second = send<{ found: number }>(page, 'watch:check');
    await send(page, 'watch:add', { service: 'patreon', creatorId: '222', name: 'Nolan' });
    expect(nolan.asked).toBe(0);
    release();

    expect(await first).toEqual({ found: 1, failed: 0 });
    expect(await second).toEqual({ found: 1, failed: 0 });
    await expect.poll(() => nolan.asked).toBe(1);
    expect(mira.asked).toBe(1);
  });

  test('a creator removed while being checked stays removed', async ({
    context,
    worker,
    extensionId,
  }) => {
    const mira = await serveCreator(context, '111', 'Mira');
    await backgroundReady(worker);
    await store(worker, { watchlist: [watched('111', 'Mira')] });
    const page = await openDashboard(context, extensionId);
    let release = () => {};
    mira.hold = new Promise((done) => (release = done));

    const check = send(page, 'watch:check');
    await expect.poll(() => mira.asked).toBe(1);
    await send(page, 'watch:remove', { key: 'patreon:111' });
    release();
    expect(await check).toEqual({ found: 0, failed: 0 });
    expect(await watchlist(page)).toEqual([]);
  });

  test('the alarm checks for new posts, and a private notification names nobody', async ({
    context,
    worker,
    extensionId,
  }) => {
    await serveCreator(context, '111', 'Mira');
    await fakeNotifications(worker);
    await setSettings(worker, { privateNotifications: true });
    await store(worker, { watchlist: [watched('111', 'Mira')] });
    const page = await openDashboard(context, extensionId, 'watchlist');
    await fire(worker, 'watch-check');
    await expect
      .poll(() => kept(worker, '__notes'))
      .toMatchObject([{ title: '1 new post', message: '' }]);
    expect(await watchlist(page)).toMatchObject([{ newPosts: [{ id: '500' }] }]);
  });

  test('whatever a check fails with is kept next to the creator', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    await store(worker, { watchlist: [watched('111', 'Mira')] });
    // An answer that breaks while it is read, with no Error object to show for it.
    await worker.evaluate(() => {
      globalThis.fetch = async () =>
        ({
          ok: false,
          status: 500,
          headers: {
            get: () => {
              throw 'the connection dropped';
            },
          },
        }) as unknown as Response;
    });
    const page = await openDashboard(context, extensionId, 'watchlist');
    await send(page, 'watch:check');
    expect(await watchlist(page)).toMatchObject([{ error: 'the connection dropped' }]);
  });

  test('a check goes on while a site takes its time, and begins with the one checked longest ago', async ({
    context,
    worker,
    extensionId,
  }) => {
    const mira = await serveCreator(context, '111', 'Mira');
    const nolan = await serveCreator(context, '222', 'Nolan');
    await backgroundReady(worker);
    await store(worker, {
      watchlist: [
        { ...watched('111', 'Mira'), lastCheckedAt: 5 },
        watched('222', 'Nolan'),
        {
          ...watched('111', 'Mira'),
          key: 'patreon:111?sketch',
          tag: 'sketch',
          lastCheckedAt: null,
        },
      ],
    });
    const page = await openDashboard(context, extensionId);
    let release = () => {};
    nolan.hold = new Promise((done) => (release = done));
    const beats = () =>
      worker.evaluate(() => {
        const g = globalThis as unknown as { __beats?: number };
        if (g.__beats === undefined) {
          g.__beats = 0;
          const info = chrome.runtime.getPlatformInfo;
          chrome.runtime.getPlatformInfo = () => {
            g.__beats! += 1;
            return info();
          };
        }
        return g.__beats;
      });
    await beats();
    const check = send(page, 'watch:check');
    await expect.poll(() => nolan.asked).toBe(1);
    expect(mira.asked, 'the tag was never checked, all of Mira last').toBe(1);
    // Each keeps the browser from stopping the worker while nothing else happens.
    await expect.poll(beats).toBeGreaterThan(1);
    release();
    expect(await check).toMatchObject({ failed: 0 });
    expect(mira.asked).toBe(2);
    const after = await beats();
    await page.waitForTimeout(1200);
    expect(await beats()).toBeLessThanOrEqual(after + 1);
  });

  test('a creator whose check cannot be written down does not end it for the others', async ({
    context,
    worker,
    extensionId,
  }) => {
    const mira = await serveCreator(context, '111', 'Mira');
    const nolan = await serveCreator(context, '222', 'Nolan');
    await backgroundReady(worker);
    await store(worker, { watchlist: [watched('111', 'Mira'), watched('222', 'Nolan')] });
    const page = await openDashboard(context, extensionId);
    await refuse(worker, 'watchlist');
    expect(await send(page, 'watch:check')).toEqual({ found: 0, failed: 2 });
    expect([mira.asked, nolan.asked]).toEqual([1, 1]);
  });

  test('adding a creator twice keeps the first entry', async ({ context, extensionId }) => {
    await serveCreator(context, '111', 'Mira');
    const page = await openDashboard(context, extensionId);
    const add = (name: string) =>
      send<{ name: string }>(page, 'watch:add', { service: 'patreon', creatorId: '111', name });
    expect((await add('Mira')).name).toBe('Mira');
    expect((await add('Mira again')).name).toBe('Mira');
    expect(await watchlist(page)).toHaveLength(1);
    expect((await logs(page)).filter((m) => m.startsWith('Watching'))).toEqual(['Watching Mira']);
  });

  test('new posts are marked seen for one creator or all, and queued only when there are any', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    await store(worker, {
      watchlist: [watched('111', 'Mira', ['10']), watched('222', 'Nolan', ['20'])],
    });
    const page = await openDashboard(context, extensionId);
    const fresh = async () => (await watchlist(page)).map((e) => e.newPosts.length);

    await send(page, 'watch:mark-seen', { key: 'patreon:222' });
    expect(await fresh()).toEqual([1, 0]);
    // Nothing new for Nolan now, and no creator by the other key.
    expect(await send(page, 'watch:download-new', { key: 'patreon:222' })).toBeNull();
    expect(await send(page, 'watch:download-new', { key: 'patreon:999' })).toBeNull();
    expect(await jobList(page)).toEqual([]);

    await send(page, 'watch:mark-seen');
    expect(await fresh()).toEqual([0, 0]);
  });

  test('imported links leave out unknown creators, and say which could not be looked up', async ({
    context,
    extensionId,
  }) => {
    await serveCreator(context, '111', 'Mira');
    await serveCreator(context, '222', 'Refused', 403);
    await serveCreator(context, '333', 'Unknown', 404);
    const page = await openDashboard(context, extensionId);
    const link = (id: string) => `https://pawchive.pw/patreon/user/${id}`;
    expect(
      await send(page, 'watch:import', {
        lines: [link('111'), link('222'), link('333'), link('111'), 'not a link'],
      }),
    ).toEqual({ added: 1, failed: 1, error: 'HTTP 403' });
    expect((await watchlist(page)).map((e) => e.name)).toEqual(['Mira']);
  });
});

// ------------------------------------------------- menus, shortcuts, tabs

/** A post page of the fake site with the extension on it. */
async function openPost(context: BrowserContext, worker: Worker) {
  await backgroundReady(worker);
  const page = await context.newPage();
  await page.goto(POST_URL);
  const ui = page.locator('pawchive-downloader');
  await expect(ui.locator('button.fab')).toBeVisible();
  const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
  const [tab] = await worker.evaluate(() => chrome.tabs.query({ url: 'https://pawchive.pw/*' }));
  return { page, panel, tabId: tab!.id! };
}

const menu = (worker: Worker, menuItemId: string, linkUrl?: string, tabId?: number) =>
  worker.evaluate(
    ({ menuItemId, linkUrl, tabId }) =>
      chrome.contextMenus.onClicked.dispatch(
        { menuItemId, ...(linkUrl ? { linkUrl } : {}) },
        tabId === undefined ? undefined : { id: tabId },
      ),
    { menuItemId, linkUrl, tabId },
  );

const press = (worker: Worker, command: string) =>
  worker.evaluate((command) => chrome.commands.onCommand.dispatch(command), command);

test.describe('context menu and shortcuts', () => {
  test('the menu opens the panel on a page of the site', async ({ context, worker }) => {
    const { panel, tabId } = await openPost(context, worker);
    // Without a tab there is nowhere to open it.
    await menu(worker, 'open-panel');
    await expect(panel).toBeHidden();
    await menu(worker, 'open-panel', undefined, tabId);
    await expect(panel).toBeVisible();
  });

  test('a link to a post or a creator can be downloaded or watched', async ({
    context,
    worker,
    extensionId,
  }) => {
    await serveCreator(context, '111', 'Mira');
    await serveCreator(context, '333', 'Unknown', 404);
    await fakeDownloads(worker);
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const titles = async () => (await jobList(page)).map((j) => j.title).sort();
    const names = async () => (await watchlist(page)).map((e) => e.name);

    // Links the menu item does not fit add nothing.
    await menu(worker, 'download-post-link', 'https://pawchive.pw/posts');
    await menu(worker, 'watch-creator-link', 'https://pawchive.pw/posts');
    await menu(worker, 'something-else', CREATOR_URL);

    await menu(worker, 'download-post-link', POST_URL);
    await expect.poll(titles).toEqual([BASE_POST.title]);
    await menu(worker, 'download-creator-link', 'https://pawchive.pw/patreon/user/111');
    await expect.poll(titles).toEqual(['Mira', BASE_POST.title].sort());

    await menu(worker, 'watch-creator-link', 'https://pawchive.pw/patreon/user/111');
    await expect.poll(names).toEqual(['Mira']);
    // A creator the site cannot describe is watched under its id.
    await menu(worker, 'watch-creator-link', 'https://pawchive.pw/patreon/user/333');
    await expect.poll(names).toEqual(['Mira', '333']);
    expect(await titles()).toHaveLength(2);
    // On the link of a post they mean its creator.
    await serveCreator(context, '444', 'Noor');
    await menu(worker, 'watch-creator-link', 'https://pawchive.pw/patreon/user/444/post/9');
    await expect.poll(names).toEqual(['Mira', '333', 'Noor']);
    await menu(worker, 'download-creator-link', 'https://pawchive.pw/patreon/user/444/post/9');
    await expect.poll(titles).toEqual(['Mira', 'Noor', BASE_POST.title].sort());
  });

  test('a menu action that fails is written to the log', async ({
    context,
    worker,
    extensionId,
  }) => {
    await serveCreator(context, '111', 'Mira');
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    await refuse(worker, 'watchlist');
    await menu(worker, 'watch-creator-link', 'https://pawchive.pw/patreon/user/111');
    await expect.poll(() => logs(page)).toContain('Context menu action failed');
  });

  test('the shortcuts open and close the panel, and download the post shown', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const { page, panel } = await openPost(context, worker);
    await page.bringToFront();

    await press(worker, 'toggle-panel');
    await expect(panel.locator('.tile')).toHaveCount(5);
    // A command the extension does not have leaves the page alone.
    await press(worker, 'unknown');
    expect(await recordedDownloads(worker)).toEqual([]);
    await press(worker, 'download-page');
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBeGreaterThan(0);
    await press(worker, 'toggle-panel');
    await expect(panel).toBeHidden();
  });

  test('the download shortcut works while the panel is closed', async ({ context, worker }) => {
    await fakeDownloads(worker);
    const { page, panel } = await openPost(context, worker);
    await page.bringToFront();
    await press(worker, 'download-page');
    await expect(panel.locator('.tile')).toHaveCount(5);
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBeGreaterThan(0);
  });

  test('a shortcut on a tab without the extension does nothing but a note in the log', async ({
    context,
    worker,
    extensionId,
  }) => {
    await setSettings(worker, { logLevel: 'debug' });
    const page = await openDashboard(context, extensionId);
    await page.bringToFront();
    const unanswered = async () =>
      (await logs(page)).filter((m) => m === 'Tab did not answer').length;

    await press(worker, 'toggle-panel');
    await expect.poll(unanswered).toBe(1);

    // No active tab at all, as when only a developer tools window has the focus.
    await worker.evaluate(() => {
      chrome.tabs.query = async () => [];
    });
    await press(worker, 'toggle-panel');
    expect(await unanswered()).toBe(1);
  });
});

// ----------------------------------------------------------------- requests

test.describe('requests from the pages', () => {
  test('history can be cleared with or without the record of downloaded files', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    const jobId = await queue(page, '601');
    await waitForJob(page, jobId, 'done');
    expect(await detail(page, jobId)).toMatchObject({ title: 'Quiet sketches' });
    expect(await send(page, 'jobs:detail', { jobId: 'gone' })).toBeNull();
    expect(await send(page, 'history:requeue', { id: 'gone' })).toBeNull();

    await expect.poll(() => send(page, 'history:stats')).toMatchObject({ files: 1, history: 1 });
    await send(page, 'history:clear', { forgetFiles: false });
    expect(await send(page, 'history:stats')).toMatchObject({ files: 1, history: 0 });
    await send(page, 'history:clear', { forgetFiles: true });
    expect(await send(page, 'history:stats')).toMatchObject({ files: 0, history: 0 });
    expect(await logs(page)).toEqual(
      expect.arrayContaining(['History cleared', 'History and downloaded-file records cleared']),
    );
  });

  test('"Download again" takes the files that were picked, and no others', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '602', 'Three sketches', ['a.png', 'b.png', 'c.png']);
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    await backgroundReady(worker);
    const { jobId } = await send<{ jobId: string }>(page, 'jobs:create', {
      request: {
        kind: 'refs',
        refs: [{ service: 'patreon', creatorId: CREATOR_ID, postId: '602' }],
        picks: { [`patreon:${CREATOR_ID}:602`]: [2] },
        options: { saveContent: 'none', saveLinks: false },
      },
    });
    await waitForJob(page, jobId, 'done');
    await expect.poll(() => send(page, 'history:stats')).toMatchObject({ history: 1 });
    const [entry] = await send<Array<{ id: string }>>(page, 'history:list');
    expect(await send(page, 'history:requeue', { id: entry!.id })).toEqual({
      duplicate: false,
      inApp: false,
    });
    const again = (await jobList(page)).find((j) => j.id !== jobId)!;
    await waitForJob(page, again.id, 'done');
    const names = (await recordedDownloads(worker)).map((d) => d.filename.split('/').pop());
    expect(names).toHaveLength(2);
    expect(names[0]).toContain('b');
    expect(names[1]).toBe(names[0]);
  });

  test('a post the list cuts short is read whole when its creator is downloaded', async ({
    context,
    worker,
    extensionId,
  }) => {
    const whole = { ...BASE_POST, id: '605', user: '444', title: 'Long story' };
    let read = 0;
    await context.route(/^https:\/\/pawchive\.pw\/api\/v1\/patreon\/user\/444\//, (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      const json = (body: unknown) =>
        route.fulfill({ status: 200, contentType: JSON_TYPE, body: JSON.stringify(body) });
      if (pathname.endsWith('/profile')) return json({ id: '444', name: 'Ines' });
      if (pathname.endsWith('/post/605')) {
        read += 1;
        return json(whole);
      }
      const cut = { ...whole, content: undefined, substring: 'Once upon a time, '.repeat(3) };
      return json(Number(searchParams.get('o')) > 0 ? [] : [cut]);
    });
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    await backgroundReady(worker);
    const { jobId } = await send<{ jobId: string }>(page, 'jobs:create', {
      request: { kind: 'creator', service: 'patreon', creatorId: '444' },
    });
    await waitForJob(page, jobId, 'done');
    expect(read).toBe(1);
  });

  test('a history entry that names no posts cannot be downloaded again', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId);
    const backup = await send<object>(page, 'backup:create');
    await send(page, 'backup:restore', {
      text: JSON.stringify({ ...backup, history: [{ id: 'old', title: 'Old', refs: [] }] }),
    });
    expect(await send(page, 'history:list')).toMatchObject([{ id: 'old' }]);
    expect(await send(page, 'history:requeue', { id: 'old' })).toBeNull();
  });

  test('read posts are kept newest first, and a restore adds only the unknown ones', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const reads = () =>
      worker.evaluate(async () => (await chrome.storage.local.get('reads')).reads);
    for (const key of ['a', 'b', 'b', 'a']) await send(page, 'reads:mark', { key });
    expect(await reads()).toEqual(['a', 'b']);
    expect(await send(page, 'reads:known', { keys: ['b', 'z'] })).toEqual(['b']);

    const backup = await send<object>(page, 'backup:create');
    const restore = (list: string[]) =>
      send(page, 'backup:restore', { text: JSON.stringify({ ...backup, reads: list }) });
    await restore(['b', 'c']);
    expect(await reads()).toEqual(['a', 'b', 'c']);
    await restore(['a']);
    expect(await reads()).toEqual(['a', 'b', 'c']);
  });

  test('a favorite gets a new title or a note without losing the other', async ({
    context,
    extensionId,
  }) => {
    const page = await openDashboard(context, extensionId);
    await send(page, 'favorites:toggle', {
      favorite: {
        kind: 'creator',
        service: 'patreon',
        creatorId: '111',
        postId: null,
        title: 'Mira',
      },
    });
    const key = (await send<Array<{ key: string }>>(page, 'favorites:list'))[0]!.key;
    await send(page, 'favorites:update', { key, note: 'sketches' });
    await send(page, 'favorites:update', { key, title: 'Mira K.' });
    await send(page, 'favorites:update', { key: 'no-such-favorite', title: 'x' });
    expect(await send(page, 'favorites:list')).toMatchObject([
      { title: 'Mira K.', note: 'sketches' },
    ]);
  });

  test('a media server that never answers counts as down for a while', async ({
    context,
    worker,
    extensionId,
  }) => {
    let asked = 0;
    await context.route('https://n9.pawchive.pw/**', () => {
      asked += 1;
    });
    await backgroundReady(worker);
    // The ten seconds of patience pass quickly.
    await worker.evaluate(() => {
      const wait = globalThis.setTimeout.bind(globalThis);
      globalThis.setTimeout = ((fn: () => void, ms?: number) =>
        wait(fn, ms === 10_000 ? 500 : ms)) as typeof setTimeout;
    });
    const page = await openDashboard(context, extensionId);
    const check = (url: string) => send(page, 'media:check', { url });
    const down = { reachable: false, host: 'n9.pawchive.pw' };
    expect(await check('https://n9.pawchive.pw/data/a.png')).toEqual(down);
    expect(await check('https://n9.pawchive.pw/data/b.png')).toEqual(down);
    expect(asked).toBe(1);
    // What is no address at all is not held against any server.
    expect(await check('not an address')).toEqual({ reachable: true, host: '' });
    await context.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('a request that cannot be carried out is answered with the reason and logged', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    expect(await post(page, { type: 'bridge:action', jobId: 'app-1', action: 'pause' })).toEqual({
      ok: false,
      error: 'not-paired',
    });

    await worker.evaluate(() => {
      const get = chrome.storage.local.get.bind(chrome.storage.local);
      chrome.storage.local.get = (key) =>
        key === 'watchlist' ? Promise.reject('the disk cannot be read') : get(key);
    });
    expect(await post(page, { type: 'watch:list' })).toEqual({
      ok: false,
      error: 'the disk cannot be read',
    });
    expect(await logs(page)).toEqual(
      expect.arrayContaining(['Request bridge:action failed', 'Request watch:list failed']),
    );
  });

  test('messages that are no request get no answer', async ({ context, worker, extensionId }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    for (const message of [
      { hello: 'there' },
      { type: 'nothing:here' },
      // Every object has these; they are not requests.
      { type: 'toString' },
      { type: 'constructor' },
      // A report of an archive that is not being built.
      { type: 'zip:progress', runId: 'gone', bytes: 1 },
    ])
      expect(await post(page, message)).toBeUndefined();
    expect(await send(page, 'jobs:list')).toEqual([]);
  });

  test('live updates go to the live connection only', async ({ context, worker, extensionId }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const received = await page.evaluate(async () => {
      const got: Record<string, string[]> = { other: [], 'pdl-live': [] };
      // The other one first: once the live one has its greeting, both had their turn.
      for (const name of Object.keys(got))
        chrome.runtime.connect({ name }).onMessage.addListener((m) => got[name]!.push(m.type));
      while (got['pdl-live']!.length < 2) await new Promise((done) => setTimeout(done, 20));
      return got;
    });
    expect(received).toEqual({ other: [], 'pdl-live': ['jobs', 'watch'] });
  });

  test('a screen that can no longer be written to does not stop updates to the others', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '601', 'Quiet sketches', ['a.png']);
    await fakeDownloads(worker);
    await backgroundReady(worker);
    // The first screen's connection breaks without the browser saying so.
    await worker.evaluate(() => {
      let broken = false;
      chrome.runtime.onConnect.addListener((port) => {
        if (broken) return;
        broken = true;
        port.postMessage = () => {
          throw new Error('Attempting to use a disconnected port object');
        };
      });
    });
    const lost = await openDashboard(context, extensionId);
    const page = await openDashboard(context, extensionId);
    await queue(page, '601');
    await expect(page.locator('article.job')).toContainText('1 of 1 done');
    await expect(lost.locator('article.job')).toHaveCount(0);
  });
});

// ------------------------------------------------------ starting the worker

/** Stops the service worker as the browser does when it is idle. */
async function stopWorker(context: BrowserContext, worker: Worker, page: Page): Promise<void> {
  // Gone with this worker: what tells it apart from the next one.
  await worker.evaluate(() => {
    (globalThis as unknown as Kept).__old = true;
  });
  const session = await context.newCDPSession(page);
  await session.send('ServiceWorker.enable');
  await session.send('ServiceWorker.stopAllWorkers');
  await session.detach();
}

/** So many stored log lines that reading them keeps the start busy for a moment. */
const fillLog = (worker: Worker) =>
  worker.evaluate(() =>
    chrome.storage.local.set({
      logs: Array.from({ length: 100_000 }, (_, id) => ({
        id,
        at: 1,
        level: 'info',
        scope: 'test',
        message: 'An earlier line of the log, long enough to take a while to read.',
      })),
    }),
  );

/** Sends a request that starts the worker, without waiting for the answer. */
const wake = (page: Page) =>
  page.evaluate(() => {
    const g = window as unknown as { __reply?: unknown };
    void chrome.runtime.sendMessage({ type: 'logs:list' }).then((reply) => (g.__reply = reply));
  });

const answer = (page: Page) =>
  page.evaluate(() => (window as unknown as { __reply?: unknown }).__reply !== undefined);

test.describe('starting again', () => {
  test('damaged lists left by an older version are repaired', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    await store(worker, {
      watchlist: [{ service: 'patreon', creatorId: '111' }, { name: 'nobody' }],
      favorites: [{ kind: 'creator', service: 'patreon', creatorId: '111' }, 'junk'],
    });
    await stopWorker(context, worker, page);
    expect(await watchlist(page)).toMatchObject([{ name: '111', newPosts: [] }]);
    expect(await send(page, 'favorites:list')).toMatchObject([{ title: '111', note: '' }]);
  });

  test('a repair that cannot be saved does not stop the start', async ({
    context,
    worker,
    extensionId,
  }) => {
    await setSettings(worker, { logLevel: 'debug' });
    const page = await openDashboard(context, extensionId);
    await fillLog(worker);
    await store(worker, {
      watchlist: [{ service: 'patreon', creatorId: '111' }],
      favorites: [{ kind: 'creator', service: 'patreon', creatorId: '111' }],
    });
    await stopWorker(context, worker, page);
    await wake(page);
    // The new worker refuses to write the two lists, from before it repairs them.
    await expect
      .poll(
        () =>
          worker.evaluate(() => {
            const g = globalThis as unknown as Kept;
            if (g.__old) return false;
            g.__refused = [];
            const set = chrome.storage.local.set.bind(chrome.storage.local);
            chrome.storage.local.set = (items) => {
              const key = Object.keys(items)[0]!;
              if (key !== 'watchlist' && key !== 'favorites') return set(items);
              g.__refused.push(key);
              return Promise.reject(new Error('Disk full'));
            };
            return true;
          }),
        { intervals: [20] },
      )
      .toBe(true);
    await expect.poll(() => answer(page), { timeout: 20_000 }).toBe(true);
    expect(await kept(worker, '__refused')).toEqual(['watchlist', 'favorites']);
    const messages = await logs(page);
    expect(messages).toContain('Background ready');
    expect(messages).toContain('Could not read the watchlist');
  });

  test('settings changed while it is still starting are applied', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    await fillLog(worker);
    await stopWorker(context, worker, page);
    await wake(page);
    // The new worker listens for changes early, and is busy for a while after.
    await expect
      .poll(
        () =>
          worker.evaluate(
            () =>
              !(globalThis as unknown as Kept).__old &&
              chrome.storage.sync.onChanged.hasListeners(),
          ),
        { intervals: [20] },
      )
      .toBe(true);
    await page.evaluate(() =>
      chrome.storage.sync.set({
        settings: { logLevel: 'debug', watchIntervalMinutes: 60, language: 'de' },
      }),
    );
    expect(await answer(page), 'still starting when the change was saved').toBe(false);

    await expect.poll(() => answer(page), { timeout: 20_000 }).toBe(true);
    await expect
      .poll(() =>
        worker.evaluate(async () => (await chrome.alarms.get('watch-check'))?.periodInMinutes),
      )
      .toBe(60);
    // Written at the end of the start, and only at the level chosen during it.
    await expect.poll(() => logs(page)).toContain('Background ready');
  });

  test('a click that wakes the worker waits until settings and queue are loaded', async ({
    context,
    worker,
    extensionId,
  }) => {
    await setSettings(worker, { folderTemplate: 'MINE/{creator}', saveContent: 'none' });
    const page = await openDashboard(context, extensionId);
    await fillLog(worker);
    await stopWorker(context, worker, page);
    await wake(page);
    await expect
      .poll(
        () =>
          worker.evaluate((url) => {
            const g = globalThis as unknown as Kept;
            if (g.__old || !chrome.storage.sync.onChanged.hasListeners()) return false;
            g.__downloads = [];
            chrome.downloads.download = async (options) =>
              g.__downloads.push(options as Kept['__downloads'][number]) + 1000;
            chrome.contextMenus.onClicked.dispatch({
              menuItemId: 'download-post-link',
              linkUrl: url,
            });
            return true;
          }, POST_URL),
        { intervals: [20] },
      )
      .toBe(true);
    expect(await answer(page), 'still starting when the menu was clicked').toBe(false);

    await expect.poll(async () => (await jobList(page)).length, { timeout: 20_000 }).toBe(1);
    await expect.poll(async () => (await kept(worker, '__downloads')).length).toBeGreaterThan(0);
    expect((await kept(worker, '__downloads'))[0]!.filename).toContain('MINE/Histy/');
  });

  test('alarms that are set stay as they are when the worker starts again', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const due = () =>
      worker.evaluate(async () =>
        Promise.all(
          ['watch-check', 'auto-retry'].map(
            async (name) => (await chrome.alarms.get(name))?.scheduledTime,
          ),
        ),
      );
    const before = await due();
    await stopWorker(context, worker, page);
    await wake(page);
    await expect.poll(() => answer(page), { timeout: 20_000 }).toBe(true);
    expect(await due()).toEqual(before);

    // Turned off, the watch alarm goes.
    await setSettings(worker, { watchIntervalMinutes: 0 });
    await expect.poll(async () => (await due())[0]).toBeUndefined();
  });

  test('a start that fails is written to the log, and requests are still answered', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    // A damaged log: not a list at all.
    const waiting = { id: 'waiting', title: 'Waiting', status: 'paused', options: {}, items: [] };
    await store(worker, { logs: { damaged: true }, jobs: [waiting] });
    await stopWorker(context, worker, page);
    expect(await logs(page)).toContain('Could not read the log');
    // The queue is there all the same, and is not written over.
    expect(await jobList(page)).toMatchObject([{ id: 'waiting', status: 'paused' }]);
  });

  test('the history works again after the browser closed its database', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId, 'about');
    const stats = { files: 0, posts: 0, history: 0 };
    expect(await send(page, 'history:stats')).toEqual(stats);
    const session = await context.newCDPSession(page);
    await session.send('Storage.clearDataForOrigin', {
      origin: `chrome-extension://${extensionId}`,
      storageTypes: 'indexeddb',
    });
    await expect
      .poll(() => send(page, 'history:stats').catch((error: Error) => error.message))
      .toEqual(stats);
  });
});

// ------------------------------------------------------------ the ZIP helper

interface Answer {
  status: number;
  retryAfter?: string;
}

interface Archive {
  __asked: Array<{ at: number }>;
}

/**
 * Chrome's offscreen document builds the archives, and Playwright's routes do
 * not reach it. It is opened ahead of time, and its `fetch` answers from
 * `answers` (then 200). As a second guard the file addresses it is given are
 * swapped for ones that lead nowhere.
 */
async function zipHelper(
  context: BrowserContext,
  worker: Worker,
  extensionId: string,
  answers: Answer[] = [],
): Promise<Page> {
  await servePost(context, '603', 'Packed sketches', ['a.png']);
  await fakeDownloads(worker);
  await backgroundReady(worker);
  await worker.evaluate(async () => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message) => {
      const msg = message as { type?: string; spec?: { entries: Array<{ url?: string }> } };
      if (msg.type === 'zip:run')
        for (const entry of msg.spec!.entries)
          entry.url &&= entry.url.replace(/^https:\/\/[^/]+/, 'https://files.invalid');
      return send(message);
    };
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Test',
    });
  });
  const page = await openDashboard(context, extensionId);
  await page.evaluate((answers) => {
    const helper = chrome.extension
      .getViews()
      .find((view) => view.location.pathname === '/offscreen.html')!;
    const asked: Archive['__asked'] = [];
    (window as unknown as Archive).__asked = asked;
    helper.fetch = async () => {
      asked.push({ at: Date.now() });
      const { status, retryAfter } = answers.shift() ?? { status: 200 };
      const headers: Record<string, string> = retryAfter ? { 'Retry-After': retryAfter } : {};
      return new Response('picture', { status, headers });
    };
  }, answers);
  return page;
}

const asked = (page: Page) => page.evaluate(() => (window as unknown as Archive).__asked);

const queueZip = (page: Page) => queue(page, '603', { mode: 'zip' });

test.describe('the ZIP helper', () => {
  test('waits out a busy server and still packs the file', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await zipHelper(context, worker, extensionId, [
      { status: 429, retryAfter: '1' },
      { status: 503, retryAfter: '1' },
      { status: 503 },
    ]);
    await waitForJob(page, await queueZip(page), 'done');
    const requests = await asked(page);
    expect(requests).toHaveLength(4);
    // The wait the server asked for was kept.
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(900);
    expect((await recordedDownloads(worker)).map((d) => d.filename)).toEqual([
      expect.stringMatching(/\.zip$/),
    ]);
  });

  test('cancelling while it waits for the server stops it', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await zipHelper(context, worker, extensionId, [{ status: 429, retryAfter: '30' }]);
    const jobId = await queueZip(page);
    await expect.poll(async () => (await asked(page)).length).toBe(1);
    await send(page, 'jobs:action', { jobId, action: 'cancel' });
    await waitForJob(page, jobId, 'cancelled');
    await expect.poll(async () => (await detail(page, jobId)).items[0]!.status).toBe('cancelled');
    expect(await asked(page)).toHaveLength(1);
    expect(await recordedDownloads(worker)).toEqual([]);
  });

  test('an archive that cannot be made shows why', async ({ context, worker, extensionId }) => {
    const page = await zipHelper(context, worker, extensionId);
    await setSettings(worker, { maxRetries: 0 });
    await page.evaluate(() => {
      const helper = chrome.extension
        .getViews()
        .find((view) => view.location.pathname === '/offscreen.html')!;
      helper.URL.createObjectURL = () => {
        throw 'no room for the archive';
      };
    });
    const jobId = await queueZip(page);
    await waitForJob(page, jobId, 'failed');
    expect((await detail(page, jobId)).items).toMatchObject([
      { status: 'failed', error: 'no room for the archive' },
    ]);
  });

  test('frees the archive a minute after the browser has it', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await zipHelper(context, worker, extensionId);
    // The minute passes when the test says so.
    await worker.evaluate(() => {
      const g = globalThis as unknown as Kept;
      g.__later = [];
      const wait = globalThis.setTimeout.bind(globalThis);
      globalThis.setTimeout = ((fn: () => void, ms?: number) =>
        ms === 60_000 ? g.__later.push(fn) : wait(fn, ms)) as typeof setTimeout;
    });
    await waitForJob(page, await queueZip(page), 'done');
    const [archive] = await recordedDownloads(worker);
    const read = () =>
      page.evaluate(
        (url) =>
          fetch(url).then(
            () => 'readable',
            () => 'gone',
          ),
        archive!.url,
      );
    expect(await read()).toBe('readable');
    await worker.evaluate(() => (globalThis as unknown as Kept).__later.forEach((fn) => fn()));
    await expect.poll(read).toBe('gone');
  });

  test('a file whose archive was deleted is downloaded again', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await zipHelper(context, worker, extensionId);
    const options = { mode: 'zip', skipDownloaded: true };
    await waitForJob(page, await queue(page, '603', options), 'done');
    // The archive is there: nothing to do.
    await waitForJob(page, await queue(page, '603', options), 'done');
    expect(await recordedDownloads(worker)).toHaveLength(1);

    await worker.evaluate(() => {
      const search = chrome.downloads.search;
      chrome.downloads.search = async (query) =>
        (await search(query)).map((d) => ({ ...(d as object), exists: false }));
    });
    await queue(page, '603', options);
    await expect.poll(async () => (await recordedDownloads(worker)).length).toBe(2);
  });

  test('answers its own messages only', async ({ context, worker, extensionId }) => {
    const page = await zipHelper(context, worker, extensionId);
    // Turning a text into a file address is the helper's job; the background stays out of it.
    const url = (await post(page, {
      target: 'offscreen',
      type: 'blob:text',
      text: 'hello',
      mime: 'text/plain',
    })) as string;
    expect(await page.evaluate(async (url) => (await fetch(url)).text(), url)).toBe('hello');
    for (const message of [
      { target: 'offscreen', type: 'zip:cancel', runId: 'gone' },
      { target: 'offscreen', type: 'unknown' },
    ])
      expect(await post(page, message)).toBeUndefined();
  });
});

// ------------------------------------------- what goes to the app by itself

test.describe('with downloads sent to the desktop app', () => {
  async function withApp(context: BrowserContext, worker: Worker) {
    const app = await fakeApp(context);
    await paired(worker, app);
    await setSettings(worker, { sendToApp: true });
    const sent = () =>
      calls(app, '/v1/jobs')
        .filter((c) => c.method === 'POST')
        .map((c) => c.body);
    return sent;
  }

  test('"Download again" from the history is handed to it', async ({
    context,
    worker,
    extensionId,
  }) => {
    await servePost(context, '602', 'Three sketches', ['a.png']);
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    await backgroundReady(worker);
    await waitForJob(page, await queue(page, '602'), 'done');
    await expect.poll(() => send(page, 'history:stats')).toMatchObject({ history: 1 });
    const sent = await withApp(context, worker);
    const [entry] = await send<Array<{ id: string }>>(page, 'history:list');
    await expect
      .poll(() => send(page, 'history:requeue', { id: entry!.id }))
      // (This app is too old for the large temporary files.)
      .toEqual({ duplicate: false, inApp: true, large: true });
    expect(sent().at(-1)).toMatchObject({ kind: 'refs', refs: [{ postId: '602' }] });
    expect(await jobList(page)).toHaveLength(1);
  });

  test('new posts of the watchlist are handed to it, asked for or not', async ({
    context,
    worker,
    extensionId,
  }) => {
    await serveCreator(context, '111', 'Mira');
    await fakeDownloads(worker);
    const page = await openDashboard(context, extensionId);
    const sent = await withApp(context, worker);

    await store(worker, { watchlist: [watched('111', 'Mira', ['500'])] });
    await send(page, 'watch:download-new', { key: 'patreon:111' });
    expect(sent()).toEqual([expect.objectContaining({ creatorId: '111', postIds: ['500'] })]);

    await store(worker, { watchlist: [{ ...watched('111', 'Mira'), autoDownload: true }] });
    await send(page, 'watch:check');
    await expect.poll(() => sent().length).toBe(2);
    expect(sent()[1]).toMatchObject({ creatorId: '111', postIds: ['500'] });
    expect(await jobList(page)).toEqual([]);
  });

  test('one it may have taken is not downloaded here, and new posts stay new', async ({
    context,
    worker,
    extensionId,
  }) => {
    await serveCreator(context, '111', 'Mira');
    await fakeNotifications(worker);
    const page = await openDashboard(context, extensionId);
    const app = await fakeApp(context, { failWith: { '/v1/jobs': 200 } });
    await paired(worker, app);
    await setSettings(worker, { sendToApp: true });
    const fresh = async () => (await watchlist(page)).map((e) => e.newPosts.length);

    await store(worker, { watchlist: [watched('111', 'Mira', ['500'])] });
    const download = () => send(page, 'watch:download-new', { key: 'patreon:111' });
    await expect.poll(() => download().catch((e: Error) => e.message)).toContain('unsure');
    expect(await fresh()).toEqual([1]);

    await store(worker, { watchlist: [{ ...watched('111', 'Mira'), autoDownload: true }] });
    expect(await send(page, 'watch:check')).toEqual({ found: 1, failed: 0 });
    expect(await fresh()).toEqual([1]);
    expect(await logs(page)).toContain('Could not download the new posts of Mira');

    // Nobody sees the answer to a menu: the browser says it, if it may.
    const notes = async () =>
      (await kept(worker, '__notes')).filter((n) => n.message.includes('did not say whether'));
    await menu(worker, 'download-post-link', POST_URL);
    await expect.poll(notes).toHaveLength(1);
    await setSettings(worker, { notifications: 'none' });
    const failed = async () =>
      (await logs(page)).filter((m) => m === 'Context menu action failed').length;
    await expect
      .poll(async () => {
        await menu(worker, 'download-post-link', POST_URL);
        return failed();
      })
      .toBeGreaterThan(2);
    expect(await jobList(page)).toEqual([]);
  });
});

test.describe('woken by the browser itself', () => {
  /** A worker that is still starting, with what it then does to tabs recorded. */
  async function starting(
    context: BrowserContext,
    worker: Worker,
    page: Page,
    fire: 'shortcut' | 'notification',
  ) {
    await fillLog(worker);
    await stopWorker(context, worker, page);
    await wake(page);
    await expect
      .poll(
        () =>
          worker.evaluate((fire) => {
            const g = globalThis as unknown as Kept & { __did: unknown[] };
            if (g.__old || !chrome.storage.sync.onChanged.hasListeners()) return false;
            g.__did = [];
            const tabs = chrome.tabs as unknown as Record<string, unknown>;
            tabs.sendMessage = async (_id: number, message: unknown) => void g.__did.push(message);
            tabs.create = tabs.update = async (...args: unknown[]) => void g.__did.push(args);
            if (fire === 'shortcut') chrome.commands.onCommand.dispatch('download-page');
            else chrome.notifications.onClicked.dispatch('watch:1');
            return true;
          }, fire),
        { intervals: [20] },
      )
      .toBe(true);
    const did = () => worker.evaluate(() => (globalThis as unknown as { __did: unknown[] }).__did);
    // Time enough to do it, were it not to wait.
    await page.waitForTimeout(100);
    const early = await did();
    expect(await answer(page), 'still starting').toBe(false);
    expect(early).toEqual([]);
    await expect.poll(() => answer(page), { timeout: 20_000 }).toBe(true);
    return did;
  }

  test('a shortcut waits until the extension has loaded', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const did = await starting(context, worker, page, 'shortcut');
    await expect.poll(did).toEqual([{ type: 'panel:quick-download' }]);
  });

  test('a notification waits until the extension has loaded', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    const page = await openDashboard(context, extensionId);
    const did = await starting(context, worker, page, 'notification');
    await expect.poll(async () => JSON.stringify(await did())).toContain('options.html#watchlist');
  });
});
