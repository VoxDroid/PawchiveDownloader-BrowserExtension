/** What the bridge asks of the app beyond downloads, and the changes that wait for it. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  addPending,
  AppWatchQueue,
  freshPending,
  PENDING_DAYS,
  PENDING_MAX,
  PENDING_TRIES,
  pendingId,
  type PendingWatch,
} from '../../src/lib/appwatch';
import {
  AppBridge,
  appTakesTemporary,
  BridgeError,
  EMPTY_BRIDGE,
  type BridgeState,
} from '../../src/lib/bridge';
import type { Post, PostFile } from '../../src/lib/pawchive/types';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

interface Options {
  version?: string;
  features?: unknown;
  running?: boolean;
  paired?: boolean;
  answer?: (path: string, body: unknown) => Response;
}

function app(options: Options = {}) {
  const { version = '2.7.0', features = ['unwatch', 'favorites', 5] } = options;
  const { running = true, paired = true } = options;
  const calls: Array<{ path: string; body: unknown }> = [];
  const state: BridgeState = { ...EMPTY_BRIDGE, token: 't', port: 49517 };
  const bridge = new AppBridge({
    list: async () => ({ name: '', refs: [] }),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (!running || url.port !== '49517') throw new TypeError('refused');
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      if (url.pathname === '/v1/hello') {
        // As the app from 2.5.0 on: it proves that it knows the token.
        const nonce = url.searchParams.get('nonce');
        const proofs = paired ? [sha256(`${nonce}:49517:${sha256('t')}`)] : [];
        return Response.json({ app: 'Pawchive Downloader', version, paired, features, proofs });
      }
      calls.push({ path: url.pathname, body });
      return options.answer?.(url.pathname, body) ?? Response.json({ jobId: 'j', added: 2 });
    }) as typeof fetch,
    load: async () => ({ ...state }),
    save: async (next) => void Object.assign(state, next),
  });
  return { bridge, calls };
}

describe('the app and what it can', () => {
  it('counts 2.7.0 and later as taking the large temporary files', () => {
    expect(['2.7.0', '3.0.0', '2.6.9', 'soon', null].map(appTakesTemporary)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it('says what it says it can', async () => {
    expect((await app().bridge.status()).features).toEqual(['unwatch', 'favorites']);
    expect((await app({ features: 'all' }).bridge.status()).features).toEqual([]);
  });

  const file = { path: '' } as PostFile;
  const post = { service: 'patreon', creatorId: '1', id: '2', files: [file] } as Post;

  it('keeps a post with such files from an app that would miss them', async () => {
    const old = app({ version: '2.6.0' });
    await expect(old.bridge.send({ kind: 'posts', posts: [{ post }] })).rejects.toMatchObject({
      code: 'large-app',
    });
    expect(old.calls).toEqual([]);
    const current = app();
    await current.bridge.send({ kind: 'posts', posts: [{ post }] });
    expect(current.calls).toHaveLength(1);
  });

  it('says when an older app may leave them out of what it reads itself', async () => {
    const creator = { kind: 'creator', service: 'patreon', creatorId: '1' } as const;
    const ref = { service: 'patreon', creatorId: '1', postId: '2' };
    const { bridge } = app({ version: '2.6.0' });
    expect((await bridge.send(creator)).large).toBe(true);
    expect((await bridge.send({ kind: 'refs', refs: [ref] })).large).toBe(true);
    // Only Pawchive has such files.
    expect((await bridge.send({ ...creator, service: 'fanbox@kemono' })).large).toBeUndefined();
    const other = { ...ref, service: 'fanbox@coomer' };
    expect((await bridge.send({ kind: 'refs', refs: [other] })).large).toBeUndefined();
    expect((await bridge.send({ kind: 'posts', posts: [] })).large).toBeUndefined();
    expect((await app().bridge.send(creator)).large).toBeUndefined();
  });

  it('keeps files picked by number from an app that may number them otherwise', async () => {
    const refs = [{ service: 'patreon', creatorId: '1', postId: '2' }];
    const again = { kind: 'refs' as const, refs, picks: { 'patreon:1:2': [2] } };
    const old = app({ version: '2.6.0' });
    await expect(old.bridge.send(again)).rejects.toMatchObject({ code: 'large-app' });
    expect(old.calls).toEqual([]);
    const current = app();
    await current.bridge.send(again);
    expect(current.calls).toHaveLength(1);
    // Only Pawchive has such files: elsewhere the numbers are the same.
    const elsewhere = [{ service: 'fanbox@kemono', creatorId: '1', postId: '2' }];
    const picks = { 'fanbox@kemono:1:2': [2] };
    await old.bridge.send({ kind: 'refs', refs: elsewhere, picks });
    expect(old.calls).toHaveLength(1);
    // Before 2.5.0 an app takes such a post whole, on every site.
    const older = app({ version: '2.4.0' });
    await expect(older.bridge.send({ kind: 'refs', refs: elsewhere, picks })).rejects.toMatchObject(
      { code: 'picks-app' },
    );
    expect(older.calls).toEqual([]);
    // Whole posts it takes, and so does an empty choice of files.
    await older.bridge.send({ kind: 'refs', refs: elsewhere });
    await older.bridge.send({ kind: 'refs', refs: elsewhere, picks: {} });
    expect(older.calls).toHaveLength(2);
    // An app that does not know this browser is said to be that, not too old.
    const other = app({ version: '2.4.0', paired: false });
    await expect(other.bridge.send({ kind: 'refs', refs: elsewhere, picks })).rejects.toMatchObject(
      { code: 'not-paired' },
    );
    // A closed app is said to be closed.
    const closed = app({ version: '2.6.0', running: false });
    await expect(closed.bridge.send(again)).rejects.toMatchObject({ code: 'not-running' });
  });

  it('stops watching there, a tag or the whole creator', async () => {
    const { bridge, calls } = app({ answer: () => Response.json({ removed: true }) });
    expect(await bridge.unwatch('patreon', '1', 'art')).toBe(true);
    expect(await bridge.unwatch('patreon', '1')).toBe(true);
    expect(calls).toEqual([
      { path: '/v1/unwatch', body: { service: 'patreon', creatorId: '1', tag: 'art' } },
      { path: '/v1/unwatch', body: { service: 'patreon', creatorId: '1' } },
    ]);
  });

  it('says when a change was made, so that the app can keep a newer choice', async () => {
    const { bridge, calls } = app();
    await bridge.watch('patreon', '1', 'Ann', undefined, 1000);
    await bridge.unwatch('patreon', '1', undefined, 2000);
    expect(calls.map((c) => c.body)).toEqual([
      { service: 'patreon', creatorId: '1', name: 'Ann', at: 1000 },
      { service: 'patreon', creatorId: '1', at: 2000 },
    ]);
  });

  it('does not call an app that does not know this browser too old for a tag', async () => {
    const { bridge, calls } = app({ paired: false, version: '2.4.0' });
    await expect(bridge.watch('patreon', '1', 'Ann', 'art')).rejects.toMatchObject({
      code: 'not-paired',
    });
    expect(calls).toEqual([]);
  });

  it('does not call what an app cannot', async () => {
    const old = app({ features: [] });
    await expect(old.bridge.unwatch('patreon', '1')).rejects.toMatchObject({ code: 'unwatch-app' });
    expect(old.calls).toEqual([]);
    await expect(app({ running: false }).bridge.unwatch('a', '1')).rejects.toMatchObject({
      code: 'not-running',
    });
    await expect(app({ paired: false }).bridge.unwatch('a', '1')).rejects.toMatchObject({
      code: 'not-paired',
    });
  });

  it('takes an answer without a word as nothing removed', async () => {
    const { bridge } = app({ answer: () => new Response('ok') });
    expect(await bridge.unwatch('patreon', '1')).toBe(false);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * PENDING_DAYS * DAY;
const change = (id: string, over: Partial<PendingWatch> = {}): PendingWatch => ({
  op: 'watch',
  service: 'patreon',
  creatorId: id,
  name: `Creator ${id}`,
  at: NOW,
  ...over,
});

describe('the changes that wait for the app', () => {
  it('keeps one for each creator or tag, the newest', () => {
    const list = addPending(
      [change('1'), change('2'), change('1', { tag: 'Art' })],
      [change('1', { op: 'unwatch' }), change('1', { op: 'unwatch', tag: 'art' })],
    );
    expect(list.map((p) => [pendingId(p), p.op])).toEqual([
      ['patreon:2', 'watch'],
      ['patreon:1', 'unwatch'],
      ['patreon:1?art', 'unwatch'],
    ]);
  });

  it('keeps that one was picked by hand while it is still to be watched', () => {
    const picked = [change('1', { byHand: true }), change('2', { byHand: true })];
    const list = addPending(picked, [change('1'), change('2', { op: 'unwatch' }), change('3')]);
    expect(list.map((p) => [p.creatorId, p.op, p.byHand])).toEqual([
      ['1', 'watch', true],
      ['2', 'unwatch', undefined],
      ['3', 'watch', undefined],
    ]);
  });

  it('has an end: no more than a limit, and none that is too old', () => {
    const many = Array.from({ length: PENDING_MAX + 2 }, (_, i) => change(String(i)));
    const list = addPending([], many);
    expect(list).toHaveLength(PENDING_MAX);
    expect(list[0]!.creatorId).toBe('2');
    const old = change('old', { at: NOW - PENDING_DAYS * DAY });
    expect(freshPending([old, change('new')], NOW).map((p) => p.creatorId)).toEqual(['new']);
    expect(freshPending([change('x', { at: Date.now() })])).toHaveLength(1);
  });

  function queue(errors: Record<string, unknown> = {}, start: PendingWatch[] = []) {
    let list = start;
    const told: string[] = [];
    const dropped: string[] = [];
    const times: number[] = [];
    const tell = async (op: string, id: string, at: number) => {
      times.push(at);
      told.push(`${op} ${id}`);
      if (id in errors) throw errors[id];
    };
    const q = new AppWatchQueue({
      load: async () => list,
      edit: async (edit) => (list = edit(list)),
      watch: (_s, id, _name, _tag, at) => tell('watch', id, at),
      unwatch: (_s, id, _tag, at) => tell('unwatch', id, at),
      dropped: (entry) => dropped.push(entry.creatorId),
      now: () => NOW,
    });
    return { q, list: () => list, told, times, dropped };
  }

  it('sends each once, watching and not watching alike', async () => {
    const { q, list, told } = queue();
    await q.add([change('1'), change('2', { op: 'unwatch' })]);
    const [first, second] = await Promise.all([q.flush(), q.flush()]);
    expect([...first]).toEqual([
      ['patreon:1', 'sent'],
      ['patreon:2', 'sent'],
    ]);
    // The second is told what became of what the first took from under it.
    expect(second).toEqual(first);
    expect((await q.flush()).size).toBe(0);
    expect(told).toEqual(['watch 1', 'unwatch 2']);
    expect(list()).toEqual([]);
  });

  it('sends each change with the time it was made, however long it waited', async () => {
    const waited = [change('1', { at: NOW - DAY }), change('2', { op: 'unwatch', at: NOW - 5 })];
    const { q, times } = queue({}, waited);
    await q.flush();
    expect(times).toEqual([NOW - DAY, NOW - 5]);
  });

  it('does not say the app is away when it runs but does not know this browser', async () => {
    const w = queue({ '1': new BridgeError('not-paired') }, [change('1'), change('2')]);
    expect([...(await w.q.flush()).values()]).toEqual(['unknown-browser', 'unknown-browser']);
    expect(w.told).toEqual(['watch 1']);
    expect(w.list()).toHaveLength(2);
  });

  it('keeps everything while the app is away', async () => {
    for (const code of ['not-running', 'forbidden', 'network'] as const) {
      const w = queue({ '1': new BridgeError(code) }, [change('1'), change('2')]);
      expect([...(await w.q.flush()).values()]).toEqual(['waiting', 'waiting']);
      expect(w.told).toEqual(['watch 1']);
      expect(w.list()).toHaveLength(2);
    }
  });

  it('lets what the app is too old for wait, and sends the rest', async () => {
    const w = queue({ '1': new BridgeError('unwatch-app'), '2': new BridgeError('tag-app') }, [
      change('1', { op: 'unwatch' }),
      change('2', { tag: 'a' }),
      change('3'),
    ]);
    expect([...(await w.q.flush()).values()]).toEqual(['old-app', 'old-app', 'sent']);
    expect(w.list().map((p) => p.creatorId)).toEqual(['1', '2']);
  });

  it('gives up what the app refuses, or fails again and again', async () => {
    const errors = {
      '1': new BridgeError('unknown-action'),
      '2': new BridgeError('http'),
      '3': new BridgeError('http'),
    };
    const last = change('4', { op: 'unwatch' });
    const w = queue({ ...errors, '4': new BridgeError('unwatch-app') }, [
      change('1'),
      change('2', { tries: PENDING_TRIES - 1 }),
      change('3'),
      last,
    ]);
    expect([...(await w.q.flush())]).toEqual([
      ['patreon:1', 'refused'],
      ['patreon:2', 'refused'],
      ['patreon:3', 'waiting'],
      ['patreon:4', 'old-app'],
    ]);
    expect(w.dropped).toEqual(['1', '2']);
    expect(w.list()).toEqual([change('3', { tries: 1 }), last]);
    // An error of no known kind is a broken line.
    const broken = queue({ '1': new Error('x') }, [change('1')]);
    expect([...(await broken.q.flush()).values()]).toEqual(['waiting']);
  });

  it('keeps a newer change of the creator made while the older was sent', async () => {
    let list = [change('1')];
    const newer = change('1', { op: 'unwatch', at: NOW + 1 });
    const q = new AppWatchQueue({
      load: async () => list,
      edit: async (edit) => (list = edit(list)),
      watch: async () => {
        list = addPending(list, [newer]);
      },
      unwatch: async () => undefined,
      dropped: () => undefined,
      now: () => NOW,
    });
    await q.flush();
    expect(list).toEqual([newer]);
  });

  it('does not send what was changed again while others were sent', async () => {
    let list = [change('1'), change('2'), change('3')];
    const told: string[] = [];
    const q = new AppWatchQueue({
      load: async () => list,
      edit: async (edit) => (list = edit(list)),
      watch: async (_s, id) => {
        told.push(`watch ${id}`);
        // Meanwhile 2 is no longer watched.
        if (id === '1') list = addPending(list, [change('2', { op: 'unwatch', at: NOW + 1 })]);
      },
      unwatch: async (_s, id) => void told.push(`unwatch ${id}`),
      dropped: () => undefined,
      now: () => NOW + 2,
    });
    expect([...(await q.flush()).keys()]).toEqual(['patreon:1', 'patreon:3']);
    await q.flush();
    expect(told).toEqual(['watch 1', 'watch 3', 'unwatch 2']);
    expect(list).toEqual([]);
  });

  it('says what it gives up as too old or too many, and goes on after a fault', async () => {
    const old = change('old', { at: NOW - PENDING_DAYS * DAY });
    const w = queue({}, [old, change('1')]);
    await w.q.flush();
    expect(w.dropped).toEqual(['old']);
    expect(w.told).toEqual(['watch 1']);
    await w.q.add(Array.from({ length: PENDING_MAX + 1 }, (_, i) => change(`n${i}`)));
    expect(w.dropped).toEqual(['old', 'n0']);
    let fail = true;
    const q = new AppWatchQueue({
      load: async () => {
        if (fail) throw new Error('storage');
        return [];
      },
      edit: async () => undefined,
      watch: async () => undefined,
      unwatch: async () => undefined,
      dropped: () => undefined,
    });
    await expect(q.flush()).rejects.toThrow('storage');
    fail = false;
    expect((await q.flush()).size).toBe(0);
  });
});
