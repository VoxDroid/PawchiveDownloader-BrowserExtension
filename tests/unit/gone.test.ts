import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GONE_LIMIT, GONE_TTL_MS, GoneFiles, goneKey, type GoneFile } from '../../src/lib/gone';
import type { Job, JobRequest } from '../../src/lib/jobs/types';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import postFull from '../fixtures/post-full.json';
import { createHarness, settle, type HarnessOptions } from '../helpers/engine-harness';

function memory(start: GoneFile[] = [], now = () => 1000) {
  let list = start;
  const setValue = vi.fn(async (next: GoneFile[]) => {
    list = next;
  });
  const gone = new GoneFiles({ getValue: async () => list, setValue }, now);
  return { gone, setValue, list: () => list };
}

describe('the memory of files that are gone', () => {
  it('keys a file by content, and a thumbnail or unnamed one by address', () => {
    expect(goneKey('patreon', 'abc', 'https://n1.pawchive.pw/data/a.png?f=a.png')).toBe(
      'pawchive:abc',
    );
    // What one site lost, another may still have.
    expect(goneKey('patreon@kemono', 'abc', 'https://n1.kemono.cr/data/a.png')).toBe('kemono:abc');
    expect(goneKey('patreon', null, 'https://n1.pawchive.pw/data/a.png?f=a.png')).toBe(
      'https://n1.pawchive.pw/data/a.png',
    );
    const thumbnail = 'https://img.pawchive.pw/thumbnail/data/a.png';
    expect(goneKey('patreon', 'abc', thumbnail)).toBe(thumbnail);
  });

  it('forgets after a week', async () => {
    let now = 0;
    const { gone, list } = memory([], () => now);
    await gone.add('a');
    now = GONE_TTL_MS - 1;
    expect(gone.has('a')).toBe(true);
    now = GONE_TTL_MS;
    expect(gone.has('a')).toBe(false);
    // Expired entries go with the next change.
    await gone.add('b');
    expect(list().map((f) => f.key)).toEqual(['b']);
  });

  it('keeps the newest entries only', async () => {
    const { gone, list } = memory(
      Array.from({ length: GONE_LIMIT }, (_, i) => ({ key: String(i), at: 999 })),
    );
    await gone.load();
    await gone.add('5');
    await gone.add('new');
    expect(list()).toHaveLength(GONE_LIMIT);
    expect(list()[0]!.key).toBe('1');
    expect(list().at(-1)!.key).toBe('new');
  });

  it('drops one, and writes nothing for one it does not have', async () => {
    const { gone, list, setValue } = memory([
      { key: 'a', at: 999 },
      { key: 'c', at: 999 },
    ]);
    await gone.load();
    await gone.delete('b');
    expect(setValue).not.toHaveBeenCalled();
    await gone.delete('a');
    expect(list()).toEqual([{ key: 'c', at: 999 }]);
    expect(gone.has('a')).toBe(false);
  });
});

describe('downloading files that are gone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const post = normalizePost(postFull);
  const file = post.files[0]!;
  const request = (options: object = {}): JobRequest => ({
    kind: 'posts',
    posts: [{ post, fileIndexes: [file.index] }],
    options: { saveContent: 'none', thumbnailFallback: false, ...options },
  });

  function harness(options: HarnessOptions = {}, status: number | null = 404) {
    const h = createHarness({ ...options, settings: { maxRetries: 0, ...options.settings } });
    h.statusOf.mockResolvedValue(status);
    return h;
  }
  type Harness = ReturnType<typeof harness>;

  async function start(h: Harness, what: JobRequest): Promise<Job> {
    const id = await h.engine.create(what);
    await settle();
    return h.engine.get(id)!;
  }

  async function fail(h: Harness, error = 'SERVER_BAD_CONTENT'): Promise<void> {
    h.downloads.fail(h.downloads.running[0]!.id, error);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
  }

  it('remembers a 404 and skips the file next time, saying why', async () => {
    const h = harness();
    const first = await start(h, request());
    await fail(h);
    expect(first.items[0]).toMatchObject({ status: 'failed', error: 'HTTP 404', gone: true });
    expect(h.statusOf).toHaveBeenCalledWith(file.url);
    expect(h.goneList().map((f) => f.key)).toEqual([`pawchive:${file.hash}`]);
    // Not tried again by itself.
    expect(h.engine.autoRetry(0, 3)).toBe(0);

    const second = await start(h, request());
    expect(second.items[0]).toMatchObject({ status: 'skipped', skipReason: 'gone' });
    expect(second.status).toBe('done');
    expect(h.engine.list().at(-1)!.stats.gone).toBe(1);
    expect(h.downloads.all).toHaveLength(1);
  });

  it('asks at once, without further tries, on a 410', async () => {
    const h = harness({ settings: { maxRetries: 3 } }, 410);
    const job = await start(h, request());
    await fail(h, 'SERVER_FAILED');
    expect(job.items[0]).toMatchObject({ status: 'failed', error: 'HTTP 410' });
    expect(h.downloads.all).toHaveLength(1);
  });

  it.each([
    ['SERVER_FAILED', 500],
    ['SERVER_FAILED', 429],
    ['SERVER_BAD_CONTENT', 403],
    ['SERVER_BAD_CONTENT', null],
    ['NETWORK_FAILED', 404],
    ['SERVER_FORBIDDEN', 404],
  ])('remembers nothing for %s with a status of %s', async (error, status) => {
    const h = harness({}, status);
    const job = await start(h, request());
    await fail(h, error);
    expect(job.items[0]).toMatchObject({ status: 'failed', error });
    expect(h.goneList()).toEqual([]);
  });

  it('asks again on Retry, and forgets the file when it is there', async () => {
    const h = harness();
    await start(h, request());
    await fail(h);
    const job = await start(h, request());
    await h.engine.act(job.id, 'retry');
    await settle();
    expect(job.items[0]!.skipReason).toBeUndefined();
    h.downloads.finishAll();
    await settle();
    expect(job.items[0]!.status).toBe('done');
    expect(h.goneList()).toEqual([]);
  });

  it('asks again when downloading again on purpose', async () => {
    const h = harness();
    await start(h, request());
    await fail(h);
    await start(h, request({ askAgain: true }));
    expect(h.downloads.running).toHaveLength(1);
    await fail(h);
    expect(h.goneList()).toHaveLength(1);

    // There after all, with the post's text beside it.
    const job = await start(h, request({ askAgain: true, saveContent: 'txt' }));
    h.downloads.finishAll();
    await settle();
    expect(job.status).toBe('done');
    expect(h.goneList()).toEqual([]);
  });

  it('takes the preview of a file known to be gone', async () => {
    const h = harness();
    await start(h, request());
    await fail(h);
    const job = await start(h, request({ thumbnailFallback: true }));
    expect(h.downloads.running[0]!.url).toBe(file.thumbnailUrl);
    // A preview that is gone as well goes by its own address.
    await fail(h);
    expect(h.goneList().map((f) => f.key)).toEqual([`pawchive:${file.hash}`, file.thumbnailUrl]);
    expect(job.items[0]).toMatchObject({
      status: 'failed',
      path: expect.not.stringContaining('_preview'),
    });
    const next = await start(h, request({ thumbnailFallback: true }));
    expect(next.items[0]).toMatchObject({ status: 'skipped', skipReason: 'gone' });
    expect(h.downloads.all).toHaveLength(2);
  });

  it('remembers files an archive could not get, and leaves them out of the next', async () => {
    const h = harness();
    h.zip.run.mockImplementationOnce((async (spec: { entries: Array<{ name: string }> }) => ({
      parts: [{ url: 'blob:zip', size: 1, revoke: () => undefined }],
      failed: [
        { name: spec.entries[0]!.name, error: 'HTTP 404' },
        { name: spec.entries[1]!.name, error: 'HTTP 500' },
      ],
      deferred: [],
    })) as never);
    const zipped: JobRequest = {
      kind: 'posts',
      // The third file comes: an archive is made, and lists the others beside it.
      posts: [{ post, fileIndexes: [1, 2, 3] }],
      options: { saveContent: 'txt', thumbnailFallback: false, mode: 'zip' },
    };
    const first = await start(h, zipped);
    h.downloads.finishAll();
    await settle();
    expect(h.goneList().map((f) => f.key)).toEqual([`pawchive:${file.hash}`]);
    expect(first.items.filter((i) => i.gone)).toHaveLength(1);

    const second = await start(h, zipped);
    const spec = (h.zip.run.mock.calls[1] as unknown as [{ entries: Array<{ name: string }> }])[0];
    expect(spec.entries).toHaveLength(3);
    h.downloads.finishAll();
    await settle();
    expect(second.items.at(-1)).toMatchObject({ status: 'skipped', skipReason: 'gone' });
    expect(second.items[0]).toMatchObject({ missing: [expect.any(String)] });

    // On purpose, the archive asks for it again and forgets it.
    const third = await start(h, { ...zipped, options: { ...zipped.options, askAgain: true } });
    h.downloads.finishAll();
    await settle();
    expect(third.items[0]!.status).toBe('done');
    expect(h.goneList()).toEqual([]);
  });

  it('goes on when the memory cannot be read or written', async () => {
    const broken = async () => {
      throw new Error('no storage');
    };
    const h = harness({
      deps: { gone: { load: broken, has: () => false, add: broken, delete: broken } },
    });
    await h.engine.init();
    const job = await start(h, request({ askAgain: true }));
    await fail(h);
    expect(job.items[0]!.error).toBe('HTTP 404');
    await h.engine.act(job.id, 'retry');
    await settle();
    h.downloads.finishAll();
    await settle();
    expect(job.items[0]!.status).toBe('done');
  });
});
