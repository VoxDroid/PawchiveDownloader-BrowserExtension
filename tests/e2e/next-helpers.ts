/**
 * What the flows of large files, watching in the app, site favorites and new
 * versions share.
 */
import type { BrowserContext, Page, Route, Worker } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fakeApp, type FakeApp } from './fake-app';
import { expect } from './fixtures';

// The `chrome` global of extension pages and the service worker, as far as
// these tests use it.
interface Store {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
declare const chrome: {
  storage: { sync: Store; local: Store };
  alarms: {
    get(name: string): Promise<unknown>;
    onAlarm: { dispatch(alarm: { name: string }): void };
  };
  contextMenus: { onClicked: { dispatch(info: object, tab?: object): void } };
  runtime: { sendMessage(message: unknown): Promise<unknown> };
};

export const SITE = 'https://pawchive.pw';
export const API = `${SITE}/api/v1/patreon/user/2581747`;
export const POST = JSON.parse(
  readFileSync(resolve('tests/fixtures/post-full.json'), 'utf8'),
) as Record<string, unknown>;

export const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

// ------------------------------------------------------------------ helpers

export async function backgroundReady(worker: Worker): Promise<void> {
  await expect
    .poll(() => worker.evaluate(async () => Boolean(await chrome.alarms.get('watch-check'))))
    .toBe(true);
}

export async function setSettings(worker: Worker, patch: Record<string, unknown>): Promise<void> {
  await backgroundReady(worker);
  await worker.evaluate(async (p) => {
    const { settings = {} } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...(settings as object), ...p } });
  }, patch);
}

export const local = (worker: Worker, key: string) =>
  worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);

export const setLocal = (worker: Worker, items: Record<string, unknown>) =>
  worker.evaluate((i) => chrome.storage.local.set(i), items);

export const alarm = (worker: Worker) =>
  worker.evaluate(() => chrome.alarms.onAlarm.dispatch({ name: 'auto-retry' }));

/** Stops the service worker as the browser does when it is idle. */
export async function stopWorker(
  context: BrowserContext,
  worker: Worker,
  page: Page,
): Promise<void> {
  // Gone with this worker: what tells it apart from the next one.
  await worker.evaluate(() => {
    (globalThis as unknown as { __old?: boolean }).__old = true;
  });
  const session = await context.newCDPSession(page);
  await session.send('ServiceWorker.enable');
  await session.send('ServiceWorker.stopAllWorkers');
  await session.detach();
}

export const dashboard = (extensionId: string, route: string) =>
  `chrome-extension://${extensionId}/options.html#${route}`;

export async function openDashboard(
  context: BrowserContext,
  extensionId: string,
  route: string,
  prepare?: (page: Page) => Promise<unknown>,
): Promise<Page> {
  const page = await context.newPage();
  await prepare?.(page);
  await page.goto(dashboard(extensionId, route));
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  return page;
}

export async function popupOver(
  context: BrowserContext,
  extensionId: string,
  url: string,
  prepare?: (page: Page) => Promise<unknown>,
): Promise<Page> {
  const site = await context.newPage();
  await site.goto(url);
  const popup = await context.newPage();
  await prepare?.(popup);
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await site.bringToFront();
  await popup.reload();
  return popup;
}

/** Answers some of the page's messages with a made up reply, or an error. */
export async function intercept(
  page: Page,
  rules: Record<string, { data?: unknown; fail?: string }>,
): Promise<void> {
  await page.addInitScript((initial) => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (message: unknown) => {
      const rule = initial[(message as { type: string }).type];
      if (!rule) return real(message);
      return rule.fail ? { ok: false, error: rule.fail } : { ok: true, data: rule.data };
    };
  }, rules);
}

/** Sends a request to the background as a page of the extension does. */
export async function send<T = unknown>(page: Page, type: string, body: object = {}): Promise<T> {
  const reply = (await page.evaluate(
    (message) => chrome.runtime.sendMessage(message),
    JSON.parse(JSON.stringify({ type, ...body })) as unknown,
  )) as { ok: boolean; data: T; error?: string };
  if (!reply.ok) throw new Error(`${type} failed: ${reply.error}`);
  return reply.data;
}

export const logs = async (page: Page) =>
  (await send<Array<{ message: string }>>(page, 'logs:list')).map((e) => e.message);

export const calls = (app: FakeApp, path: string) =>
  app.calls.filter((c) => c.path === path).map((c) => c.body);

export async function openPanel(context: BrowserContext, url: string) {
  const page = await context.newPage();
  await page.goto(url);
  const ui = page.locator('pawchive-downloader');
  const panel = ui.getByRole('complementary', { name: 'Pawchive Downloader' });
  await ui.locator('button.fab').click();
  await expect(panel).toBeVisible();
  return { page, ui, panel };
}

/** Makes some messages of the panel to the background fail. */
export async function unanswered(page: Page, extensionId: string, types: string[]): Promise<void> {
  await expect(page.locator('pawchive-downloader #pdl-shell')).toBeAttached();
  const cdp = await page.context().newCDPSession(page);
  const worlds: Array<{ id: number; origin: string }> = [];
  cdp.on('Runtime.executionContextCreated', (event) => worlds.push(event.context));
  await cdp.send('Runtime.enable');
  const world = worlds.find((w) => w.origin === `chrome-extension://${extensionId}`)!;
  await cdp.send('Runtime.evaluate', {
    contextId: world.id,
    expression: `(() => {
      const runtime = (globalThis.browser ?? chrome).runtime;
      const send = runtime.sendMessage.bind(runtime);
      runtime.sendMessage = (message, ...rest) =>
        ${JSON.stringify(types)}.includes(message.type)
          ? Promise.reject(new Error('Extension context invalidated.'))
          : send(message, ...rest);
    })()`,
  });
}

export const watched = (id: string, name: string, over: object = {}) => ({
  key: `patreon:${id}`,
  service: 'patreon',
  creatorId: id,
  name,
  addedAt: 1,
  lastCheckedAt: Date.now(),
  seenIds: ['1'],
  newPosts: [],
  error: null,
  autoDownload: false,
  ...over,
});

export const FEATURES = ['unwatch', 'favorites'];
export const newApp = (context: BrowserContext) =>
  fakeApp(context, { version: '2.7.0', features: FEATURES });
export const oldApp = (context: BrowserContext) => fakeApp(context, { version: '2.0.0' });
