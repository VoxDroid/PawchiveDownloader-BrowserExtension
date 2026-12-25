import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import full from '../fixtures/post-full.json';
import previewOnly from '../fixtures/post-preview-only.json';
import { commonFolder } from '../../src/lib/jobs/engine';
import { DEFAULT_JOB_OPTIONS } from '../../src/lib/jobs/plan';
import type { FileItem, Job } from '../../src/lib/jobs/types';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import type { Post } from '../../src/lib/pawchive/types';
import { parseRelayLinks } from '../../src/lib/pawchive/relay';
import relayHtml from '../fixtures/post-preview-only.html?raw';
import { createHarness, settle } from '../helpers/engine-harness';

const post = normalizePost(full);
const preview = normalizePost(previewOnly);
const creator = { service: 'patreon', id: '2581747', name: 'Histy' };

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  vi.setSystemTime(new Date(1794933059 * 1000 - 3_600_000));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DownloadEngine: individual files', () => {
  it('downloads every file and the post text, then records history', async () => {
    const h = createHarness({ settings: { concurrency: 3 } });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', creator, posts: [{ post }] });
    await settle();

    // Five files plus content.txt, three at a time.
    expect(h.downloads.running).toHaveLength(3);
    expect(h.engine.list()[0]).toMatchObject({ id, status: 'running', mode: 'individual' });

    for (let round = 0; round < 4 && h.downloads.running.length; round++) {
      h.downloads.finishAll();
      await settle();
    }
    expect(h.downloads.all).toHaveLength(6);
    const job = h.engine.get(id) as Job;
    expect(job.status).toBe('done');
    expect(job.items.every((i) => i.status === 'done')).toBe(true);
    expect(h.history).toHaveLength(1);
    expect(h.history[0]).toMatchObject({
      status: 'done',
      files: { done: 6, failed: 0, skipped: 0 },
    });
    expect(h.history[0]!.folder).toBe(
      'Pawchive/Histy (patreon)/2026-11-17 [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms [175580645]',
    );
    expect(h.recorded).toHaveLength(5);
    // Each file keeps its browser download, to see later if it was deleted.
    expect(h.records.every((r) => typeof r.downloadId === 'number')).toBe(true);
    expect(new Set(h.records.map((r) => r.downloadId)).size).toBe(5);
    expect(h.onFinished).toHaveBeenCalledOnce();
    expect(h.revoked).toContain('text');
    expect(h.engine.busy).toBe(false);
  });

  it('retries network failures with backoff and gives up on fatal errors', async () => {
    const h = createHarness({ settings: { concurrency: 2, maxRetries: 2, saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1, 2] }],
    });
    await settle();
    const [first, second] = h.downloads.running;
    h.downloads.fail(first!.id, 'NETWORK_FAILED');
    h.downloads.fail(second!.id, 'FILE_NO_SPACE');
    await settle();

    const job = h.engine.get(id) as Job;
    expect(job.items[0]).toMatchObject({ status: 'pending', attempts: 1, error: 'NETWORK_FAILED' });
    expect(job.items[1]).toMatchObject({ status: 'failed', error: 'FILE_NO_SPACE' });
    expect(h.downloads.erased).toEqual([first!.id, second!.id]);

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(h.downloads.running).toHaveLength(1);
    h.downloads.finishAll();
    await settle();
    expect(job.status).toBe('done');
    expect(h.history[0]!.files).toEqual({ done: 1, failed: 1, skipped: 0 });
  });

  it('fails a job whose every file failed and reports invalid names at once', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    h.downloads.failStart = 'Invalid filename';
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }],
    });
    await settle();
    expect(h.engine.get(id)!.status).toBe('failed');
    expect(h.engine.get(id)!.items[0]!.error).toBe('Invalid filename');
  });

  it('stops retrying after the configured number of attempts', async () => {
    const h = createHarness({
      settings: { maxRetries: 1, saveContent: 'none', thumbnailFallback: false },
    });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }],
    });
    for (let i = 0; i < 2; i++) {
      await settle();
      h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_FAILED');
      await settle();
      await vi.advanceTimersByTimeAsync(200);
    }
    await settle();
    expect(h.engine.get(id)!.items[0]).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('treats a download cancelled in the browser as cancelled', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }],
    });
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'USER_CANCELED');
    await settle();
    expect(h.engine.get(id)!.items[0]!.status).toBe('cancelled');
  });

  it('does not wait for ever on a download removed from the browser', async () => {
    const h = createHarness({ settings: { saveContent: 'none', concurrency: 1 } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1, 2] }],
    });
    await settle();
    const first = h.downloads.running[0]!.id;
    h.downloads.remove(first);
    await settle();
    expect(h.engine.get(id)!.items[0]!.status).toBe('cancelled');
    // The slot is free again: the next file starts.
    expect(h.downloads.running).toHaveLength(1);
    expect(h.downloads.running[0]!.id).not.toBe(first);
  });

  it('skips files already downloaded', async () => {
    const known = post.files.map((f) => f.hash!).slice(0, 4);
    const h = createHarness({ known, settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', creator, posts: [{ post }] });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.items.filter((i) => i.status === 'skipped')).toHaveLength(4);
    expect(h.downloads.all).toHaveLength(1);
  });

  it('downloads a file shared by two posts only once', async () => {
    const twin = { ...post, id: 'twin', files: post.files.slice(0, 1) };
    const h = createHarness({ settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }, { post: twin }],
    });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.items.map((i) => i.status)).toEqual(['active', 'skipped']);
    expect(job.postCount).toBe(2);
  });

  it('saves a post asked for twice once, and keeps items of same-id posts apart', async () => {
    const elsewhere = { ...post, service: 'fanbox', creatorId: '77' };
    const h = createHarness({ settings: { saveContent: 'none', skipDownloaded: false } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [
        { post, fileIndexes: [1, 2] },
        { post, fileIndexes: [1, 2] },
        { post: elsewhere, fileIndexes: [1, 2] },
      ],
    });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.postCount).toBe(2);
    expect(job.items).toHaveLength(4);
    // Lists of items are keyed by id: a repeated one breaks the page.
    expect(new Set(job.items.map((i) => i.id)).size).toBe(4);
  });

  it('queues the same download once while it is still in the queue', async () => {
    const h = createHarness({ settings: { saveContent: 'none', skipDownloaded: false } });
    await h.engine.init();
    const request = {
      kind: 'posts' as const,
      creator,
      posts: [{ post, fileIndexes: [1, 2] }],
    };
    // Clicks that land together, before the first is planned.
    const burst = await Promise.all([
      h.engine.createChecked(request),
      h.engine.createChecked(request),
      h.engine.createChecked({ ...request, title: 'Other title' }),
    ]);
    expect(burst.map((r) => r.duplicate)).toEqual([false, true, true]);
    expect(new Set(burst.map((r) => r.jobId)).size).toBe(1);
    // A later click, once it is queued.
    expect(await h.engine.createChecked(request)).toEqual({
      jobId: burst[0]!.jobId,
      duplicate: true,
    });
    // Other files, other options or another creator are other downloads.
    const others = await Promise.all([
      h.engine.createChecked({ ...request, posts: [{ post, fileIndexes: [1] }] }),
      h.engine.createChecked({ ...request, options: { mode: 'zip' } }),
      h.engine.createChecked({ kind: 'creator', service: 'patreon', creatorId: '1' }),
      h.engine.createChecked({
        kind: 'creator',
        service: 'patreon',
        creatorId: '1',
        postIds: ['5'],
      }),
    ]);
    expect(others.every((r) => !r.duplicate)).toBe(true);
    expect(h.engine.list()).toHaveLength(5);

    // Once it finished, the same download can be asked for again.
    for (let round = 0; round < 4 && h.downloads.running.length; round++) {
      h.downloads.finishAll();
      await settle();
    }
    expect(h.engine.get(burst[0]!.jobId)!.status).toBe('done');
    expect((await h.engine.createChecked(request)).duplicate).toBe(false);
  });

  it('keeps knowing a queued download after the worker restarts', async () => {
    const h = createHarness({ settings: { saveContent: 'none', skipDownloaded: false } });
    await h.engine.init();
    const request = { kind: 'posts' as const, creator, posts: [{ post, fileIndexes: [1] }] };
    const first = await h.engine.createChecked(request);
    await h.engine.act(first.jobId, 'pause');
    await vi.advanceTimersByTimeAsync(2000);
    const after = createHarness({ saved: h.saved() });
    await after.engine.init();
    expect(await after.engine.createChecked(request)).toEqual({
      jobId: first.jobId,
      duplicate: true,
    });
  });
});

describe('DownloadEngine: preview-only files', () => {
  it('fetches full files through the relay links of the post page', async () => {
    const h = createHarness({ relay: parseRelayLinks(relayHtml), settings: { concurrency: 5 } });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post: preview }] });
    await settle();
    expect(h.client.getRelayIndex).toHaveBeenCalledOnce();
    expect(h.downloads.all.map((d) => new URL(d.url).hostname)).toEqual([
      't4.pawchive.pw',
      't2.pawchive.pw',
      't1.pawchive.pw',
    ]);
    h.downloads.finishAll();
    await settle();
    expect(h.engine.get(id)!.status).toBe('done');
  });

  it('skips preview-only files without a relay link', async () => {
    const h = createHarness();
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', posts: [{ post: preview }] });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.items.every((i) => i.status === 'skipped' && i.skipReason === 'no-relay')).toBe(
      true,
    );
    expect(job.status).toBe('done');
  });
});

describe('DownloadEngine: looking up posts', () => {
  it('resolves post references', async () => {
    const h = createHarness({ posts: [post], settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'refs',
      refs: [
        { service: 'patreon', creatorId: '2581747', postId: post.id },
        { service: 'patreon', creatorId: '2581747', postId: 'gone' },
      ],
    });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.status).toBe('running');
    expect(job.title).toBe(post.title);
    expect(job.creator?.name).toBe('Histy');
    // The post that could not be read is a failed item, named with the reason.
    expect(job.items).toHaveLength(6);
    expect(job.items.at(-1)).toMatchObject({
      kind: 'post',
      label: '#gone',
      status: 'failed',
      error: 'HTTP 404 gone',
    });
    expect(job.postCount).toBe(2);
    expect(job.scan).toMatchObject({ posts: 2, matched: 1 });
  });

  it('fails and can be retried when none of the posts could be loaded', async () => {
    const loaded: Post[] = [];
    const h = createHarness({ posts: loaded, settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'refs',
      refs: [{ service: 'patreon', creatorId: '2581747', postId: post.id }],
    });
    await settle();
    // The site was down: a failure that says why, not "nothing found".
    expect(h.engine.get(id)).toMatchObject({ status: 'failed', error: `HTTP 404 ${post.id}` });
    expect(h.engine.get(id)!.refs).toHaveLength(1);
    expect(h.history.at(-1)!.errors).toEqual([`#${post.id}: HTTP 404 ${post.id}`]);
    // Back up: Retry looks the post up again and downloads it.
    loaded.push(post);
    await h.engine.act(id, 'retry');
    await settle();
    expect(h.engine.get(id)!.items).toHaveLength(5);
    expect(h.engine.get(id)!.status).toBe('running');
  });

  it('resolves a creator, keeping only the wanted and newer posts', async () => {
    const older = { ...post, id: 'old', published: '2020-01-01T00:00:00' };
    const other = { ...post, id: 'other' };
    const h = createHarness({ posts: [post, other, older], settings: { saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'creator',
      service: 'patreon',
      creatorId: '2581747',
      postIds: [post.id, 'old'],
      since: '2021-01-01',
    });
    await settle();
    const job = h.engine.get(id)!;
    expect(job.title).toBe('Histy');
    expect(job.refs.map((r) => r.postId)).toEqual([post.id]);
    expect(job.scan?.matched).toBe(1);
  });

  it('finishes with a note when nothing matched', async () => {
    const h = createHarness({ posts: [] });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'creator', service: 'patreon', creatorId: '1' });
    await settle();
    expect(h.engine.get(id)).toMatchObject({ status: 'done', error: 'nothing-found' });
  });

  it('fails when the creator cannot be loaded', async () => {
    const h = createHarness();
    h.client.getAllCreatorPosts.mockRejectedValueOnce(new Error('HTTP 500'));
    await h.engine.init();
    const id = await h.engine.create({ kind: 'creator', service: 'patreon', creatorId: '1' });
    await settle();
    expect(h.engine.get(id)).toMatchObject({ status: 'failed', error: 'HTTP 500' });
    // Retrying looks the posts up again.
    await h.engine.act(id, 'retry');
    await settle();
    expect(h.client.getAllCreatorPosts).toHaveBeenCalledTimes(2);
  });
});

describe('DownloadEngine: ZIP archives', () => {
  it('builds one archive per post and saves oversized files beside it', async () => {
    const h = createHarness({ settings: { downloadMode: 'zip' } });
    h.zip.run.mockResolvedValueOnce({
      parts: [
        { url: 'blob:a', size: 10, revoke: () => h.revoked.push('blob:a') },
        { url: 'blob:b', size: 20, revoke: () => h.revoked.push('blob:b') },
      ],
      failed: [{ name: '02_Screenshot (1793).png', error: 'HTTP 404' }],
      deferred: [
        {
          name: '04_Neverness to Everness - Elyms.rar',
          url: 'https://n4.pawchive.pw/data/x.rar',
          size: 5e8,
        },
      ],
    });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', creator, posts: [{ post }] });
    await settle();
    expect(h.zip.run).toHaveBeenCalledOnce();
    const spec = (h.zip.run.mock.calls[0] as unknown[])[0] as {
      entries: Array<{ name: string }>;
      maxPartBytes: number;
    };
    expect(spec.entries.map((e) => e.name)).toContain('content.txt');
    expect(spec.maxPartBytes).toBe(2048 * 1024 * 1024);

    // The video goes beside the archive from the start; the parts follow one by one.
    for (let round = 0; round < 6 && h.downloads.running.length; round++) {
      h.downloads.finishAll();
      await settle();
    }
    const names = h.downloads.all.map((d) => d.filename.split('/').pop());
    expect(names).toContain('05_trailer.mp4');
    expect(names.some((n) => n?.endsWith('(part 1 of 2).zip'))).toBe(true);
    expect(names.some((n) => n?.endsWith('(part 2 of 2).zip'))).toBe(true);
    expect(names).toContain('04_Neverness to Everness - Elyms.rar');
    const job = h.engine.get(id)!;
    expect(job.status).toBe('done');
    const zipItem = job.items.find((i) => i.kind === 'zip');
    expect(zipItem).toMatchObject({ parts: 2, status: 'done' });
    expect(h.revoked).toEqual(expect.arrayContaining(['blob:a', 'blob:b']));
    // Files missing from the archive are not remembered as downloaded.
    expect(h.recorded).not.toContain(post.files[1]!.hash);
  });
});

describe('DownloadEngine: archives with missing files', () => {
  const plain = { downloadMode: 'zip', thumbnailFallback: false } as const;
  const part = () => ({ url: 'blob:a', size: 10, revoke: () => 0 });
  const noText = { saveContent: 'none', saveLinks: false } as const;
  const run = async (h: ReturnType<typeof createHarness>, from: Post, fileIndexes: number[]) => {
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post: from, fileIndexes }],
    });
    await settle();
    h.downloads.finishAll();
    await settle();
    return h.engine.get(id)!;
  };

  it('names the files that could not be had, and fetches them beside it on a retry', async () => {
    const h = createHarness({ settings: plain });
    h.zip.run.mockResolvedValueOnce({
      parts: [part()],
      failed: [{ name: '02_Screenshot (1793).png', error: 'HTTP 404' }],
      deferred: [],
    });
    const job = await run(h, post, [1, 2]);
    expect(h.history[0]).toMatchObject({
      files: { done: 1, failed: 1, skipped: 0 },
      errors: ['02_Screenshot (1793).png: HTTP 404'],
    });
    const lost = job.items.at(-1) as FileItem;
    expect(lost).toMatchObject({ status: 'failed', error: 'HTTP 404', failedAt: Date.now() });
    expect(h.recorded).toEqual([post.files[0]!.hash]);

    await h.engine.act(job.id, 'retry');
    await settle();
    const again = h.downloads.running;
    expect(again.map((d) => [d.url, d.filename])).toEqual([[post.files[1]!.url, lost.path]]);
    expect(lost.path.endsWith('/02_Screenshot (1793).png')).toBe(true);
    h.downloads.finishAll();
    await settle();
    expect(h.zip.run).toHaveBeenCalledOnce();
    expect(h.recorded).toEqual([post.files[0]!.hash, post.files[1]!.hash]);
  });

  it('fails when nothing came at all, and builds the archive on a retry', async () => {
    const h = createHarness({ settings: { ...plain, ...noText } });
    h.zip.run.mockResolvedValueOnce({
      parts: [],
      failed: [{ name: '02_Screenshot (1793).png', error: 'HTTP 404' }],
      deferred: [],
    });
    const job = await run(h, post, [2]);
    expect(job.status).toBe('failed');
    expect(job.items).toHaveLength(1);
    expect(job.items[0]).toMatchObject({ kind: 'zip', status: 'failed', error: 'HTTP 404' });
    expect(h.recorded).toEqual([]);
    expect(h.downloads.all).toHaveLength(0);

    await h.engine.act(job.id, 'retry');
    await settle();
    h.downloads.finishAll();
    await settle();
    expect(h.zip.run).toHaveBeenCalledTimes(2);
    expect(job.status).toBe('done');
    expect(h.recorded).toEqual([post.files[1]!.hash]);
  });

  it('saves the thumbnail of a missing file beside the archive', async () => {
    const h = createHarness({ settings: { ...plain, ...noText, thumbnailFallback: true } });
    h.zip.run.mockResolvedValueOnce({
      parts: [],
      failed: [{ name: '02_Screenshot (1793).png', error: 'HTTP 404' }],
      deferred: [],
    });
    const job = await run(h, post, [2]);
    expect(job.items.map((i) => i.status)).toEqual(['skipped', 'done']);
    expect(h.downloads.all.map((d) => d.url)).toEqual([post.files[1]!.thumbnailUrl]);
    expect(h.downloads.all[0]!.filename).toContain('_preview.');
    // Only a thumbnail: the file itself does not count as downloaded.
    expect(h.recorded).toEqual([]);
  });

  it('does not settle for thumbnails while the server is down', async () => {
    const h = createHarness({ settings: { ...plain, ...noText, thumbnailFallback: true } });
    h.zip.run.mockResolvedValueOnce({
      parts: [],
      failed: [
        { name: '01_Screenshot (1790).png', error: 'HTTP 404' },
        { name: '02_Screenshot (1793).png', error: 'Failed to fetch' },
      ],
      deferred: [],
    });
    const job = await run(h, post, [1, 2]);
    expect(job.items).toMatchObject([{ kind: 'zip', status: 'failed', error: 'Failed to fetch' }]);
    expect(h.downloads.all).toHaveLength(0);
  });

  it('keeps apart the thumbnails of files that differ only in their type', async () => {
    const twins: Post = {
      ...post,
      files: ['jpg', 'jpeg'].map((ext, i) => ({
        ...post.files[0]!,
        index: i + 1,
        name: `a.${ext}`,
        ext,
        thumbnailUrl: `https://img.pawchive.pw/thumbnail/${i}.jpg`,
      })),
    };
    const h = createHarness({
      settings: {
        ...plain,
        ...noText,
        thumbnailFallback: true,
        conflictAction: 'overwrite',
        fileTemplate: '{filename}',
      },
    });
    h.zip.run.mockResolvedValueOnce({
      parts: [],
      failed: ['a.jpg', 'a.jpeg'].map((name) => ({ name, error: 'HTTP 404' })),
      deferred: [],
    });
    await run(h, twins, [1, 2]);
    expect(h.downloads.all.map((d) => d.filename.split('/').pop())).toEqual([
      'a_preview.jpg',
      'a_preview (2).jpg',
    ]);
  });

  it('gives no thumbnail the name of a file saved beside the archive', async () => {
    const files = ['a.jpg', 'a_preview.jpg'].map((name, i) => ({
      ...post.files[0]!,
      index: i + 1,
      name,
      hash: `${i}`,
      ext: 'jpg',
      thumbnailUrl: `https://img.pawchive.pw/thumbnail/${i}.jpg`,
    }));
    const h = createHarness({
      settings: {
        ...plain,
        ...noText,
        thumbnailFallback: true,
        conflictAction: 'overwrite',
        fileTemplate: '{filename}',
      },
    });
    h.zip.run.mockResolvedValueOnce({
      parts: [],
      failed: [{ name: 'a.jpg', error: 'HTTP 404' }],
      deferred: [{ name: 'a_preview.jpg', url: 'https://n1.pawchive.pw/big.jpg', size: 9 }],
    });
    await run(h, { ...post, files }, [1, 2]);
    expect(h.downloads.all.map((d) => d.filename.split('/').pop())).toEqual([
      'a_preview.jpg',
      'a_preview (2).jpg',
    ]);
  });

  it('leaves out files that are only previews, as without an archive', async () => {
    const h = createHarness({ settings: { ...plain, ...noText, previewOnly: 'relay' } });
    h.zip.run.mockImplementationOnce((async (spec: { entries: Array<{ name: string }> }) => ({
      parts: [],
      failed: spec.entries.map((e) => ({ name: e.name, error: 'No download link' })),
      deferred: [],
    })) as never);
    const job = await run(h, preview, [1]);
    expect(job.items.map((i) => [i.status, i.skipReason])).toEqual([
      ['skipped', 'empty'],
      ['skipped', 'no-relay'],
    ]);
  });
});

describe('DownloadEngine: what the server sends', () => {
  it('does not keep a web page sent in place of a file', async () => {
    const h = createHarness({
      settings: { saveContent: 'none', maxRetries: 0, thumbnailFallback: false },
    });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1, 2] }],
    });
    await settle();
    const [page, file] = h.downloads.running;
    page!.mime = 'text/html; charset=utf-8';
    file!.mime = 'image/png';
    // (A file that is gone already is no reason to stop.)
    vi.spyOn(h.downloads.port, 'removeFile').mockImplementationOnce(async (id) => {
      h.downloads.removedFiles.push(id);
      throw new Error('gone');
    });
    h.downloads.finishAll();
    await settle();
    expect(h.downloads.removedFiles).toEqual([page!.id]);
    expect(h.engine.get(id)!.items).toMatchObject([
      { status: 'failed', error: 'The server sent a web page instead of the file', bytes: 0 },
      { status: 'done' },
    ]);
    expect(h.recorded).toEqual([post.files[1]!.hash]);
  });
});

describe('DownloadEngine: when the thumbnail fails, too', () => {
  it('keeps the name of the full file free for the retry', async () => {
    const files = ['a_preview.jpg', 'a.jpg'].map((name, i) => ({
      ...post.files[0]!,
      index: i + 1,
      name,
      ext: 'jpg',
      thumbnailUrl: `https://img.pawchive.pw/thumbnail/${i}.jpg`,
    }));
    const h = createHarness({
      settings: {
        saveContent: 'none',
        maxRetries: 0,
        conflictAction: 'overwrite',
        fileTemplate: '{filename}',
      },
    });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', creator, posts: [{ post: { ...post, files } }] });
    await settle();
    for (const { id } of h.downloads.running) h.downloads.fail(id, 'SERVER_BAD_CONTENT');
    await settle();
    expect(h.downloads.running.map((d) => d.filename.split('/').pop())).toEqual([
      'a_preview_preview.jpg',
      'a_preview (2).jpg',
    ]);
  });

  it('starts from the full file after a cancel, too', async () => {
    const h = createHarness({ settings: { saveContent: 'none', maxRetries: 0 } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }],
    });
    const file = post.files[0]!;
    await settle();
    h.downloads.fail(h.downloads.running[0]!.id, 'NETWORK_FAILED');
    await settle();
    expect(h.downloads.running.map((d) => d.url)).toEqual([file.thumbnailUrl]);
    await h.engine.act(id, 'cancel');
    await settle();
    await h.engine.act(id, 'retry');
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(h.downloads.running.map((d) => d.url)).toEqual([file.url]);
  });

  it('starts from the full file on a retry', async () => {
    const h = createHarness({ settings: { saveContent: 'none', maxRetries: 0 } });
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post, fileIndexes: [1] }],
    });
    const file = post.files[0]!;
    for (const url of [file.url, file.thumbnailUrl]) {
      await settle();
      expect(h.downloads.running.map((d) => d.url)).toEqual([url]);
      h.downloads.fail(h.downloads.running[0]!.id, 'NETWORK_FAILED');
    }
    await settle();
    const item = h.engine.get(id)!.items[0] as FileItem;
    expect(item).toMatchObject({ status: 'failed', hash: file.hash });
    expect(item.path).not.toContain('_preview');

    await h.engine.act(id, 'retry');
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(h.downloads.running.map((d) => d.url)).toEqual([file.url]);
    h.downloads.finishAll();
    await settle();
    expect(h.recorded).toEqual([file.hash]);
  });
});

describe('DownloadEngine: files of the same name', () => {
  const twins: Post = {
    ...post,
    files: [1, 2, 3, 4].map((index) => ({
      ...post.files[0]!,
      index,
      hash: `h${index}`,
      name: ['Same.png', 'same.png', 'README', 'readme'][index - 1]!,
      ext: index < 3 ? 'png' : '',
    })),
  };
  const names = async (conflictAction: 'overwrite' | 'uniquify') => {
    const h = createHarness({
      settings: { saveContent: 'none', conflictAction, fileTemplate: '{filename}' },
    });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', creator, posts: [{ post: twins }] });
    return h.engine.get(id)!.items.map((i) => i.path.split('/').pop());
  };

  it('numbers them where files replace each other', async () => {
    expect(await names('overwrite')).toEqual(['Same.png', 'same (2).png', 'README', 'readme (2)']);
  });

  it('leaves that to the browser where it keeps both', async () => {
    expect(await names('uniquify')).toEqual(['Same.png', 'same.png', 'README', 'readme']);
  });
});

describe('DownloadEngine: job actions', () => {
  it('pauses, resumes, cancels and removes jobs', async () => {
    const h = createHarness({ settings: { concurrency: 2, saveContent: 'none' } });
    await h.engine.init();
    const id = await h.engine.create({ kind: 'posts', creator, posts: [{ post }] });
    await settle();
    expect(h.downloads.running).toHaveLength(2);

    await h.engine.act(id, 'pause');
    await settle();
    const job = h.engine.get(id)!;
    expect(job.status).toBe('paused');
    expect(job.items.every((i) => i.status === 'pending')).toBe(true);
    expect(h.downloads.cancelled).toHaveLength(2);

    await h.engine.act(id, 'resume');
    await settle();
    expect(job.status).toBe('running');
    expect(h.downloads.running).toHaveLength(2);

    await h.engine.act(id, 'cancel');
    await settle();
    expect(job.status).toBe('cancelled');
    expect(job.items.every((i) => i.status === 'cancelled')).toBe(true);
    expect(h.history.at(-1)?.status).toBe('cancelled');

    await h.engine.act(id, 'retry');
    await settle();
    expect(job.status).toBe('running');

    await h.engine.act(id, 'remove');
    expect(h.engine.get(id)).toBeUndefined();
    await h.engine.act('missing', 'pause');
  });

  it('pauses and resumes everything, and clears finished jobs', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    await h.engine.init();
    const a = await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    const b = await h.engine.create({
      kind: 'posts',
      posts: [{ post: { ...post, id: 'b' }, fileIndexes: [1] }],
    });
    await settle();
    await h.engine.actAll('pause');
    expect(h.engine.list().map((j) => j.status)).toEqual(['paused', 'paused']);
    await h.engine.actAll('resume');
    await settle();
    h.downloads.finishAll();
    await settle();
    expect(h.engine.get(a)?.status).toBe('done');
    expect(h.engine.get(b)?.status).toBe('done');
    h.engine.clearFinished();
    expect(h.engine.list()).toEqual([]);
  });

  it('tracks bytes and speed of running downloads', async () => {
    const h = createHarness({ settings: { saveContent: 'none' } });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', posts: [{ post, fileIndexes: [1] }] });
    await settle();
    h.downloads.running[0]!.bytes = 1000;
    await h.engine.refreshProgress();
    vi.advanceTimersByTime(1000);
    h.downloads.running[0]!.bytes = 3000;
    await h.engine.refreshProgress();
    const summary = h.engine.list()[0]!;
    expect(summary.stats.bytes).toBe(3000);
    expect(summary.current).toEqual(['Screenshot (1790).png']);
  });
});

describe('DownloadEngine: restarts', () => {
  function savedJob(state: 'complete' | 'in_progress' | 'none'): Job {
    const item: FileItem = {
      id: `${post.id}:1`,
      kind: 'file',
      post: { service: 'patreon', creatorId: '2581747', postId: post.id },
      label: 'a.png',
      path: 'Pawchive/a.png',
      status: 'active',
      attempts: 0,
      bytes: 0,
      totalBytes: 0,
      source: {
        url: 'https://n1.pawchive.pw/data/a.png',
        relay: false,
        path: '/a.png',
        name: 'a.png',
      },
      hash: 'h',
      category: 'image',
      downloadId: state === 'none' ? undefined : 99,
    };
    return {
      id: 'saved',
      createdAt: 0,
      title: 'Saved',
      subtitle: '',
      creator: null,
      status: 'running',
      options: { ...DEFAULT_JOB_OPTIONS },
      postCount: 1,
      items: [item],
      refs: [],
    };
  }

  it('marks downloads that completed while the worker slept as done', async () => {
    const job = savedJob('complete');
    const h = createHarness({ saved: [job] });
    h.downloads.all.push({ id: 99, url: '', filename: '', state: 'complete', bytes: 50 });
    await h.engine.init();
    await settle();
    expect(h.engine.get('saved')).toMatchObject({ status: 'done' });
    expect(h.engine.get('saved')!.items[0]).toMatchObject({ status: 'done', bytes: 50 });
  });

  it('reattaches to downloads still running and restarts lost ones', async () => {
    const running = savedJob('in_progress');
    const lost = { ...savedJob('none'), id: 'lost' };
    const h = createHarness({ saved: [running, lost] });
    h.downloads.all.push({ id: 99, url: '', filename: '', state: 'in_progress', bytes: 0 });
    await h.engine.init();
    await settle();
    h.downloads.finish(99);
    await settle();
    expect(h.engine.get('saved')!.status).toBe('done');
    // The item that was mid-flight without a browser download starts again.
    expect(h.downloads.all.filter((d) => d.id !== 99)).toHaveLength(1);
  });
});

describe('commonFolder', () => {
  it('finds the deepest shared folder', () => {
    expect(commonFolder(['a/b/c/1.png', 'a/b/c/2.png'])).toBe('a/b/c');
    expect(commonFolder(['a/b/1.png', 'a/c/2.png'])).toBe('a');
    expect(commonFolder(['1.png'])).toBe('');
    expect(commonFolder([])).toBe('');
  });
});

describe('DownloadEngine: files that are only there for a limited time', () => {
  const started = (h: ReturnType<typeof createHarness>) =>
    h.downloads.all.map((d) => new URL(d.url, 'data:,').hostname);
  const relayed = () => parseRelayLinks(relayHtml);
  const plain = { saveContent: 'none', concurrency: 1 } as const;

  it('go before others waiting, which keep their order; running ones go on', async () => {
    const h = createHarness({ relay: relayed(), settings: plain });
    await h.engine.init();
    const first = await h.engine.create({ kind: 'posts', posts: [{ post }] });
    await settle();
    await h.engine.create({ kind: 'posts', posts: [{ post: preview }] });
    await settle();
    // The file under way is left to finish.
    expect(h.downloads.running).toHaveLength(1);
    expect(h.downloads.cancelled).toEqual([]);
    expect(h.client.getRelayIndex).not.toHaveBeenCalled();

    const temporary = h.engine
      .list()
      .map((j) => h.engine.get(j.id)!)
      .find((j) => j.id !== first)!.items.length;
    for (let i = 0; i < 20 && h.downloads.running.length; i++) {
      h.downloads.finishAll();
      await settle();
    }
    const hosts = started(h);
    expect(hosts[0]).toBe('n1.pawchive.pw');
    expect(hosts.slice(1, 1 + temporary).every((host) => host.startsWith('t'))).toBe(true);
    expect(hosts.slice(1 + temporary)).toEqual([
      'n1.pawchive.pw',
      'n1.pawchive.pw',
      'n4.pawchive.pw',
      'n2.pawchive.pw',
    ]);
    // Asked for once, as before.
    expect(h.client.getRelayIndex).toHaveBeenCalledOnce();
  });

  it('puts an archive holding one first, too', async () => {
    const h = createHarness({ relay: relayed(), settings: plain });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', posts: [{ post }] });
    await settle();
    await h.engine.create({ kind: 'posts', posts: [{ post }], options: { mode: 'zip' } });
    await h.engine.create({ kind: 'posts', posts: [{ post: preview }], options: { mode: 'zip' } });
    await settle();
    expect(h.zip.run).not.toHaveBeenCalled();
    h.downloads.finishAll();
    await settle();
    // The archive of preview-only files, not the older one of full files.
    expect(h.zip.run).toHaveBeenCalledOnce();
    const spec = (h.zip.run.mock.calls as unknown[][])[0]![0] as {
      entries: Array<{ url?: string }>;
    };
    expect(spec.entries.every((e) => new URL(e.url!).hostname.startsWith('t'))).toBe(true);
  });
});
