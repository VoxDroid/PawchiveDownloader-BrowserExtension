/**
 * The large videos and archives Pawchive keeps for some weeks only: no place
 * on the site, only a name and, in the full post, a temporary link.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileLinks } from '../../src/lib/filelinks';
import { DEFAULT_JOB_OPTIONS, hashesOf, planPost } from '../../src/lib/jobs/plan';
import type { FileItem, Job, ZipItem } from '../../src/lib/jobs/types';
import { fileMark, isBrief, normalizePost } from '../../src/lib/pawchive/normalize';
import { isLiveRelay, isRelayUrl, parseRelayLinks } from '../../src/lib/pawchive/relay';
import { knownHashes, presenceFrom, recordDownloads } from '../../src/lib/storage/db';
import { createHarness, settle } from '../helpers/engine-harness';

/** An hour before the links below end. */
const NOW = 1_800_000_000_000 - 3_600_000;
const E = 1_800_000_000;
const video = `https://t2.pawchive.pw/d/ab/clip.mp4?e=${E}&s=x`;
const watch = `https://t2.pawchive.pw/v/ab/master.m3u8?e=${E}&s=x`;
const pack = `https://t4.pawchive.pw/f/cd/pack.zip?e=${E}&s=x`;

const raw = (attachments: unknown[], file: unknown = {}) => ({
  id: '1',
  user: '2',
  service: 'patreon',
  title: 'Big files',
  content: '',
  file,
  attachments,
});
const picture = {
  name: 'a.jpg',
  path: `/aa/bb/${'a'.repeat(64)}.jpg`,
  server: 'https://n1.pawchive.pw',
};
const clip = { name: 'clip.mp4', deferred: true, temp_url: watch, temp_download_url: video };
const zip = { name: 'pack.zip', deferred: true, temp_url: pack };
const post = normalizePost(raw([clip, zip, picture]) as never);
const creator = { service: 'patreon', id: '2', name: 'Histy' };

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

describe('reading them', () => {
  it('lists them with their temporary link, the video link first, as the app does', () => {
    const files = post.files.map((f) => [f.name, f.tempUrl, f.path, f.previewOnly, f.category]);
    expect(files).toEqual([
      ['clip.mp4', video, '', true, 'video'],
      ['pack.zip', pack, '', true, 'archive'],
      ['a.jpg', undefined, picture.path, false, 'image'],
    ]);
    expect(post.files.map((f) => f.index)).toEqual([1, 2, 3]);
    expect([post.files[0]!.hash, post.files[0]!.url, post.files[0]!.thumbnailUrl]).toEqual([
      null,
      null,
      null,
    ]);
    expect(post.incomplete).toBe(false);
  });

  it('counts each once, and tells apart those of one name', () => {
    const twice = normalizePost(
      raw(
        [
          { ...clip, temp_download_url: `https://t2.pawchive.pw/d/ab/clip.mp4?e=${E}&s=y` },
          { ...clip, temp_download_url: `https://t2.pawchive.pw/d/ef/clip.mp4?e=${E}&s=x` },
          { name: 'only to watch.mp4', deferred: true, temp_url: watch },
          {
            name: 'elsewhere.mp4',
            deferred: true,
            temp_download_url: 'https://t2.example.com/d/a',
          },
          { name: 'said nothing.mp4' },
          { name: ' ', deferred: true },
        ],
        clip,
      ) as never,
    );
    expect(twice.files.map((f) => [f.name, f.tempUrl])).toEqual([
      ['clip.mp4', video],
      ['clip.mp4', `https://t2.pawchive.pw/d/ef/clip.mp4?e=${E}&s=x`],
      ['only to watch.mp4', undefined],
      ['elsewhere.mp4', undefined],
    ]);
  });

  it('asks for the full post where a list only has the name', () => {
    const listed = normalizePost(raw([{ name: 'v.mp4', deferred: true }]) as never);
    expect(listed.incomplete).toBe(true);
    expect(listed.files).toHaveLength(1);
    expect(listed.files[0]!.tempUrl).toBeUndefined();
    const main = normalizePost(raw([], { name: 'v.mp4', deferred: true }) as never);
    expect(main.incomplete).toBe(true);
    expect(normalizePost(raw([], clip) as never).incomplete).toBe(false);
  });

  it('takes the download link of a video from the post page too', () => {
    const page = `<a href="${video}" download="clip.mp4">v</a><a href="${watch}">w</a>`;
    expect([...parseRelayLinks(page).byName.keys()]).toEqual(['clip.mp4']);
    expect(isRelayUrl(video)).toBe(true);
    expect(isRelayUrl(watch)).toBe(false);
    expect(isLiveRelay(video, NOW)).toBe(true);
    expect(isLiveRelay(video, E * 1000)).toBe(false);
    expect(isLiveRelay('https://t2.pawchive.pw/d/ab/clip.mp4', NOW)).toBe(true);
    expect(isLiveRelay(watch, NOW)).toBe(false);
  });

  it('tells them from others in the records of saved files', () => {
    const [first, second, third] = post.files;
    expect(isBrief(first!)).toBe(true);
    expect(isBrief(third!)).toBe(false);
    expect(fileMark(post, first!)).toBe(
      'temp:patreon:2:1:clip.mp4|https://t2.pawchive.pw/d/ab/clip.mp4',
    );
    expect(fileMark(post, { ...second!, tempUrl: undefined })).toBe('temp:patreon:2:1:pack.zip|');
    expect(fileMark(post, third!)).toBe('a'.repeat(64));
    expect(fileMark(post, { ...third!, hash: null })).toBeNull();
    expect(hashesOf([post])).toEqual([
      fileMark(post, first!),
      fileMark(post, second!),
      'a'.repeat(64),
    ]);
  });

  it('counts each as a file without a lasting address', () => {
    const [first, second] = post.files;
    expect(fileLinks([first!, second!, post.files[2]!]).previewOnly).toBe(2);
  });
});

describe('planning them', () => {
  const plan = (over: Partial<typeof DEFAULT_JOB_OPTIONS>, known = new Set<string>()) =>
    planPost(post, creator, { ...DEFAULT_JOB_OPTIONS, ...over }, undefined, known).filter(
      (i): i is FileItem => i.kind === 'file',
    );

  it('fetches them through their temporary link', () => {
    const items = plan({ saveContent: 'none', saveLinks: false });
    expect(items.map((i) => [i.label, i.source.relay, i.source.url])).toEqual([
      ['clip.mp4', true, video],
      ['pack.zip', true, pack],
      ['a.jpg', false, post.files[2]!.url],
    ]);
  });

  it('says why one is left out, whatever the setting', () => {
    for (const previewOnly of ['skip', 'thumbnail'] as const)
      expect(plan({ previewOnly }).map((i) => i.skipReason)).toEqual([
        'temporary',
        'temporary',
        undefined,
      ]);
    expect(plan({ thumbnailsOnly: true })[0]!.skipReason).toBe('temporary');
  });

  it('knows the ones saved before', () => {
    const known = new Set([fileMark(post, post.files[0]!)!]);
    expect(plan({}, known).map((i) => i.skipReason)).toEqual(['duplicate', undefined, undefined]);
  });
});

describe('once saved', () => {
  // (The database keeps its own time.)
  beforeEach(() => vi.useRealTimers());

  const unlinked = { ...post, files: post.files.map((f) => ({ ...f, tempUrl: undefined })) };
  const saved = (mark: string, downloadId: number) => ({
    hash: mark,
    post: 'patreon:2:1',
    path: 'Histy/clip.mp4',
    at: 1,
    downloadId,
  });

  it('stays saved when the site no longer gives its link', async () => {
    await recordDownloads([saved(fileMark(post, post.files[0]!)!, 1)], []);
    const known = await knownHashes(hashesOf([unlinked]));
    expect([...known]).toEqual([fileMark(unlinked, unlinked.files[0]!)]);
    const items = planPost(unlinked, creator, DEFAULT_JOB_OPTIONS, undefined, known);
    expect((items[0] as FileItem).skipReason).toBe('duplicate');
    // Deleted from the disk since, it is not there all the same.
    const gone = new Map([[1, { there: false }]]);
    const present = await knownHashes(hashesOf([unlinked]), async (r) => presenceFrom(r, gone));
    expect(present.size).toBe(0);
    // With a link, another one is another file.
    const other = { ...post.files[0]!, tempUrl: 'https://t2.pawchive.pw/d/ef/clip.mp4' };
    expect((await knownHashes([fileMark(post, other)!])).size).toBe(0);
  });

  it('is not taken for one of another post or a longer name', async () => {
    await recordDownloads(
      [saved('temp:patreon:2:9:clip.mp4|x', 2), saved('temp:patreon:2:8:a.mp4.bak|x', 3)],
      [],
    );
    expect((await knownHashes(['temp:patreon:2:7:clip.mp4|'])).size).toBe(0);
    expect((await knownHashes(['temp:patreon:2:8:a.mp4|'])).size).toBe(0);
  });
});

describe('downloading them', () => {
  const files = { saveContent: 'none' as const, saveLinks: false };
  const run = async (h: ReturnType<typeof createHarness>, options = {}) => {
    await h.engine.init();
    const id = await h.engine.create({
      kind: 'posts',
      creator,
      posts: [{ post }],
      options: { ...files, ...options },
    });
    await settle();
    return h.engine.get(id) as Job;
  };

  it('takes them first, with the links the post had', async () => {
    const h = createHarness({ settings: { concurrency: 2 } });
    await run(h);
    expect(h.downloads.all.map((d) => d.url)).toEqual([video, pack]);
    expect(h.client.getRelayIndex).not.toHaveBeenCalled();
    h.downloads.finishAll();
    await settle();
    h.downloads.finishAll();
    await settle();
    expect(h.recorded).toContain(fileMark(post, post.files[0]!));
  });

  it('asks the post page for a new link after a failure, and keeps the old while it works', async () => {
    const fresh = `https://t2.pawchive.pw/d/ab/clip.mp4?e=${E}&s=new`;
    const relay = parseRelayLinks(`<a href="${fresh}" download="clip.mp4">v</a>`);
    const h = createHarness({ relay, settings: { concurrency: 2 } });
    const job = await run(h);
    h.downloads.fail(1, 'NETWORK_FAILED');
    h.downloads.fail(2, 'NETWORK_FAILED');
    await settle();
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    const urls = h.downloads.all.slice(2).map((d) => d.url);
    expect(urls).toContain(fresh);
    // Nothing on the page for the archive: the link it had still works.
    expect(urls).toContain(pack);
    expect(job.items.filter((i) => i.status === 'active').length).toBeGreaterThan(0);
  });

  it('fails one that has no link anywhere, so that it is told of', async () => {
    const h = createHarness({ settings: { concurrency: 5 } });
    vi.setSystemTime(new Date(E * 1000 + 1000));
    const job = await run(h);
    h.downloads.finishAll();
    await settle();
    expect(job.items.map((i) => [i.label, i.status, i.error])).toEqual([
      ['clip.mp4', 'failed', 'No download link'],
      ['pack.zip', 'failed', 'No download link'],
      ['a.jpg', 'done', undefined],
    ]);
  });

  it('lists one without a link as failed beside an archive', async () => {
    const h = createHarness({ settings: { concurrency: 5 } });
    vi.setSystemTime(new Date(E * 1000 + 1000));
    const made = await h.zip.run();
    const failed = [{ name: '02_pack.zip', error: 'No download link' }];
    h.zip.run.mockImplementationOnce(async () => ({ ...made, failed }));
    const job = await run(h, { mode: 'zip', zipVideosSeparately: false });
    h.downloads.finishAll();
    await settle();
    const zipItem = job.items.find((i) => i.kind === 'zip') as ZipItem;
    expect(zipItem.missing).toContain('02_pack.zip');
    const beside = job.items.find((i) => i.label === '02_pack.zip');
    expect(beside?.status).toBe('failed');
  });

  it('does not read a post again of which every such file is saved', async () => {
    const listed = { ...post, incomplete: false, partial: true };
    const marks = hashesOf([post]);
    const h = createHarness({ known: marks, whole: ['patreon:2:1'], posts: [post] });
    await h.engine.init();
    await h.engine.create({ kind: 'posts', creator, posts: [{ post: listed }] });
    await settle();
    expect(h.client.getPost).not.toHaveBeenCalled();
  });
});
