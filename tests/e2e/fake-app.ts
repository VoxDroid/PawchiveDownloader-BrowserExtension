import { createHash } from 'node:crypto';
import type { BrowserContext, Worker } from '@playwright/test';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * A stand-in for the desktop app's bridge (see src/lib/bridge.ts), answering on
 * 127.0.0.1 like the real one. The tests never reach a real app.
 */
export interface FakeApp {
  /** Whether it answers at all. */
  running: boolean;
  port: number;
  version: string;
  /** What it says it can do beyond its version; none for one before 2.7.0. */
  features: string[];
  /** The code the app shows for pairing. */
  code: string;
  /** The token it hands out when paired, and the only one it accepts. */
  token: string;
  /** Its queue, as GET /v1/jobs lists it. */
  jobs: unknown[];
  /** Whether it has every download already. */
  duplicate: boolean;
  /**
   * This browser was removed in its settings: no proof and no call for its
   * token, until it pairs again.
   */
  forgot: boolean;
  /** So many favorites of a call it does not accept. */
  skips: number;
  /** Status to answer a path with instead, e.g. `{ '/v1/jobs': 500 }`. */
  failWith: Record<string, number>;
  /** What it was asked. */
  calls: Array<{ method: string; path: string; body: unknown }>;
}

export async function fakeApp(
  context: BrowserContext,
  overrides: Partial<FakeApp> = {},
): Promise<FakeApp> {
  const app: FakeApp = {
    running: true,
    port: 49517,
    version: '2.0.0',
    features: [],
    code: '123456',
    token: 'f'.repeat(64),
    jobs: [],
    duplicate: false,
    forgot: false,
    skips: 0,
    failWith: {},
    calls: [],
    ...overrides,
  };
  await context.route(/^http:\/\/127\.0\.0\.1:4951[789]\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!app.running || Number(url.port) !== app.port) return route.abort('connectionrefused');
    const reply = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        },
        body: JSON.stringify(body),
      });
    const body = request.postData() ? (request.postDataJSON() as unknown) : undefined;
    app.calls.push({ method: request.method(), path: url.pathname, body });
    const paired =
      !app.forgot && (await request.allHeaders()).authorization === `Bearer ${app.token}`;
    const forced = app.failWith[url.pathname];
    if (forced !== undefined) return reply({ error: 'forced' }, forced);
    if (url.pathname === '/v1/hello') {
      // From 2.5.0 on it proves that it knows the token.
      const nonce = url.searchParams.get('nonce');
      const proves = nonce !== null && !/^2\.[0-4]\./.test(app.version);
      return reply({
        app: 'Pawchive Downloader',
        version: app.version,
        paired,
        ...(app.features.length ? { features: app.features } : {}),
        ...(proves
          ? { proofs: app.forgot ? [] : [sha256(`${nonce}:${app.port}:${sha256(app.token)}`)] }
          : {}),
      });
    }
    if (url.pathname === '/v1/pair') {
      if ((body as { code: string }).code !== app.code) return reply({ error: 'bad-code' }, 401);
      app.forgot = false;
      return reply({ token: app.token });
    }
    if (!paired) return reply({ error: 'not-paired' }, 401);
    if (url.pathname === '/v1/jobs')
      return reply(
        request.method() === 'POST' ? { jobId: 'app-1', duplicate: app.duplicate } : app.jobs,
      );
    if (url.pathname === '/v1/watch') return reply({ added: true });
    if (url.pathname === '/v1/unwatch') return reply({ removed: true });
    if (url.pathname === '/v1/favorites') {
      const sent = (body as { favorites: unknown[] }).favorites.length;
      return reply({ added: sent - app.skips, ...(app.skips ? { skipped: app.skips } : {}) });
    }
    return reply({});
  });
  return app;
}

/** Pairs the extension with the fake app, as if the code had been typed in. */
export async function paired(worker: Worker, app: FakeApp): Promise<void> {
  await worker.evaluate(
    async (bridge) => {
      const { chrome } = globalThis as unknown as {
        chrome: { storage: { local: { set(items: object): Promise<void> } } };
      };
      await chrome.storage.local.set({ bridge });
    },
    { token: app.token, port: app.port, appVersion: app.version, pairedAt: Date.now() },
  );
}
