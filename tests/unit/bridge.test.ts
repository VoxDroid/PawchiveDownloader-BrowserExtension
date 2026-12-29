import { describe, expect, it, vi } from 'vitest';
import {
  AppBridge,
  BRIDGE_PORTS,
  EMPTY_BRIDGE,
  REFS_PER_JOB,
  toAppOptions,
  toAppRequest,
  type BridgeState,
} from '../../src/lib/bridge';
import type { Post } from '../../src/lib/pawchive/types';

const noList = async () => ({ name: '', refs: [] });

interface FakeApp {
  port: number | null;
  token: string | null;
  code: string;
  jobs: Array<{ id: string; title: string }>;
  calls: Array<{ url: string; method: string; auth: string | null; body: unknown }>;
  /** Answer the hello on this port with something that is not the app. */
  impostorPort?: number;
}

function fakeApp(app: FakeApp): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const port = Number(url.port);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? null;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    app.calls.push({ url: url.pathname, method: init?.method ?? 'GET', auth, body });
    if (port === app.impostorPort) return Response.json({ hello: 'something else' });
    if (port !== app.port) throw new TypeError('Failed to fetch');
    const authed = app.token !== null && auth === `Bearer ${app.token}`;
    switch (url.pathname) {
      case '/v1/hello':
        return Response.json({ app: 'Pawchive Downloader', version: '2.0.0', paired: authed });
      case '/v1/pair':
        if ((body as { code: string }).code !== app.code)
          return Response.json({ error: 'bad-code' }, { status: 401 });
        app.token = 'f'.repeat(64);
        return Response.json({ token: app.token });
      case '/v1/jobs':
        if (!authed) return Response.json({ error: 'not-paired' }, { status: 401 });
        if (init?.method === 'POST') {
          const id = `job-${app.jobs.length + 1}`;
          app.jobs.push({ id, title: String((body as { title?: string }).title ?? '') });
          return Response.json({ jobId: id, duplicate: false });
        }
        return Response.json(app.jobs);
      case '/v1/watch':
        if (!authed) return Response.json({ error: 'not-paired' }, { status: 401 });
        return Response.json({ added: true });
      default:
        if (url.pathname.startsWith('/v1/jobs/')) {
          if (!authed) return Response.json({ error: 'not-paired' }, { status: 401 });
          return url.pathname.endsWith('/explode')
            ? Response.json({ error: 'unknown-action' }, { status: 400 })
            : new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
    }
  }) as typeof fetch;
}

function setup(app: FakeApp, initial: BridgeState = { ...EMPTY_BRIDGE }) {
  let state = { ...initial };
  const bridge = new AppBridge({
    list: noList,
    fetch: fakeApp(app),
    load: async () => state,
    save: async (next) => {
      state = next;
    },
  });
  return { bridge, state: () => state };
}

const app = (overrides: Partial<FakeApp> = {}): FakeApp => ({
  port: 49517,
  token: null,
  code: '123456',
  jobs: [],
  calls: [],
  ...overrides,
});

describe('finding the app', () => {
  it('reports a closed app without throwing', async () => {
    const { bridge } = setup(app({ port: null }));
    expect(await bridge.status()).toEqual({
      running: false,
      paired: false,
      port: null,
      version: null,
      features: [],
    });
  });

  it('finds the app on a fallback port and remembers it', async () => {
    const fake = app({ port: BRIDGE_PORTS[2]! });
    const { bridge, state } = setup(fake);
    expect(await bridge.status()).toMatchObject({ running: true, port: 49519, version: '2.0.0' });
    await bridge.pair('123456', 'Chrome');
    expect(state().port).toBe(49519);
    expect(await bridge.status()).toMatchObject({ paired: true, port: 49519 });
  });

  it('ignores something else answering on a port', async () => {
    const { bridge } = setup(app({ port: 49518, impostorPort: 49517 }));
    expect(await bridge.status()).toMatchObject({ running: true, port: 49518 });
  });
});

describe('pairing', () => {
  it('pairs with the code, keeping only its digits', async () => {
    const fake = app();
    const { bridge, state } = setup(fake);
    const status = await bridge.pair(' 123 456 ', 'Chrome: Pawchive Downloader');
    expect(status.paired).toBe(true);
    expect(state().token).toBe('f'.repeat(64));
    expect(fake.calls.find((c) => c.url === '/v1/pair')?.body).toEqual({
      code: '123456',
      name: 'Chrome: Pawchive Downloader',
    });
    expect((await bridge.status()).paired).toBe(true);
  });

  it('says why pairing failed', async () => {
    await expect(setup(app()).bridge.pair('999999', 'x')).rejects.toMatchObject({
      code: 'bad-code',
    });
    await expect(setup(app({ port: null })).bridge.pair('123456', 'x')).rejects.toMatchObject({
      code: 'not-running',
    });
  });

  it('forgets the pairing, here and in the app', async () => {
    const fake = app();
    const { bridge, state } = setup(fake);
    await bridge.pair('123456', 'x');
    await bridge.unpair();
    expect(state()).toEqual(EMPTY_BRIDGE);
    const told = fake.calls.find((c) => c.url === '/v1/unpair');
    expect(told).toMatchObject({ method: 'POST', auth: `Bearer ${'f'.repeat(64)}` });
  });

  it('forgets the pairing even when the app is closed', async () => {
    const fake = app();
    const { bridge, state } = setup(fake);
    await bridge.pair('123456', 'x');
    fake.port = null;
    await bridge.unpair();
    expect(state()).toEqual(EMPTY_BRIDGE);
  });

  it('checks in only while paired', async () => {
    const fake = app();
    const { bridge } = setup(fake);
    await bridge.checkIn();
    expect(fake.calls).toHaveLength(0);
    await bridge.pair('123456', 'x');
    fake.calls.length = 0;
    await bridge.checkIn();
    // Asked without the token first, on every port; this app gives no proofs, so
    // it is shown it in the end.
    const asked = { url: '/v1/hello', method: 'GET', auth: null, body: undefined };
    expect(fake.calls).toEqual([
      asked,
      asked,
      asked,
      { url: '/v1/hello', method: 'GET', auth: `Bearer ${'f'.repeat(64)}`, body: undefined },
    ]);
  });
});

describe('using the app', () => {
  it('sends jobs with the token and lists and controls them', async () => {
    const fake = app();
    const { bridge } = setup(fake);
    await bridge.pair('123456', 'x');
    const sent = await bridge.send({
      kind: 'refs',
      title: 'One',
      refs: [{ service: 'patreon@kemono', creatorId: '1', postId: '2' }],
    });
    expect(sent).toEqual({ jobId: 'job-1', duplicate: false });
    expect(fake.calls.at(-1)?.auth).toBe(`Bearer ${'f'.repeat(64)}`);
    expect(await bridge.jobs()).toEqual([{ id: 'job-1', title: 'One' }]);
    await bridge.act('job-1', 'pause');
    expect(fake.calls.at(-1)?.url).toBe('/v1/jobs/job-1/pause');
    expect(await bridge.watch('fanbox@coomer', '9', 'Cat')).toBe(true);
    expect(fake.calls.at(-1)?.body).toEqual({
      service: 'fanbox@coomer',
      creatorId: '9',
      name: 'Cat',
    });
  });

  it('needs pairing, and notices when the app forgot it', async () => {
    const fake = app();
    const { bridge, state } = setup(fake);
    await expect(bridge.send({ kind: 'refs', refs: [] })).rejects.toMatchObject({
      code: 'not-paired',
    });
    await bridge.pair('123456', 'x');
    fake.token = 'revoked-in-the-app';
    await expect(bridge.jobs()).rejects.toMatchObject({ code: 'not-paired' });
    // Settings offers to pair again, and the app is still known to run on its
    // port. The token stays: what answered may be another's app.
    expect(state()).toMatchObject({ token: 'f'.repeat(64), port: 49517 });
    expect(await bridge.status()).toMatchObject({ running: true, paired: false });
  });

  it('finds the app again after it restarted on another port', async () => {
    const fake = app();
    const { bridge, state } = setup(fake);
    await bridge.pair('123456', 'x');
    fake.port = 49518;
    expect((await bridge.send({ kind: 'refs', refs: [] })).jobId).toBe('job-1');
    expect(state().port).toBe(49518);
  });

  it('reports the app being closed', async () => {
    const fake = app();
    const { bridge } = setup(fake);
    await bridge.pair('123456', 'x');
    fake.port = null;
    await expect(bridge.jobs()).rejects.toMatchObject({ code: 'not-running' });
  });

  it('refuses unknown actions', async () => {
    const { bridge } = setup(app());
    await bridge.pair('123456', 'x');
    await expect(bridge.act('job-1', 'explode' as 'pause')).rejects.toMatchObject({
      code: 'unknown-action',
    });
  });
});

describe('the app request', () => {
  it('maps thumbnails only to the app mode, and drops what the app does not know', () => {
    expect(toAppOptions({ mode: 'zip', thumbnailsOnly: true, folderTemplate: 'x' })).toEqual({
      mode: 'thumbnails',
    });
    expect(
      toAppOptions({
        mode: 'individual',
        categories: ['image'],
        saveContent: 'both',
        saveMetadata: true,
        saveComments: false,
        saveAnnouncements: true,
        previewOnly: 'relay',
        skipDownloaded: false,
        zipMaxSizeMb: 100,
      }),
    ).toEqual({
      mode: 'individual',
      categories: ['image'],
      saveContent: 'both',
      saveMetadata: true,
      saveComments: false,
      saveAnnouncements: true,
      previewOnly: 'relay',
      skipDownloaded: false,
    });
  });

  it('keeps the request shape the app reads', () => {
    expect(
      toAppRequest({ kind: 'creator', service: 'onlyfans@coomer', creatorId: 'x', postIds: ['1'] }),
    ).toEqual({
      kind: 'creator',
      service: 'onlyfans@coomer',
      creatorId: 'x',
      query: null,
      postIds: ['1'],
      since: null,
      options: {},
    });
  });
});

describe('answers the bridge cannot use', () => {
  const paired: BridgeState = { ...EMPTY_BRIDGE, token: 't', port: 49517 };
  const hello = () => Response.json({ app: 'Pawchive Downloader', version: '2.0.0', paired: true });

  /** An app that says hello properly and answers everything else with `answer`. */
  function answering(
    answer: (path: string) => Response | Error,
    initial: BridgeState = paired,
    greet: () => Response = hello,
  ) {
    let state = { ...initial };
    const paths: string[] = [];
    const bridge = new AppBridge({
      list: noList,
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        paths.push(`${url.port}${url.pathname}`);
        if (url.port !== '49517') throw new TypeError('refused');
        const result = url.pathname === '/v1/hello' ? greet() : answer(url.pathname);
        if (result instanceof Error) throw result;
        return result;
      }) as typeof fetch,
      load: async () => state,
      save: async (next) => {
        state = next;
      },
    });
    return { bridge, paths, state: () => state, set: (next: BridgeState) => (state = next) };
  }

  const status = (code: number) => () => new Response(null, { status: code });

  it('does not take a failing hello for the app', async () => {
    const { bridge } = answering(status(204), paired, () => new Response(null, { status: 500 }));
    expect((await bridge.status()).running).toBe(false);
  });

  it('copes with an app that names no version', async () => {
    const { bridge } = answering(status(204), paired, () =>
      Response.json({ app: 'Pawchive Downloader' }),
    );
    expect(await bridge.status()).toMatchObject({ running: true, version: '', paired: false });
  });

  it('says why the app would not pair', async () => {
    const pair = (answer: () => Response) =>
      answering(answer, { ...EMPTY_BRIDGE }).bridge.pair('123456', 'Firefox');
    await expect(pair(status(403))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(pair(status(500))).rejects.toMatchObject({ code: 'http', message: 'HTTP 500' });
    for (const answer of [() => Response.json({}), status(200)])
      await expect(pair(answer)).rejects.toMatchObject({ message: 'No token in the answer' });
  });

  it('has nothing to tell the app when unpairing without a pairing', async () => {
    const { bridge, paths, state } = answering(status(204), { ...EMPTY_BRIDGE, port: 49517 });
    await bridge.unpair();
    expect(paths).toEqual([]);
    expect(state()).toEqual(EMPTY_BRIDGE);
  });

  it('looks for the app first when no port is remembered', async () => {
    const { bridge, paths } = answering(() => Response.json([]), { ...EMPTY_BRIDGE, token: 't' });
    await bridge.jobs();
    // All ports at once, then the token for the first app, and the request.
    expect(paths).toEqual([
      '49517/v1/hello',
      '49518/v1/hello',
      '49519/v1/hello',
      '49517/v1/hello',
      '49517/v1/jobs',
    ]);
  });

  it('reports a network failure when the app says hello but nothing more', async () => {
    const { bridge } = answering(() => new TypeError('reset'));
    await expect(bridge.jobs()).rejects.toMatchObject({ code: 'network' });
  });

  it('says what the app refused', async () => {
    const refused = (code: number) => answering(status(code)).bridge.jobs();
    await expect(refused(403)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(refused(500)).rejects.toMatchObject({ code: 'http', message: 'HTTP 500' });
  });

  it('keeps a newer pairing when an old token is refused', async () => {
    const app = answering(() => {
      app.set({ ...paired, token: 'newer' });
      return new Response(null, { status: 401 });
    });
    await expect(app.bridge.jobs()).rejects.toMatchObject({ code: 'not-paired' });
    expect(app.state().token).toBe('newer');
  });

  it('rejects a queued download without an id, and reads a strange queue as empty', async () => {
    const { bridge } = answering(() => Response.json({}));
    await expect(bridge.send({ kind: 'refs', refs: [] })).rejects.toMatchObject({
      code: 'unsure',
    });
    expect(await bridge.jobs()).toEqual([]);
  });
});

describe('requests with and without the optional fields', () => {
  const post = { id: '1' } as never;

  it('sends chosen files of posts, and nothing where a title or creator is missing', () => {
    expect(toAppRequest({ kind: 'posts', posts: [{ post, fileIndexes: [2] }, { post }] })).toEqual({
      kind: 'posts',
      title: null,
      creator: null,
      posts: [{ post, fileIndexes: [2] }, { post }],
      options: {},
    });
    const creator = { service: 'patreon', id: '1', name: 'Histy' };
    expect(toAppRequest({ kind: 'posts', title: 'Set', creator, posts: [] })).toMatchObject({
      title: 'Set',
      creator,
    });
  });

  it('asks for all of a creator when no posts are named', () => {
    expect(toAppRequest({ kind: 'creator', service: 'patreon', creatorId: '1' })).toEqual({
      kind: 'creator',
      service: 'patreon',
      creatorId: '1',
      query: null,
      since: null,
      options: {},
    });
  });
});

describe('an app that does not answer', () => {
  it('is given up on after the time limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const bridge = new AppBridge({
        list: noList,
        fetch: ((_: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          )) as typeof fetch,
        load: async () => ({ ...EMPTY_BRIDGE }),
        save: async () => undefined,
        timeoutMs: 200,
      });
      let running: boolean | undefined;
      void bridge.status().then((s) => (running = s.running));
      // The ports are asked at the same time.
      await vi.advanceTimersByTimeAsync(200 - 1);
      expect(running).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never makes checking in fail', async () => {
    const save = vi.fn(async () => {
      throw new Error('storage full');
    });
    const bridge = new AppBridge({
      list: noList,
      fetch: (async () =>
        Response.json({
          app: 'Pawchive Downloader',
          version: '2.0.0',
          paired: true,
        })) as typeof fetch,
      load: async () => ({ ...EMPTY_BRIDGE, token: 't' }),
      save,
    });
    await expect(bridge.checkIn()).resolves.toBeUndefined();
    expect(save).toHaveBeenCalledOnce();
  });
});

describe('a download whose fate is not known', () => {
  const state: BridgeState = { ...EMPTY_BRIDGE, token: 't', port: 49517 };
  const request = { kind: 'creator', service: 'patreon', creatorId: '1' } as const;

  /** An app that answers a new download with `answer`, and how often it was sent one. */
  function app(answer: (n: number, signal: AbortSignal) => Promise<Response>, over = {}) {
    let sent = 0;
    const bridge = new AppBridge({
      list: noList,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.port !== '49517') throw new TypeError('refused');
        if (url.pathname === '/v1/hello')
          return Response.json({ app: 'Pawchive Downloader', version: '2.0.0', paired: true });
        return answer(++sent, init!.signal!);
      }) as typeof fetch,
      load: async () => state,
      save: async () => undefined,
      timeoutMs: 20,
      queueTimeoutMs: 60,
      ...over,
    });
    return { bridge, sent: () => sent };
  }
  const late = (ms: number, signal: AbortSignal) =>
    new Promise<Response>((resolve, reject) => {
      setTimeout(() => resolve(Response.json({ jobId: 'j' })), ms);
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    });

  it('waits longer for the app to queue it than for anything else', async () => {
    const { bridge, sent } = app((_, signal) => late(40, signal));
    expect(await bridge.send(request)).toEqual({ jobId: 'j', duplicate: false, large: true });
    expect(sent()).toBe(1);
  });

  it('is sent once, and not said to have failed, when the app takes too long', async () => {
    const { bridge, sent } = app((_, signal) => late(5000, signal));
    await expect(bridge.send(request)).rejects.toMatchObject({ code: 'unsure' });
    expect(sent()).toBe(1);
  });

  it('is not said to have failed when the answer cannot be read', async () => {
    const { bridge } = app(async () => new Response('<html>'));
    await expect(bridge.send(request)).rejects.toMatchObject({ code: 'unsure' });
  });

  it('is sent again when the line broke: the app knows its downloads', async () => {
    const broken = async (n: number) => {
      if (n === 1) throw new TypeError('Failed to fetch');
      return Response.json({ jobId: 'j', duplicate: true });
    };
    const again = { jobId: 'j', duplicate: true, large: true };
    expect(await app(broken).bridge.send(request)).toEqual(again);
    const gone = app(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(gone.bridge.send(request)).rejects.toMatchObject({ code: 'unsure' });
  });

  it('is not for the browser once the app has a part of it', async () => {
    const posts = Array.from({ length: REFS_PER_JOB + 1 }, (_, i) => ({
      post: {
        service: 'patreon',
        creatorId: '1',
        id: String(i),
        files: [] as Post['files'],
      } as Post,
    }));
    const fails = (from: number) =>
      app(async (n) =>
        n < from ? Response.json({ jobId: 'j' }) : new Response(null, { status: 500 }),
      ).bridge.send({ kind: 'posts', posts });
    await expect(fails(1)).rejects.toMatchObject({ code: 'http' });
    await expect(fails(2)).rejects.toMatchObject({ code: 'unsure' });
  });
});

describe('a program that begins an answer and never ends it', () => {
  it('does not hold up a download', async () => {
    const bridge = new AppBridge({
      list: noList,
      fetch: (async (_: unknown, init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              const { signal } = init!;
              signal!.addEventListener('abort', () => controller.error(signal!.reason));
            },
          }),
        )) as typeof fetch,
      load: async () => ({ ...EMPTY_BRIDGE, token: 't', port: 49517 }),
      save: async () => undefined,
      timeoutMs: 20,
    });
    const request = { kind: 'creator', service: 'patreon', creatorId: '1' } as const;
    await expect(bridge.send(request)).rejects.toMatchObject({ code: 'not-running' });
  });
});
