import { test as base, chromium, type BrowserContext, type Worker } from '@playwright/test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Recorder, RECORDING_ARGS } from './recorder';

/** Set by `pnpm test:e2e:coverage`: record which code of the extension runs. */
const RECORD = Boolean(process.env.COVERAGE);
const EXTENSION = resolve(RECORD ? '.output/chrome-mv3-coverage' : '.output/chrome-mv3');
const FIXTURES = resolve('tests/fixtures');
// No name resolves and no proxy is used, so whatever a test does not fake fails
// instead of reaching a real site. Tabs the extension opens can get past the
// faked routes.
const OFFLINE = ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'];
// The service worker's `chrome` global, as far as these tests use it.
declare const chrome: { downloads: { download: (options: unknown) => Promise<number> } };

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

export const POST_URL = 'https://pawchive.pw/patreon/user/2581747/post/175580645';
export const CREATOR_URL = 'https://pawchive.pw/patreon/user/2581747';

function postPage(title: string): string {
  return `<!doctype html><html><head><title>${title} | Pawchive</title></head><body><main><h1>${title}</h1><p>Mock page</p></main></body></html>`;
}

function creatorPage(): string {
  const cards = [175580645, 175180194, 175000001]
    .map(
      (
        id,
      ) => `<article class="post-card" data-id="${id}" data-service="patreon" data-user="2581747">
        <a href="/patreon/user/2581747/post/${id}"><header class="post-card__header">Post ${id}</header></a>
      </article>`,
    )
    .join('');
  return `<!doctype html><html><head><title>Posts of Histy | Pawchive</title></head><body><main>${cards}</main></body></html>`;
}

/** Serves a small, fake Pawchive so tests never touch the real site. */
async function mockSite(context: BrowserContext): Promise<void> {
  const post = JSON.parse(readFileSync(join(FIXTURES, 'post-full.json'), 'utf8'));
  await context.route(/^https:\/\/([a-z0-9]+\.)?pawchive\.pw\//, async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.hostname !== 'pawchive.pw')
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    if (url.pathname.endsWith('/profile'))
      return json({ id: '2581747', name: 'Histy', service: 'patreon' });
    if (url.pathname.endsWith('/posts')) {
      // Pawchive's lists write a post's tags as one string.
      const listed = { ...post, tags: '{mod,re4}' };
      const offset = Number(url.searchParams.get('o') ?? 0);
      return json(
        offset > 0
          ? []
          : [
              listed,
              { ...listed, id: '175180194', title: 'Second post' },
              { ...listed, id: '175000001', title: 'Text only', file: {}, attachments: [] },
            ],
      );
    }
    if (url.pathname.startsWith('/api/v1/')) return json(post);
    if (url.pathname.startsWith('/icons/') || url.pathname.startsWith('/banners/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    }
    if (url.pathname.includes('/post/'))
      return route.fulfill({ status: 200, contentType: 'text/html', body: postPage(post.title) });
    if (url.pathname === '/patreon/user/2581747')
      return route.fulfill({ status: 200, contentType: 'text/html', body: creatorPage() });
    return route.fulfill({ status: 200, contentType: 'text/html', body: postPage('Pawchive') });
  });
}

export const KEMONO_POST_URL = 'https://kemono.cr/fanbox/user/9/post/77';

/** A fake Kemono: posts wrapped in { post }, files without a media server. */
async function mockKemono(context: BrowserContext): Promise<void> {
  const base = JSON.parse(readFileSync(join(FIXTURES, 'post-full.json'), 'utf8'));
  const strip = (f: { server?: string } | null) => {
    if (!f) return f;
    const { server: _server, ...rest } = f;
    return rest;
  };
  const post = {
    ...base,
    id: '77',
    user: '9',
    service: 'fanbox',
    title: 'Kemono set',
    content: '<p>Full set: https://mega.nz/folder/abc#key</p><p>Password: cat123</p>',
    file: strip(base.file),
    attachments: (base.attachments ?? []).map(strip),
  };
  await context.route(/^https:\/\/([a-z0-9]+\.)?kemono\.cr\//, async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.hostname !== 'kemono.cr' || url.pathname.startsWith('/data/'))
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    if (url.pathname.endsWith('/profile'))
      return json({ id: '9', name: 'Kemo', service: 'fanbox' });
    if (url.pathname.endsWith('/links')) return json([]);
    if (url.pathname.startsWith('/api/v1/')) return json({ post });
    return route.fulfill({ status: 200, contentType: 'text/html', body: postPage('Kemono set') });
  });
}

/**
 * A fresh install opens its welcome page in front, some time after the start.
 * The tabs tested would stay behind it, where the browser draws them once a
 * second.
 */
async function closeWelcome(context: BrowserContext): Promise<void> {
  const welcome = () => context.pages().find((p) => p.url().endsWith('/options.html#about'));
  const opened = expect.poll(() => Boolean(welcome()), { timeout: 15_000 }).toBe(true);
  // A recorded extension starts paused, until the recorder listens: on a busy
  // computer the browser may drop the news of the installation meanwhile.
  await (RECORD ? opened.catch(() => undefined) : opened);
  await welcome()?.close();
}

export interface Fixtures {
  context: BrowserContext;
  worker: Worker;
  extensionId: string;
}

export const test = base.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern
  context: async ({}, use) => {
    const profile = mkdtempSync(join(tmpdir(), 'pdl-e2e-'));
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      viewport: { width: 1280, height: 900 },
      executablePath: process.env.PDL_BROWSER || undefined,
      channel: process.env.PDL_BROWSER ? undefined : 'chromium',
      // A recorded run loads the extension itself, once it is listening.
      args: [
        ...OFFLINE,
        ...(RECORD
          ? RECORDING_ARGS
          : [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`]),
      ],
      ignoreDefaultArgs: RECORD ? ['--disable-extensions'] : [],
    });
    const recorder = RECORD ? await Recorder.start(context, profile, EXTENSION) : null;
    await mockSite(context);
    await mockKemono(context);
    // A desktop app running on this machine stays out of the tests; fake-app.ts
    // puts a fake one in its place.
    await context.route(/^http:\/\/127\.0\.0\.1:4951[789]\//, (route) =>
      route.abort('connectionrefused'),
    );
    await closeWelcome(context);
    await use(context);
    await recorder?.save();
    await context.close();
  },
  worker: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    worker ??= await context.waitForEvent('serviceworker');
    // Record downloads instead of writing files.
    await worker.evaluate(() => {
      const calls: unknown[] = [];
      (globalThis as unknown as { __downloads: unknown[] }).__downloads = calls;
      chrome.downloads.download = (options: unknown) => {
        calls.push(options);
        return Promise.resolve(calls.length + 1000);
      };
    });
    await use(worker);
  },
  extensionId: async ({ worker }, use) => {
    await use(new URL(worker.url()).host);
  },
});

export const expect = test.expect;

export async function recordedDownloads(
  worker: Worker,
): Promise<Array<{ url: string; filename: string }>> {
  return worker.evaluate(
    () =>
      (globalThis as unknown as { __downloads: Array<{ url: string; filename: string }> })
        .__downloads,
  );
}
