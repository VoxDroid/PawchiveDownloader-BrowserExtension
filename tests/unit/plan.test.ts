import { describe, expect, it } from 'vitest';
import full from '../fixtures/post-full.json';
import previewOnly from '../fixtures/post-preview-only.json';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import {
  announcementsItem,
  commentsText,
  computeStats,
  DEFAULT_JOB_OPTIONS,
  hashesOf,
  optionsFromSettings,
  planPost,
} from '../../src/lib/jobs/plan';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import type { FileItem, JobOptions, TextItem, ZipItem } from '../../src/lib/jobs/types';

const post = normalizePost(full);
const preview = normalizePost(previewOnly);
const creator = { service: 'patreon', id: '2581747', name: 'Histy' };
const now = new Date(2026, 10, 17);
const opts = (o: Partial<JobOptions> = {}): JobOptions => ({ ...DEFAULT_JOB_OPTIONS, ...o });

describe('optionsFromSettings', () => {
  it('copies settings and applies overrides', () => {
    const o = optionsFromSettings(
      { ...DEFAULT_SETTINGS, categories: { ...DEFAULT_SETTINGS.categories, video: false } },
      { mode: 'zip' },
    );
    expect(o.mode).toBe('zip');
    expect(o.categories).not.toContain('video');
    expect(o.categories).toContain('image');
  });
});

describe('planPost (individual)', () => {
  it('creates a file item per file plus the post text', () => {
    const items = planPost(post, creator, opts(), undefined, new Set(), now);
    const files = items.filter((i): i is FileItem => i.kind === 'file');
    const texts = items.filter((i): i is TextItem => i.kind === 'text');
    expect(files).toHaveLength(5);
    expect(texts.map((t) => t.label)).toEqual(['content.txt']);
    expect(files[0]!.path).toBe(
      'Pawchive/Histy (patreon)/2026-11-17 [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms [175580645]/01_Screenshot (1790).png',
    );
    expect(texts[0]!.path.endsWith('[175580645]/content.txt')).toBe(true);
    expect(texts[0]!.text).toContain('This mod replaces Leon');
    expect(files.every((f) => f.status === 'pending')).toBe(true);
  });

  it('respects an explicit selection over categories', () => {
    const items = planPost(
      post,
      creator,
      opts({ categories: [], saveContent: 'none' }),
      [4],
      new Set(),
      now,
    );
    expect(items.map((i) => i.label)).toEqual(['Neverness to Everness - Elyms.rar']);
  });

  it('filters by category without a selection', () => {
    const items = planPost(
      post,
      creator,
      opts({ categories: ['video'], saveContent: 'none' }),
      undefined,
      new Set(),
      now,
    );
    expect(items.map((i) => i.label)).toEqual(['trailer.mp4']);
  });

  it('does not save the text again when every file was already downloaded', () => {
    const known = new Set(hashesOf([post]));
    const saved = ['text', 'links'];
    const items = planPost(post, creator, opts(), undefined, known, now, saved);
    expect(items.every((i) => i.kind === 'file' && i.skipReason === 'duplicate')).toBe(true);
    const zip = planPost(post, creator, opts({ mode: 'zip' }), undefined, known, now, saved);
    expect(zip.some((i) => i.kind === 'text' || i.kind === 'zip')).toBe(false);
  });

  it('saves the texts that are not there yet beside files that are', () => {
    const known = new Set(hashesOf([post]));
    const options = opts({ saveContent: 'both', saveComments: true });
    const texts = (saved?: string[]) =>
      planPost(post, creator, options, undefined, known, now, saved)
        .filter((i) => i.kind === 'text')
        .map((i) => i.label);
    expect(texts()).toEqual(['content.txt', 'content.html', 'comments.txt']);
    expect(texts(['text'])).toEqual(['content.html', 'comments.txt']);
    expect(texts(['text', 'html', 'comments'])).toEqual([]);
  });

  it('puts the texts of a post in the folder of its files, however long the names', () => {
    const long = {
      ...post,
      title: 'Monthly reward pack for November and all of its extras '.repeat(3),
    };
    for (const name of ['Histy', 'Studio of the Wandering Lantern and Friends', 'S'.repeat(130)]) {
      const items = planPost(long, { ...creator, name }, opts({ saveMetadata: true }), undefined);
      const folders = new Set(items.map((i) => i.path.slice(0, i.path.lastIndexOf('/'))));
      expect(folders.size, name).toBe(1);
      // An archive goes in the folder of the creator, which is the same, too.
      const [zip] = planPost(long, { ...creator, name }, opts({ mode: 'zip' }), undefined);
      const home = [...folders][0]!.split('/').slice(0, -1).join('/');
      expect(zip!.path.slice(0, zip!.path.lastIndexOf('/'))).toBe(home);
    }
  });

  it('reads a folder template with backslashes like one with slashes', () => {
    const options = opts({ folderTemplate: 'Pawchive\\{creator}\\{title}\\' });
    expect(announcementsItem(options, creator, now).path).toBe('Pawchive/Histy/announcements.txt');
  });

  it('skips files already downloaded', () => {
    const items = planPost(
      post,
      creator,
      opts({ saveContent: 'none' }),
      undefined,
      new Set(hashesOf([post]).slice(0, 2)),
      now,
    );
    expect(items.filter((i) => i.status === 'skipped').map((i) => i.skipReason)).toEqual([
      'duplicate',
      'duplicate',
    ]);
    const keep = planPost(
      post,
      creator,
      opts({ saveContent: 'none', skipDownloaded: false }),
      undefined,
      new Set(hashesOf([post])),
      now,
    );
    expect(keep.every((i) => i.status === 'pending')).toBe(true);
  });

  it('writes html content and metadata when asked', () => {
    const items = planPost(
      post,
      creator,
      opts({ saveContent: 'both', saveMetadata: true }),
      [],
      new Set(),
      now,
    ) as TextItem[];
    expect(items.map((i) => i.label)).toEqual(['content.txt', 'content.html', 'post.json']);
    expect(items[1]!.text).toContain(
      '<title>[RE4R] EARLY ACCESS: Neverness to Everness - Elyms</title>',
    );
    expect(JSON.parse(items[2]!.text).files).toHaveLength(5);
    // Whatever a post has in it, opened from the disk it runs nothing.
    const hostile = { ...post, contentHtml: "<Meta http-equiv=refresh content='0;url=//x.y'>Hi" };
    const [html] = planPost(hostile, creator, opts({ saveContent: 'html' }), [], new Set(), now);
    const page = (html as TextItem).text;
    expect(page.indexOf("default-src 'none'")).toBeLessThan(page.indexOf('<body>'));
    expect(page).toContain('&lt;Meta http-equiv');
    // `*` would let it open files, on other computers of the network too.
    expect(page).toContain('img-src https: http: data:; media-src https: http: data:;');
  });

  it('handles preview-only files per setting', () => {
    const relay = planPost(preview, null, opts(), undefined, new Set(), now) as FileItem[];
    expect(relay.every((i) => i.source.relay && i.source.url === null)).toBe(true);

    const thumbs = planPost(
      preview,
      null,
      opts({ previewOnly: 'thumbnail' }),
      undefined,
      new Set(),
      now,
    ) as FileItem[];
    expect(thumbs[0]!.label).toBe('001_preview.jpg');
    expect(thumbs[0]!.source.url).toMatch(/^https:\/\/img\.pawchive\.pw\/thumbnail/);
    // a zip has no thumbnail, so it is skipped
    expect(thumbs[2]!.status).toBe('skipped');

    const skipped = planPost(
      preview,
      null,
      opts({ previewOnly: 'skip' }),
      undefined,
      new Set(),
      now,
    );
    expect(skipped.every((i) => i.status === 'skipped' && i.skipReason === 'preview-only')).toBe(
      true,
    );
  });
});

describe('planPost (zip)', () => {
  it('bundles files into one archive and keeps videos apart', () => {
    const items = planPost(post, creator, opts({ mode: 'zip' }), undefined, new Set(), now);
    const zip = items[0] as ZipItem;
    expect(zip.kind).toBe('zip');
    expect(zip.path).toBe(
      'Pawchive/Histy (patreon)/Histy - 2026-11-17 [RE4R] EARLY ACCESS_ Neverness to Everness - Elyms [175580645].zip',
    );
    expect(zip.entries.map((e) => e.name)).toEqual([
      '01_Screenshot (1790).png',
      '02_Screenshot (1793).png',
      '03_word.png',
      '04_Neverness to Everness - Elyms.rar',
      'content.txt',
    ]);
    expect(items.slice(1).map((i) => i.label)).toEqual(['trailer.mp4']);
  });

  it('can include videos in the archive', () => {
    const items = planPost(
      post,
      creator,
      opts({ mode: 'zip', zipVideosSeparately: false, saveContent: 'none' }),
      undefined,
      new Set(),
      now,
    );
    expect(items).toHaveLength(1);
    expect((items[0] as ZipItem).entries).toHaveLength(5);
  });

  it('falls back to plain text files when nothing else is left', () => {
    const items = planPost(
      post,
      creator,
      opts({ mode: 'zip', categories: [] }),
      undefined,
      new Set(),
      now,
    );
    expect(items.map((i) => i.kind)).toEqual(['text']);
  });
});

describe('computeStats', () => {
  it('counts statuses and bytes', () => {
    const items = planPost(post, creator, opts({ saveContent: 'none' }), undefined, new Set(), now);
    items[0]!.status = 'done';
    items[0]!.bytes = 100;
    items[1]!.status = 'failed';
    items[2]!.status = 'active';
    items[2]!.bytes = 5;
    items[2]!.totalBytes = 50;
    items[3]!.status = 'cancelled';
    items[4]!.status = 'skipped';
    expect(computeStats(items)).toEqual({
      total: 5,
      done: 1,
      failed: 1,
      skipped: 1,
      gone: 0,
      cancelled: 1,
      active: 1,
      bytes: 105,
      totalBytes: 150,
      partial: 0.1,
    });
  });
});

describe('planning posts with little in them', () => {
  const file = post.files[0]!;
  const bare = {
    ...post,
    title: '',
    published: null,
    files: [{ ...file, name: 'scan', ext: '' }],
  };
  const texts = (items: ReturnType<typeof planPost>) =>
    Object.fromEntries(
      items.filter((i): i is TextItem => i.kind === 'text').map((t) => [t.label, t]),
    );

  it('saves thumbnails only, naming them previews', () => {
    const items = planPost(
      { ...bare, files: [bare.files[0]!, post.files[3]!] },
      creator,
      opts({ thumbnailsOnly: true, saveContent: 'none' }),
      undefined,
      new Set(),
      now,
    ) as FileItem[];
    expect(items[0]).toMatchObject({
      label: 'scan_preview.jpg',
      status: 'pending',
      source: { url: file.thumbnailUrl },
      thumbnail: null,
    });
    // An archive has no thumbnail to stand in for it.
    expect(items[1]).toMatchObject({ status: 'skipped', skipReason: 'preview-only' });
  });

  it('manages without a creator name, a title or a date', () => {
    const items = planPost(
      bare,
      null,
      opts({ saveMetadata: true, saveComments: true }),
      [1],
      new Set(),
      now,
    );
    const saved = texts(items);
    expect(JSON.parse(saved['post.json']!.text).creator).toEqual({
      id: post.creatorId,
      name: null,
    });
    expect(saved['content.txt']!.text.startsWith(`${post.url}\n\n`)).toBe(true);
    expect(saved['comments.txt']!.meta).toEqual({ title: post.id, url: post.url, name: '' });
  });

  it('saves to the top of the downloads folder when the folder template is empty', () => {
    const flat = opts({ folderTemplate: '', saveComments: true });
    const items = planPost(post, creator, flat, [], new Set(), now);
    expect(items.map((i) => i.path)).toEqual(['content.txt', 'comments.txt']);
    expect(announcementsItem(flat, creator, now).path).toBe('announcements.txt');
  });

  it('cuts off a reply chain that goes too deep', () => {
    const chain = Array.from({ length: 30 }, (_, i) => ({
      id: String(i),
      parentId: i ? String(i - 1) : null,
      author: `reader${i}`,
      content: 'and then',
      published: null,
    }));
    const text = commentsText('T', 'u', chain);
    expect(text).toContain(`${'    '.repeat(20)}reader20`);
    expect(text).not.toContain('reader21');
  });
});

describe('the saved post page', () => {
  it('shows a title with markup characters as text', () => {
    const items = planPost(
      { ...post, title: '<b> & co' },
      creator,
      opts({ saveContent: 'html' }),
      [],
      new Set(),
      now,
    ) as TextItem[];
    expect(items[0]!.text).toContain('<h1>&lt;b&gt; &amp; co</h1>');
    expect(items[0]!.text).not.toContain('<b> & co');
  });
});
