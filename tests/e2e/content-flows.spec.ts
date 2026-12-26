import type { BrowserContext, Locator, Page, Route, Worker } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CREATOR_URL,
  expect,
  KEMONO_POST_URL,
  POST_URL,
  recordedDownloads,
  test,
} from './fixtures';
import { fakeApp, paired } from './fake-app';

/**
 * The panel on the site in the less common situations: other kinds of page,
 * pages that change under it, an extension that was updated or cannot answer,
 * posts with missing details, and the settings that move or change it.
 * Everything runs against the fake sites; downloads are recorded, never
 * written.
 */

// The service worker's `chrome` global, as far as these tests use it.
interface Store {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
declare const chrome: {
  downloads: {
    download: (options: { url: string; filename: string }) => Promise<number>;
    search: (query: { id?: number }) => Promise<unknown[]>;
    erase: (query: unknown) => Promise<number[]>;
  };
  storage: { sync: Store; local: Store };
  alarms: { get: (name: string) => Promise<unknown> };
  tabs: {
    query: (query: { url: string }) => Promise<Array<{ id?: number }>>;
    sendMessage: (tabId: number, message: unknown) => Promise<unknown>;
  };
};

const POST = JSON.parse(readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8')) as Record<
  string,
  unknown
>;
const SITE = 'https://pawchive.pw';
const API = `${SITE}/api/v1/patreon/user/2581747`;

const hash = (digit: string) => digit.repeat(64);
const file = (digit: string, name: string, extra: object = {}) => {
  const ext = name.includes('.') ? `.${name.split('.').pop()}` : '';
  return {
    name,
    path: `/${digit}${digit}/${digit}${digit}/${hash(digit)}${ext}`,
    server: 'https://n1.pawchive.pw',
    ...extra,
  };
};

/** A creator's posts that differ from each other in what they have and lack. */
const MIXED_POSTS = [
  POST,
  { ...POST, id: '900001', title: 'Second post', published: '2026-10-05T10:00:00' },
  {
    ...POST,
    id: '900002',
    title: 'Only previews',
    published: '2026-09-01T10:00:00',
    file: file('c', 'preview.png', { preview_only: true }),
    attachments: [],
  },
  {
    ...POST,
    id: '900003',
    title: '',
    published: null,
    file: {},
    attachments: [file('d', 'song.mp3'), file('e', 'notes.pdf')],
  },
];

// ------------------------------------------------------------------ helpers

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const html = (route: Route, body: string) =>
  route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: `<!doctype html><html><head><title>Pawchive</title></head><body><main>${body}</main></body></html>`,
  });

const card = (id: string, attrs = 'data-service="patreon" data-user="2581747"', header = true) =>
  `<article class="post-card" data-id="${id}" ${attrs}>
     ${header ? `<a href="/patreon/user/2581747/post/${id}"><header class="post-card__header">Post ${id}</header></a>` : ''}
   </article>`;

/** The mock's cards are one line high: give them room to be clicked. */
async function tallCards(page: Page): Promise<void> {
  await page.addStyleTag({ content: 'article[data-id] { display: block; height: 120px; }' });
}

/** Clicks a card below its link, where the site has no click of its own. */
async function pick(page: Page, id: string, modifiers: Array<'Shift'> = []): Promise<void> {
  await page.locator(`article.post-card[data-id="${id}"]`).click({
    position: { x: 100, y: 90 },
    modifiers,
  });
}

/** Serves a post of Histy, merged over the fixture's. */
async function servePost(context: BrowserContext, postId: string, patch: object): Promise<void> {
  await context.route(`${API}/post/${postId}`, (route) =>
    json(route, { ...POST, id: postId, ...patch }),
  );
}

/** A request that stays unanswered until `release` is called. */
async function holdRoute(context: BrowserContext, url: string) {
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await context.route(url, async (route) => {
    await released;
    await route.fallback().catch(() => undefined);
  });
  return release;
}

async function backgroundReady(worker: Worker): Promise<void> {
  await expect
    .poll(() => worker.evaluate(async () => Boolean(await chrome.alarms.get('watch-check'))))
    .toBe(true);
}

/** Changes settings the way the dashboard does, once the background runs. */
async function setSettings(worker: Worker, patch: Record<string, unknown>): Promise<void> {
  await backgroundReady(worker);
  await worker.evaluate(async (p) => {
    const { settings = {} } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...(settings as object), ...p } });
  }, patch);
}

async function localValue(worker: Worker, key: string): Promise<unknown> {
  return worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
}

async function tellTabs(
  worker: Worker,
  message: { type: string },
  url = 'https://pawchive.pw/*',
): Promise<void> {
  await worker.evaluate(
    async ({ m, url }) => {
      for (const tab of await chrome.tabs.query({ url }))
        if (tab.id !== undefined) await chrome.tabs.sendMessage(tab.id, m);
    },
    { m: message, url },
  );
}

/** Downloads that finish at once, or stay running with `hold`. */
async function fakeDownloads(worker: Worker, hold = false): Promise<void> {
  await worker.evaluate((running) => {
    const calls = (globalThis as unknown as { __downloads: unknown[] }).__downloads;
    const ids: number[] = [];
    chrome.downloads.download = async (options) => {
      calls.push(options);
      ids.push(5000 + calls.length);
      return 5000 + calls.length;
    };
    chrome.downloads.search = async (query) =>
      ids
        .filter((id) => query.id === undefined || id === query.id)
        .map((id) => ({
          id,
          state: running ? 'in_progress' : 'complete',
          bytesReceived: 100,
          totalBytes: 100,
          exists: true,
        }));
    chrome.downloads.erase = async () => [];
  }, hold);
}

const panelOf = (page: Page) => {
  const ui = page.locator('pawchive-downloader');
  return { ui, panel: ui.getByRole('complementary', { name: 'Pawchive Downloader' }) };
};

async function openPanel(context: BrowserContext, url: string) {
  const page = await context.newPage();
  await page.goto(url);
  const { ui, panel } = panelOf(page);
  await ui.locator('button.fab').click();
  await expect(panel).toBeVisible();
  return { page, ui, panel };
}

/**
 * Runs code where the content script runs, to make its own surroundings fail
 * the way they do in a real browser. Also collects what the script throws.
 */
async function contentWorld(page: Page, extensionId: string) {
  await expect(page.locator('pawchive-downloader #pdl-shell')).toBeAttached();
  const cdp = await page.context().newCDPSession(page);
  const worlds: Array<{ id: number; origin: string }> = [];
  const thrown: string[] = [];
  cdp.on('Runtime.executionContextCreated', (event) => worlds.push(event.context));
  cdp.on('Runtime.exceptionThrown', (event) =>
    thrown.push(event.exceptionDetails.exception?.description ?? event.exceptionDetails.text),
  );
  await cdp.send('Runtime.enable');
  const world = worlds.find((w) => w.origin === `chrome-extension://${extensionId}`)!;
  const run = async (expression: string) => {
    const result = await cdp.send('Runtime.evaluate', {
      contextId: world.id,
      expression,
      awaitPromise: true,
    });
    expect(result.exceptionDetails).toBeUndefined();
    return result.result.value as unknown;
  };
  return { run, thrown };
}

/**
 * Makes some messages to the background fail, as all of them do on a page that
 * was open while the extension was updated.
 */
async function unanswered(
  page: Page,
  extensionId: string,
  types: string[],
  reason: string = 'new Error("Extension context invalidated.")',
) {
  const world = await contentWorld(page, extensionId);
  await world.run(`(() => {
    const runtime = (globalThis.browser ?? chrome).runtime;
    const send = runtime.sendMessage.bind(runtime);
    globalThis.__asked = [];
    runtime.sendMessage = (message, ...rest) => {
      if (!${JSON.stringify(types)}.includes(message.type)) return send(message, ...rest);
      globalThis.__asked.push(message.type);
      return Promise.reject(${reason});
    };
  })()`);
  return world;
}

/** Takes the content script down, as a newer copy of the extension does. */
function newerCopy(page: Page, extensionId: string) {
  return page.evaluate((id) => {
    document.dispatchEvent(
      new CustomEvent(`${id}:content:wxt:content-script-started`, {
        detail: { contentScriptName: 'content', messageId: 'newer' },
      }),
    );
  }, extensionId);
}

/**
 * Presses these buttons of the panel, all before it had a chance to redraw. The
 * page's scripts may not press anything there, so it is done where the content
 * script runs, as the shield does it.
 */
async function pressAtOnce(page: Page, names: string[]): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const worlds: number[] = [];
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if ((context.auxData as { type?: string }).type === 'isolated') worlds.push(context.id);
  });
  await cdp.send('Runtime.enable');
  const press = `(() => {
    const root = document.querySelector('pawchive-downloader')?.shadowRoot;
    if (!root || !globalThis.pdlPresses) return false;
    const all = [...root.querySelectorAll('button')];
    const found = ${JSON.stringify(names)}.map((n) => all.find((b) => b.textContent.trim() === n));
    for (const button of found) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      pdlPresses.add(click);
      button.dispatchEvent(click);
    }
    return true;
  })()`;
  const done = [];
  for (const contextId of worlds)
    done.push((await cdp.send('Runtime.evaluate', { expression: press, contextId })).result.value);
  expect(done).toContain(true);
  await cdp.detach();
}

/** Clicks twice before the panel had a chance to redraw the button. */
const clickTwice = async (button: Locator) => {
  await expect(button).toBeEnabled();
  const name = (await button.textContent())!.trim();
  await pressAtOnce(button.page(), [name, name]);
};

const jobCards = (panel: Locator) => panel.locator('section.jobs article.job');

async function expectCompleted(panel: Locator): Promise<void> {
  await expect(jobCards(panel).first().locator('.status')).toHaveText('Completed', {
    timeout: 30_000,
  });
}

/** The dashboard tab a button or toast opens. */
async function dashboardOpenedBy(context: BrowserContext, action: () => Promise<void>) {
  const opened = context.waitForEvent('page');
  await action();
  return opened;
}

// ------------------------------------------------------------- other pages

test.describe('pages that are neither a post nor a creator', () => {
  test('a list of posts offers to pick posts on it and downloads the one picked', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await context.route(`${SITE}/posts`, (route) =>
      html(
        route,
        card('175580645') +
          // A card without a title, and one the site gave no creator.
          card('900001', undefined, false) +
          card('900009', 'data-service="patreon"'),
      ),
    );
    const { page, ui, panel } = await openPanel(context, `${SITE}/posts`);
    await tallCards(page);
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Pick posts to download');
    await expect(panel.getByText('Turn on selection, then click posts')).toBeVisible();
    await expect(panel.getByText('2 posts on this page')).toBeVisible();
    await expect(page.locator('.pdl-card-check')).toHaveCount(2);
    // Each box says which post it is for, and whether it is picked.
    const boxes = page.locator('.pdl-card-check');
    await expect(boxes.last()).toHaveAttribute('aria-label', /: 900001$/);
    await expect(boxes.first()).toHaveAttribute('aria-pressed', 'false');

    await panel.getByRole('switch', { name: 'Select posts on the page' }).click();
    await pick(page, '175580645');
    await expect(boxes.first()).toHaveAttribute('aria-pressed', 'true');
    await panel.getByRole('button', { name: 'Download 1 post' }).click();
    await expect(ui.getByText('Added 1 post to the queue')).toBeVisible();
    // A single post's job is named after it.
    await expect(jobCards(panel).locator('.title')).toHaveText('Post 175580645');
    await expectCompleted(panel);
  });

  test('a card without a title can be picked and downloaded on its own', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await servePost(context, '900001', { title: 'Named by the site' });
    await context.route(`${SITE}/posts`, (route) => html(route, card('900001', undefined, false)));
    const { page, ui, panel } = await openPanel(context, `${SITE}/posts`);
    await tallCards(page);
    await panel.getByRole('switch', { name: 'Select posts on the page' }).click();
    await pick(page, '900001');
    await panel.getByRole('button', { name: 'Download 1 post' }).click();
    await expect(ui.getByText('Added 1 post to the queue')).toBeVisible();
    await expectCompleted(panel);
    const names = (await recordedDownloads(worker)).map((d) => d.filename);
    expect(names.some((n) => n.includes('Named by the site [900001]/'))).toBe(true);
  });

  test('elsewhere the panel says where to go and takes you there', async ({ context }) => {
    const { page, panel } = await openPanel(context, `${SITE}/artists/about`);
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Pawchive Downloader');
    await expect(panel.getByText('Open a post or a creator')).toBeVisible();
    // No cards here, so there is nothing to pick.
    await expect(panel.getByRole('switch')).toHaveCount(0);
    // It names the site it is on.
    await expect(panel.getByText('creator page on Pawchive to choose')).toBeVisible();
    const kemono = await openPanel(context, 'https://kemono.cr/artists');
    await expect(kemono.panel.getByText('creator page on Kemono to choose')).toBeVisible();
    // The popular posts are a list like any other.
    await kemono.page.close();
    const popular = await openPanel(context, 'https://kemono.cr/posts/popular');
    await expect(popular.panel.getByRole('heading', { level: 1 })).toHaveText(
      'Pick posts to download',
    );
    await popular.page.close();

    await panel.getByRole('button', { name: 'Browse posts' }).click();
    await expect(page).toHaveURL(`${SITE}/posts`);

    await page.goto(`${SITE}/artists/about`);
    await panelOf(page).ui.locator('button.fab').click();
    await panel.getByRole('button', { name: 'Creators' }).click();
    await expect(page).toHaveURL(`${SITE}/artists`);
  });

  test('a page of another kind that shows posts still lets you pick them', async ({ context }) => {
    await context.route(`${SITE}/favorites`, (route) => html(route, card('175580645')));
    const { page, panel } = await openPanel(context, `${SITE}/favorites`);
    await expect(panel.getByText('1 post on this page')).toBeVisible();
    await panel.getByRole('switch', { name: 'Select posts on the page' }).click();
    await expect(page.locator('html')).toHaveClass(/pdl-selecting/);
  });
});

// -------------------------------------------------------- where it sits

test.describe('the panel and its button', () => {
  test('sit on the side and in the corner chosen in the settings', async ({ context, worker }) => {
    await setSettings(worker, { panelSide: 'left', buttonCorner: 'top-left' });
    const page = await context.newPage();
    await page.goto(POST_URL);
    const { ui, panel } = panelOf(page);
    const fab = ui.locator('button.fab');
    await expect(fab).toBeVisible();
    const corner = (await fab.boundingBox())!;
    expect(corner.x).toBeLessThan(100);
    expect(corner.y).toBeLessThan(100);
    // At the top, its tooltip opens below it, where there is room.
    await expect(fab).toHaveAttribute('data-tip-side', 'bottom');

    await fab.click();
    await expect(panel).toBeVisible();
    await expect.poll(async () => (await panel.boundingBox())!.x).toBe(0);
    // The panel covers that corner, so the button makes way.
    await expect(fab).toHaveCount(0);
  });

  test('has buttons for the downloads and the settings of the dashboard', async ({
    context,
    extensionId,
  }) => {
    const { panel } = await openPanel(context, POST_URL);
    const downloads = await dashboardOpenedBy(context, () =>
      panel.getByRole('button', { name: 'Downloads', exact: true }).click(),
    );
    await expect(downloads).toHaveURL(`chrome-extension://${extensionId}/options.html#downloads`);
    await downloads.close();
    const settings = await dashboardOpenedBy(context, () =>
      panel.getByRole('button', { name: 'Settings', exact: true }).click(),
    );
    await expect(settings).toHaveURL(`chrome-extension://${extensionId}/options.html#settings`);
  });

  test('ignore a message from the background they do not act on', async ({ context, worker }) => {
    const { panel } = await openPanel(context, POST_URL);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await backgroundReady(worker);
    await tellTabs(worker, { type: 'page:context' });
    await expect(panel).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(0);
  });
});

// ------------------------------------------------- the page changes

test.describe('when the site changes under the panel', () => {
  test('follows an address changed without loading a page', async ({ context }) => {
    const { page, panel } = await openPanel(context, POST_URL);
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Download this post');
    await page.evaluate(() => history.pushState({}, '', '/patreon/user/2581747'));
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Download from this creator');
    await expect(panel.getByRole('button', { name: 'Load posts' })).toBeVisible();
  });

  test('does not add its fonts again over those of an earlier copy', async ({ context }) => {
    const page = await context.newPage();
    // What a copy from before an update leaves on the page.
    await page.addInitScript(() =>
      addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.id = 'pdl-fonts';
        document.head.append(style);
      }),
    );
    await page.goto(POST_URL);
    const { ui } = panelOf(page);
    await expect(ui.locator('button.fab')).toBeVisible();
    await expect(page.locator('style#pdl-fonts')).toHaveCount(1);
  });

  test('follows an address that changed while it was still starting', async ({ context }) => {
    const page = await context.newPage();
    // The site moves on while the content script is still starting, which it
    // marks by adding its fonts to the page.
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        if (!document.getElementById('pdl-fonts')) return;
        observer.disconnect();
        history.pushState({}, '', '/patreon/user/2581747');
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(POST_URL);
    const { ui, panel } = panelOf(page);
    await ui.locator('button.fab').click();
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Download from this creator');
    expect(page.url()).toBe(CREATOR_URL);
  });

  // The browser also announces a navigation for a link that only downloads.
  test('stays on the post when one of its files is downloaded', async ({ context }) => {
    await context.route('https://n1.pawchive.pw/data/**', (route) =>
      route.fulfill({
        headers: { 'Content-Disposition': 'attachment; filename="art.zip"' },
        contentType: 'application/zip',
        body: 'zip',
      }),
    );
    const { page, panel } = await openPanel(context, POST_URL);
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();
    await page.evaluate(() =>
      document
        .querySelector('main')!
        .insertAdjacentHTML(
          'beforeend',
          '<a id="attachment" href="https://n1.pawchive.pw/data/art.zip" download="art.zip">art.zip</a>',
        ),
    );
    const downloading = page.waitForEvent('download');
    await page.locator('#attachment').click();
    await downloading;
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Download this post');
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();
  });

  test('keeps what was picked when a link jumps within the page', async ({ context }) => {
    const { page, panel } = await openPanel(context, POST_URL);
    await panel.getByRole('button', { name: 'Select none' }).click();
    await page.evaluate(() => {
      location.hash = 'comments';
    });
    await expect(page).toHaveURL(`${POST_URL}#comments`);
    await expect(panel.getByText('0 of 5 selected')).toBeVisible();
  });

  test('keeps what was picked when the panel is closed and opened', async ({ context }) => {
    const { page, panel } = await openPanel(context, POST_URL);
    await panel.getByRole('button', { name: 'Select none' }).click();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await page.locator('pawchive-downloader').locator('.fab').click();
    await expect(panel.getByText('0 of 5 selected')).toBeVisible();
  });

  test('picks up cards the site adds and forgets those it removes', async ({ context }) => {
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await expect(panel.getByText('3 posts on this page')).toBeVisible();
    await page.evaluate(
      (markup) => {
        const more = document.createElement('div');
        more.id = 'more';
        more.innerHTML = markup;
        // Text and other content change too, which is no news for the cards.
        document.querySelector('main')!.append('Loading', document.createElement('hr'), more);
      },
      card('900001') + card('900002'),
    );
    await expect(panel.getByText('5 posts on this page')).toBeVisible();
    await expect(page.locator('#more .pdl-card-check')).toHaveCount(2);

    await page.evaluate(() => {
      document.querySelector('hr')!.remove();
      document.getElementById('more')!.remove();
    });
    await expect(panel.getByText('3 posts on this page')).toBeVisible();
  });

  test('puts its marks and style back when the site takes them away', async ({
    context,
    worker,
  }) => {
    await backgroundReady(worker);
    await worker.evaluate(() => chrome.storage.local.set({ reads: ['patreon:2581747:175580645'] }));
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    const mark = page.locator('.pdl-card-read');
    await expect(mark).toHaveText('Seen');

    await page.evaluate(() => document.querySelector('.pdl-card-read')!.remove());
    await expect(mark).toHaveText('Seen');

    await page.evaluate(() => document.getElementById('pdl-card-style')!.remove());
    await expect(page.locator('#pdl-card-style')).toBeAttached();
    // Anything else added to the head leaves the one style as it is.
    await page.evaluate(() => document.head.append(document.createElement('meta')));
    await expect(page.locator('#pdl-card-style')).toHaveCount(1);
  });

  test('keeps one box and one mark a card, and renames the marks with the language', async ({
    context,
    worker,
  }) => {
    await backgroundReady(worker);
    await worker.evaluate(() => chrome.storage.local.set({ reads: ['patreon:2581747:175580645'] }));
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    const first = page.locator('article.post-card[data-id="175580645"]');
    await expect(first.locator('.pdl-card-read')).toHaveText('Seen');
    // Leftovers, as a copy of the extension that was replaced can leave.
    await first.evaluate((el) => {
      for (const node of el.querySelectorAll('.pdl-card-check, .pdl-card-read'))
        el.append(node.cloneNode(true));
    });
    await expect(first.locator('.pdl-card-read')).toHaveCount(2);
    await page.evaluate(
      (markup) => document.querySelector('main')!.insertAdjacentHTML('beforeend', markup),
      card('900001'),
    );
    await expect(first.locator('.pdl-card-read')).toHaveCount(1);
    await expect(first.locator('.pdl-card-check')).toHaveCount(1);

    await setSettings(worker, { language: 'de' });
    await expect(first.locator('.pdl-card-read')).not.toHaveText('Seen');
    await expect(first.locator('.pdl-card-read')).toHaveCount(1);
  });
});

// -------------------------------------------------------- picking cards

test.describe('picking posts on the page', () => {
  const toggleOf = (panel: Locator) =>
    panel.getByRole('switch', { name: 'Select posts on the page' });

  test('a card opens its post as usual while not picking', async ({ context }) => {
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    await expect(page.locator('.pdl-card-check')).toHaveCount(3);
    await page.locator('article.post-card a').first().click();
    await expect(page).toHaveURL(`${CREATOR_URL}/post/175580645`);
  });

  test('Shift picks everything in between, both ways, and a second click drops one', async ({
    context,
  }) => {
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await tallCards(page);
    await toggleOf(panel).click();
    await pick(page, '175580645');
    await pick(page, '175000001', ['Shift']);
    await expect(panel.getByText('3 selected')).toBeVisible();
    await pick(page, '175000001');
    await expect(panel.getByText('2 selected')).toBeVisible();

    await panel.getByRole('button', { name: 'Clear', exact: true }).click();
    await pick(page, '175000001');
    await pick(page, '175180194', ['Shift']);
    await expect(panel.getByText('2 selected')).toBeVisible();
    await expect(page.locator('article[data-id="175580645"]')).not.toHaveClass(/pdl-selected/);
  });

  test('cards the site has changed since are left to the site', async ({ context }) => {
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await tallCards(page);
    await toggleOf(panel).click();
    // One card no longer looks like a post card, another lost its creator.
    await page.evaluate(() => {
      document.querySelector('[data-id="175580645"]')!.classList.remove('post-card');
      document.querySelector('[data-id="175180194"]')!.removeAttribute('data-user');
    });
    await page.locator('article[data-id="175580645"]').click({ position: { x: 100, y: 90 } });
    await page.locator('article[data-id="175180194"]').click({ position: { x: 100, y: 90 } });
    await expect(panel.getByText('0 selected')).toBeVisible();

    // The next change of the list leaves the card without a creator out.
    await page.evaluate(
      (markup) => document.querySelector('main')!.insertAdjacentHTML('beforeend', markup),
      card('900001'),
    );
    await panel.getByRole('button', { name: 'Select all', exact: true }).click();
    await expect(panel.getByText('2 selected')).toBeVisible();
    await expect(page.locator('article[data-id="175180194"]')).not.toHaveClass(/pdl-selected/);
  });

  test('turning card selection off ends the picking', async ({ context, worker }) => {
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await toggleOf(panel).click();
    await expect(page.locator('html')).toHaveClass(/pdl-selecting/);
    await setSettings(worker, { cardSelectors: false });
    await expect(toggleOf(panel)).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/pdl-selecting/);
    await setSettings(worker, { cardSelectors: true });
    await expect(toggleOf(panel)).toHaveAttribute('aria-checked', 'false');
  });

  test('clicking Download as the picks are cleared queues nothing', async ({ context, worker }) => {
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await tallCards(page);
    await toggleOf(panel).click();
    await pick(page, '175580645');
    await expect(panel.getByRole('button', { name: 'Download 1 post' })).toBeEnabled();
    // Both clicks land before the button could turn itself off.
    await pressAtOnce(page, ['Clear', 'Download 1 post']);
    await expect(panel.getByRole('button', { name: 'Download 0 posts' })).toBeDisabled();
    await expect(jobCards(panel)).toHaveCount(0);
    expect((await localValue(worker, 'jobs')) ?? []).toEqual([]);
  });

  test('a second click on Download queues the picked posts once', async ({ context, worker }) => {
    await fakeDownloads(worker);
    const { page, ui, panel } = await openPanel(context, CREATOR_URL);
    await tallCards(page);
    await toggleOf(panel).click();
    await pick(page, '175580645');
    await clickTwice(panel.getByRole('button', { name: 'Download 1 post' }));
    await expect(ui.getByText('Added 1 post to the queue')).toBeVisible();
    await expect(toggleOf(panel)).toHaveAttribute('aria-checked', 'false');
    await expect(ui.getByText('This download is already in the queue.')).toHaveCount(0);
    await expect(jobCards(panel)).toHaveCount(1);
  });

  test('the picks stay when the download cannot be started', async ({ context, extensionId }) => {
    const { page, ui, panel } = await openPanel(context, CREATOR_URL);
    await tallCards(page);
    await unanswered(page, extensionId, ['jobs:create']);
    await toggleOf(panel).click();
    await pick(page, '175580645');
    await panel.getByRole('button', { name: 'Download 1 post' }).click();
    await expect(
      ui.getByText('Could not start the download: Extension context invalidated.'),
    ).toBeVisible();
    await expect(panel.getByText('1 selected')).toBeVisible();
    await expect(toggleOf(panel)).toHaveAttribute('aria-checked', 'true');
  });

  test('a slow answer does not bring back marks turned off meanwhile', async ({
    context,
    worker,
    extensionId,
  }) => {
    await setSettings(worker, { readMarkers: false });
    await worker.evaluate(() => chrome.storage.local.set({ reads: ['patreon:2581747:175580645'] }));
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    await expect(page.locator('.pdl-card-check')).toHaveCount(3);
    const world = await contentWorld(page, extensionId);
    // The next lookup of seen posts waits until it is let go.
    await world.run(`(() => {
      const runtime = (globalThis.browser ?? chrome).runtime;
      const send = runtime.sendMessage.bind(runtime);
      runtime.sendMessage = (message, ...rest) => {
        if (message.type !== 'reads:known' || globalThis.__let) return send(message, ...rest);
        return new Promise((done) => {
          globalThis.__let = async () => done(await send(message, ...rest));
        });
      };
    })()`);
    await setSettings(worker, { readMarkers: true });
    await expect.poll(() => world.run('Boolean(globalThis.__let)')).toBe(true);
    await setSettings(worker, { readMarkers: false, buttonCorner: 'top-right' });
    await expect(panelOf(page).ui.locator('button.fab')).toHaveClass(/top-right/);
    await world.run('globalThis.__let()');
    await expect(page.locator('.pdl-card-read')).toHaveCount(0);
  });
});

// ------------------------------------------- the extension is updated

test.describe('when a newer copy of the extension takes over', () => {
  test('the old panel takes everything it added off the page', async ({ context, extensionId }) => {
    const { page, ui, panel } = await openPanel(context, CREATOR_URL);
    await tallCards(page);
    await panel.getByRole('switch', { name: 'Select posts on the page' }).click();
    await pick(page, '175580645');
    await expect(page.locator('article.pdl-selected')).toHaveCount(1);

    await newerCopy(page, extensionId);
    await expect(ui).toHaveCount(0);
    await expect(page.locator('.pdl-card-check, #pdl-card-style')).toHaveCount(0);
    await expect(page.locator('article.pdl-card, article.pdl-selected')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/pdl-selecting/);
    // Cards that come later are no longer its business, and clicks are the site's.
    await page.evaluate(
      (markup) => document.querySelector('main')!.insertAdjacentHTML('beforeend', markup),
      card('900001'),
    );
    await page.locator('article.post-card a').first().click();
    await expect(page).toHaveURL(`${CREATOR_URL}/post/175580645`);
  });

  test('the old panel leaves what the new one has taken over', async ({
    context,
    worker,
    extensionId,
  }) => {
    await backgroundReady(worker);
    await worker.evaluate(() => chrome.storage.local.set({ reads: ['patreon:2581747:175580645'] }));
    const page = await context.newPage();
    await page.goto(CREATOR_URL);
    await expect(page.locator('.pdl-card-read')).toHaveCount(1);
    await expect(page.locator('.pdl-card-check')).toHaveCount(3);
    await page.evaluate((id) => {
      // The new copy marks what it adopts with its own owner before the old
      // one is told to leave.
      const taken = '[data-id="175580645"]';
      for (const el of document.querySelectorAll<HTMLElement>(
        `${taken}, ${taken} > [data-pdl-owner], #pdl-card-style`,
      ))
        el.dataset.pdlOwner = 'newer';
      document.dispatchEvent(
        new CustomEvent(`${id}:content:wxt:content-script-started`, {
          detail: { contentScriptName: 'content', messageId: 'newer' },
        }),
      );
    }, extensionId);
    await expect(page.locator('pawchive-downloader')).toHaveCount(0);
    await expect(page.locator('.pdl-card-check')).toHaveCount(1);
    await expect(page.locator('.pdl-card-read')).toHaveCount(1);
    await expect(page.locator('article.pdl-card')).toHaveCount(1);
    await expect(page.locator('#pdl-card-style')).toHaveCount(1);
  });

  test('leaving in the middle of a change of look breaks nothing', async ({
    context,
    worker,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.goto(POST_URL);
    await expect(panelOf(page).ui.locator('button.fab')).toBeVisible();
    const color = () =>
      page.evaluate(() => document.documentElement.style.getPropertyValue('--pdl-act'));
    await expect.poll(color).not.toBe('');
    const before = await color();
    const world = await contentWorld(page, extensionId);
    // The newer copy arrives while the panel is redrawing for a changed setting.
    await page.evaluate((id) => {
      const shell = document
        .querySelector('pawchive-downloader')!
        .shadowRoot!.querySelector('#pdl-shell')!;
      new MutationObserver((_, observer) => {
        observer.disconnect();
        document.dispatchEvent(
          new CustomEvent(`${id}:content:wxt:content-script-started`, {
            detail: { contentScriptName: 'content', messageId: 'newer' },
          }),
        );
      }).observe(shell, { subtree: true, attributes: true, attributeFilter: ['class'] });
    }, extensionId);
    await setSettings(worker, { buttonCorner: 'top-left', accent: '#228844' });
    await expect(page.locator('pawchive-downloader')).toHaveCount(0);
    expect(await color()).toBe(before);
    expect(world.thrown).toEqual([]);
  });

  test('a page left over from before the update still shows the post', async ({
    context,
    extensionId,
  }) => {
    const { page, ui, panel } = await openPanel(context, CREATOR_URL);
    const world = await unanswered(page, extensionId, [
      'reads:mark',
      'reads:known',
      'history:known-hashes',
      'history:known-posts',
      'favorites:list',
      'favorites:toggle',
      'watch:list',
    ]);
    await page.evaluate((url) => history.pushState({}, '', url), POST_URL);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await expect(panel.locator('.tile .tag.ok')).toHaveCount(0);
    const star = panel.getByRole('button', { name: 'Add to favorites' });
    await star.click();
    await expect
      .poll(() => world.run('globalThis.__asked.includes("favorites:toggle")'))
      .toBe(true);
    // Nothing was saved, so the star does not claim otherwise.
    await expect(star).not.toHaveAttribute('aria-pressed', 'true');
    await expect(ui.getByText('Added to favorites')).toHaveCount(0);
    // A card that comes now is looked up too, without an answer.
    await page.evaluate(
      (markup) => document.querySelector('main')!.insertAdjacentHTML('beforeend', markup),
      card('900001'),
    );
    await expect(page.locator('.pdl-card-check')).toHaveCount(4);
    await expect.poll(() => world.run('globalThis.__asked.includes("reads:known")')).toBe(true);
    await expect(page.locator('.pdl-card-mark, .pdl-card-read')).toHaveCount(0);

    await page.evaluate((url) => history.pushState({}, '', url), CREATOR_URL);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.summary')).toContainText('Posts selected: 2 of 2');
    await expect(panel.locator('.post-row .known')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Watch', exact: true })).toBeVisible();
    await expect
      .poll(() =>
        world.run(
          '["reads:mark","history:known-posts","watch:list","favorites:list"].every((t) => globalThis.__asked.includes(t))',
        ),
      )
      .toBe(true);
    expect(world.thrown).toEqual([]);
  });

  test('watching says why it did not work', async ({ context, extensionId }) => {
    for (const [reason, shown] of [
      ['new Error("Extension context invalidated.")', 'Extension context invalidated.'],
      ['"The extension is gone"', 'The extension is gone'],
    ] as const) {
      const { page, ui, panel } = await openPanel(context, CREATOR_URL);
      await unanswered(page, extensionId, ['watch:add'], reason);
      await panel.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(ui.getByText(shown, { exact: true })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Watch', exact: true })).toBeVisible();
      await page.close();
    }
  });

  test('a download that cannot be started says why', async ({ context, extensionId }) => {
    const { page, ui, panel } = await openPanel(context, POST_URL);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await unanswered(page, extensionId, ['jobs:create'], '"The extension is gone"');
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expect(ui.getByText('Could not start the download: The extension is gone')).toBeVisible();
  });
});

// ------------------------------------------------------------- post page

test.describe('a post', () => {
  test('that lacks a title, a date, a profile and pictures is still shown', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await servePost(context, '900004', {
      title: '',
      published: null,
      file: file('a', 'art.png'),
      attachments: [file('b', 'README')],
    });
    await context.route(`${API}/profile`, (route) => json(route, {}, 404));
    await context.route(/img\.pawchive\.pw\/thumbnail\/|pawchive\.pw\/icons\//, (route) =>
      route.fulfill({ status: 404 }),
    );
    const { page, ui, panel } = await openPanel(context, `${CREATOR_URL}/post/900004`);
    await expect(panel.locator('h2.title')).toHaveText('Untitled');
    await expect(panel.locator('.sub')).toHaveText('2581747, patreon, Pawchive');
    // Initials stand in for the creator's picture, an icon for the thumbnail.
    await expect(panel.locator('.intro .initials')).toHaveText('2');
    const picture = panel.locator('.tile[title="art.png"]');
    await expect(picture.locator('img')).toHaveCount(0);
    await expect(picture.locator('.placeholder')).toBeVisible();
    await expect(picture.locator('.ext')).toHaveText('png');
    await expect(panel.locator('.tile[title="README"] .ext')).toHaveCount(0);

    // Opening a file in a new tab does not change what is picked.
    const opened = context.waitForEvent('page');
    await picture.hover();
    await picture.getByRole('link', { name: 'Open in a new tab' }).click();
    await (await opened).close();
    await page.bringToFront();
    await expect(picture).toHaveAttribute('aria-selected', 'true');

    await panel.getByRole('button', { name: 'Add to favorites' }).click();
    await expect(ui.getByText('Added to favorites')).toBeVisible();
    await expect
      .poll(() => localValue(worker, 'favorites'))
      .toEqual([expect.objectContaining({ title: '900004' })]);
    await panel.getByRole('button', { name: 'Download 2 files' }).click();
    await expect(jobCards(panel).locator('.title')).toHaveText('900004');
    await expectCompleted(panel);
  });

  test('offers the temporary links the page has for preview-only files', async ({
    context,
    worker,
  }) => {
    const preview = file('a', 'big.png', { preview_only: true });
    const lost = file('b', 'gone.png', { preview_only: true });
    await servePost(context, '900005', { file: preview, attachments: [lost], content: '' });
    await context.route(`${CREATOR_URL}/post/900005`, (route) =>
      html(
        route,
        `<a href="https://t4.pawchive.pw/f/1/big.png?e=4102444800&amp;s=x" download="big.png">
           <img src="https://img.pawchive.pw/thumbnail/data${preview.path}">
         </a>`,
      ),
    );
    const { panel } = await openPanel(context, `${CREATOR_URL}/post/900005`);
    await expect(panel.locator('.tile[title="big.png"] .tag.relay')).toHaveText('Temporary');
    await expect(panel.locator('.tile[title="gone.png"] .tag.warn')).toHaveText('Preview');
    await expect(panel.locator('.notice')).toContainText('fetched through temporary links');
    await setSettings(worker, { previewOnly: 'skip' });
    await expect(panel.locator('.notice')).toContainText('They will be skipped');
  });

  // Such a name cannot be put in a link as it is.
  test('loads although a file name was cut off inside a character', async ({ context }) => {
    await servePost(context, '900007', {
      file: file('a', 'art.png', { name: 'art \ud83d' }),
      attachments: [],
    });
    const { panel } = await openPanel(context, `${CREATOR_URL}/post/900007`);
    await expect(panel.locator('.tile')).toHaveCount(1);
  });

  test('Shift works upwards and unpicks, and invert turns the pick around', async ({ context }) => {
    const { panel } = await openPanel(context, POST_URL);
    const tiles = panel.locator('.tile');
    await expect(panel.getByText('5 of 5 selected')).toBeVisible();
    await tiles.nth(3).click();
    await tiles.nth(1).click({ modifiers: ['Shift'] });
    await expect(panel.getByText('2 of 5 selected')).toBeVisible();
    await expect(tiles.nth(2)).toHaveAttribute('aria-selected', 'false');
    await panel.getByRole('button', { name: 'Invert selection' }).click();
    await expect(panel.getByText('3 of 5 selected')).toBeVisible();
    await expect(tiles.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(tiles.nth(0)).toHaveAttribute('aria-selected', 'false');
  });

  test('is queued once however fast Download is clicked', async ({ context, worker }) => {
    await fakeDownloads(worker);
    const { ui, panel } = await openPanel(context, POST_URL);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await clickTwice(panel.getByRole('button', { name: 'Download 5 files' }));
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();
    await expect(ui.getByText('This download is already in the queue.')).toHaveCount(0);
    await expect(jobCards(panel)).toHaveCount(1);
  });

  test('saves its text in the plain format when texts are off by default', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await setSettings(worker, { saveContent: 'none' });
    const { panel } = await openPanel(context, POST_URL);
    const text = panel.getByRole('checkbox', { name: 'Save post text' });
    await expect(text).toHaveAttribute('aria-checked', 'false');
    await text.click();
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expectCompleted(panel);
    const names = (await recordedDownloads(worker)).map((d) => d.filename);
    expect(names.filter((n) => n.endsWith('/content.txt'))).toHaveLength(1);
  });

  test('the folded choices leave out what is unticked', async ({ context }) => {
    const { page, panel } = await openPanel(context, POST_URL);
    await page.setViewportSize({ width: 1366, height: 650 });
    await panel.getByRole('button', { name: /^Separate files/ }).click();
    await panel.getByRole('checkbox', { name: 'Skip files I already have' }).click();
    await expect(panel.getByRole('button', { name: /^Separate files/ })).toHaveText(
      'Separate files, Save post text',
    );
  });

  test('a quick download asked for while the post still loads starts once it is there', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    const release = await holdRoute(context, `${API}/post/175580645`);
    const { ui, panel } = await openPanel(context, POST_URL);
    await expect(panel.getByText('Loading post...')).toBeVisible();
    await tellTabs(worker, { type: 'panel:quick-download' });
    await expect(jobCards(panel)).toHaveCount(0);
    release();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(1);
  });

  test('closing the panel gives up on a post that still loads', async ({
    context,
    extensionId,
  }) => {
    const release = await holdRoute(context, `${API}/post/175580645`);
    const { page, ui, panel } = await openPanel(context, POST_URL);
    await expect(panel.getByText('Loading post...')).toBeVisible();
    const world = await contentWorld(page, extensionId);
    const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/post/175580645'));
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await failed;
    release();
    await ui.locator('button.fab').click();
    await expect(panel.locator('.tile')).toHaveCount(5);
    expect(world.thrown).toEqual([]);
  });

  test('marks files saved earlier once a slowly loading post arrives', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await servePost(context, '900006', {});
    const release = await holdRoute(context, `${API}/post/900006`);
    const { page, panel } = await openPanel(context, POST_URL);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expectCompleted(panel);
    await page.evaluate((url) => history.pushState({}, '', url), `${CREATOR_URL}/post/900006`);
    await expect(panel.getByText('Loading post...')).toBeVisible();
    release();
    await expect(panel.locator('.tile .tag.ok')).toHaveCount(5);
    await expect(panel.locator('.tile .tag.ok').first()).toHaveText('Saved');
  });

  test('lists its outside links and passwords, to copy or open', async ({ context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: 'https://kemono.cr',
    });
    await context.route('https://mega.nz/**', (route) => html(route, 'Fake file host'));
    const { page, ui, panel } = await openPanel(context, KEMONO_POST_URL);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await panel.getByRole('radio', { name: '1 link' }).click();
    const rows = panel.locator('.links-view .row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText('mega.nz');

    await rows.first().getByRole('button', { name: 'Copy' }).click();
    await expect(ui.getByText('Copied to clipboard')).toBeVisible();
    await expect.poll(clipboard).toBe('https://mega.nz/folder/abc#key');
    await rows.nth(1).getByRole('button', { name: 'Copy' }).click();
    await expect.poll(clipboard).toBe('cat123');
    await panel.getByRole('button', { name: 'Copy all' }).click();
    await expect
      .poll(async () => (await clipboard()).split(/\r?\n/))
      .toEqual(['https://mega.nz/folder/abc#key', 'Password: cat123']);

    const opened = context.waitForEvent('page');
    await rows.first().getByRole('button', { name: 'mega.nz' }).click();
    await expect(await opened).toHaveURL('https://mega.nz/folder/abc#key');
  });
});

// ----------------------------------------------------------- creator page

test.describe('a creator', () => {
  /** Serves Histy with MIXED_POSTS. */
  async function mixedCreator(context: BrowserContext): Promise<void> {
    await context.route(new RegExp(`^${API}/posts\\?`), (route) => json(route, MIXED_POSTS));
  }

  async function loadPosts(context: BrowserContext) {
    const opened = await openPanel(context, CREATOR_URL);
    await opened.panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(opened.panel.locator('.post-row').first()).toBeVisible();
    return opened;
  }

  test('shows the linked accounts and copes without pictures', async ({ context }) => {
    await context.route(`${API}/profile`, (route) =>
      json(route, {
        id: '2581747',
        name: 'Histy',
        service: 'patreon',
        updated: '2026-11-17T10:00:00',
      }),
    );
    await context.route(`${API}/links`, (route) =>
      json(route, [
        { id: '2581747', service: 'patreon', name: 'Histy' },
        { id: '42', service: 'fanbox', name: 'Histy on Fanbox' },
      ]),
    );
    await context.route(/pawchive\.pw\/(icons|banners)\//, (route) =>
      route.fulfill({ status: 404 }),
    );
    const { panel } = await openPanel(context, CREATOR_URL);
    await expect(panel.locator('.who')).toContainText('patreon, Pawchive, updated');
    await expect(panel.locator('.initials')).toHaveText('H');
    await expect(panel.locator('img.banner')).toBeHidden();
    // The account being looked at is not listed again.
    const linked = panel.locator('.linked-chip');
    await expect(linked).toHaveCount(1);
    await expect(linked).toContainText('Histy on Fanbox');
    await expect(linked).toHaveAttribute('href', `${SITE}/fanbox/user/42`);
  });

  test('stays in view when filtering shortens a list scrolled far down', async ({ context }) => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      ...POST,
      id: String(800000 + i),
      title: `Sketch ${i}`,
    }));
    await context.route(new RegExp(`^${API}/posts\\?`), (route) => json(route, many));
    const { panel } = await loadPosts(context);
    await panel.locator('.post-row').first().hover();
    const list = panel.locator('.list > div').first();
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(panel.getByText('Sketch 39')).toBeVisible();
    await panel.getByRole('searchbox', { name: 'Filter by title or ID' }).fill('Sketch 3');
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeLessThan(400);
    await expect(panel.getByText('Sketch 3', { exact: true })).toBeVisible();
  });

  test('without linked accounts to load is shown all the same', async ({ context }) => {
    await context.route(`${API}/links`, (route) => json(route, {}, 403));
    const refused = context.waitForEvent('response', (r) => r.url() === `${API}/links`);
    const { panel } = await openPanel(context, CREATOR_URL);
    await refused;
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await expect(panel.locator('.linked')).toHaveCount(0);
  });

  test('keeps the filter button lit while a filter applies', async ({ context }) => {
    await mixedCreator(context);
    const { panel } = await loadPosts(context);
    const rows = panel.locator('.post-row');
    await expect(rows).toHaveCount(4);
    // Each kind of file is counted; audio and documents go together.
    const untitled = rows.filter({ hasText: 'Untitled' });
    await expect(untitled.locator('.files')).toHaveText('2');

    const filters = panel.getByRole('button', { name: 'Filters' });
    await filters.click();
    await panel.locator('input[type="date"]').nth(1).pressSequentially('10312026');
    // Newer posts go; one without a date is not newer than anything.
    await expect(rows).toHaveCount(3);
    await panel.locator('input[type="date"]').nth(1).press('Delete');
    await panel.getByRole('checkbox', { name: 'Hide downloaded posts' }).click();
    await filters.click();
    await expect(filters).toHaveAttribute('aria-pressed', 'true');
    await filters.click();
    await panel.getByRole('checkbox', { name: 'Hide downloaded posts' }).click();
    await panel.getByRole('checkbox', { name: 'Only posts with files' }).click();
    await filters.click();
    await expect(filters).toHaveAttribute('aria-pressed', 'true');
    await filters.click();
    await panel.getByRole('checkbox', { name: 'Only posts with files' }).click();
    await filters.click();
    await expect(filters).not.toHaveAttribute('aria-pressed', 'true');
  });

  test('lets posts be picked with the keyboard, the box and Shift', async ({ context }) => {
    await mixedCreator(context);
    const { page, panel } = await loadPosts(context);
    const rows = panel.locator('.post-row');
    const summary = panel.locator('.summary');
    await expect(summary).toContainText('Posts selected: 4 of 4');

    await rows.nth(0).focus();
    await rows.nth(0).press('Space');
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'false');
    await rows.nth(0).press('Enter');
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'true');
    await rows.nth(0).press('a');
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'true');
    await rows.nth(0).getByRole('checkbox').click();
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'false');

    // Shift takes the whole range to what the clicked row becomes.
    await rows.nth(2).click({ modifiers: ['Shift'] });
    await expect(summary).toContainText('Posts selected: 1 of 4');
    await rows.nth(3).click();
    await rows.nth(1).click({ modifiers: ['Shift'] });
    await expect(summary).toContainText('Posts selected: 3 of 4');
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'false');

    // The link to a post is for opening it: it does not change the pick. It is
    // kept from leaving the page, to see what the row does.
    await page.evaluate(() =>
      document
        .querySelector('pawchive-downloader')!
        .shadowRoot!.addEventListener('click', (e) => e.preventDefault(), { capture: true }),
    );
    const open = rows.nth(1).getByRole('link', { name: 'Open post' });
    await expect(open).toHaveAttribute('href', `${CREATOR_URL}/post/900001`);
    await open.click();
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(summary).toContainText('Posts selected: 3 of 4');
  });

  test('can stop loading the post list', async ({ context }) => {
    const release = await holdRoute(context, `${API}/posts?o=0`);
    const { panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.getByText('Pages: 0, posts: 0')).toBeVisible();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByRole('button', { name: 'Load posts' })).toBeVisible();
    await expect(panel.getByText("Load this creator's post list")).toBeVisible();
    release();
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.locator('.summary')).toContainText('Posts selected: 2 of 2');
  });

  test('Escape empties the search first, and closing keeps posts, filters and picks', async ({
    context,
  }) => {
    await mixedCreator(context);
    const { page, ui, panel } = await loadPosts(context);
    await panel.locator('.post-row').first().click();
    const summary = await panel.locator('.summary').innerText();
    const search = panel.getByRole('searchbox', { name: 'Filter by title or ID' });
    await search.fill('zzz');
    await expect(panel.locator('.post-row')).toHaveCount(0);
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(panel.locator('.summary')).toHaveText(summary);
    await panel.getByRole('button', { name: 'Filters' }).click();
    await panel.getByText('Only posts with files').click();
    const only = panel.getByRole('checkbox', { name: 'Only posts with files' });
    await expect(only).not.toBeChecked();
    const picked = await panel.locator('.summary').innerText();

    await search.press('Escape');
    await expect(panel).toBeHidden();
    await ui.locator('.fab').click();
    await expect(panel.locator('.summary')).toHaveText(picked);
    if (!(await only.isVisible())) await panel.getByRole('button', { name: 'Filters' }).click();
    await expect(only).not.toBeChecked();
    // They are this creator's: a post in between does not lose them either.
    await page.evaluate((url) => history.pushState({}, '', url), POST_URL);
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Download this post');
    await page.evaluate((url) => history.pushState({}, '', url), CREATOR_URL);
    await expect(panel.locator('.summary')).toHaveText(picked);
  });

  test('in a low window the wheel reaches the posts and goes back up', async ({ context }) => {
    await mixedCreator(context);
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await page.setViewportSize({ width: 683, height: 384 });
    const load = panel.getByRole('button', { name: 'Load posts' });
    const view = panel.locator('.view');
    await view.hover();
    await page.mouse.wheel(0, 2000);
    await expect(load).toBeInViewport({ ratio: 0.95 });
    await load.click();
    await panel.locator('.search-row').hover();
    await page.mouse.wheel(0, 2000);
    await expect(panel.locator('.post-row').first()).toBeInViewport({ ratio: 0.95 });
    await panel.locator('.list').hover();
    await expect(async () => {
      await page.mouse.wheel(0, -1000);
      expect(await view.evaluate((e) => e.scrollTop)).toBe(0);
    }).toPass();
  });

  test('leaving while its posts still load gives them up', async ({ context }) => {
    const release = await holdRoute(context, `${API}/posts?o=0`);
    const { page, panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await expect(panel.getByText('Pages: 0, posts: 0')).toBeVisible();
    const givenUp = page.waitForEvent('requestfailed', (r) => r.url().includes('/posts?o=0'));
    await page.evaluate((url) => history.pushState({}, '', url), POST_URL);
    await givenUp;
    release();
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Download this post');
  });

  test('is queued once however fast either download button is clicked', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker, true);
    const { ui, panel } = await openPanel(context, CREATOR_URL);
    await expect(panel.getByRole('heading', { name: 'Histy' })).toBeVisible();
    await clickTwice(panel.getByRole('button', { name: 'Download all posts' }));
    await expect(ui.getByText('Queued every post from Histy')).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(1);

    await panel.getByRole('button', { name: 'Load posts' }).click();
    await clickTwice(panel.getByRole('button', { name: 'Download 2 posts' }));
    await expect(ui.getByText('Added 2 posts to the queue')).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(2);
    await expect(ui.getByText('This download is already in the queue.')).toHaveCount(0);
  });

  test('without a profile goes by its ID everywhere', async ({ context, worker }) => {
    await fakeDownloads(worker, true);
    await context.route(`${API}/profile`, (route) => json(route, {}, 404));
    const { ui, panel } = await openPanel(context, CREATOR_URL);
    await panel.getByRole('button', { name: 'Add to favorites' }).click();
    await expect
      .poll(() => localValue(worker, 'favorites'))
      .toEqual([expect.objectContaining({ kind: 'creator', title: '2581747' })]);
    await panel.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(ui.getByText('Watching 2581747')).toBeVisible();
    await panel.getByRole('button', { name: 'Download all posts' }).click();
    await expect(ui.getByText('Queued every post from 2581747')).toBeVisible();
    await panel.getByRole('button', { name: 'Load posts' }).click();
    await panel.getByRole('button', { name: 'Download 2 posts' }).click();
    await expect(jobCards(panel)).toHaveCount(2);
    await expect(jobCards(panel).locator('.title').first()).toHaveText('2581747');
  });

  test('is downloaded as previews when that is all there is', async ({ context, worker }) => {
    await fakeDownloads(worker);
    await setSettings(worker, { previewOnly: 'thumbnail' });
    await context.route(new RegExp(`^${API}/posts\\?`), (route) => json(route, [MIXED_POSTS[2]]));
    const { ui, panel } = await loadPosts(context);
    await panel.getByRole('button', { name: 'Download 1 post' }).click();
    await expect(ui.getByText('Added 1 post to the queue')).toBeVisible();
    await expectCompleted(panel);
  });
});

// ------------------------------------------------------ errors from the site

test.describe('when the site cannot give a post', () => {
  for (const { status, message } of [
    { status: 403, message: 'Access denied by the server (HTTP 403)' },
    { status: 418, message: 'The server answered HTTP 418' },
  ]) {
    test(`an answer of ${status} is explained`, async ({ context }) => {
      await context.route(`${API}/post/175580645`, (route) => json(route, {}, status));
      const { panel } = await openPanel(context, POST_URL);
      await expect(panel.getByText(message)).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByRole('button', { name: 'Retry' })).toBeVisible();
    });
  }

  test('one that never answers is given up on', async ({ context, extensionId }) => {
    await holdRoute(context, `${API}/post/175580645`);
    const page = await context.newPage();
    await page.goto(POST_URL);
    const world = await contentWorld(page, extensionId);
    // Half a minute of waiting, made short.
    await world.run(`(() => {
      const wait = window.setTimeout.bind(window);
      window.setTimeout = (run, ms, ...rest) => wait(run, ms === 30000 ? 300 : ms, ...rest);
    })()`);
    const { ui, panel } = panelOf(page);
    await ui.locator('button.fab').click();
    await expect(panel.getByText('The server took too long to answer')).toBeVisible();
  });

  test('a failure nobody planned for is shown in its own words', async ({
    context,
    extensionId,
  }) => {
    for (const [thrown, shown] of [
      ['new Error("The answer has no headers")', 'The answer has no headers'],
      ['"Something else broke"', 'Something else broke'],
    ] as const) {
      const page = await context.newPage();
      await page.goto(POST_URL);
      const world = await contentWorld(page, extensionId);
      // An answer that breaks while it is read, past what the panel expects.
      await world.run(`(() => {
        const real = window.fetch.bind(window);
        window.fetch = (input, init) => String(input).includes('/post/')
          ? Promise.resolve({ ok: false, status: 500, headers: { get() { throw ${thrown}; } } })
          : real(input, init);
      })()`);
      const { ui, panel } = panelOf(page);
      await ui.locator('button.fab').click();
      await expect(panel.getByText('Could not load this post')).toBeVisible();
      await expect(panel.getByText(shown, { exact: true })).toBeVisible();
      await page.close();
    }
  });
});

// ------------------------------------------------------- the desktop app

test.describe('with downloads sent to the desktop app', () => {
  test('a post goes to the app, and the browser takes over when it cannot', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, true);
    const app = await fakeApp(context);
    await setSettings(worker, { sendToApp: true });
    await paired(worker, app);
    const { page, ui, panel } = await openPanel(context, POST_URL);
    const download = panel.getByRole('button', { name: 'Download 5 files' });
    await download.click();
    await expect(ui.getByText('Sent to Pawchive Downloader')).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(0);

    await context.route('http://127.0.0.1:49517/v1/jobs', (route) =>
      route.fulfill({
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ jobId: 'app-1', duplicate: true }),
      }),
    );
    await download.click();
    await expect(ui.getByText('Pawchive Downloader already has this download')).toBeVisible();

    await context.unroute('http://127.0.0.1:49517/v1/jobs');
    // It took something, but did not say what: the browser must not do it, too.
    app.failWith['/v1/jobs'] = 200;
    await download.click();
    await expect(ui.getByText('did not say whether it took this download')).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(0);
    delete app.failWith['/v1/jobs'];

    app.running = false;
    await download.click();
    await expect(
      ui.getByText('Pawchive Downloader is not running, so the extension downloads it.'),
    ).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(1);

    app.running = true;
    app.token = 'e'.repeat(64);
    await download.click();
    await expect(ui.getByText('no longer knows this browser')).toBeVisible();

    await unanswered(page, extensionId, ['bridge:send']);
    await panel.getByRole('checkbox', { name: 'Save post text' }).click();
    await download.click();
    await expect(ui.getByText('Extension context invalidated')).toBeVisible();
    await expect(jobCards(panel)).toHaveCount(1);
  });

  test('a creator watched here is watched by the app too, when it can', async ({
    context,
    worker,
    extensionId,
  }) => {
    const app = await fakeApp(context);
    await setSettings(worker, { sendToApp: true });
    await paired(worker, app);
    const { page, ui, panel } = await openPanel(context, CREATOR_URL);
    const watch = panel.getByRole('button', { name: 'Watch', exact: true });
    const stop = panel.getByRole('button', { name: 'Watching' });
    const inApp = ui.getByText('Also watching in Pawchive Downloader');
    await watch.click();
    await expect(inApp).toBeVisible();
    await expect(inApp).toHaveCount(0, { timeout: 15_000 });

    app.running = false;
    await stop.click();
    await watch.click();
    await expect(stop).toBeVisible();
    await expect(inApp).toHaveCount(0);

    await unanswered(page, extensionId, ['bridge:watch']);
    await stop.click();
    await watch.click();
    await expect(stop).toBeVisible();
    await expect(inApp).toHaveCount(0);
  });
});

// --------------------------------------------------------------- messages

test.describe('what the panel says after queueing', () => {
  test('"View" opens the downloads, for a new job and for one already queued', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker, true);
    const { page, ui, panel } = await openPanel(context, POST_URL);
    const download = panel.getByRole('button', { name: 'Download 5 files' });
    const downloadsUrl = `chrome-extension://${extensionId}/options.html#downloads`;
    const toast = (text: string) => ui.locator('.toast').filter({ hasText: text });

    await download.click();
    const first = await dashboardOpenedBy(context, () =>
      toast('Added 5 files to the queue').getByRole('button', { name: 'View' }).click(),
    );
    await expect(first).toHaveURL(downloadsUrl);
    await first.close();
    await page.bringToFront();

    await download.click();
    const again = await dashboardOpenedBy(context, () =>
      toast('This download is already in the queue.').getByRole('button', { name: 'View' }).click(),
    );
    await expect(again).toHaveURL(downloadsUrl);
  });
});

// ----------------------------------------------------------- media servers

test.describe('before a Kemono download', () => {
  test('a check that cannot be made does not hold the download up', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    const { page, ui, panel } = await openPanel(context, KEMONO_POST_URL);
    await expect(panel.locator('.tile')).toHaveCount(5);
    await unanswered(page, extensionId, ['media:check']);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();
    await expect(ui.getByRole('dialog')).toHaveCount(0);
  });

  test('the shortcut pressed twice asks once', async ({ context, worker }) => {
    await fakeDownloads(worker);
    await context.route(/^https:\/\/kemono\.cr\/data\//, (route) => route.abort('timedout'));
    const { ui, panel } = await openPanel(context, KEMONO_POST_URL);
    await expect(panel.locator('.tile')).toHaveCount(5);
    const ask = () => tellTabs(worker, { type: 'panel:quick-download' }, 'https://kemono.cr/*');
    await ask();
    const dialog = ui.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await ask();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(jobCards(panel)).toHaveCount(0);
  });

  test('a newer question takes the place of one left unanswered', async ({
    context,
    worker,
    extensionId,
  }) => {
    await fakeDownloads(worker);
    await context.route(/^https:\/\/kemono\.cr\/data\//, (route) => route.abort('timedout'));
    await context.route('https://kemono.cr/api/v1/fanbox/user/9/post/78', (route) =>
      json(route, {
        post: {
          id: '78',
          user: '9',
          service: 'fanbox',
          title: 'The next set',
          file: { name: 'one.png', path: `/aa/bb/${'a'.repeat(64)}.png` },
          attachments: [],
        },
      }),
    );
    const { page, ui, panel } = await openPanel(context, KEMONO_POST_URL);
    // Counts the answers about the media server the page has had.
    const world = await contentWorld(page, extensionId);
    await world.run(`(() => {
      const runtime = (globalThis.browser ?? chrome).runtime;
      const send = runtime.sendMessage.bind(runtime);
      globalThis.__checked = 0;
      runtime.sendMessage = async (message, ...rest) => {
        const answer = await send(message, ...rest);
        if (message.type === 'media:check') globalThis.__checked++;
        return answer;
      };
    })()`);
    const checked = () => world.run('globalThis.__checked');
    const dialog = ui.getByRole('dialog', { name: 'Kemono cannot send full files right now' });
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    await expect(dialog).toBeVisible();
    // The site moves on to another post, where the shortcut asks for its files.
    await page.evaluate(() => history.pushState({}, '', '/fanbox/user/9/post/78'));
    await expect(panel.locator('.tile')).toHaveCount(1);
    await tellTabs(worker, { type: 'panel:quick-download' }, 'https://kemono.cr/*');
    await expect.poll(checked).toBe(2);
    await dialog.getByRole('button', { name: /Queue the full files/ }).click();
    // Only the newer one is queued.
    await expect(ui.getByText('Added 1 file to the queue')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(jobCards(panel)).toHaveCount(1);
  });

  test('full files can be queued although the media server is down', async ({
    context,
    worker,
  }) => {
    await fakeDownloads(worker);
    await context.route(/^https:\/\/kemono\.cr\/data\//, (route) => route.abort('timedout'));
    const { ui, panel } = await openPanel(context, KEMONO_POST_URL);
    await panel.getByRole('button', { name: 'Download 5 files' }).click();
    const dialog = ui.getByRole('dialog', { name: 'Kemono cannot send full files right now' });
    await dialog.getByRole('button', { name: /Queue the full files/ }).click();
    await expect(ui.getByText('Added 5 files to the queue')).toBeVisible();
    await expectCompleted(panel);
    const urls = (await recordedDownloads(worker)).map((d) => d.url);
    expect(urls.filter((u) => u.startsWith('https://kemono.cr/data/'))).toHaveLength(5);
  });
});
