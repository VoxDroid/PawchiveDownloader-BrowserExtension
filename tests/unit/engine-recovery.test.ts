/**
 * The queue when something goes wrong: saved state after a restart, a browser
 * or a site that fails, and actions taken at awkward moments.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import full from '../fixtures/post-full.json';
import previewOnly from '../fixtures/post-preview-only.json';
import relayHtml from '../fixtures/post-preview-only.html?raw';
import type { EngineDeps } from '../../src/lib/jobs/engine';
import { DEFAULT_JOB_OPTIONS } from '../../src/lib/jobs/plan';
import type { FileItem, Item, Job, TextItem, ZipItem } from '../../src/lib/jobs/types';
import type { Logger } from '../../src/lib/log';
import { abortError } from '../../src/lib/net/limiter';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import { parseRelayLinks } from '../../src/lib/pawchive/relay';
import type { Post } from '../../src/lib/pawchive/types';
import { createHarness, settle } from '../helpers/engine-harness';

const post = normalizePost(full);
const preview = normalizePost(previewOnly);
const creator = { service: 'patreon', id: '2581747', name: 'Histy' };
/** The archive entry made from the file with index 1. */
const BIG = '01_Screenshot (1790).png';
const ref = (p: Post) => ({ service: p.service, creatorId: p.creatorId, postId: p.id });

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  // An hour before the relay links of the fixture page expire.
  vi.setSystemTime(new Date(1794933059 * 1000 - 3_600_000));
});

afterEach(() => {
  vi.useRealTimers();
});

function spyLog() {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    scope: (): Logger => log,
  };
  return log;
}

function fileItem(extra: Partial<FileItem> = {}): FileItem {
  return {
    id: 'p:1',
    kind: 'file',
    post: { service: 'patreon', creatorId: '1', postId: 'p' },
    label: 'a.png',
    path: 'Pawchive/a.png',
    status: 'pending',
    attempts: 0,
    bytes: 0,
    totalBytes: 0,
    source: {
      url: 'https://n1.pawchive.pw/data/a.png',
      relay: false,
      path: '/a.png',
      name: 'a.png',
    },
    hash: null,
    category: 'image',
    ...extra,
  };
}

function savedJob(id: string, items: Item[], extra: Partial<Job> = {}): Job {
  return {
    id,
    createdAt: 0,
    title: id,
    subtitle: '',
    creator: null,
    status: 'running',
    options: { ...DEFAULT_JOB_OPTIONS },
    postCount: 1,
    items,
    refs: [],
    ...extra,
  };
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function oneFile(settings: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness({
    ...settings,
    settings: { saveContent: 'none', ...settings.settings },
  });
  await h.engine.init();
  const id = await h.engine.create({
    kind: 'posts',
    creator,
    posts: [{ post, fileIndexes: [1] }],
  });
  await settle();
  return { h, id, job: h.engine.get(id)! };
}

describe('saved state after a restart', () => {
  it('loads once, however often it is asked to start', async () => {
    const load = vi.fn(async () => [savedJob('saved', [fileItem()])]);
    const h = createHarness({ deps: { store: { load, save: async () => undefined } } });
    await h.engine.init();
    await h.engine.init();
    await settle();
    expect(load).toHaveBeenCalledOnce();
    expect(h.downloads.all).toHaveLength(1);
  });

  it('starts empty when the saved queue cannot be read, and still takes jobs', async () => {
    const log = spyLog();
    const h = createHarness({
      settings: { saveContent: 'none' },
      deps: {
        log,
        store: {
          load: async () => {
            throw new Error('corrupt');
          },
          save: async () => undefined,
        },
      },
    });
    await h.engine.init();
    expect(h.engine.list()).toEqual([]);
    expect(log.error).toHaveBeenCalledWith('Could not load saved jobs', expect.any(Error));
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    expect(h.downloads.running).toHaveLength(1);
  });

  it('reads a queue again that could not be read, before it saves a new one', async () => {
    let tries = 0;
    const saves: Job[][] = [];
    const old = savedJob('old', [], { status: 'paused' });
    const h = createHarness({
      settings: { saveContent: 'none' },
      deps: {
        log: spyLog(),
        store: {
          load: async () => {
            tries += 1;
            if (tries < 3) throw new Error('busy');
            return [old];
          },
          save: async (jobs) => void saves.push([...jobs]),
        },
      },
    });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await vi.waitFor(() => expect(saves.length).toBeGreaterThan(0), { timeout: 5000 });
    // Nothing was written over the old jobs, and the new one is beside them.
    for (const jobs of saves) expect(jobs.map((j) => j.id)).toContain('old');
    expect(saves[0]).toHaveLength(2);
  });

  it('gives a queue up that stays unreadable, not the new jobs', async () => {
    const save = vi.fn(async () => undefined);
    const load = vi.fn(async () => {
      throw new Error('corrupt');
    });
    const h = createHarness({
      settings: { saveContent: 'none' },
      deps: { log: spyLog(), store: { load, save } },
    });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await vi.waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 9000 });
    expect(load).toHaveBeenCalledTimes(5);
  }, 12_000);

  it('looks up the posts of a job that was still doing so', async () => {
    const job = savedJob('saved', [], {
      status: 'resolving',
      request: { kind: 'refs', refs: [ref(post)] },
    });
    const h = createHarness({ saved: [job], posts: [post], settings: { saveContent: 'none' } });
    await h.engine.init();
    await settle();
    expect(h.client.getPost).toHaveBeenCalledOnce();
    expect(h.engine.get('saved')).toMatchObject({ status: 'running', postCount: 1 });
  });

  it('leaves a job alone that says it is looking up but has nothing to look up', async () => {
    const h = createHarness({ saved: [savedJob('odd', [], { status: 'resolving' })] });
    await h.engine.init();
    await settle();
    expect(h.client.getPost).not.toHaveBeenCalled();
    expect(h.client.getAllCreatorPosts).not.toHaveBeenCalled();
    expect(h.engine.get('odd')!.status).toBe('resolving');
  });

  it('takes the received bytes of a finished download that reports no total', async () => {
    const done = fileItem({ id: 'p:0', status: 'done', bytes: 3 });
    const finished = fileItem({ status: 'active', downloadId: 99 });
    const h = createHarness({ saved: [savedJob('saved', [done, finished])] });
    vi.spyOn(h.downloads.port, 'get').mockResolvedValue({
      id: 99,
      state: 'complete',
      bytesReceived: 77,
      totalBytes: 0,
    });
    await h.engine.init();
    await settle();
    expect(h.engine.get('saved')!.items).toMatchObject([
      { status: 'done', bytes: 3 },
      { status: 'done', bytes: 77, totalBytes: 77 },
    ]);
    expect(h.downloads.all).toHaveLength(0);
  });

  it('looks at what finished while the worker slept, and records it', async () => {
    const h = createHarness({
      saved: [
        savedJob('saved', [
          fileItem({ status: 'active', downloadId: 98, hash: 'page', thumbnail: null }),
          fileItem({ id: 'p:2', status: 'active', downloadId: 99, hash: 'file' }),
        ]),
      ],
      settings: { maxRetries: 0 },
    });
    const finished = { url: '', filename: '', state: 'complete', bytes: 50 } as const;
    h.downloads.all.push({ ...finished, id: 98, mime: 'text/html' }, { ...finished, id: 99 });
    await h.engine.init();
    await settle();
    expect(h.engine.get('saved')!.items.map((i) => i.status)).toEqual(['failed', 'done']);
    expect(h.downloads.removedFiles).toEqual([98]);
    expect(h.recorded).toEqual(['file']);
  });

  it('starts a file over when the browser cannot say what became of it', async () => {
    const h = createHarness({
      saved: [savedJob('saved', [fileItem({ status: 'active', downloadId: 99 })])],
    });
    vi.spyOn(h.downloads.port, 'get').mockRejectedValueOnce(new Error('gone'));
    await h.engine.init();
    await settle();
    expect(h.downloads.running).toHaveLength(1);
    expect(h.downloads.running[0]!.id).not.toBe(99);
  });

  it('retries a download it was watching again when that one fails', async () => {
    const h = createHarness({
      saved: [savedJob('saved', [fileItem({ status: 'active', downloadId: 99 })])],
    });
    h.downloads.all.push({ id: 99, url: '', filename: '', state: 'in_progress', bytes: 0 });
    await h.engine.init();
    await settle();
    h.downloads.fail(99, 'NETWORK_FAILED');
    await settle();
    expect(h.engine.get('saved')!.items[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      error: 'NETWORK_FAILED',
    });
    expect(h.downloads.erased).toEqual([99]);
  });

  it('finishes a saved job and lists a failed file that has no message', async () => {
    const h = createHarness({
      saved: [savedJob('saved', [fileItem({ status: 'failed' })])],
    });
    await h.engine.init();
    await settle();
    expect(h.history[0]).toMatchObject({ status: 'failed', errors: ['a.png: '] });
  });

  it('titles a comments file saved without page details by its post', async () => {
    const comments: TextItem = {
      ...fileItem(),
      id: 'p:comments.txt',
      kind: 'text',
      label: 'comments.txt',
      path: 'Pawchive/comments.txt',
      text: '',
      mime: 'text/plain',
      fetch: 'comments',
    };
    const announcements: TextItem = {
      ...comments,
      id: 'creator:announcements',
      label: 'announcements.txt',
      fetch: 'announcements',
    };
    const texts: string[] = [];
    const h = createHarness({
      saved: [savedJob('saved', [comments, announcements])],
      comments: [{ id: '1', parentId: null, author: 'Ann', content: 'Hi', published: null }],
      deps: {
        textUrl: async (text) => {
          texts.push(text);
          return { url: 'blob:text', revoke: () => undefined };
        },
      },
    });
    await h.engine.init();
    await settle();
    h.downloads.finishAll();
    await settle();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('Comments on p\n');
    // No announcements: nothing to write.
    expect(h.engine.get('saved')!.items[1]).toMatchObject({
      status: 'skipped',
      skipReason: 'empty',
    });
  });
});

describe('comments and announcements', () => {
  async function run(extra: Parameters<typeof createHarness>[0]) {
    const texts: string[] = [];
    const h = createHarness({
      ...extra,
      settings: {
        saveContent: 'none',
        saveComments: true,
        saveAnnouncements: true,
        concurrency: 5,
      },
      deps: {
        textUrl: async (text) => {
          texts.push(text);
          return { url: 'blob:text', revoke: () => undefined };
        },
      },
    });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [] }],
    });
    await settle();
    return { h, texts, job: h.engine.get(id)! };
  }

  it('writes nothing for a post without either', async () => {
    const { texts, job } = await run({});
    expect(texts).toEqual([]);
    expect(job.items.map((i) => [i.label, i.status])).toEqual([
      ['comments.txt', 'skipped'],
      ['announcements.txt', 'skipped'],
    ]);
    expect(job.status).toBe('done');
  });

  it('writes what the creator announced', async () => {
    const { texts } = await run({
      announcements: [{ content: 'Away in May', published: '2026-05-01T00:00:00' }],
    });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('Announcements by Histy');
    expect(texts[0]).toContain('Away in May');
  });
});

describe('the queue', () => {
  it('counts the jobs that are at work, leaving paused ones out', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    expect(h.engine.busy).toBe(true);
    expect(h.engine.activeCount).toBe(1);
    await h.engine.act(id, 'pause');
    expect(h.engine.busy).toBe(false);
    expect(h.engine.activeCount).toBe(0);
  });

  it('counts running, waiting and looking-up jobs alike', async () => {
    const h = createHarness({ settings: { concurrency: 1, saveContent: 'none' } });
    h.client.getAllCreatorPosts.mockReturnValue(deferred<Post[]>().promise);
    await h.engine.init();
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [2] }] });
    await h.engine.create({ kind: 'creator', service: 'patreon', creatorId: '1' });
    await settle();
    expect(h.engine.list().map((j) => j.status)).toEqual(['running', 'queued', 'resolving']);
    expect(h.engine.activeCount).toBe(3);
  });

  it('gives each job an id of its own when none is supplied', async () => {
    const h = createHarness({ deps: { newId: undefined } });
    await h.engine.init();
    const a = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    const b = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [2] }] });
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/);
    expect(b).not.toBe(a);
  });

  it('finishes a request without any post as an empty job', async () => {
    const h = createHarness();
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [] });
    await settle();
    expect(h.engine.get(id)).toMatchObject({ title: 'Posts', status: 'done', items: [] });
    expect(h.history).toEqual([]);
  });

  it('keeps downloading when the queue cannot be saved', async () => {
    const log = spyLog();
    const h = createHarness({
      settings: { saveContent: 'none' },
      deps: {
        log,
        store: {
          load: async () => [],
          save: async () => {
            throw new Error('quota');
          },
        },
      },
    });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(log.warn).toHaveBeenCalledWith('Could not save jobs', expect.any(Error));
    expect(h.downloads.running).toHaveLength(1);
  });

  it('measures speed over recent samples and never reports a negative one', async () => {
    const { h } = await oneFile();
    expect(h.engine.list()[0]!.speed).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    // Too soon for a second sample.
    expect(h.engine.list()[0]!.speed).toBe(0);
    h.downloads.running[0]!.bytes = 5000;
    await h.engine.refreshProgress();
    await vi.advanceTimersByTimeAsync(900);
    expect(h.engine.list()[0]!.speed).toBe(5000);
    // The system clock is set back.
    vi.setSystemTime(Date.now() - 60_000);
    expect(h.engine.list()[0]!.speed).toBe(0);
  });

  it('ignores actions that do not fit the state of a job', async () => {
    const { h, id, job } = await oneFile();
    await h.engine.act(id, 'resume');
    expect(job.status).toBe('running');
    h.downloads.finishAll();
    await settle();
    const finishedAt = job.finishedAt;
    await h.engine.act(id, 'pause');
    await h.engine.act(id, 'cancel');
    await h.engine.act(id, 'resume');
    expect(job).toMatchObject({ status: 'done', finishedAt });
    expect(h.history).toHaveLength(1);
    await h.engine.act(id, 'remove');
    expect(h.engine.list()).toEqual([]);
    expect(h.downloads.cancelled).toEqual([]);
  });

  it('retries only what failed or was cancelled', async () => {
    const h = createHarness({
      saved: [
        savedJob(
          'saved',
          [
            fileItem({ id: 'p:1', status: 'done' }),
            fileItem({ id: 'p:2', status: 'failed', attempts: 4, error: 'HTTP 500' }),
          ],
          { status: 'done' },
        ),
      ],
    });
    await h.engine.init();
    await h.engine.act('saved', 'retry');
    expect(h.engine.get('saved')!.items).toMatchObject([
      { status: 'done' },
      { status: 'active', attempts: 0, error: undefined },
    ]);
  });
});

describe('looking up posts when something goes wrong', () => {
  it('downloads everything when the history cannot be asked', async () => {
    const h = createHarness({
      settings: { saveContent: 'none', concurrency: 5 },
      deps: {
        history: {
          knownHashes: async () => {
            throw new Error('database closed');
          },
          wholePosts: async () => new Map(),
          savedTexts: async () => new Map(),
          record: async () => undefined,
          add: async () => undefined,
        },
      },
    });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', creator, posts: [{ post }] });
    await settle();
    expect(h.engine.get(id)!.items.every((i) => i.status === 'active')).toBe(true);
    expect(h.downloads.running).toHaveLength(5);
  });

  it('saves no post twice when retried after planning broke off midway', async () => {
    const second = { ...post, id: 'second' };
    const h = createHarness({ settings: { saveContent: 'none', skipDownloaded: false } });
    h.client.getPost
      .mockResolvedValueOnce(post)
      .mockResolvedValueOnce({ ...second, files: null as unknown as Post['files'] });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'refs', creator, refs: [ref(post), ref(second)] });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.status).toBe('failed');

    h.client.getPost.mockResolvedValueOnce(post).mockResolvedValueOnce(second);
    await h.engine.act(id, 'retry');
    await settle();
    expect(job.postCount).toBe(2);
    expect(job.items).toHaveLength(10);
    expect(new Set(job.items.map((i) => i.id)).size).toBe(10);
  });

  it('adds the announcements of a creator once', async () => {
    const h = createHarness({
      settings: { saveContent: 'none', saveAnnouncements: true, skipDownloaded: false },
      posts: [post, { ...post, id: 'second' }],
    });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'creator',
      service: 'patreon',
      creatorId: '2581747',
    });
    await settle();
    const items = h.engine.get(id)!.items;
    expect(items.filter((i) => i.id === 'creator:announcements')).toHaveLength(1);
  });

  it('stops looking up when paused and starts again on resume', async () => {
    const h = createHarness({ posts: [post], settings: { saveContent: 'none' } });
    h.client.getPost.mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise<Post>((_, reject) => {
          const signal = args[3] as AbortSignal;
          signal.addEventListener('abort', () => reject(abortError(signal)));
        }),
    );
    await h.engine.init();
    const id = await h.engine.create({ kind: 'refs', refs: [ref(post)] });
    await h.engine.act(id, 'pause');
    await settle();
    const job = h.engine.get(id)!;
    expect(job).toMatchObject({ status: 'paused', items: [] });
    expect(job.error).toBeUndefined();

    await h.engine.act(id, 'resume');
    await settle();
    expect(h.client.getPost).toHaveBeenCalledTimes(2);
    expect(job.status).toBe('running');
  });

  it('keeps the message of a failure that is not an Error', async () => {
    const h = createHarness();
    h.client.getAllCreatorPosts.mockRejectedValueOnce('offline');
    await h.engine.init();
    const id = await h.engine.create({ kind: 'creator', service: 'patreon', creatorId: '1' });
    await settle();
    expect(h.engine.get(id)).toMatchObject({ status: 'failed', error: 'offline' });
    expect(h.onFinished).toHaveBeenCalledOnce();
  });

  it('names no creator for posts of several creators', async () => {
    const other = { ...post, id: 'other', creatorId: '99' };
    const h = createHarness({ posts: [post, other], settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'refs', refs: [ref(post), ref(other)] });
    await settle();
    expect(h.client.getCreator).not.toHaveBeenCalled();
    expect(h.engine.get(id)).toMatchObject({ creator: null, title: '2 posts', subtitle: '' });
  });

  it('goes on without the profile, and names an untitled post by its id', async () => {
    const untitled = { ...post, title: '' };
    const h = createHarness({ posts: [untitled], settings: { saveContent: 'none' } });
    h.client.getCreator.mockRejectedValueOnce(new Error('HTTP 500'));
    await h.engine.init();
    const id = await h.engine.create({ kind: 'refs', refs: [ref(untitled)] });
    await settle();
    expect(h.engine.get(id)).toMatchObject({
      creator: null,
      title: untitled.id,
      status: 'running',
    });
  });

  it('calls a creator by id when the profile cannot be loaded', async () => {
    const h = createHarness({ posts: [post], settings: { saveContent: 'none' } });
    h.client.getCreator.mockRejectedValueOnce(new Error('HTTP 500'));
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'creator',
      service: 'patreon',
      creatorId: '2581747',
    });
    await settle();
    expect(h.engine.get(id)).toMatchObject({
      title: '2581747',
      creator: { service: 'patreon', id: '2581747', name: '2581747' },
    });
  });

  it('treats posts without a date as older than any date asked for', async () => {
    const h = createHarness();
    const undated = { ...post, published: null };
    let stop: boolean | undefined;
    h.client.getAllCreatorPosts.mockImplementationOnce(async (_s, _c, o) => {
      stop = o?.stopWhen?.([undated]);
      return [undated];
    });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'creator',
      service: 'patreon',
      creatorId: '1',
      since: '2026-01-01',
    });
    await settle();
    expect(stop).toBe(true);
    expect(h.engine.get(id)).toMatchObject({ error: 'nothing-found', items: [] });
  });
});

describe('relay lookups and interruptions', () => {
  const relay = parseRelayLinks(relayHtml);
  const previewJob = (index: number) => ({
    kind: 'posts' as const,
    posts: [{ post: preview, fileIndexes: [index] }],
  });

  it('asks again after a lookup that failed', async () => {
    const h = createHarness({ relay, settings: { saveContent: 'none' } });
    const first = deferred<typeof relay>();
    h.client.getRelayIndex.mockReturnValueOnce(first.promise);
    await h.engine.init();
    const id = await h.engine.create(previewJob(1));
    await h.engine.act(id, 'pause');
    first.reject(new Error('HTTP 500'));
    await settle();
    await h.engine.act(id, 'resume');
    await settle();
    expect(h.client.getRelayIndex).toHaveBeenCalledTimes(2);
    expect(h.downloads.running).toHaveLength(1);
  });

  it('keeps a newer lookup when an old one fails late', async () => {
    // (The two are for one post: else the second would wait for the first.)
    const settings = { saveContent: 'none', skipDownloaded: false } as const;
    const h = createHarness({ relay, settings });
    const old = deferred<typeof relay>();
    h.client.getRelayIndex.mockReturnValueOnce(old.promise);
    await h.engine.init();
    const first = await h.engine.create(previewJob(1));
    await h.engine.act(first, 'pause');
    // Longer than the links of a post are kept.
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await h.engine.create(previewJob(2));
    await settle();
    old.reject(new Error('too slow'));
    await settle();
    await h.engine.act(first, 'resume');
    await settle();
    expect(h.client.getRelayIndex).toHaveBeenCalledTimes(2);
    expect(h.downloads.running).toHaveLength(2);
  });

  it('builds no archive when paused while the links are looked up', async () => {
    const h = createHarness({ relay, settings: { downloadMode: 'zip', saveContent: 'none' } });
    const lookup = deferred<typeof relay>();
    h.client.getRelayIndex.mockReturnValueOnce(lookup.promise);
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post: preview }] });
    await settle();
    await h.engine.act(id, 'pause');
    lookup.resolve(relay);
    await settle();
    expect(h.zip.run).not.toHaveBeenCalled();
    expect(h.engine.get(id)!.items[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('looks up fresh links after a relay download breaks off', async () => {
    const h = createHarness({ relay, settings: { saveContent: 'none' } });
    const penalize = vi.spyOn(h.limiter, 'penalize');
    await h.engine.init();
    await h.engine.create(previewJob(1));
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'NETWORK_FAILED');
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(penalize).toHaveBeenCalledWith('https://pawchive.pw/', 0);
    expect(h.client.getRelayIndex).toHaveBeenCalledTimes(2);
    expect(h.downloads.running).toHaveLength(1);
  });
});

describe('what the browser says about a download', () => {
  it('notices a download that ended before anyone listened', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    h.downloads.port.start.mockImplementationOnce(async ({ url, filename }) => {
      h.downloads.all.push({ id: 500, url, filename, state: 'complete', bytes: 7 });
      return 500;
    });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    expect(h.engine.get(id)!.items[0]).toMatchObject({ status: 'done', bytes: 7 });
  });

  it('lets go of a download the browser no longer knows', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    h.downloads.port.start.mockResolvedValueOnce(500);
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    expect(h.engine.get(id)!.items[0]!.status).toBe('cancelled');
  });

  it('lets go of a download the browser cannot report on', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    vi.spyOn(h.downloads.port, 'get').mockRejectedValueOnce(new Error('no access'));
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    expect(h.engine.get(id)!.items[0]!.status).toBe('cancelled');
  });

  it('ignores events that end nothing', async () => {
    const { h, job } = await oneFile();
    const download = h.downloads.running[0]!;
    h.engine.onDownloadChanged(download.id + 1, 'complete');
    h.engine.onDownloadChanged(download.id, undefined);
    h.engine.onDownloadChanged(download.id, 'in_progress');
    await settle();
    expect(job.items[0]!.status).toBe('active');
  });

  it('believes the event when the download has already left the list', async () => {
    const { h, job } = await oneFile();
    vi.spyOn(h.downloads.port, 'get').mockResolvedValueOnce(null);
    h.downloads.finishAll();
    await settle();
    expect(job.items[0]!.status).toBe('done');
  });

  it('retries a download interrupted without a reason', async () => {
    const { h, job } = await oneFile();
    const penalize = vi.spyOn(h.limiter, 'penalize');
    const download = h.downloads.running[0]!;
    download.state = 'interrupted';
    h.engine.onDownloadChanged(download.id, 'interrupted');
    await settle();
    expect(job.items[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      error: 'Download interrupted',
    });
    expect(penalize).toHaveBeenCalledWith(download.url, 0);
  });

  it('does not slow the site down for an error that is not its own', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    h.downloads.failStart = 'Downloads are blocked';
    const penalize = vi.spyOn(h.limiter, 'penalize');
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    expect(h.engine.get(id)!.items[0]!.error).toBe('Downloads are blocked');
    expect(penalize).not.toHaveBeenCalled();
  });

  it('skips progress it cannot read, and announces only real changes', async () => {
    const onChange = vi.fn();
    const { h } = await oneFile({ deps: { onChange } });
    onChange.mockClear();
    const get = vi.spyOn(h.downloads.port, 'get');
    get.mockRejectedValueOnce(new Error('busy'));
    await h.engine.refreshProgress();
    get.mockResolvedValueOnce(null);
    await h.engine.refreshProgress();
    expect(onChange).not.toHaveBeenCalled();
    await h.engine.refreshProgress();
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('survives a browser that will not cancel or forget a download', async () => {
    const { h, id, job } = await oneFile();
    const cancel = vi.spyOn(h.downloads.port, 'cancel').mockRejectedValue(new Error('no'));
    const erase = vi.spyOn(h.downloads.port, 'erase').mockRejectedValue(new Error('no'));
    await h.engine.act(id, 'cancel');
    await settle();
    expect(cancel).toHaveBeenCalledOnce();
    expect(erase).toHaveBeenCalledOnce();
    expect(job.status).toBe('cancelled');
    expect(job.items[0]).toMatchObject({ status: 'cancelled', downloadId: undefined });
  });
});

describe('archives', () => {
  const zipRun = () => createHarness({ settings: { downloadMode: 'zip', saveContent: 'none' } });
  const create = (h: ReturnType<typeof zipRun>) =>
    h.engine.create({ kind: 'posts', creator, posts: [{ post, fileIndexes: [1, 2] }] });

  it('starts over, without using up an attempt, when the build is broken off', async () => {
    const h = zipRun();
    h.zip.run.mockRejectedValueOnce(abortError());
    await h.engine.init();
    const id = await create(h);
    await settle();
    expect(h.zip.run).toHaveBeenCalledTimes(2);
    expect(h.engine.get(id)!.items[0]).toMatchObject({ attempts: 0, status: 'active' });
  });

  it('keeps the message of a failed build and retries it', async () => {
    const h = zipRun();
    h.zip.run.mockRejectedValueOnce('out of memory');
    await h.engine.init();
    const id = await create(h);
    await settle();
    expect(h.engine.get(id)!.items[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      error: 'out of memory',
    });
  });

  it('slows the site down when saving a part fails on the server side', async () => {
    const h = zipRun();
    const penalize = vi.spyOn(h.limiter, 'penalize');
    await h.engine.init();
    await create(h);
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_FAILED');
    await settle();
    expect(penalize).toHaveBeenCalledWith('https://pawchive.pw/', 0);
  });

  it('shows how much is built, and leaves the archive out of download polling', async () => {
    const h = zipRun();
    const built = deferred<never>();
    h.zip.run.mockImplementationOnce((...args: unknown[]) => {
      (args[1] as { progress(bytes: number): void }).progress(1234);
      return built.promise;
    });
    const get = vi.spyOn(h.downloads.port, 'get');
    await h.engine.init();
    await create(h);
    await settle();
    await h.engine.refreshProgress();
    expect(h.engine.list()[0]!.stats.bytes).toBe(1234);
    expect(get).not.toHaveBeenCalled();
  });

  it('puts an oversized file beside an archive saved without a folder', async () => {
    const h = zipRun();
    h.zip.run.mockResolvedValueOnce({
      parts: [],
      failed: [],
      deferred: [{ name: BIG, url: 'https://n1.pawchive.pw/data/big.rar', size: 10 }],
    });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }],
      options: { folderTemplate: '' },
    });
    await settle();
    const [archive, extra] = h.engine.get(id)!.items;
    expect(extra!.path).toBe(`${archive!.path.replace(/\.zip$/, '')}/${BIG}`);
    expect(h.downloads.running[0]!.filename).toBe(extra!.path);
  });

  it('hands entries without a link to the builder, which reports them', async () => {
    const item: ZipItem = {
      ...fileItem(),
      id: 'p:zip',
      kind: 'zip',
      path: 'a.zip',
      entries: [
        { name: 'lost.png', hash: null, category: 'image' },
        {
          name: 'expired.png',
          hash: null,
          category: 'image',
          source: { url: null, relay: true, path: '/expired.png', name: 'expired.png' },
        },
        {
          name: 'there.png',
          hash: null,
          category: 'image',
          source: {
            url: 'https://n1.pawchive.pw/data/there.png',
            relay: false,
            path: '',
            name: '',
          },
        },
      ],
    };
    const h = createHarness({ saved: [savedJob('saved', [item])] });
    const failed = item.entries
      .slice(0, 2)
      .map(({ name }) => ({ name, error: 'No download link' }));
    h.zip.run.mockResolvedValueOnce({
      parts: [{ url: 'blob:a', size: 10, revoke: () => 0 }],
      failed,
      deferred: [],
    });
    await h.engine.init();
    await settle();
    const spec = (h.zip.run.mock.calls[0] as unknown[])[0] as { entries: unknown[] };
    expect(spec.entries).toEqual([
      { name: 'lost.png', url: undefined, category: 'image' },
      { name: 'expired.png', url: undefined, category: 'image' },
      { name: 'there.png', url: 'https://n1.pawchive.pw/data/there.png', category: 'image' },
    ]);
    h.downloads.finishAll();
    await settle();
    expect(h.engine.list()[0]!.stats).toMatchObject({ done: 1, failed: 1, skipped: 1 });
  });
});

describe('failed files', () => {
  it('fails a file that has no link at all', async () => {
    const h = createHarness({ settings: { saveContent: 'none', maxRetries: 0 } });
    const file = { ...post.files[0]!, url: null, thumbnailUrl: null, previewOnly: false };
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post: { ...post, files: [file] } }],
    });
    await settle();
    expect(h.engine.get(id)!.items[0]).toMatchObject({
      status: 'failed',
      error: 'No download link',
    });
  });

  it('has no further fallback for a file that already is its thumbnail', async () => {
    const h = createHarness({ saved: [savedJob('saved', [fileItem({ thumbnail: null })])] });
    await h.engine.init();
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_BAD_CONTENT');
    await settle();
    expect(h.engine.get('saved')!.items[0]!.status).toBe('failed');
  });

  it('keeps the thumbnail type and replaces the extension of the file', async () => {
    const item = fileItem({
      path: 'Pawchive/folder.v2/scan.psd',
      thumbnail: 'https://img.pawchive.pw/thumbnail/data/scan.WEBP?f=scan',
    });
    const h = createHarness({ saved: [savedJob('saved', [item])] });
    await h.engine.init();
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_BAD_CONTENT');
    await settle();
    expect(h.downloads.running[0]!.filename).toBe('Pawchive/folder.v2/scan_preview.webp');
  });

  it('names a thumbnail of unknown type .jpg, also for a file without extension', async () => {
    const item = fileItem({
      path: 'Pawchive/folder.v2/scan',
      thumbnail: 'https://img.pawchive.pw/thumbnail/data/scan',
    });
    const h = createHarness({ saved: [savedJob('saved', [item])] });
    await h.engine.init();
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_BAD_CONTENT');
    await settle();
    expect(h.downloads.running[0]!.filename).toBe('Pawchive/folder.v2/scan_preview.jpg');
  });

  it('tries failed files again later, only in jobs that may still run', async () => {
    const failedAt = Date.now();
    const failed = () => [
      fileItem({ status: 'failed', failedAt, error: 'HTTP 502', attempts: 3 }),
      fileItem({ id: 'p:2', status: 'done' }),
    ];
    const h = createHarness({
      saved: [
        savedJob('finished', failed(), { status: 'done' }),
        savedJob('paused', failed(), { status: 'paused' }),
        savedJob('cancelled', failed(), { status: 'cancelled' }),
        savedJob('looking', failed(), { status: 'resolving' }),
      ],
    });
    await h.engine.init();
    expect(h.engine.autoRetry(60_000, 1)).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.engine.autoRetry(60_000, 1)).toBe(1);
    await settle();
    expect(h.engine.get('finished')!.status).toBe('running');
    expect(h.downloads.running).toHaveLength(1);

    h.downloads.fail(h.downloads.running[0]!.id, 'FILE_NO_SPACE');
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    // It has had its one second chance.
    expect(h.engine.autoRetry(60_000, 1)).toBe(0);
  });
});

describe('history', () => {
  it('keeps nothing when history is off', async () => {
    const { h, job } = await oneFile({ settings: { recordHistory: false } });
    h.downloads.finishAll();
    await settle();
    expect(job.status).toBe('done');
    expect(h.recorded).toEqual([]);
    expect(h.history).toEqual([]);
  });

  it('finishes a job even when history cannot be written', async () => {
    const log = spyLog();
    const fail = async () => {
      throw new Error('quota');
    };
    const history: EngineDeps['history'] = {
      knownHashes: async () => new Set(),
      wholePosts: async () => new Map(),
      savedTexts: async () => new Map(),
      record: fail,
      add: fail,
    };
    const { h, job } = await oneFile({ deps: { log, history } });
    h.downloads.finishAll();
    await settle();
    expect(job.status).toBe('done');
    expect(log.warn).toHaveBeenCalledWith('Could not record download', expect.any(Error));
    expect(log.warn).toHaveBeenCalledWith('Could not save history', expect.any(Error));
  });
});

/** A promise the test ends when it wants to. */
function gate<T>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((resolve) => (open = resolve));
  return { wait, open };
}

describe('stopping at an awkward moment', () => {
  /** One file and nothing beside it. */
  const oneFile = {
    kind: 'posts' as const,
    posts: [{ post, fileIndexes: [1] }],
    options: { ...DEFAULT_JOB_OPTIONS, saveContent: 'none' as const },
  };
  const lookup = { kind: 'refs' as const, refs: [ref(post)] };

  it.each(['pause', 'cancel'] as const)(
    '%s while the profile loads keeps the job from starting',
    async (action) => {
      const h = createHarness({ posts: [post] });
      const profile = gate<never>();
      h.client.getCreator.mockReturnValueOnce(profile.wait);
      const id = await h.engine.create(lookup);
      await settle();
      await h.engine.act(id, action);
      profile.open(null as never);
      await settle();
      expect(h.engine.get(id)?.status).toBe(action === 'pause' ? 'paused' : 'cancelled');
      expect(h.downloads.all).toHaveLength(0);
      expect(h.engine.get(id)?.items).toHaveLength(0);
    },
  );

  it('pause while the history is asked, then resume, plans every file once', async () => {
    const asked = gate<Set<string>>();
    const plain = createHarness({ posts: [post] });
    const reference = await plain.engine.create(lookup);
    await settle();
    const count = plain.engine.get(reference)!.items.length;

    const history = { knownHashes: vi.fn(async () => new Set<string>()) };
    history.knownHashes.mockReturnValueOnce(asked.wait);
    const slow = createHarness({
      posts: [post],
      deps: {
        history: {
          ...history,
          wholePosts: async () => new Map(),
          savedTexts: async () => new Map(),
          record: async () => undefined,
          add: async () => undefined,
        } as unknown as EngineDeps['history'],
      },
    });
    const id = await slow.engine.create(lookup);
    await settle();
    await slow.engine.act(id, 'pause');
    // The new look-up waits for the post while the old one comes to an end.
    const answer = gate<Post>();
    slow.client.getPost.mockReturnValueOnce(answer.wait);
    await slow.engine.act(id, 'resume');
    asked.open(new Set());
    await settle();
    expect(slow.engine.get(id)?.status).toBe('resolving');
    // The new one can still be stopped.
    await slow.engine.act(id, 'pause');
    answer.open(post);
    await settle();
    expect(slow.engine.get(id)?.status).toBe('paused');
    await slow.engine.act(id, 'resume');
    await settle();
    expect(slow.engine.get(id)?.status).toBe('running');
    expect(slow.engine.get(id)?.items).toHaveLength(count);
  });

  it.each(['pause', 'cancel', 'remove'] as const)(
    '%s while the browser starts a file takes the download back',
    async (action) => {
      const h = createHarness();
      const started = gate<number>();
      h.downloads.port.start.mockReturnValueOnce(started.wait);
      const id = await h.engine.create(oneFile);
      const job = h.engine.get(id)!;
      await settle();
      await h.engine.act(id, action);
      started.open(77);
      await settle();
      expect(h.downloads.cancelled).toEqual([77]);
      expect(job.items[0]?.status).toBe(action === 'pause' ? 'pending' : 'cancelled');
      expect(h.engine.busy).toBe(false);
      expect(h.downloads.all).toHaveLength(0);
    },
  );

  it.each(['pause', 'cancel'] as const)(
    '%s frees the place of a file whose server does not answer, at once',
    async (action) => {
      const h = createHarness({ settings: { concurrency: 1, saveContent: 'none' } });
      h.downloads.port.start.mockReturnValueOnce(new Promise<number>(() => undefined));
      const silent = await h.engine.create(oneFile);
      const next = await h.engine.create({
        kind: 'posts',
        posts: [{ post: { ...post, id: 'next' }, fileIndexes: [2] }],
      });
      await settle();
      expect(h.engine.get(next)!.status).toBe('queued');
      await h.engine.act(silent, action);
      await settle();
      expect(h.engine.get(next)!.status).toBe('running');
      expect(h.limiter.activeCount).toBe(1);
    },
  );

  it('leaves the new try of a file alone when the old one is done late', async () => {
    const h = createHarness({ settings: { concurrency: 1, saveContent: 'none' } });
    const started = gate<number>();
    h.downloads.port.start.mockReturnValueOnce(started.wait);
    const id = await h.engine.create(oneFile);
    await settle();
    await h.engine.act(id, 'cancel');
    await settle();
    await h.engine.act(id, 'retry');
    await settle();
    const [again] = h.downloads.running;
    const get = h.downloads.port.get;
    h.downloads.port.get = async (n) =>
      n === 77 ? { id: 77, state: 'complete', bytesReceived: 5, totalBytes: 5 } : get(n);
    started.open(77);
    await settle();
    expect(h.engine.get(id)!.items[0]!.status).toBe('active');
    expect(h.downloads.cancelled).toEqual([77]);
    h.downloads.finish(again!.id);
    await settle();
    expect(h.engine.get(id)!.status).toBe('done');
    expect(h.recorded).toHaveLength(1);
  });

  it('does not wait for the site when stopped while it looks up a link', async () => {
    const h = createHarness({ settings: { concurrency: 1, saveContent: 'none' } });
    h.client.getRelayIndex.mockReturnValueOnce(new Promise(() => undefined));
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post: preview, fileIndexes: [1] }],
    });
    await settle();
    await h.engine.act(id, 'cancel');
    await settle();
    expect(h.engine.get(id)!.items[0]!.status).toBe('cancelled');
  });

  it('ends downloads the browser named only after the worker was stopped', async () => {
    const h = createHarness({ settings: { concurrency: 1, saveContent: 'none' } });
    // One from before, and one a server answered later.
    const stray = await h.downloads.port.start({ url: 'https://n1.pawchive.pw/x', filename: 'x' });
    await h.engine.init();
    expect(h.downloads.cancelled).toEqual([stray]);
    const id = await h.engine.create(oneFile);
    await settle();
    const own = h.downloads.running[0]!.id;
    const late = await h.downloads.port.start({ url: 'https://n1.pawchive.pw/y', filename: 'y' });
    await h.engine.endStrays();
    expect(h.downloads.cancelled).toEqual([stray, late]);
    expect(h.downloads.erased).toEqual([stray, late]);
    expect(h.downloads.find(own)!.state).toBe('in_progress');

    // While one is being started, none can be told from it.
    await h.engine.act(id, 'cancel');
    await settle();
    const started = gate<number>();
    h.downloads.port.start.mockReturnValueOnce(started.wait);
    await h.engine.act(id, 'retry');
    await settle();
    await h.downloads.port.start({ url: 'https://n1.pawchive.pw/z', filename: 'z' });
    const before = h.downloads.cancelled.length;
    await h.engine.endStrays();
    expect(h.downloads.cancelled).toHaveLength(before);
  });

  it('never takes a download for a stray right as the browser names it', async () => {
    for (let later = 0; later < 8; later++) {
      const h = createHarness({ settings: { concurrency: 1, saveContent: 'none' } });
      const list = gate<number[]>();
      const started = gate<number>();
      h.downloads.port.running = () => list.wait;
      const ending = h.engine.endStrays();
      h.downloads.port.start.mockReturnValueOnce(started.wait);
      await h.engine.create(oneFile);
      await settle();
      started.open(55);
      for (let i = 0; i < later; i++) await Promise.resolve();
      list.open([55]);
      await ending;
      expect(h.downloads.cancelled).toEqual([]);
    }
  });

  it('ends no download of a queue that could not be read, and copes without a list', async () => {
    const h = createHarness({
      deps: { store: { load: () => Promise.reject(new Error('locked')), save: async () => {} } },
    });
    await h.downloads.port.start({ url: 'https://n1.pawchive.pw/x', filename: 'x' });
    await h.engine.init();
    await h.engine.endStrays();
    expect(h.downloads.cancelled).toEqual([]);

    const blind = createHarness();
    blind.downloads.port.running = () => Promise.reject(new Error('no list'));
    await expect(blind.engine.init()).resolves.toBeUndefined();

    // Nor does it matter when the browser refuses to end one.
    const stuck = createHarness();
    await stuck.downloads.port.start({ url: 'https://n1.pawchive.pw/x', filename: 'x' });
    stuck.downloads.port.cancel = stuck.downloads.port.erase = () =>
      Promise.reject(new Error('gone'));
    await expect(stuck.engine.init()).resolves.toBeUndefined();
  });

  it('is content when the browser cannot take the download back', async () => {
    const h = createHarness();
    const started = gate<number>();
    h.downloads.port.start.mockReturnValueOnce(started.wait);
    h.downloads.port.cancel = async () => Promise.reject(new Error('gone'));
    const id = await h.engine.create(oneFile);
    await settle();
    await h.engine.act(id, 'cancel');
    started.open(77);
    await settle();
    expect(h.engine.get(id)?.items[0]?.status).toBe('cancelled');
  });

  it('starts no text file for a job cancelled while the text was made', async () => {
    const text = gate<{ url: string; revoke: () => void }>();
    const revoke = vi.fn();
    const h = createHarness({ deps: { textUrl: () => text.wait } });
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post, fileIndexes: [] }],
      options: { ...DEFAULT_JOB_OPTIONS, saveContent: 'txt' },
    });
    await settle();
    await h.engine.act(id, 'cancel');
    text.open({ url: 'data:text/plain,x', revoke });
    await settle();
    expect(h.downloads.all).toHaveLength(0);
    expect(revoke).toHaveBeenCalled();
  });

  it('saves no further part of an archive that was cancelled', async () => {
    const h = createHarness();
    const revoke = vi.fn();
    h.zip.run.mockResolvedValueOnce({
      parts: [1, 2, 3].map((n) => ({ url: `blob:${n}`, size: 10, revoke })),
      failed: [],
      deferred: [],
    } as never);
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post }],
      options: { ...DEFAULT_JOB_OPTIONS, mode: 'zip' },
    });
    await settle();
    const parts = () => h.downloads.all.filter((d) => d.url.startsWith('blob:'));
    expect(parts()).toHaveLength(1);
    await h.engine.act(id, 'cancel');
    await settle();
    // The part being saved is stopped as well, and the rest never starts.
    expect(h.downloads.cancelled).toContain(parts()[0]!.id);
    expect(parts()).toHaveLength(1);
    expect(revoke).toHaveBeenCalledTimes(3);
    expect(h.engine.get(id)?.status).toBe('cancelled');
  });

  it('loses no file when a cancelled job is tried again at once', async () => {
    const h = createHarness({ settings: { concurrency: 1 } });
    const started = gate<number>();
    h.downloads.port.start.mockReturnValueOnce(started.wait);
    const id = await h.engine.create({ ...oneFile, posts: [{ post, fileIndexes: [1, 2] }] });
    const job = h.engine.get(id)!;
    await settle();
    await h.engine.act(id, 'cancel');
    await h.engine.act(id, 'retry');
    started.open(77);
    for (let i = 0; i < 4; i++) {
      await settle();
      h.downloads.finishAll();
    }
    await settle();
    expect(job.status).toBe('done');
    expect(job.items.map((i) => i.status)).toEqual(['done', 'done']);
    expect(h.downloads.all.map((d) => d.filename).sort()).toEqual(
      job.items.map((i) => i.path).sort(),
    );
    // The download that was taken back leaves no trace in the browser's list.
    expect(h.downloads.erased).toContain(77);
  });

  it('counts a small file as saved that was done before it could be taken back', async () => {
    const h = createHarness();
    const started = gate<number>();
    h.downloads.port.start.mockReturnValueOnce(started.wait);
    const id = await h.engine.create(oneFile);
    await settle();
    await h.engine.act(id, 'pause');
    h.downloads.port.get = async () => ({
      id: 77,
      state: 'complete',
      bytesReceived: 5,
      totalBytes: 5,
    });
    started.open(77);
    await settle();
    expect(h.engine.get(id)?.items[0]?.status).toBe('done');
    await h.engine.act(id, 'resume');
    await settle();
    expect(h.engine.get(id)?.status).toBe('done');
    expect(h.downloads.port.start).toHaveBeenCalledTimes(1);
    expect(h.engine.busy).toBe(false);
    expect(h.history).toHaveLength(1);
    expect(h.recorded).toHaveLength(1);
  });

  it('survives a browser that cannot say what became of it, nor forget it', async () => {
    const h = createHarness();
    const started = gate<number>();
    h.downloads.port.start.mockReturnValueOnce(started.wait);
    h.downloads.port.get = async () => Promise.reject(new Error('gone'));
    h.downloads.port.erase = async () => Promise.reject(new Error('gone'));
    const id = await h.engine.create(oneFile);
    await settle();
    await h.engine.act(id, 'pause');
    started.open(77);
    await settle();
    expect(h.engine.get(id)?.items[0]?.status).toBe('pending');
  });

  it('adds nothing to a job cancelled as its archive was ready', async () => {
    const h = createHarness();
    const built = gate<never>();
    h.zip.run.mockReturnValueOnce(built.wait);
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post, fileIndexes: [1] }],
      options: { ...DEFAULT_JOB_OPTIONS, mode: 'zip' },
    });
    const job = h.engine.get(id)!;
    await settle();
    await h.engine.act(id, 'cancel');
    built.open({
      parts: [],
      failed: [],
      deferred: [{ name: BIG, url: 'https://n1.pawchive.pw/data/big.rar', size: 10 }],
    } as never);
    await settle();
    expect(job.items.map((i) => i.status)).toEqual(['cancelled']);
    expect(h.recorded).toHaveLength(0);
  });
});

describe('what counts as downloaded after an archive', () => {
  it('leaves out what failed or went beside it, also among equal names', async () => {
    const h = createHarness();
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post, fileIndexes: [1] }],
      options: { ...DEFAULT_JOB_OPTIONS, mode: 'zip', saveContent: 'none' },
    });
    const zip = h.engine.get(id)!.items[0] as ZipItem;
    const [entry] = zip.entries;
    zip.entries = ['ok', 'failed', 'big'].map((hash) => ({ ...entry!, name: 'same.png', hash }));
    h.zip.run.mockResolvedValueOnce({
      parts: [{ url: 'blob:1', size: 10, revoke: () => undefined }],
      failed: [{ name: 'same (2).png', error: 'HTTP 404' }],
      deferred: [{ name: 'same (3).png', url: 'https://n1.pawchive.pw/data/b.png', size: 10 }],
    } as never);
    await settle();
    h.downloads.finishAll();
    await settle();
    expect(h.recorded).toEqual(['ok']);
    // The big one counts once it is saved itself.
    h.downloads.finishAll();
    await settle();
    expect(h.recorded).toEqual(['ok', 'big']);
  });
});

describe('a download that ends', () => {
  it('counts, also when it is taken off the list of the browser right away', async () => {
    const { h, job } = await oneFile();
    const [download] = h.downloads.all;
    download!.state = 'complete';
    download!.bytes = 100;
    h.engine.onDownloadChanged(download!.id, 'complete');
    h.downloads.remove(download!.id);
    await settle();
    expect(job).toMatchObject({ status: 'done', items: [{ status: 'done' }] });
    expect(h.recorded).toHaveLength(1);
  });

  it('counts when the browser cannot be asked about it any more', async () => {
    const { h, job } = await oneFile();
    const get = vi.spyOn(h.downloads.port, 'get').mockRejectedValue(new Error('gone'));
    h.engine.onDownloadChanged(h.downloads.all[0]!.id, 'complete');
    await settle();
    expect(get).toHaveBeenCalled();
    expect(job.status).toBe('done');
  });
});

describe('a clock that was set back', () => {
  it('does not keep a file waiting for its next try', async () => {
    const { h, job } = await oneFile();
    h.downloads.fail(h.downloads.running[0]!.id, 'NETWORK_FAILED');
    await settle(2);
    vi.setSystemTime(Date.now() - 30 * 86_400_000);
    h.engine.pump();
    await vi.advanceTimersByTimeAsync(100);
    expect(job.items[0]!.status).toBe('active');
    expect(h.downloads.all).toHaveLength(2);
  });

  it('does not put off the automatic retries', async () => {
    const { h } = await oneFile({ settings: { maxRetries: 0 } });
    h.downloads.fail(h.downloads.running[0]!.id, 'FILE_FAILED');
    await settle();
    vi.setSystemTime(Date.now() - 86_400_000);
    expect(h.engine.autoRetry(60_000, 3)).toBe(1);
  });
});

describe('a site that asked for a break', () => {
  it('leaves its turn to the files of another', async () => {
    const h = createHarness({ settings: { saveContent: 'none', concurrency: 1 } });
    h.limiter.note('https://n1.pawchive.pw/a', 429, '60');
    const attachments = full.attachments.map(({ name, path }) => ({ name, path }));
    const kemono = normalizePost({ ...full, file: {}, attachments } as never, 'kemono');
    await h.engine.init();
    for (const p of [post, kemono])
      await h.engine.create({ kind: 'posts', posts: [{ post: p, fileIndexes: [1] }] });
    await settle();
    expect(h.engine.list().map((j) => j.status)).toEqual(['queued', 'running']);
    h.downloads.finishAll();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.engine.list().map((j) => j.status)).toEqual(['running', 'done']);
  });
});

describe('a look-up that failed', () => {
  const lookUp = { kind: 'creator', service: 'patreon', creatorId: '1' } as const;

  it('is made again by itself, as often as a file', async () => {
    const h = createHarness({ posts: [post] });
    h.client.getAllCreatorPosts
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockRejectedValueOnce(new Error('HTTP 503'));
    await h.engine.init();
    const id = await h.engine.create(lookUp);
    await settle();
    expect(h.engine.autoRetry(60_000, 2)).toBe(0);
    for (const status of ['failed', 'running']) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.engine.autoRetry(60_000, 2)).toBe(1);
      await settle();
      expect(h.engine.get(id)!.status).toBe(status);
    }
  });

  it('is left alone after its tries, or when the site has no such creator', async () => {
    const h = createHarness();
    h.client.getAllCreatorPosts.mockRejectedValue(new Error('HTTP 503'));
    await h.engine.init();
    await h.engine.create(lookUp);
    await settle();
    expect(h.engine.autoRetry(0, 1)).toBe(1);
    await settle();
    expect(h.engine.autoRetry(0, 1)).toBe(0);

    const missing = Object.assign(new Error('HTTP 404'), { notFound: true });
    h.client.getAllCreatorPosts.mockRejectedValue(missing);
    await h.engine.create({ ...lookUp, creatorId: '2' });
    await settle();
    expect(h.engine.autoRetry(0, 3)).toBe(1);
  });
});

describe('a queue that cannot be written', () => {
  it('is said once, and again only after it could be', async () => {
    const save = vi.fn(async () => undefined as void);
    const full = new Error('No space left on device');
    const h = createHarness({ deps: { store: { load: async () => [], save } } });
    await h.engine.init();
    const write = async () => {
      h.engine.clearFinished();
      await vi.advanceTimersByTimeAsync(1000);
    };
    save.mockRejectedValue(full);
    await write();
    await write();
    expect(h.onUnsaved).toHaveBeenCalledTimes(1);
    save.mockResolvedValue(undefined);
    await write();
    save.mockRejectedValue(full);
    await write();
    expect(h.onUnsaved).toHaveBeenCalledTimes(2);
  });
});

describe('two saved jobs with one file', () => {
  it('get it once, also when the first had it before the browser stopped', async () => {
    const file = (status: 'done' | 'pending') => [fileItem({ status, hash: 'same' })];
    const h = createHarness({
      known: ['same'],
      saved: [
        savedJob('had', file('done'), { status: 'done' }),
        savedJob('wants', file('pending')),
      ],
    });
    await h.engine.init();
    await settle();
    expect(h.downloads.all).toHaveLength(0);
    expect(h.engine.get('wants')).toMatchObject({
      status: 'done',
      items: [{ status: 'skipped', skipReason: 'duplicate' }],
    });
  });
});

describe('a job paused while it is asked whether its file is there', () => {
  it('starts nothing', async () => {
    const file = (status: 'done' | 'pending') => [fileItem({ status, hash: 'same' })];
    const known = deferred<Set<string>>();
    const h = createHarness({
      saved: [
        savedJob('had', file('done'), { status: 'done' }),
        savedJob('wants', file('pending')),
      ],
      deps: {
        history: {
          knownHashes: () => known.promise,
          wholePosts: async () => new Map(),
          savedTexts: async () => new Map(),
          record: async () => undefined,
          add: async () => undefined,
        },
      },
    });
    await h.engine.init();
    await h.engine.act('wants', 'pause');
    known.resolve(new Set());
    await settle();
    expect(h.downloads.all).toHaveLength(0);
    expect(h.engine.get('wants')!.items[0]!.status).toBe('pending');
  });
});

describe('a job cancelled as the browser stopped', () => {
  it('can be tried again', async () => {
    const h = createHarness({
      saved: [savedJob('saved', [fileItem({ status: 'active' })], { status: 'cancelled' })],
    });
    await h.engine.init();
    expect(h.engine.get('saved')!.items[0]!.status).toBe('cancelled');
    await h.engine.act('saved', 'retry');
    await settle();
    expect(h.downloads.running).toHaveLength(1);
  });
});

describe('long names beside an archive', () => {
  it('stay apart once they are cut, where files replace what is there', async () => {
    const long = 'a very long name of a picture '.repeat(6);
    const files = [1, 2].map((n) => ({ ...post.files[n]!, index: n, name: `${long}${n}.png` }));
    const h = createHarness();
    h.zip.run.mockImplementation((async (spec: { entries: Array<{ name: string }> }) => ({
      parts: [],
      failed: [],
      deferred: spec.entries.map(({ name }) => ({
        name,
        url: 'https://n1.pawchive.pw/x',
        size: 5,
      })),
    })) as never);
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      posts: [{ post: { ...post, contentHtml: '', links: [], files } }],
      options: { mode: 'zip', conflictAction: 'overwrite', fileTemplate: '{filename}' },
    });
    await settle();
    const paths = h.engine.get(id)!.items.flatMap((i) => (i.kind === 'file' ? [i.path] : []));
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
  });
});
