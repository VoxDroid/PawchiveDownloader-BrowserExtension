/** Posts the site adds late, below the first page of a watched creator. */
import { describe, expect, it, vi } from 'vitest';
import full from '../fixtures/post-full.json';
import { coerceWatchlist } from '../../src/lib/backup';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import type { Post } from '../../src/lib/pawchive/types';
import {
  applyCheck,
  createWatchEntry,
  LATE_AUTO_LIMIT,
  LATE_LOOK_MS,
  lookForLatePosts,
  NEW_PAGES,
  readOn,
  type LateSource,
  type WatchEntry,
} from '../../src/lib/watch';

const BEFORE = '2026-11-01T10:00:00';
const AFTER = '2026-11-03T10:00:00';
const NOW = Date.parse('2026-11-04T00:00:00Z');

const post = (id: string, added: string | null = BEFORE): Post => ({
  ...normalizePost({ ...full, id }),
  added,
});

const firstPage = { posts: [post('new'), post('old')], sent: 50 };

function entry(over: Partial<WatchEntry> = {}): WatchEntry {
  return {
    ...createWatchEntry('patreon', '1', 'Histy', 100),
    lastCheckedAt: 100,
    seenIds: ['new', 'old'],
    updated: BEFORE,
    ...over,
  };
}

function site(updated: string | null, ...pages: Array<{ posts: Post[]; sent: number } | Error>) {
  const offsets: number[] = [];
  const source = {
    updated: vi.fn(async () => updated),
    page: vi.fn(async (offset: number) => {
      offsets.push(offset);
      const next = pages.shift() ?? { posts: [], sent: 0 };
      if (next instanceof Error) throw next;
      return next;
    }),
  } satisfies LateSource;
  return { source, offsets };
}

const fullPage = (...posts: Post[]) => ({ posts, sent: 50 });

describe('looking for posts added late', () => {
  it('asks nothing when one page is all, or the site does not say when posts came', async () => {
    const { source } = site(AFTER);
    for (const first of [
      { posts: firstPage.posts, sent: 49 },
      { posts: [post('a', null)], sent: 50 },
      { posts: [], sent: 50 },
    ])
      expect(await lookForLatePosts(entry(), first, source, NOW)).toEqual({ posts: [] });
    expect(source.updated).not.toHaveBeenCalled();
  });

  it('only remembers the time the first time, or when the stored one is unreadable', async () => {
    for (const stored of [undefined, 'soon']) {
      const { source } = site(AFTER);
      expect(await lookForLatePosts(entry({ updated: stored }), firstPage, source, NOW)).toEqual({
        posts: [],
        updated: AFTER,
      });
      expect(source.page).not.toHaveBeenCalled();
    }
  });

  it('does nothing without a later time', async () => {
    for (const updated of [null, 'garbage', BEFORE, '2026-10-01T00:00:00']) {
      const { source } = site(updated);
      expect(await lookForLatePosts(entry(), firstPage, source, NOW)).toEqual({ posts: [] });
      expect(source.page).not.toHaveBeenCalled();
    }
  });

  it('reads further pages and keeps what came since, until a page is not full', async () => {
    const { source, offsets } = site(
      AFTER,
      fullPage(post('a', AFTER), post('b'), post('c', null), post('d', 'whenever')),
      { posts: [post('e', AFTER)], sent: 12 },
    );
    const look = await lookForLatePosts(entry(), firstPage, source, NOW);
    expect(look.posts.map((p) => p.id)).toEqual(['a', 'e']);
    expect(look).toMatchObject({ updated: AFTER, lateAt: NOW });
    expect(offsets).toEqual([50, 100]);
  });

  it('reads four pages and no more', async () => {
    const { source, offsets } = site(AFTER, ...Array.from({ length: 6 }, () => fullPage()));
    await lookForLatePosts(entry(), firstPage, source, NOW);
    expect(offsets).toEqual([50, 100, 150, 200]);
  });

  it('reads times with and without a zone as the same clock', async () => {
    for (const [stored, updated] of [
      ['2026-11-01T10:00:00', '2026-11-01T10:00:00Z'],
      ['2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00'],
      ['2026-11-01T12:00:00+02:00', '2026-11-01 10:00:00'],
    ] as const) {
      const { source } = site(updated);
      await lookForLatePosts(entry({ updated: stored }), firstPage, source, NOW);
      expect(source.page, stored).not.toHaveBeenCalled();
    }
    // A date alone is one too.
    const { source } = site('2026-11-02');
    await lookForLatePosts(entry(), firstPage, source, NOW);
    expect(source.page).toHaveBeenCalled();
  });

  it('looks once a day, keeping the time for later meanwhile', async () => {
    const soon = site(AFTER);
    const recent = entry({ lateAt: NOW - LATE_LOOK_MS + 1 });
    expect(await lookForLatePosts(recent, firstPage, soon.source, NOW)).toEqual({ posts: [] });
    expect(soon.source.page).not.toHaveBeenCalled();
    // A day later, or with a clock that was far ahead: looked again.
    for (const lateAt of [NOW - LATE_LOOK_MS, NOW + 2 * LATE_LOOK_MS]) {
      const { source } = site(AFTER);
      await lookForLatePosts(entry({ lateAt }), firstPage, source, NOW);
      expect(source.page).toHaveBeenCalled();
    }
  });

  it('keeps what it had and the old time when a request fails', async () => {
    const broken = new Error('HTTP 500');
    const { source } = site(AFTER, fullPage(post('a', AFTER)), broken);
    const look = await lookForLatePosts(entry(), firstPage, source, NOW);
    expect(look.posts.map((p) => p.id)).toEqual(['a']);
    expect(look).toMatchObject({ error: broken, lateAt: NOW });
    expect(look.updated).toBeUndefined();

    const profile = site(AFTER);
    profile.source.updated.mockRejectedValue(broken);
    expect(await lookForLatePosts(entry(), firstPage, profile.source, NOW)).toEqual({
      posts: [],
      error: broken,
    });
  });
});

describe('a check with what was found late', () => {
  it('counts it as new once, after the new ones of the first page', () => {
    const late = { posts: [post('late'), post('old')], updated: AFTER, lateAt: NOW };
    const result = applyCheck(entry(), [post('newer'), post('new')], NOW, late);
    expect(result.found.map((p) => p.id)).toEqual(['newer', 'late']);
    expect(result.entry).toMatchObject({ updated: AFTER, lateAt: NOW });
    expect(result.entry.seenIds).toEqual(['newer', 'new', 'late', 'old']);
    expect(applyCheck(result.entry, [post('late')], NOW).found).toEqual([]);
  });

  it('queues late posts by itself only when there are few of them', () => {
    const late = (count: number) => ({
      posts: Array.from({ length: count }, (_, i) => post(`late${i}`)),
    });
    const ids = (count: number) => late(count).posts.map((p) => p.id);

    const few = applyCheck(entry(), [post('newer')], NOW, late(LATE_AUTO_LIMIT));
    expect(few.auto).toEqual(['newer', ...ids(25)]);

    // A bulk import: all are listed, and only the first page's are queued.
    const many = applyCheck(entry(), [post('newer')], NOW, late(LATE_AUTO_LIMIT + 1));
    expect(many.found).toHaveLength(27);
    expect(many.entry.newPosts.map((p) => p.id)).toEqual(['newer', ...ids(26)]);
    expect(many.auto).toEqual(['newer']);
  });

  it('leaves the stored times when there is nothing to store', () => {
    const before = entry({ lateAt: 5 });
    const { entry: after } = applyCheck(before, [post('new')], NOW);
    expect(after).toMatchObject({ updated: BEFORE, lateAt: 5 });
    // A first look at a creator flags nothing, wherever it lies.
    const fresh = createWatchEntry('patreon', '1', 'Histy');
    expect(applyCheck(fresh, [post('a')], NOW, { posts: [post('b')] }).found).toEqual([]);
  });

  it('keeps the times in a backup, and reads entries from before them', () => {
    const stored = entry({ lateAt: 5 });
    expect(coerceWatchlist([stored])).toEqual([stored]);
    const [old] = coerceWatchlist([createWatchEntry('patreon', '1', 'Histy', 1)]);
    expect(old).not.toHaveProperty('updated');
    expect(old).not.toHaveProperty('lateAt');
    const [bad] = coerceWatchlist([{ ...stored, updated: 5, lateAt: 'now' }]);
    expect(bad).not.toHaveProperty('updated');
    expect(bad).not.toHaveProperty('lateAt');
  });
});

describe('a post taken down on a full page', () => {
  const page = (...ids: string[]) => ids.map((id) => post(id, id.startsWith('n') ? AFTER : BEFORE));
  /** A full page: the newest first, `extra` at its end. */
  const full50 = (first: Post[], ...extra: Post[]) => [
    ...first,
    ...Array.from({ length: 50 - first.length - extra.length }, (_, i) => post(`k${i}`)),
    ...extra,
  ];
  const known = () =>
    entry({
      lastCheckedAt: Date.parse('2026-11-02T00:00:00Z'),
      seenIds: ['new', ...Array.from({ length: 49 }, (_, i) => `k${i}`)],
      autoDownload: true,
    });
  const newIds = (posts: Post[]) => applyCheck(known(), posts).found.map((p) => p.id);

  it('does not make the old post that moves up a new one', () => {
    expect(newIds(full50([], post('moved'), post('undated', null)))).toEqual([]);
  });

  it('knows the posts still waiting as new, too', () => {
    const waiting = { id: 'w', title: 'W', published: null, files: 1 };
    const entry = { ...known(), newPosts: [waiting] };
    const found = applyCheck(entry, full50([], post('w'), post('moved'))).found;
    expect(found).toEqual([]);
  });

  it('still finds what the site added since the last check there', () => {
    expect(newIds(full50(page('n1'), post('added', AFTER), post('old')))).toEqual(['n1', 'added']);
  });

  it('takes a page that is not full, or has nothing known, as it is', () => {
    expect(newIds([post('k0'), post('moved')])).toEqual(['moved']);
    const all = Array.from({ length: 50 }, (_, i) => post(`x${i}`));
    expect(newIds(all)).toHaveLength(50);
  });

  it('goes by the last check where the late posts were never looked for', () => {
    const entry = { ...known(), updated: undefined };
    const found = applyCheck(entry, full50([], post('added', AFTER), post('moved'))).found;
    expect(found.map((p) => p.id)).toEqual(['added']);
  });

  it('finds what the site added while it could not be reached', () => {
    const day = (n: number) => Date.parse(`2026-11-0${n}T00:00:00Z`);
    // Checked well on the 2nd; the check of the 4th did not get through.
    const after = {
      ...known(),
      updated: undefined,
      lastCheckedAt: day(4),
      goodAt: day(2),
      error: 'offline',
    };
    // Added on the 3rd, under an older date: below the posts that were there.
    const page = full50([], post('during', AFTER), post('moved'));
    expect(applyCheck(after, page, day(5)).found.map((p) => p.id)).toEqual(['during']);
  });

  it('works for an entry that was never dated, as old ones are', () => {
    const found = applyCheck({ ...known(), lastCheckedAt: null }, full50([], post('moved'))).found;
    expect(found.length).toBeLessThanOrEqual(1);
  });
});

describe('more new posts than fit on a page', () => {
  /** A list of `count` posts, newest first, as Kemono's: it does not say when they came. */
  const list = (count: number) => {
    const all = Array.from({ length: count }, (_, i) => post(`p${i}`, null));
    const page = vi.fn(async (offset: number) => {
      const posts = all.slice(offset, offset + 50);
      return { posts, sent: posts.length };
    });
    return { first: { posts: all.slice(0, 50), sent: Math.min(count, 50) }, page };
  };
  const check = async (seenIds: string[], count: number) => {
    const { first, page } = list(count);
    const before = entry({ seenIds, updated: undefined });
    const read = await readOn(before, first, page);
    return { ...applyCheck(before, read.page, NOW, { posts: read.late }), asked: page };
  };

  it('are read on to the first known one, and are ordinary new posts', async () => {
    const { found, auto, asked } = await check(['p120', 'p121'], 400);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(found.map((p) => p.id)).toEqual(Array.from({ length: 120 }, (_, i) => `p${i}`));
    expect(auto).toHaveLength(120);
  });

  it('are listed, but not queued unasked, where no known post turns up', async () => {
    const { found, auto, asked } = await check(['deleted'], 2000);
    expect(asked).toHaveBeenCalledTimes(NEW_PAGES - 1);
    expect(found).toHaveLength(500);
    expect(auto).toHaveLength(50);
    // The list may also just end.
    expect((await check(['deleted'], 60)).found).toHaveLength(60);
  });

  it('are read on to one that is still among the new ones, too', async () => {
    const { first, page } = list(400);
    const [known] = applyCheck(entry({ seenIds: ['x'] }), [post('p60')], NOW).found;
    const read = await readOn(entry({ seenIds: [], newPosts: [known!] }), first, page);
    expect(read.page).toHaveLength(100);
  });

  it('cost nothing more when the first page has a known one, or at the first check', async () => {
    expect((await check(['p3'], 400)).asked).not.toHaveBeenCalled();
    const first = await check([], 400);
    expect(first.asked).not.toHaveBeenCalled();
  });
});
