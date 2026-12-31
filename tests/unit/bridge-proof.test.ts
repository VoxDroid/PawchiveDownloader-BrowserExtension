/**
 * Which program on the app's ports is the app paired with, and what is sent to
 * it. Any program can listen there, so the token goes only to one that has
 * proven to know it (app 2.5.0 and later).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AppBridge,
  EMPTY_BRIDGE,
  REFS_PER_JOB,
  REQUEST_BYTES,
  type BridgeState,
} from '../../src/lib/bridge';
import type { JobRequest } from '../../src/lib/jobs/types';
import { normalizePost } from '../../src/lib/pawchive/normalize';

const TOKEN = 'a'.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

interface Program {
  /** The tokens of the browsers paired with it. */
  tokens: string[];
  version: string;
  /** Gives a proof per paired browser, as 2.5.0 does. */
  proves?: boolean;
  /** Lines that break before an answer, per request that is no hello. */
  breaks?: number;
  /** Closes at the first such request. */
  quits?: boolean;
  /** Runs while a hello is answered. */
  onHello?: () => void;
  /** Passes the question for a proof on to the app on this port. */
  relays?: number;
  /** Answers every request but the hello with "not paired". */
  forgets?: boolean;
}

interface Call {
  port: number;
  path: string;
  nonce: string | null;
  auth: string | null;
  body: unknown;
}

function world(programs: Record<number, Program>, initial: Partial<BridgeState> = {}) {
  const calls: Call[] = [];
  let state: BridgeState = { ...EMPTY_BRIDGE, token: TOKEN, port: 49517, ...initial };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const port = Number(url.port);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
    const nonce = url.searchParams.get('nonce');
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({ port, path: url.pathname, nonce, auth, body });
    const program = programs[port];
    if (!program) throw new TypeError('refused');
    const paired = program.tokens.some((t) => auth === `Bearer ${t}`);
    if (url.pathname === '/v1/hello') {
      program.onHello?.();
      return Response.json({
        app: 'Pawchive Downloader',
        version: program.version,
        paired,
        ...(program.proves
          ? {
              proofs: program.tokens.map((t) =>
                sha256(`${nonce}:${program.relays ?? port}:${sha256(t)}`),
              ),
            }
          : {}),
      });
    }
    if (program.quits) {
      delete programs[port];
      throw new TypeError('reset');
    }
    if (program.breaks) {
      program.breaks--;
      throw new TypeError('reset');
    }
    if (url.pathname === '/v1/pair') {
      program.tokens.push(TOKEN);
      return Response.json({ token: TOKEN });
    }
    if (!paired || program.forgets) return new Response('', { status: 401 });
    return Response.json(url.pathname === '/v1/jobs' && !body ? [] : { jobId: 'j' });
  }) as typeof fetch;
  const bridge = new AppBridge({
    fetch: fetcher,
    load: async () => ({ ...state }),
    save: async (next) => {
      state = next;
    },
    list: async () => ({ name: '', refs: [] }),
  });
  /** The ports the token was sent to. */
  const shown = () => [...new Set(calls.filter((c) => c.auth).map((c) => c.port))];
  return { bridge, calls, shown, state: () => state, programs };
}

const ours = (extra: Partial<Program> = {}): Program => ({
  tokens: [TOKEN],
  version: '2.5.0',
  proves: true,
  ...extra,
});
const theirs = (): Program => ({ tokens: ['b'.repeat(64)], version: '2.5.0', proves: true });
const old = (tokens: string[] = [TOKEN]): Program => ({ tokens, version: '2.4.0' });

describe('proving the app', () => {
  it('asks without the token, and remembers an app that proves', async () => {
    const w = world({ 49517: ours({ tokens: ['b'.repeat(64), TOKEN] }) });
    expect(await w.bridge.status()).toEqual({
      running: true,
      paired: true,
      port: 49517,
      version: '2.5.0',
      features: [],
    });
    await w.bridge.status();
    expect(w.shown()).toEqual([]);
    expect(w.calls[0]!.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(w.calls[1]!.nonce).not.toBe(w.calls[0]!.nonce);
    expect(w.state().proofs).toBe(true);
  });

  it('shows the token to no program that only says it is the app', async () => {
    // Ours is closed; something else took a port.
    const w = world({ 49518: old() }, { proofs: true });
    expect(await w.bridge.status()).toMatchObject({ running: false, paired: false });
    await w.bridge.checkIn();
    await expect(w.bridge.jobs()).rejects.toMatchObject({ code: 'not-running' });
    await w.bridge.unpair();
    expect(w.shown()).toEqual([]);
  });

  it('is not taken in by a program that passes the question on to the app', async () => {
    // It has the first port and asks the real app, on the next one, to prove.
    const w = world({ 49517: ours({ relays: 49518 }), 49518: ours() });
    expect(await w.bridge.status()).toMatchObject({ paired: true, port: 49518 });
    expect(w.shown()).not.toContain(49517);
  });

  it('finds ours behind another instance, and keeps the pairing', async () => {
    const w = world({ 49517: theirs(), 49518: ours() }, { proofs: true });
    await w.bridge.jobs();
    expect(w.shown()).toEqual([49518]);
    expect(w.state()).toMatchObject({ token: TOKEN, port: 49518 });
  });

  it('keeps the token when only another app answers', async () => {
    const w = world({ 49517: theirs() });
    expect(await w.bridge.status()).toMatchObject({ running: true, paired: false });
    await expect(w.bridge.jobs()).rejects.toMatchObject({ code: 'not-paired' });
    await w.bridge.checkIn();
    expect(w.shown()).toEqual([]);
    // Nothing proved to be ours, so nothing is remembered of proofs.
    expect(w.state()).toMatchObject({ token: TOKEN, proofs: false });
  });

  it('says who it is when checking in, once the app has proven itself', async () => {
    const w = world({ 49517: ours() });
    await w.bridge.checkIn();
    expect(w.calls.map((c) => [c.path, c.auth !== null])).toEqual([
      ['/v1/hello', false],
      ['/v1/hello', true],
    ]);
  });

  it('forgets the pairing when the proven app says it is over', async () => {
    const w = world({ 49517: ours({ forgets: true }) });
    await expect(w.bridge.jobs()).rejects.toMatchObject({ code: 'not-paired' });
    expect(w.state().token).toBeNull();
  });

  it('asks the proven app to forget this browser', async () => {
    const w = world({ 49517: ours() });
    await w.bridge.unpair();
    expect(w.calls.at(-1)).toMatchObject({ path: '/v1/unpair', auth: `Bearer ${TOKEN}` });
    expect(w.state()).toEqual(EMPTY_BRIDGE);
  });

  it('sends the code to nobody when two programs answer as the app', async () => {
    for (const other of [old([]), ours({ tokens: [] })]) {
      const w = world({ 49517: other, 49518: ours({ tokens: [] }) }, { token: null, port: null });
      await expect(w.bridge.pair('123456', 'Test')).rejects.toMatchObject({ code: 'crowded' });
      expect(w.calls.every((c) => c.path === '/v1/hello')).toBe(true);
      expect(w.state().token).toBeNull();
    }
  });

  it('does not remember a program it is not paired with', async () => {
    // One answers while the app is closed: with nothing paired, and in place of
    // an older app.
    const none = world({ 49519: ours({ tokens: [] }) }, { token: null, port: null });
    expect(await none.bridge.status()).toMatchObject({ running: true, port: 49519 });
    expect(none.state().port).toBeNull();
    const w = world({ 49518: ours({ tokens: [] }) }, { appVersion: '2.4.0' });
    expect(await w.bridge.status()).toMatchObject({ paired: false });
    expect(w.state()).toMatchObject({ port: 49517, appVersion: '2.4.0', proofs: false });
    delete w.programs[49518];
    w.programs[49517] = old([TOKEN]);
    expect(await w.bridge.status()).toMatchObject({ paired: true, port: 49517 });
  });

  it('pairs with an older app that took the place of a newer one', async () => {
    const w = world({ 49517: old([]) }, { token: null, proofs: true });
    expect(await w.bridge.pair('123456', 'Test')).toMatchObject({ paired: true });
    expect(w.state().proofs).toBe(false);
  });

  it('asks once more when the line breaks, and then says so', async () => {
    const w = world({ 49517: ours({ breaks: 1 }) });
    await expect(w.bridge.jobs()).resolves.toEqual([]);
    w.programs[49517]!.breaks = 2;
    await expect(w.bridge.jobs()).rejects.toMatchObject({ code: 'network' });
    w.programs[49517]!.quits = true;
    await expect(w.bridge.jobs()).rejects.toMatchObject({ code: 'not-running' });
  });

  it('forgets the pairing even when the app cannot be told', async () => {
    const w = world({ 49517: ours({ breaks: 1 }) });
    await w.bridge.unpair();
    expect(w.state()).toEqual(EMPTY_BRIDGE);
  });

  it('does not write over a pairing changed while the app was asked', async () => {
    const w = world({ 49517: ours() });
    w.programs[49517]!.onHello = () => {
      w.state().token = 'c'.repeat(64);
    };
    await w.bridge.status();
    expect(w.state()).toMatchObject({ appVersion: null, proofs: false });
  });
});

describe('a pairing from 1.3.0', () => {
  /** As 1.3.0 stored it: without `proofs`. */
  const stored = { token: TOKEN, port: 49517, appVersion: '1.3.0', pairedAt: 1 } as BridgeState;

  function from(programs: Record<number, Program>) {
    const w = world(programs);
    delete (w.state() as Partial<BridgeState>).proofs;
    Object.assign(w.state(), stored);
    return w;
  }

  it('goes on with an older app as before', async () => {
    const w = from({ 49517: old() });
    await w.bridge.jobs();
    await w.bridge.checkIn();
    expect(w.shown()).toEqual([49517]);
    expect(w.state()).toMatchObject({ token: TOKEN, pairedAt: 1, proofs: false });
  });

  it('expects proofs once the updated app has given one', async () => {
    const w = from({ 49517: ours() });
    await w.bridge.jobs();
    expect(w.state()).toMatchObject({ pairedAt: 1, proofs: true });
  });

  it('finds an older app on another port than one that refuses it', async () => {
    const w = from({ 49517: old(['b'.repeat(64)]), 49518: old() });
    await w.bridge.jobs();
    expect(w.state()).toMatchObject({ token: TOKEN, port: 49518 });
  });
});

describe('sending selected posts', () => {
  const post = (id: number, content = '') =>
    normalizePost({
      id: String(id),
      user: '7',
      service: 'patreon',
      title: `P${id}`,
      content,
      file: { path: `/aa/bb/${'c'.repeat(64)}.png`, name: 'a.png' },
    });
  const sent = (calls: Call[]) =>
    calls.filter((c) => c.path === '/v1/jobs').map((c) => c.body as Record<string, unknown>);

  it('names them, with the files picked, for the app to read', async () => {
    const w = world({ 49517: ours() });
    const request: JobRequest = {
      kind: 'posts',
      title: 'Mine',
      posts: [{ post: post(1), fileIndexes: [1] }, { post: post(2) }],
    };
    expect(await w.bridge.send(request)).toMatchObject({ jobId: 'j' });
    expect(sent(w.calls)).toEqual([
      {
        kind: 'refs',
        title: 'Mine',
        creator: null,
        refs: [
          { service: 'patreon', creatorId: '7', postId: '1' },
          { service: 'patreon', creatorId: '7', postId: '2' },
        ],
        picks: { 'patreon:7:1': [1] },
        options: {},
      },
    ]);
  });

  it('splits more posts than one job takes', async () => {
    const w = world({ 49517: old() });
    const posts = Array.from({ length: REFS_PER_JOB + 1 }, (_, i) => ({ post: post(i) }));
    await w.bridge.send({ kind: 'posts', posts });
    // An older app can name them too while no files are picked.
    expect(sent(w.calls).map((body) => [body.kind, (body.refs as unknown[]).length])).toEqual([
      ['refs', REFS_PER_JOB],
      ['refs', 1],
    ]);
  });

  it('gives an older app the picked posts whole, in pieces it can read', async () => {
    const w = world({ 49517: old() });
    const posts = Array.from({ length: 6 }, (_, i) => ({
      post: post(i, 'x'.repeat(REQUEST_BYTES / 3)),
      fileIndexes: [1],
    }));
    await w.bridge.send({ kind: 'posts', posts });
    const bodies = sent(w.calls);
    expect(bodies.map((body) => (body.posts as unknown[]).length)).toEqual([2, 2, 2]);
    for (const body of bodies) {
      expect(JSON.stringify(body).length).toBeLessThan(2 * 1024 * 1024);
    }
    // One post bigger than the measure still goes, on its own.
    w.calls.length = 0;
    await w.bridge.send({
      kind: 'posts',
      posts: [{ post: post(9, 'x'.repeat(REQUEST_BYTES)), fileIndexes: [1] }],
    });
    expect(sent(w.calls)).toHaveLength(1);
  });

  it('looks no tag up for an app this browser is not paired with', async () => {
    const w = world({ 49517: theirs() });
    const tagged = { kind: 'creator', service: 'patreon', creatorId: '7', tag: 'mod' } as const;
    await expect(w.bridge.send(tagged)).rejects.toMatchObject({ code: 'not-paired' });
  });

  it('says when the app is closed', async () => {
    const w = world({});
    await expect(
      w.bridge.send({ kind: 'posts', posts: [{ post: post(1) }] }),
    ).rejects.toMatchObject({ code: 'not-running' });
  });
});
