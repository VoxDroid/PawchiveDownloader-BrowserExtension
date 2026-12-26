import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, PawchiveClient } from '../../src/lib/pawchive/client';
import { SiteLimiter } from '../../src/lib/net/limiter';
import full from '../fixtures/post-full.json';
import { FakeClock } from '../helpers/fake-clock';

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function setup(responses: Array<Response | Error>) {
  const clock = new FakeClock();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  });
  const limiter = new SiteLimiter({ clock, policy: { resumeSpreadMs: 0 } });
  const client = new PawchiveClient({
    fetch: fetchImpl as unknown as typeof fetch,
    clock,
    limiter,
    minIntervalMs: 0,
    maxRetries: 2,
  });
  return { client, calls, clock };
}

async function settle<T>(promise: Promise<T>, clock: FakeClock): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => (done = true));
  for (let i = 0; i < 200 && !done; i++) await clock.advance(1000);
  return tracked;
}

describe('PawchiveClient', () => {
  it('fetches and normalizes a post, asking for JSON the way the site expects', async () => {
    const { client, calls, clock } = setup([json(full)]);
    const post = await settle(client.getPost('patreon', '2581747', '175580645'), clock);
    expect(post.files).toHaveLength(5);
    expect(calls[0]!.url).toBe('https://pawchive.pw/api/v1/patreon/user/2581747/post/175580645');
    expect((calls[0]!.init!.headers as Record<string, string>).Accept).toBe('text/css');
  });

  it('accepts Kemono style wrapped posts', async () => {
    const { client, clock } = setup([json({ post: full })]);
    const post = await settle(client.getPost('patreon', '2581747', '175580645'), clock);
    expect(post.id).toBe('175580645');
  });

  it('rejects unexpected shapes', async () => {
    const { client, clock } = setup([json({ error: 'x' }), json('not json at all'), json({})]);
    await expect(settle(client.getPost('a', 'b', 'c'), clock)).rejects.toBeInstanceOf(ApiError);
    await expect(settle(client.getPost('a', 'b', 'c'), clock)).rejects.toThrow(/JSON/);
    await expect(settle(client.getCreatorPage('a', 'b'), clock)).rejects.toThrow(/Unexpected/);
  });

  it('retries server errors and network failures, then gives up', async () => {
    const { client, calls, clock } = setup([json('', 502), new TypeError('offline'), json(full)]);
    const retries: string[] = [];
    (client as unknown as { onRetry: (i: { reason: string }) => void }).onRetry = (i) =>
      retries.push(i.reason);
    await settle(client.getPost('patreon', '1', '2'), clock);
    expect(calls).toHaveLength(3);
    expect(retries).toEqual(['HTTP 502', 'network']);

    const failing = setup([json('', 500), json('', 500), json('', 500)]);
    const error = await settle(failing.client.getPost('a', 'b', 'c'), failing.clock).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(500);

    const offline = setup([new TypeError('x'), new TypeError('x'), new TypeError('x')]);
    const netError = await settle(offline.client.getPost('a', 'b', 'c'), offline.clock).catch(
      (e) => e,
    );
    expect(netError.status).toBe(0);
  });

  it('gives up after one retry offline when someone waits on the page', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const client = new PawchiveClient({
      fetch: (async () => {
        calls += 1;
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch,
      clock,
      limiter: new SiteLimiter({ clock, policy: { resumeSpreadMs: 0 } }),
      minIntervalMs: 0,
      maxNetworkRetries: 1,
    });
    const started = clock.now();
    const error = await settle(client.getPost('a', 'b', 'c'), clock).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.unreachable).toBe(true);
    expect(calls).toBe(2);
    // One backoff of at most two seconds, not the downloads' long wait.
    expect(clock.now() - started).toBeLessThanOrEqual(3000);
  });

  it('waits out rate limits without spending retries', async () => {
    const { client, calls, clock } = setup([
      json('', 429, { 'Retry-After': '3' }),
      json('', 429, { 'Retry-After': '3' }),
      json('', 429, { 'Retry-After': '3' }),
      json(full),
    ]);
    await settle(client.getPost('patreon', '1', '2'), clock);
    expect(calls).toHaveLength(4);
    expect(clock.now()).toBeGreaterThanOrEqual(9000);
  });

  it('does not retry client errors', async () => {
    const { client, calls, clock } = setup([json({ error: 'not found' }, 404)]);
    const error = await settle(client.getPost('a', 'b', 'c'), clock).catch((e) => e);
    expect(error.notFound).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('pages through a creator until a short page', async () => {
    const page = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...full,
        id: String(start + i),
        attachments: [],
      }));
    const { client, calls, clock } = setup([
      json(page(0, 50)),
      json(page(50, 50)),
      json(page(100, 7)),
    ]);
    const progress: number[] = [];
    const posts = await settle(
      client.getAllCreatorPosts('patreon', '1', { onProgress: (p) => progress.push(p.posts) }),
      clock,
    );
    expect(posts).toHaveLength(107);
    expect(progress).toEqual([50, 100, 107]);
    expect(calls.map((c) => new URL(c.url).searchParams.get('o'))).toEqual(['0', '50', '100']);
  });

  it('stops paging early when asked to', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({ ...full, id: String(i) }));
    const { client, calls, clock } = setup([json(page), json(page)]);
    const posts = await settle(
      client.getAllCreatorPosts('patreon', '1', { stopWhen: () => true }),
      clock,
    );
    expect(posts).toHaveLength(50);
    expect(calls).toHaveLength(1);
    const limited = setup([json(page)]);
    expect(
      await settle(limited.client.getAllCreatorPosts('p', '1', { maxPosts: 10 }), limited.clock),
    ).toHaveLength(10);
  });

  it('loads profiles, recent posts and relay links', async () => {
    const { client, clock } = setup([
      json({ id: '1', name: 'Histy', service: 'patreon' }),
      json([full]),
      json({}),
      new Response(
        '<a href="https://t1.pawchive.pw/f/a/b.zip?e=9999999999&s=1" download="b.zip">b</a>',
      ),
    ]);
    expect((await settle(client.getCreator('patreon', '1'), clock)).name).toBe('Histy');
    expect(await settle(client.getRecentPosts(), clock)).toHaveLength(1);
    expect(await settle(client.getRecentPosts(), clock)).toEqual([]);
    const index = await settle(client.getRelayIndex('patreon', '1', '2'), clock);
    expect(index.byName.get('b.zip')).toBeTruthy();
  });

  it('lists each linked account once and skips broken entries', async () => {
    const { client, clock } = setup([
      json([
        { id: '5', service: 'fanbox', name: 'Cat' },
        { id: 5, service: 'fanbox', name: 'Cat again' },
        null,
        { service: 'gumroad' },
        { id: '6', service: 7 },
        { id: '6', service: 'gumroad' },
      ]),
    ]);
    const linked = await settle(client.getLinkedAccounts('patreon', '1'), clock);
    expect(linked.map((a) => `${a.service}:${a.id}`)).toEqual(['fanbox:5', 'gumroad:6']);
  });

  it('skips a broken post without ending the paging early', async () => {
    const page = (start: number) =>
      Array.from({ length: 50 }, (_, i) =>
        i === 3 ? { junk: true } : { ...full, id: String(start + i), attachments: [] },
      );
    const { client, calls, clock } = setup([json(page(0)), json([{ ...full, id: '999' }])]);
    const posts = await settle(client.getAllCreatorPosts('patreon', '1'), clock);
    expect(posts).toHaveLength(50);
    expect(calls).toHaveLength(2);
  });

  it('gives up on a site that never answers, and says so', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const client = new PawchiveClient({
      fetch: ((_: unknown, init?: RequestInit) => {
        calls += 1;
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          ),
        );
      }) as unknown as typeof fetch,
      clock,
      limiter: new SiteLimiter({ clock, policy: { resumeSpreadMs: 0 } }),
      minIntervalMs: 0,
      maxRetries: 1,
      timeoutMs: 30_000,
    });
    const error = await settle(client.getPost('a', 'b', 'c'), clock).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.timedOut).toBe(true);
    expect(calls).toBe(2);
  });

  it('says at once that a page took too long when asked not to wait again', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const client = new PawchiveClient({
      fetch: ((_: unknown, init?: RequestInit) => {
        calls += 1;
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          ),
        );
      }) as unknown as typeof fetch,
      clock,
      limiter: new SiteLimiter({ clock, policy: { resumeSpreadMs: 0 } }),
      minIntervalMs: 0,
      maxRetries: 2,
      maxNetworkRetries: 1,
      timeoutMs: 30_000,
      retryTimeouts: false,
    });
    const started = clock.now();
    const error = await settle(client.getPost('a', 'b', 'c'), clock).catch((e) => e);
    expect(error.timedOut).toBe(true);
    expect(calls).toBe(1);
    expect(clock.now() - started).toBeLessThanOrEqual(31_000);
  });

  it('tries again when the connection drops in the middle of an answer', async () => {
    const broken = new Response('{"id":');
    Object.defineProperty(broken, 'text', {
      value: () => Promise.reject(new TypeError('network')),
    });
    const { client, calls, clock } = setup([broken, json(full)]);
    expect((await settle(client.getPost('patreon', '1', '2'), clock)).id).toBe('175580645');
    expect(calls).toHaveLength(2);
  });

  it('stops when aborted', async () => {
    const { client, clock } = setup([json(full)]);
    const controller = new AbortController();
    controller.abort();
    await expect(settle(client.getPost('a', 'b', 'c', controller.signal), clock)).rejects.toThrow();
  });
});

describe('PawchiveClient: lists under a creator', () => {
  const page = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ ...full, id: String(start + i), attachments: [] }));

  it('reads comments and announcements, leaving out what is not one', async () => {
    const { client, calls, clock } = setup([
      json([{ id: 1, commenter_name: 'Ann', content: 'Hi' }, null, 'x']),
      json([{ content: 'Away', added: '2026-05-01T00:00:00' }, 7]),
    ]);
    const comments = await settle(client.getComments('patreon', '1', '2'), clock);
    expect(comments).toEqual([
      { id: '1', parentId: null, author: 'Ann', content: 'Hi', published: null },
    ]);
    const announcements = await settle(client.getAnnouncements('patreon', '1'), clock);
    expect(announcements).toEqual([{ content: 'Away', published: '2026-05-01T00:00:00' }]);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/v1/patreon/user/1/post/2/comments',
      '/api/v1/patreon/user/1/announcements',
    ]);
  });

  const lists: Record<string, (c: PawchiveClient) => Promise<unknown[]>> = {
    comments: (c: PawchiveClient) => c.getComments('patreon', '1', '2'),
    announcements: (c: PawchiveClient) => c.getAnnouncements('patreon', '1'),
    'linked accounts': (c: PawchiveClient) => c.getLinkedAccounts('patreon', '1'),
  };

  it.each(Object.entries(lists))(
    'has no %s when the site finds none or answers with something else',
    async (_name, list) => {
      const { client, clock } = setup([json('', 404), json({ error: 'x' })]);
      expect(await settle(list(client), clock)).toEqual([]);
      expect(await settle(list(client), clock)).toEqual([]);
    },
  );

  it.each(Object.entries(lists))('reports a refusal to list %s', async (_name, list) => {
    const { client, clock } = setup([json('', 403)]);
    await expect(settle(list(client), clock)).rejects.toMatchObject({ status: 403 });
  });

  it("reads a site's creator list, and refuses something that is not one", async () => {
    const { client, calls, clock } = setup([
      json([{ id: '1', service: 'fanbox', name: 'Cat' }, { id: '2' }]),
      json({ error: 'maintenance' }),
    ]);
    const list = await settle(client.getCreatorList('kemono'), clock);
    expect(list.map((c) => `${c.service}:${c.id}`)).toEqual(['fanbox@kemono:1']);
    expect(calls[0]!.url).toBe('https://kemono.cr/api/v1/creators');
    await expect(settle(client.getCreatorList('kemono'), clock)).rejects.toThrow(
      'Unexpected creator list',
    );
  });

  it('refuses a profile that names no creator', async () => {
    const { client, clock } = setup([json({})]);
    // The ids asked for stand in for missing ones, so only an empty pair fails.
    await expect(settle(client.getCreator('', ''), clock)).rejects.toThrow(
      'Unexpected profile response',
    );
  });

  it('counts a post once when new posts push it onto the next page', async () => {
    const { client, clock } = setup([json(page(0, 50)), json(page(49, 2))]);
    const posts = await settle(client.getAllCreatorPosts('patreon', '1'), clock);
    expect(posts).toHaveLength(51);
    expect(new Set(posts.map((p) => p.id)).size).toBe(51);
  });

  it('reads recent posts wrapped in an object', async () => {
    const { client, clock } = setup([json({ posts: [full, null] })]);
    expect(await settle(client.getRecentPosts(0, 'mod', undefined, 'kemono'), clock)).toHaveLength(
      1,
    );
  });
});

describe('PawchiveClient: pacing and failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the browser's fetch and a limiter of its own, a quarter second apart", async () => {
    const clock = new FakeClock();
    const at: number[] = [];
    vi.stubGlobal('fetch', async () => {
      at.push(clock.now());
      return json([]);
    });
    const client = new PawchiveClient({ clock });
    await client.getCreatorPage('patreon', '1');
    const second = client.getCreatorPage('patreon', '1');
    await clock.advance(249);
    expect(at).toHaveLength(1);
    await clock.advance(1);
    await second;
    expect(at[1]! - at[0]!).toBe(250);
    expect(client.limiter).toBeInstanceOf(SiteLimiter);
  });

  it('lets the next call go on when one is aborted while waiting its turn', async () => {
    const clock = new FakeClock();
    const fetchImpl = vi.fn(async () => json([]));
    const client = new PawchiveClient({ fetch: fetchImpl, clock, minIntervalMs: 1000 });
    await client.getCreatorPage('patreon', '1');
    const controller = new AbortController();
    const dropped = client.getCreatorPage('patreon', '1', 0, null, controller.signal);
    const rejected = expect(dropped).rejects.toThrow(/abort/i);
    await clock.advance(10);
    controller.abort();
    await rejected;
    await settle(client.getCreatorPage('patreon', '1'), clock);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not try again once the caller has given up', async () => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      controller.abort();
      throw new TypeError('Failed to fetch');
    });
    const client = new PawchiveClient({ fetch: fetchImpl, clock, minIntervalMs: 0 });
    await expect(client.getPost('a', 'b', 'c', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('names a network failure that comes without an Error', async () => {
    const clock = new FakeClock();
    const client = new PawchiveClient({
      fetch: () => Promise.reject('offline'),
      clock,
      minIntervalMs: 0,
      maxRetries: 0,
    });
    await expect(client.getPost('a', 'b', 'c')).rejects.toMatchObject({
      message: 'Network error',
      status: 0,
    });
  });
});

describe('a site that does not turn the page', () => {
  it('is not asked for ever', async () => {
    const same = Array.from({ length: 50 }, (_, i) => ({
      id: String(i + 1),
      user: '1',
      service: 'patreon',
    }));
    const fetchImpl = vi.fn(async () => Response.json(same));
    const clock = new FakeClock();
    const client = new PawchiveClient({ fetch: fetchImpl, clock, minIntervalMs: 0 });
    const posts = await settle(client.getAllCreatorPosts('patreon', '1'), clock);
    expect(posts).toHaveLength(50);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
