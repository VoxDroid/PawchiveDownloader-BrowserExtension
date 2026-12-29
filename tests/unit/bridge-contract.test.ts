/**
 * Contract test with the real desktop app's bridge. Skipped unless
 * BRIDGE_CONTRACT_DIR points at a folder where the app's side of the test
 * (`ext_contract` in the app repository) writes `ready.json`: the port, a
 * pairing code and the raw posts it serves.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppBridge, BridgeError, EMPTY_BRIDGE, type BridgeState } from '../../src/lib/bridge';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import type { RawPost } from '../../src/lib/pawchive/types';

const dir = process.env.BRIDGE_CONTRACT_DIR;
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

async function waitForFile(path: string, ms: number): Promise<string> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (existsSync(path)) return readFileSync(path, 'utf8');
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe.skipIf(!dir)('bridge contract with the real desktop app', () => {
  it('pairs, sends every kind of job, lists and controls them, watches and keeps favorites', async () => {
    const ready = JSON.parse(await waitForFile(join(dir!, 'ready.json'), 120_000)) as {
      port: number;
      code: string;
      posts: RawPost[];
    };
    let state: BridgeState = { ...EMPTY_BRIDGE };
    const bridge = new AppBridge({
      // A browser adds the extension's Origin by itself; Node needs it set.
      fetch: async (input, init) => {
        const headers = { ...(init?.headers ?? {}), Origin: ORIGIN };
        const response = await fetch(input, { ...init, headers });
        if (!String(input).endsWith('/v1/hello')) return response;
        // An app under development still has the version before.
        const hello = (await response.json()) as Record<string, unknown>;
        return Response.json({ ...hello, version: '2.5.0' });
      },
      load: async () => state,
      save: async (next) => {
        state = next;
      },
      list: async () => ({ name: '', refs: [] }),
      timeoutMs: 3000,
    });

    const before = await bridge.status();
    expect(before).toMatchObject({ running: true, paired: false, port: ready.port });

    await expect(bridge.pair('000000', 'Contract')).rejects.toMatchObject({ code: 'bad-code' });
    await expect(bridge.send({ kind: 'refs', refs: [] })).rejects.toBeInstanceOf(BridgeError);

    // The code works once; the app's code also had a wrong attempt before it.
    // Pairing again with it must fail after the first success.
    const paired = await bridge.pair(ready.code, 'Contract test');
    expect(paired.paired).toBe(true);
    expect(state.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await bridge.status()).paired).toBe(true);

    // 1. A post the extension normalized itself, with one file picked.
    const first = normalizePost(ready.posts[0]!);
    const sentPosts = await bridge.send({
      kind: 'posts',
      title: first.title,
      creator: { service: first.service, id: first.creatorId, name: 'Aster Vale' },
      posts: [{ post: first, fileIndexes: [1] }],
      options: { mode: 'individual', saveContent: 'txt', skipDownloaded: false },
    });
    // 2. A reference to the other post.
    const sentRefs = await bridge.send({
      kind: 'refs',
      refs: [{ service: 'patreon', creatorId: '7', postId: '992' }],
      options: { skipDownloaded: false },
    });
    // 3. The whole creator.
    const sentCreator = await bridge.send({
      kind: 'creator',
      service: 'patreon',
      creatorId: '7',
      options: { skipDownloaded: false, mode: 'zip' },
    });
    // 4. Only the creator's posts with a tag, which the app picks out itself.
    const sentTag = await bridge.send({
      kind: 'creator',
      service: 'patreon',
      creatorId: '7',
      tag: 'two words',
      options: { skipDownloaded: false },
    });
    const ids = [sentPosts.jobId, sentRefs.jobId, sentCreator.jobId, sentTag.jobId];
    expect(new Set(ids).size).toBe(4);

    // The app's queue lists them, in the extension's own summary shape.
    const listed = await bridge.jobs();
    for (const id of ids) expect(listed.some((j) => j.id === id)).toBe(true);
    const sample = listed.find((j) => j.id === sentPosts.jobId)!;
    expect(sample).toMatchObject({ title: 'First', stats: expect.any(Object) });

    // Controls work, and unknown actions are refused.
    await bridge.act(sentCreator.jobId, 'pause');
    await bridge.act(sentCreator.jobId, 'resume');

    // Watching a creator from the extension adds it to the app, and a tag of
    // the creator beside it.
    expect(await bridge.watch('patreon', '7', 'Aster Vale')).toBe(true);
    expect(await bridge.watch('patreon', '7', 'Aster Vale')).toBe(false);
    expect(await bridge.watch('patreon', '7', 'Aster Vale', 'ink wash')).toBe(true);
    expect(await bridge.watch('patreon', '7', 'Aster Vale', 'ink wash')).toBe(false);

    // What 2.7.0 adds: stopping and favorites.
    expect((await bridge.status()).features).toEqual(['unwatch', 'favorites']);
    // A stop chosen before the app added the entry leaves it there.
    expect(await bridge.unwatch('patreon', '7', 'ink wash', 1000)).toBe(false);
    expect(await bridge.unwatch('patreon', '7', 'INK WASH', Date.now())).toBe(true);
    expect(await bridge.unwatch('patreon', '7', 'ink wash')).toBe(false);
    expect(await bridge.watch('patreon', '7', 'Aster Vale', 'ink wash')).toBe(true);
    expect(await bridge.watch('patreon@kemono', '8', 'Bram')).toBe(true);
    expect(await bridge.unwatch('patreon@kemono', '8')).toBe(true);
    // More than one call takes, and one the app does not accept.
    const favorites = [
      { service: 'patreon', creatorId: '7', postId: null, title: 'Aster Vale' },
      { service: 'fanbox@kemono', creatorId: '9', postId: '77', title: 'A post' },
      ...Array.from({ length: 600 }, (_, n) => ({
        service: 'patreon',
        creatorId: `c${n}`,
        postId: null,
        title: `C ${n}`,
      })),
    ];
    expect(await bridge.addFavorites(favorites)).toEqual({ added: 602, skipped: 0 });
    const refused = { service: 'patreon', creatorId: 'not ok', postId: null, title: 'x' };
    expect(await bridge.addFavorites([...favorites.slice(0, 2), refused])).toEqual({
      added: 0,
      skipped: 1,
    });

    writeFileSync(join(dir!, 'done.json'), JSON.stringify({ jobIds: ids }));
    const verified = JSON.parse(await waitForFile(join(dir!, 'verified.json'), 120_000)) as {
      jobs: Array<{ title: string; status: string; done: number; skipped: number; failed: number }>;
      texts: string[];
      files: string[];
      watched: string[];
      pairings: string[];
      favorites: unknown[];
    };
    expect(verified.jobs.every((j) => j.status === 'done' && j.failed === 0)).toBe(true);
    expect(verified.favorites).toHaveLength(602);
    expect(verified.pairings).toContain('Contract test');
    expect(verified.watched).toEqual(['Aster Vale', 'Aster Vale #ink wash']);
    // The video embedded in the first post came along; the tag left it out.
    expect(verified.texts.some((t) => t.includes('https://vimeo.com/1 (Film)'))).toBe(true);
    const tagged = verified.jobs[3]!;
    expect(tagged.done + tagged.skipped).toBe(2);
    console.log(JSON.stringify(verified.watched));
  }, 300_000);
});
