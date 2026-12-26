/**
 * The shared parts of the interface, used as a person would on the pages that
 * show them: choice lists, tooltips, job cards, the live connection to the
 * background, and how the pages follow the system's settings.
 */
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { expect, POST_URL, test } from './fixtures';

declare const chrome: {
  runtime: {
    id: string | undefined;
    connect: (options: unknown) => unknown;
    getPlatformInfo: () => Promise<unknown>;
    sendMessage: (message: unknown) => Promise<unknown>;
    onConnect: { addListener(listener: (port: Port) => void): void };
  };
  storage: {
    sync: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
    local: { set(items: Record<string, unknown>): Promise<void> };
  };
  i18n: { getUILanguage: () => string };
};
interface Port {
  postMessage(message: unknown): void;
  disconnect(): void;
}

// ------------------------------------------------------------------ helpers

const extensionUrl = (extensionId: string, path: string) =>
  `chrome-extension://${extensionId}/${path}`;

async function openSettings(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(extensionUrl(extensionId, 'options.html#settings'));
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  return page;
}

const stored = (page: Page, key: string) =>
  page.evaluate(
    async (key) =>
      ((await chrome.storage.sync.get('settings')).settings as Record<string, unknown>)?.[key],
    key,
  );

async function setSettings(worker: Worker, patch: Record<string, unknown>): Promise<void> {
  await worker.evaluate(async (patch) => {
    const { settings = {} } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...(settings as object), ...patch } });
  }, patch);
}

const choice = (page: Page, name: string) => page.getByRole('combobox', { name });
const list = (page: Page, name: string) => page.getByRole('listbox', { name });
const active = (page: Page, name: string) => list(page, name).locator('.option.active');

const CONFLICT = 'If a file already exists';
const RETRIES = 'Retries per file';

// -------------------------------------------------------------- choice lists

test.describe('choice lists', () => {
  test('open with the mouse, pick a choice and keep it', async ({ context, extensionId }) => {
    const page = await openSettings(context, extensionId);
    const select = choice(page, CONFLICT);
    await select.click();
    await expect(list(page, CONFLICT)).toBeVisible();
    await expect(list(page, CONFLICT)).toBeFocused();
    await expect(active(page, CONFLICT)).toHaveText('Keep both (add a number)');

    const replace = list(page, CONFLICT).getByRole('option', { name: 'Replace it' });
    await replace.hover();
    await expect(replace).toHaveClass(/active/);
    await replace.click();
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await expect(select).toBeFocused();
    await expect(select).toHaveValue('overwrite');
    await expect.poll(() => stored(page, 'conflictAction')).toBe('overwrite');
  });

  test('the keys move through the list, pick and leave it', async ({ context, extensionId }) => {
    const page = await openSettings(context, extensionId);
    const select = choice(page, CONFLICT);
    const press = (key: string) => page.keyboard.press(key);
    await select.focus();

    await press('Enter');
    await expect(list(page, CONFLICT)).toBeVisible();
    await press('ArrowDown');
    await expect(active(page, CONFLICT)).toHaveText('Replace it');
    await press('End');
    await expect(active(page, CONFLICT)).toHaveText('Ask where to save');
    // It stops at the last one.
    await press('ArrowDown');
    await expect(active(page, CONFLICT)).toHaveText('Ask where to save');
    await press('Home');
    await press('ArrowUp');
    await expect(active(page, CONFLICT)).toHaveText('Keep both (add a number)');
    // A key that means nothing to the list changes nothing.
    await press('Shift');
    await expect(list(page, CONFLICT)).toBeVisible();
    await press('ArrowDown');
    await press('Enter');
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await expect(select).toHaveValue('overwrite');

    await press('Space');
    await press('ArrowDown');
    await press('Space');
    await expect(select).toHaveValue('prompt');

    // Escape leaves without a change.
    await press('F4');
    await press('Home');
    await press('Escape');
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await expect(select).toBeFocused();
    await expect(select).toHaveValue('prompt');

    // Tab moves on, and the list goes.
    await press('Alt+ArrowDown');
    await expect(list(page, CONFLICT)).toBeVisible();
    await press('Tab');
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await expect(select).toHaveValue('prompt');

    // Picking what is chosen already saves nothing.
    await select.focus();
    await press('Enter');
    await press('Enter');
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await expect(page.locator('.toast')).toHaveCount(0, { timeout: 10_000 });
  });

  test('typing goes to the choice that starts that way', async ({ context, extensionId }) => {
    const page = await openSettings(context, extensionId);
    await page.clock.install();
    await choice(page, RETRIES).focus();
    await page.keyboard.press('Enter');
    await expect(active(page, RETRIES)).toHaveText('5');
    await page.keyboard.press('1');
    await expect(active(page, RETRIES)).toHaveText('10');
    // Soon after, a second letter narrows it down.
    await page.keyboard.press('5');
    await expect(active(page, RETRIES)).toHaveText('15');
    // After a pause it starts over.
    await page.clock.fastForward(1000);
    await page.keyboard.press('2');
    await expect(active(page, RETRIES)).toHaveText('20');
    // Nothing starts with this: it stays.
    await page.clock.fastForward(1000);
    await page.keyboard.press('9');
    await expect(active(page, RETRIES)).toHaveText('20');
    // Shortcuts of the browser are left alone.
    await page.keyboard.press('Control+1');
    await expect(active(page, RETRIES)).toHaveText('20');
  });

  test('close on a click beside them, and when the window changes', async ({
    context,
    extensionId,
  }) => {
    const page = await openSettings(context, extensionId);
    const select = choice(page, CONFLICT);
    await select.click();
    await page.mouse.click(5, 5);
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await expect(select).toHaveValue('uniquify');

    await select.click();
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(list(page, CONFLICT)).toHaveCount(0);

    // So does leaving the window.
    await select.click();
    await page.evaluate(() => dispatchEvent(new Event('blur')));
    await expect(list(page, CONFLICT)).toHaveCount(0);

    // Only the main button opens them.
    await select.click({ button: 'right' });
    await expect(list(page, CONFLICT)).toHaveCount(0);
  });

  test('open upward near the bottom of the window', async ({ context, extensionId }) => {
    const page = await openSettings(context, extensionId);
    const select = choice(page, CONFLICT);
    await page.setViewportSize({ width: 1280, height: 320 });
    await select.evaluate((node) => node.scrollIntoView({ block: 'end' }));
    await select.click();
    const shown = list(page, CONFLICT);
    await expect(shown).toHaveClass(/up/);
    await expect
      .poll(async () => (await shown.boundingBox())!.y)
      .toBeLessThan((await select.boundingBox())!.y);
  });

  test('a phone keeps its own picker', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, 'userAgent', {
        get: () => 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0',
      }),
    );
    await page.goto(extensionUrl(extensionId, 'options.html#settings'));
    const select = choice(page, CONFLICT);
    await select.click();
    await expect(list(page, CONFLICT)).toHaveCount(0);
    // Close the browser's own picker, then try the keyboard.
    await page.keyboard.press('Escape');
    await select.focus();
    await page.keyboard.press('F4');
    await expect(list(page, CONFLICT)).toHaveCount(0);
    await select.selectOption('overwrite');
    await expect.poll(() => stored(page, 'conflictAction')).toBe('overwrite');
  });
});

// ------------------------------------------------------------------ tickboxes

test('a tickbox in the panel answers to the keyboard', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(POST_URL);
  const ui = page.locator('pawchive-downloader');
  await ui.locator('button.fab').click();
  const skip = ui.getByRole('checkbox', { name: /already have/i });
  const before = await skip.getAttribute('aria-checked');
  await skip.focus();
  await page.keyboard.press('Space');
  await expect(skip).not.toHaveAttribute('aria-checked', before!);
  await page.keyboard.press('Enter');
  await expect(skip).toHaveAttribute('aria-checked', before!);
  // Any other key leaves it as it is.
  await page.keyboard.press('x');
  await expect(skip).toHaveAttribute('aria-checked', before!);
});

// ------------------------------------------------------------------ segments

test.describe('segmented choices', () => {
  test('the arrow keys move between them and wrap around', async ({ context, extensionId }) => {
    const page = await openSettings(context, extensionId);
    const theme = page.getByRole('radiogroup', { name: 'Default format' });
    const chosen = theme.getByRole('radio', { checked: true });
    const first = await chosen.textContent();
    const count = await theme.getByRole('radio').count();
    await theme.focus();
    for (let i = 0; i < count; i++) await page.keyboard.press('ArrowRight');
    await expect(chosen).toHaveText(first!.trim());
    await page.keyboard.press('ArrowLeft');
    await expect(chosen).not.toHaveText(first!.trim());
    const now = await chosen.textContent();
    await page.keyboard.press('ArrowDown');
    await chosen.click();
    await expect(chosen).toHaveText(now!.trim());
  });

  test('labels that cannot fit shrink and switch to the narrow font', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    // Far longer than any translation: no size the labels may take holds them.
    await page.addInitScript(() =>
      addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = '[data-fit] { display: block; max-width: 8px; overflow: hidden }';
        document.head.append(style);
      }),
    );
    await page.goto(extensionUrl(extensionId, 'options.html#settings'));
    const theme = page.getByRole('radiogroup', { name: 'Default format' });
    await expect(theme).toHaveAttribute('data-narrow', '');
    await expect(theme.locator('[data-fit]').first()).toHaveAttribute('style', /font-size: 0\.6em/);
  });
});

// ------------------------------------------------------------------ tooltips

test.describe('tooltips', () => {
  const tip = (page: Page) => page.getByRole('tooltip', { includeHidden: true });

  async function openPopup(context: BrowserContext, extensionId: string): Promise<Page> {
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'popup.html'));
    await expect(page.getByRole('button', { name: 'Downloads', exact: true })).toBeVisible();
    return page;
  }

  test('the next one comes at once, and they go when the pointer or page moves', async ({
    context,
    extensionId,
  }) => {
    const page = await openPopup(context, extensionId);
    const downloads = page.getByRole('button', { name: 'Downloads', exact: true });
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await downloads.hover();
    await expect(tip(page)).toHaveClass(/visible/);
    await expect(tip(page)).toHaveText('Downloads');
    await settings.hover();
    await expect(tip(page)).toHaveText('Settings');
    await expect(tip(page)).toHaveClass(/glide/);

    await page.mouse.move(2, 300);
    await expect(tip(page)).not.toHaveClass(/visible/);

    for (const away of [
      () => page.evaluate(() => dispatchEvent(new Event('resize'))),
      () => page.evaluate(() => dispatchEvent(new Event('blur'))),
      () => page.evaluate(() => document.body.dispatchEvent(new Event('scroll'))),
      async () => {
        await page.mouse.down();
        await page.mouse.move(2, 300);
        await page.mouse.up();
      },
    ]) {
      await downloads.hover();
      await expect(tip(page)).toHaveClass(/visible/);
      await away();
      await expect(tip(page)).not.toHaveClass(/visible/);
      await page.mouse.move(2, 300);
    }
  });

  test('words that are cut off say themselves in full, others say nothing', async ({
    context,
    worker,
    extensionId,
  }) => {
    const long = 'A favorite with a very long title that no phone has the room to show';
    await worker.evaluate(
      async (titles) => {
        const favorites = titles.map((title, i) => ({
          key: `p:patreon:1:${i + 1}`,
          kind: 'post',
          service: 'patreon',
          creatorId: '1',
          postId: String(i + 1),
          title,
          note: '',
          addedAt: 2 - i,
        }));
        await chrome.storage.local.set({ favorites });
      },
      [long, 'Short'],
    );
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(extensionUrl(extensionId, 'options.html#favorites'));
    // (While the page is still settling, a tip goes away again.)
    await expect(async () => {
      await page.mouse.move(2, 2);
      await page.getByRole('link', { name: long }).hover();
      await expect(tip(page)).toHaveClass(/visible/, { timeout: 1000 });
    }).toPass();
    await expect(tip(page)).toHaveText(long);
    await page.getByRole('link', { name: 'Short' }).hover();
    await expect(tip(page)).not.toHaveClass(/visible/);
  });

  test('show for the keyboard and go with the focus', async ({ context, extensionId }) => {
    const page = await openPopup(context, extensionId);
    const downloads = page.getByRole('button', { name: 'Downloads', exact: true });
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      if (await downloads.evaluate((node) => node === document.activeElement)) break;
    }
    await expect(tip(page)).toHaveText('Downloads');
    await expect(tip(page)).toHaveClass(/visible/);
    await downloads.evaluate((node) => node.blur());
    await expect(tip(page)).not.toHaveClass(/visible/);
  });

  test('do not show when the pointer has left while they were being placed', async ({
    context,
    extensionId,
  }) => {
    const page = await openPopup(context, extensionId);
    // Leaves at the very moment the text is put in, before it is placed.
    await page.evaluate(() => {
      const tooltip = document.querySelector('[role="tooltip"]')!;
      new MutationObserver(() => {
        document.body.dispatchEvent(new Event('pointerover', { bubbles: true }));
        document.body.dataset.left = 'yes';
      }).observe(tooltip, { characterData: true, subtree: true, childList: true });
    });
    await page.getByRole('button', { name: 'Downloads', exact: true }).hover();
    await expect(page.locator('body')).toHaveAttribute('data-left', 'yes');
    await expect(tip(page)).not.toHaveClass(/visible/);
  });
});

// ------------------------------------------------------------------ job cards

interface FakeJob {
  id: string;
  title: string;
  status: string;
  [key: string]: unknown;
}

function job(id: string, over: Record<string, unknown> = {}, stats: object = {}): FakeJob {
  return {
    id,
    title: `Job ${id}`,
    subtitle: 'Histy',
    creator: { service: 'patreon', id: '1', name: 'Histy' },
    status: 'running',
    mode: 'files',
    createdAt: 1,
    postCount: 1,
    speed: 0,
    current: [],
    ...over,
    stats: {
      total: 4,
      done: 0,
      failed: 0,
      skipped: 0,
      cancelled: 0,
      active: 0,
      bytes: 0,
      totalBytes: 0,
      ...stats,
    },
  };
}

/**
 * Stands in for the background's live updates, so that a page can be shown
 * every state a job can be in.
 */
async function liveFeed(worker: Worker) {
  await worker.evaluate(() => {
    const g = globalThis as unknown as { __ports: Port[] };
    g.__ports = [];
    chrome.runtime.onConnect.addListener((port) => g.__ports.push(port));
  });
  const count = () =>
    worker.evaluate(() => (globalThis as unknown as { __ports: Port[] }).__ports.length);
  return {
    count,
    async send(message: unknown): Promise<void> {
      await expect.poll(count).toBeGreaterThan(0);
      await worker.evaluate((message) => {
        (globalThis as unknown as { __ports: Port[] }).__ports.at(-1)!.postMessage(message);
      }, message);
    },
    async drop(): Promise<void> {
      await worker.evaluate(() => {
        (globalThis as unknown as { __ports: Port[] }).__ports.at(-1)!.disconnect();
      });
    },
  };
}

const card = (page: Page, title: string) =>
  page.locator('article.job').filter({ has: page.locator('.title', { hasText: title }) });

test.describe('job cards', () => {
  test('say where each job stands', async ({ context, worker, extensionId }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    await feed.send({
      type: 'jobs',
      jobs: [
        job(
          'fast',
          { speed: 1_048_576, current: ['a.png', 'b.png'], mode: 'zip' },
          { done: 2, active: 2, bytes: 1_048_576, totalBytes: 4_194_304, partial: 0.5 },
        ),
        job('one', { speed: 10, current: ['only.png'], subtitle: '' }, { skipped: 1, active: 1 }),
        job('waiting', { status: 'queued', title: '' }),
        job('looking', { status: 'resolving', scan: { pages: 2, posts: 30 } }, { total: 0 }),
        job('held', { status: 'paused' }, { done: 1 }),
        job('some', { status: 'done' }, { done: 3, failed: 1 }),
        job('broken', { status: 'failed', error: 'Disk full' }, { failed: 4 }),
        job('empty', { status: 'done', error: 'nothing-found' }, { total: 0 }),
        job('stopped', { status: 'cancelled' }, { total: 0 }),
      ],
    });

    const fast = card(page, 'Job fast');
    await expect(fast.locator('.status')).toHaveText('Downloading');
    await expect(fast).toContainText('ZIP');
    await expect(fast.locator('.percent')).toHaveText('63%');
    await expect(fast.locator('.speed')).toHaveText('1.00 MB/s');
    await expect(fast).toContainText('left');
    await expect(fast).toContainText('a.png');
    await expect(fast).toContainText('+1');

    const one = card(page, 'Job one');
    await expect(one).toContainText('1 skipped');
    await expect(one).toContainText('only.png');
    await expect(one).not.toContainText('left');
    await expect(one.locator('.sub')).not.toContainText('/');

    await expect(card(page, 'Untitled').locator('.status')).toHaveText('Queued');
    await expect(card(page, 'Job looking')).toContainText('Pages: 2, posts found: 30');
    await expect(card(page, 'Job held').getByRole('button', { name: 'Resume' })).toBeVisible();
    await expect(card(page, 'Job some').locator('.status')).toHaveText('Completed with errors');
    await expect(card(page, 'Job broken')).toContainText('Disk full');
    await expect(card(page, 'Job empty')).toContainText(
      'No posts matched, so nothing was downloaded.',
    );
    await expect(card(page, 'Job stopped').getByRole('button', { name: 'Retry' })).toBeVisible();

    // The title opens what the job holds, and closes it again.
    await card(page, 'Job some').locator('button.title').click();
    await expect(card(page, 'Job some').locator('.details')).toBeVisible();
    await card(page, 'Job some').locator('button.title').click();
    await expect(card(page, 'Job some').locator('.details')).toHaveCount(0);

    // The menu shows how far the running ones are.
    await expect(page.getByRole('navigation')).toContainText('3 downloads running');
  });

  test('say which post of how many is being read', async ({ context, worker, extensionId }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    const scan = { pages: 1, posts: 300, matched: 0, read: 12, toRead: 300 };
    await feed.send({
      type: 'jobs',
      jobs: [job('long', { status: 'resolving', scan }, { total: 0 })],
    });
    await expect(card(page, 'Job long')).toContainText('Reading post 12 of 300');
  });

  test('move their bar while it is not known how long it takes', async ({
    context,
    worker,
    extensionId,
  }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    await feed.send({
      type: 'jobs',
      jobs: [job('looking', { status: 'resolving' }, { total: 0 })],
    });
    const fill = card(page, 'Job looking').locator('.indeterminate .fill');
    await expect(fill).toBeAttached();
    const places = new Set<number>();
    await expect
      .poll(async () => {
        places.add(await fill.evaluate((el) => Math.round(el.getBoundingClientRect().x)));
        return places.size;
      })
      .toBeGreaterThan(3);
  });

  test('the popup shows them in short', async ({ context, worker, extensionId }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'popup.html'));
    await feed.send({
      type: 'jobs',
      jobs: [
        job('small', { speed: 100, current: ['a.png'] }, { active: 4, bytes: 10, totalBytes: 100 }),
        job('over', { status: 'done' }, { done: 4 }),
      ],
    });
    await expect(card(page, 'Job small')).toHaveClass(/compact/);
    await expect(card(page, 'Job small')).not.toContainText('a.png');
    await expect(card(page, 'Job small').locator('button.title')).toHaveCount(0);
    await expect(card(page, 'Job over').locator('[role="progressbar"]')).toHaveCount(0);
  });

  test('the popup lists what is being downloaded before what waits', async ({
    context,
    worker,
    extensionId,
  }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'popup.html'));
    await feed.send({
      type: 'jobs',
      jobs: [
        job('over', { status: 'done', createdAt: 9 }),
        ...[2, 3, 4, 5].map((n) => job(`next${n}`, { status: 'queued', createdAt: n })),
        job('first', { createdAt: 1 }),
      ],
    });
    await expect(page.locator('article.job')).toHaveCount(4);
    await expect(page.locator('article.job').first()).toContainText('Job first');
    await expect(page.locator('article.job').nth(1)).toContainText('Job next5');
    await expect(page.getByText('1 running')).toBeVisible();
  });

  test('say why an action on a job failed, and keep few notes on screen', async ({
    context,
    worker,
    extensionId,
  }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.addInitScript(() => {
      const real = chrome.runtime.sendMessage.bind(chrome.runtime);
      let n = 0;
      chrome.runtime.sendMessage = (message: unknown) => {
        if ((message as { type: string }).type !== 'jobs:action') return real(message);
        n += 1;
        // Alternately the kind of failure the browser gives and a bare one.
        return Promise.reject(n % 2 ? new Error(`refused ${n}`) : `gone ${n}`);
      };
    });
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    await feed.send({ type: 'jobs', jobs: [job('x')] });
    const pause = card(page, 'Job x').getByRole('button', { name: 'Pause' });
    for (let i = 0; i < 5; i++) await pause.click();
    await expect(page.locator('.toast')).toHaveCount(4);
    await expect(page.locator('.toast').first()).toContainText('gone 2');
    await expect(page.locator('.toast').last()).toContainText('refused 5');
    // Errors stay longer than other notes, then go.
    await expect(page.locator('.toast')).toHaveCount(0, { timeout: 15_000 });
  });
});

// ------------------------------------------------------------ live connection

test.describe('the connection to the background', () => {
  const state = (page: Page) => page.getByRole('navigation');

  test('is made again when it drops, and unknown news is passed over', async ({
    context,
    worker,
    extensionId,
  }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    await expect(state(page)).toContainText('Connected');
    await feed.send({ type: 'something-new' });
    await feed.drop();
    await expect(state(page)).toContainText('Reconnecting');
    await expect(state(page)).toContainText('Connected');
    await expect.poll(feed.count).toBe(2);
  });

  test('brings new log lines to the open log', async ({ context, worker, extensionId }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#logs'));
    // The page listens once it has read the older lines, which nothing on it
    // tells: the news is sent until it shows.
    let id = 9000;
    await expect(async () => {
      await feed.send({
        type: 'log',
        entry: { id: ++id, at: 1, level: 'warn', scope: 'test', message: 'Fresh from the worker' },
      });
      await expect(page.locator('.console')).toContainText('Fresh from the worker', {
        timeout: 500,
      });
    }).toPass();
  });

  test('is tried again when the background cannot be reached', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const real = chrome.runtime.connect.bind(chrome.runtime);
      let tries = 0;
      chrome.runtime.connect = (options: unknown) => {
        if (++tries === 1) throw new Error('Could not establish connection');
        return real(options);
      };
    });
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    await expect(state(page)).toContainText('Connected');
  });

  test('is given up when the extension is gone', async ({ context, worker, extensionId }) => {
    const feed = await liveFeed(worker);
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#downloads'));
    await expect.poll(feed.count).toBe(1);
    // As after an update or a removal: the page lives on, but has no extension.
    await page.evaluate(() => {
      const api = globalThis as unknown as Record<'chrome' | 'browser', object | undefined>;
      for (const namespace of [api.chrome, api.browser])
        if (namespace) Object.defineProperty(namespace, 'runtime', { value: {} });
    });
    await feed.drop();
    await expect(state(page)).toContainText('Reconnecting');
    await page.waitForTimeout(1500);
    expect(await feed.count()).toBe(1);
    await expect(state(page)).toContainText('Reconnecting');
  });
});

// ------------------------------------------------------------ system settings

test.describe('following the system', () => {
  test('the system theme and high contrast take over at once', async ({
    context,
    worker,
    extensionId,
  }) => {
    await setSettings(worker, { theme: 'system', look: 'sketchbook' });
    const page = await context.newPage();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(extensionUrl(extensionId, 'options.html#about'));
    const html = page.locator('html');
    await expect(html).toHaveAttribute('data-look', 'sketchbook');
    // High contrast paints its own colors: the hand-drawn look steps aside.
    await page.emulateMedia({ colorScheme: 'dark', forcedColors: 'active' });
    await expect(html).not.toHaveAttribute('data-look', 'sketchbook');
    await expect(html).toHaveAttribute('data-theme', 'midnight');
    await page.emulateMedia({ colorScheme: 'light', forcedColors: 'active' });
    await expect(html).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'light', forcedColors: 'none' });
    await expect(html).toHaveAttribute('data-look', 'sketchbook');
  });

  test('high contrast shows the focus and the state of a switch', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.emulateMedia({ forcedColors: 'active' });
    await page.goto(extensionUrl(extensionId, 'options.html#settings'));
    await expect(page.locator('.switch').first()).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.locator(':focus-visible')).toHaveCSS('outline-style', 'solid');
    const knob = page.locator('.switch .thumb').first();
    const [color, behind] = await knob.evaluate((e) => [
      getComputedStyle(e).backgroundColor,
      getComputedStyle(e.parentElement!).backgroundColor,
    ]);
    expect(color).not.toBe(behind);
  });

  test('the browser language is used when the extension cannot say its own', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.addInitScript(() => {
      chrome.i18n.getUILanguage = () => {
        throw new Error('Not available');
      };
      Object.defineProperty(Navigator.prototype, 'language', { get: () => 'de-DE' });
    });
    await page.goto(extensionUrl(extensionId, 'options.html#settings'));
    await expect(page.locator('html')).toHaveAttribute('lang', /^de/);
    await expect(page.getByRole('heading', { level: 1, name: 'Einstellungen' })).toBeVisible();
  });

  test('a page opens even when its font cannot be loaded', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.addInitScript(() => {
      document.fonts.load = () => Promise.reject(new DOMException('No font', 'NetworkError'));
    });
    await page.goto(extensionUrl(extensionId, 'options.html#settings'));
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  });
});

// ------------------------------------------------------------------ pictures

test.describe('creator pictures', () => {
  test('show initials when a picture is missing, and a mark for a name without any', async ({
    context,
    extensionId,
  }) => {
    await context.route(/pawchive\.pw\/icons\//, (route) => route.fulfill({ status: 404 }));
    const page = await context.newPage();
    await page.goto(extensionUrl(extensionId, 'options.html#watchlist'));
    for (const [creatorId, name] of [
      ['501', 'Ann Lee (art)'],
      ['502', '★ !!!'],
    ]) {
      await page.evaluate((message) => chrome.runtime.sendMessage(message), {
        type: 'watch:add',
        service: 'patreon',
        creatorId,
        name,
      });
    }
    await page.reload();
    const avatar = (name: string) =>
      page.locator('article.card').filter({ hasText: name }).locator('.avatar').first();
    await expect(avatar('Ann Lee')).toHaveText('AL');
    await expect(avatar('★ !!!')).toHaveText('?');
  });
});

// ------------------------------------------------------------ narrow windows

test('no page is wider than a narrow window, in any language', async ({
  context,
  worker,
  extensionId,
}) => {
  test.slow();
  const long = 'Donaudampfschifffahrtsgesellschaftskapitän'.repeat(4);
  await worker.evaluate(async (long) => {
    const entry = {
      key: 'patreon:501',
      service: 'patreon',
      creatorId: '501',
      name: long,
      addedAt: 1,
      lastCheckedAt: 2,
      seenIds: [],
      newPosts: [{ id: '9', title: long, published: '2026-11-16T10:00:00', files: 9 }],
      error: long,
      autoDownload: false,
    };
    await chrome.storage.local.set({ watchlist: [entry] });
  }, long);
  const page = await context.newPage();
  await page.setViewportSize({ width: 360, height: 640 });
  const wider: string[] = [];
  for (const language of ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt_BR', 'ru', 'zh_CN']) {
    await setSettings(worker, { language });
    await page.goto('about:blank');
    for (const route of [
      'downloads',
      'history',
      'watchlist',
      'favorites',
      'settings',
      'logs',
      'about',
    ]) {
      await page.goto(extensionUrl(extensionId, `options.html#${route}`));
      const tab = page.locator(`nav a[href="#${route}"][aria-current="page"]`);
      await expect(tab).toBeVisible();
      if (route === 'watchlist') await expect(page.locator('article.card .error')).toHaveText(long);
      const width = await page.evaluate(() =>
        Math.max(
          document.documentElement.scrollWidth,
          ...[...document.querySelectorAll('.layout, main')].map((e) => e.scrollWidth),
        ),
      );
      if (width > 360) wider.push(`${language} ${route}: ${width}`);
    }
  }
  expect(wider).toEqual([]);
});

/** As Android does with its text size: every font size, whatever set it. */
const largeText = (page: Page, times: number) =>
  page.evaluate((times) => {
    const all = [...document.querySelectorAll<HTMLElement>('body *')].filter((e) => e.style);
    const sizes = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
    all.forEach((e, i) => e.style.setProperty('font-size', `${sizes[i]! * times}px`, 'important'));
  }, times);

/** Words and buttons that reach past a side of the window and cannot be scrolled to. */
const offScreen = (page: Page) =>
  page.evaluate(() => {
    const scrolls = (el: Element) => {
      for (let at = el.parentElement; at && at !== document.body; at = at.parentElement)
        if (/auto|scroll/.test(getComputedStyle(at).overflowX) && at.scrollWidth > at.clientWidth)
          return !at.matches('main, .layout, #app, .popup, .queues');
      return false;
    };
    return [...document.querySelectorAll('button, a, input, h1, h2, h3, .title, .name, .sub')]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 1 && (box.right > innerWidth + 1 || box.left < -1) && !scrolls(el);
      })
      .map((el) => `${el.tagName}.${el.className} ${el.textContent?.trim().slice(0, 30)}`);
  });

test('long names stay on a phone screen in the history, the favorites and the popup', async ({
  context,
  worker,
  extensionId,
}) => {
  test.slow();
  const long = 'Donaudampfschifffahrtsgesellschaftskapitän'.repeat(4);
  const page = await context.newPage();
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(extensionUrl(extensionId, 'options.html#history'));
  await page.evaluate(async (long) => {
    const entries = [1, 2].map((n) => ({
      id: `e${n}`,
      title: long,
      subtitle: long,
      creator: { service: 'patreon', id: '501', name: long },
      mode: 'individual',
      status: 'partial',
      createdAt: 1,
      finishedAt: 2,
      postCount: 1,
      files: { done: 1, failed: 1, skipped: 0 },
      bytes: 2048,
      folder: `Pawchive/${long}`,
      refs: [{ service: 'patreon', creatorId: '501', postId: String(n) }],
      errors: [`${long}: HTTP 404`],
    }));
    const backup = { format: 'pawchive-downloader-extension-backup', version: 1, history: entries };
    await chrome.runtime.sendMessage({ type: 'backup:restore', text: JSON.stringify(backup) });
    await chrome.runtime.sendMessage({
      type: 'favorites:import',
      text: `https://pawchive.pw/patreon/user/501\t${long}\n`,
    });
  }, long);

  for (const times of [1, 1.5]) {
    for (const route of ['history', 'favorites']) {
      await page.goto('about:blank');
      await page.goto(extensionUrl(extensionId, `options.html#${route}`));
      await expect(page.getByText(long).first()).toBeVisible();
      await largeText(page, times);
      expect(await offScreen(page), `${route}, text ${times}`).toEqual([]);
      const width = await page.evaluate(() =>
        Math.max(
          document.documentElement.scrollWidth,
          ...[...document.querySelectorAll('.layout, main')].map((e) => e.scrollWidth),
        ),
      );
      expect(width, `${route}, text ${times}`).toBeLessThanOrEqual(360);
    }
  }

  // The popup of a phone fills the screen.
  const feed = await liveFeed(worker);
  await context.route(/^https:\/\/pawchive\.pw\/patreon\/user\/501$/, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<title>${long}</title>` }),
  );
  const site = await context.newPage();
  await site.goto('https://pawchive.pw/patreon/user/501');
  const popup = await context.newPage();
  await popup.addInitScript(() => {
    chrome.runtime.getPlatformInfo = async () => ({ os: 'android' });
  });
  await popup.setViewportSize({ width: 360, height: 640 });
  await popup.goto(extensionUrl(extensionId, 'popup.html'));
  await site.bringToFront();
  await popup.reload();
  await expect(popup.locator('.ctx-title')).toHaveText(long);
  await feed.send({
    type: 'jobs',
    jobs: [job('long', { title: long, subtitle: long, current: [long] }, { active: 1 })],
  });
  await expect(popup.locator('article.job')).toHaveCount(1);
  for (const times of [1, 1.5]) {
    if (times > 1) await largeText(popup, times);
    expect(await offScreen(popup), `popup, text ${times}`).toEqual([]);
    expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );
  }
});
