/** Look-ups, saved queues and checks that are broken off half-way, and go on. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, JobRequest } from '../../src/lib/jobs/types';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import type { Post } from '../../src/lib/pawchive/types';
import { applyCheck, createWatchEntry } from '../../src/lib/watch';
import { createHarness, settle } from '../helpers/engine-harness';

const post = (id: string): Post => {
  const hash = id.padStart(64, '0');
  return normalizePost(
    {
      id,
      user: '7',
      service: 'patreon',
      title: `P${id}`,
      content: '',
      file: { path: `/aa/bb/${hash}.png`, name: `${id}.png`, server: 'https://n1.pawchive.pw' },
      attachments: [],
    },
    'pawchive',
  );
};
const refs = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    service: 'patreon' as const,
    creatorId: '7',
    postId: String(i + 1),
  }));
const quiet = { saveContent: 'none' as const, saveLinks: false };

/** Look-ups that answer only when told to. */
function slowly(h: ReturnType<typeof createHarness>) {
  const waits: Array<() => void> = [];
  h.client.getPost.mockImplementation(async (...args: unknown[]) => {
    const [, , id, signal] = args as [string, string, string, AbortSignal];
    await new Promise<void>((done, failed) => {
      waits.push(done);
      signal.addEventListener('abort', () => failed(signal.reason as Error));
    });
    return post(id);
  });
  return async (times: number) => {
    for (let i = 0; i < times; i++) {
      waits.shift()?.();
      await settle();
    }
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
});
afterEach(() => vi.useRealTimers());

describe('what is broken off', () => {
  it('Retry after a cancel during the look-up gets every post', async () => {
    const h = createHarness({ settings: { ...quiet, concurrency: 5 } });
    await h.engine.init();
    const answer = slowly(h);
    const id = await h.engine.create({ kind: 'refs', refs: refs(40) });
    await settle();
    await answer(30);
    await h.engine.act(id, 'cancel');
    await settle();
    await h.engine.act(id, 'retry');
    await settle();
    await answer(41);
    for (let i = 0; i < 40; i++) {
      h.downloads.finishAll();
      await settle();
    }
    const job = h.engine.get(id)!;
    const done = job.items.filter((i) => i.status === 'done').length;
    const cancelled = job.items.filter((i) => i.status === 'cancelled').length;
    expect({ status: job.status, done, cancelled }).toEqual({
      status: 'done',
      done: 40,
      cancelled: 0,
    });
  });

  it('a pause during the look-up does not name the download after its first post', async () => {
    const h = createHarness({ settings: quiet });
    await h.engine.init();
    const answer = slowly(h);
    const id = await h.engine.create({ kind: 'refs', refs: refs(3) });
    await settle();
    await answer(1);
    await h.engine.act(id, 'pause');
    await settle();
    await h.engine.act(id, 'resume');
    await settle();
    await answer(3);
    expect(h.engine.get(id)!.postCount).toBe(3);
    expect(h.engine.get(id)!.title).toBe('3 posts');
  });

  it('a queue read late is not read twice over', async () => {
    const old = createHarness({ posts: [post('1')], settings: quiet });
    await old.engine.init();
    await old.engine.create({ kind: 'refs', refs: refs(1) });
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    const saved: Job[] = old.saved().map((j) => ({ ...j, id: 'old' }));
    expect(saved).toHaveLength(1);

    let calls = 0;
    const release: Array<() => void> = [];
    const h = createHarness({
      posts: [post('2'), post('3')],
      settings: quiet,
      deps: {
        store: {
          load: async () => {
            if (++calls === 1) throw new Error('busy');
            await new Promise<void>((done) => release.push(done));
            return structuredClone(saved);
          },
          save: async () => undefined,
        },
      },
    });
    await h.engine.init();
    // Two downloads started right after each other, while the queue is read.
    const request = (postId: string): JobRequest => ({
      kind: 'refs',
      refs: [{ service: 'patreon', creatorId: '7', postId }],
    });
    await h.engine.create(request('2'));
    await h.engine.create(request('3'));
    await settle();
    release.forEach((done) => done());
    await settle();
    const ids = h.engine.list().map((j) => j.id);
    expect(ids).toEqual([...new Set(ids)]);
    expect(ids).toHaveLength(3);
  });

  it('a failed check does not make old posts new', () => {
    const at = '2020-01-01T00:00:00';
    const page = Array.from({ length: 50 }, (_, i) => ({ ...post(String(100 - i)), added: at }));
    const now = Date.parse('2026-11-04T00:00:00Z');
    const entry = {
      ...createWatchEntry('patreon', '7', 'Histy', 0),
      autoDownload: true,
      lastCheckedAt: now - 1000,
      // The last check could not reach the site.
      error: 'offline',
      updated: '2026-11-01T00:00:00',
      // The last of the page was never seen: a newer post was taken down and it moved up.
      seenIds: page.slice(0, 49).map((p) => p.id),
    };
    const result = applyCheck(entry, page, now);
    expect(result.found.map((p) => p.id)).toEqual([]);
    // Nor when only the last check that worked is known, or not even that.
    const { updated: _updated, ...without } = entry;
    const since = (more: object) => applyCheck({ ...without, ...more }, page, now).found.length;
    expect(since({ goodAt: now - 5000 })).toBe(0);
    expect(since({})).toBe(1);
    expect(result.entry.goodAt).toBe(now);
  });
});
