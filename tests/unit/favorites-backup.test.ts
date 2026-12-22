import { describe, expect, it } from 'vitest';
import {
  BACKUP_FORMAT,
  coerceFavorites,
  coerceHistory,
  coerceWatchlist,
  createBackup,
  parseBackup,
  planRestore,
} from '../../src/lib/backup';
import {
  favoriteKey,
  favoritesText,
  favoriteUrl,
  parseFavorites,
  type Favorite,
} from '../../src/lib/favorites';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { applyCheck, createWatchEntry } from '../../src/lib/watch';

const fav = (over: Partial<Favorite> = {}): Favorite => ({
  key: favoriteKey('post', 'patreon@kemono', '1', '2'),
  kind: 'post',
  service: 'patreon@kemono',
  creatorId: '1',
  postId: '2',
  title: 'Set',
  note: '',
  addedAt: 1,
  ...over,
});

describe('favorites', () => {
  it('links to the right site', () => {
    expect(favoriteUrl(fav())).toBe('https://kemono.cr/patreon/user/1/post/2');
    expect(
      favoriteUrl(
        fav({ kind: 'creator', postId: null, service: 'onlyfans@coomer', creatorId: 'x' }),
      ),
    ).toBe('https://coomer.st/onlyfans/user/x');
  });

  it('round-trips the desktop app export format', () => {
    const list = [
      fav(),
      fav({
        key: favoriteKey('creator', 'fanbox', '9'),
        kind: 'creator',
        service: 'fanbox',
        creatorId: '9',
        postId: null,
        title: 'Cat\twith tab',
      }),
    ];
    const text = favoritesText(list);
    expect(text).toBe(
      'https://kemono.cr/patreon/user/1/post/2\tSet\nhttps://pawchive.pw/fanbox/user/9\tCat with tab\n',
    );
    const back = parseFavorites(text, 5);
    expect(back.map((f) => [f.key, f.title])).toEqual([
      [list[0]!.key, 'Set'],
      [list[1]!.key, 'Cat with tab'],
    ]);
  });

  it('reads KemonoDownloader lists (links only) and pasted text', () => {
    const found = parseFavorites(
      'https://kemono.su/patreon/user/1/post/2\nsee coomer.st/onlyfans/user/x and junk\n\nhttps://kemono.su/patreon/user/1/post/2',
    );
    expect(found.map((f) => f.key)).toEqual([
      favoriteKey('post', 'patreon@kemono', '1', '2'),
      favoriteKey('creator', 'onlyfans@coomer', 'x'),
    ]);
    expect(found[0]?.title).toBe('2');
  });
});

describe('backups', () => {
  const watch = createWatchEntry('fanbox', '9', 'Cat');
  const history = [
    {
      id: 'h1',
      title: 'One',
      subtitle: '',
      creator: null,
      status: 'done',
      createdAt: 1,
      finishedAt: 2,
      folder: 'Pawchive',
      files: { done: 1, failed: 0, skipped: 0 },
      bytes: 10,
      refs: [],
      errors: [],
    },
  ] as never[];

  it('saves everything and reads it back, rejecting other files', () => {
    const backup = createBackup(
      {
        settings: { ...DEFAULT_SETTINGS, theme: 'plum' },
        watchlist: [watch],
        favorites: [fav()],
        history,
        reads: ['patreon:1:2'],
      },
      new Date('2026-11-20T00:00:00Z'),
    );
    expect(backup.format).toBe(BACKUP_FORMAT);
    const parsed = parseBackup(JSON.stringify(backup));
    expect(parsed?.settings.theme).toBe('plum');
    expect(parsed?.favorites).toHaveLength(1);
    expect(parseBackup('{"format":"something else"}')).toBeNull();
    expect(parseBackup('not json')).toBeNull();
  });

  it('restores what is missing and keeps what is here', () => {
    const backup = parseBackup(
      JSON.stringify(
        createBackup({
          settings: DEFAULT_SETTINGS,
          watchlist: [watch, createWatchEntry('patreon@kemono', '1', 'Dog')],
          favorites: [fav(), fav({ key: 'other', postId: '3' })],
          history,
          reads: ['a', 'b'],
        }),
      ),
    )!;
    const plan = planRestore(backup, {
      settings: DEFAULT_SETTINGS,
      watchlist: [watch],
      favorites: [fav({ note: 'mine' })],
      history,
      reads: ['b', 'c'],
    });
    expect(plan.report).toEqual({ watch: 1, favorites: 1, history: 0 });
    expect(plan.favorites.find((f) => f.key === fav().key)?.note).toBe('mine');
    expect(plan.reads).toEqual(['b', 'c', 'a']);
  });
});

describe('damaged backups', () => {
  // Every value of the wrong type, or missing: what a hand-edited or
  // damaged file can hold.
  const junk = [null, 0, -1, NaN, 'x', true, [], {}, { key: 'x' }, { id: 'x' }];

  it('keeps sound entries exactly as they are', () => {
    const watched = applyCheck(createWatchEntry('fanbox@kemono', '9', 'Cat', 5), [
      { id: '1', title: 'A', published: '2026-01-01', files: [] },
    ] as never).entry;
    const checked = applyCheck(watched, [
      { id: '2', title: 'B', published: null, files: [{}, {}] },
      { id: '1', title: 'A', published: '2026-01-01', files: [] },
    ] as never).entry;
    const entry = { ...checked, autoDownload: true };
    expect(coerceWatchlist([entry])).toEqual([entry]);
    const favorites = [fav(), fav({ kind: 'creator', postId: null, key: 'c:patreon@kemono:1' })];
    expect(coerceFavorites(favorites)).toEqual(favorites);
    const entryOfHistory = {
      id: 'job-1',
      title: 'Set',
      subtitle: 'Cat',
      creator: { service: 'fanbox@kemono', id: '9', name: 'Cat' },
      mode: 'zip',
      status: 'failed',
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
      postCount: 1,
      files: { done: 1, failed: 2, skipped: 3 },
      bytes: 100,
      folder: 'Pawchive/Cat',
      firstFile: 'Pawchive/Cat/a.png',
      refs: [{ service: 'fanbox@kemono', creatorId: '9', postId: '2' }],
      errors: ['a.png: 404'],
    };
    expect(coerceHistory([entryOfHistory])).toEqual([entryOfHistory]);
  });

  it('drops entries that cannot be real and repairs the rest', () => {
    expect(coerceWatchlist(junk)).toEqual([]);
    expect(coerceFavorites(junk)).toEqual([]);
    expect(coerceWatchlist('not a list')).toEqual([]);
    const [watch] = coerceWatchlist([
      {
        key: 'wrong',
        service: 'fanbox',
        creatorId: '9',
        name: 7,
        addedAt: 'yesterday',
        lastCheckedAt: -5,
        seenIds: 'all',
        newPosts: [null, { id: 3 }, { id: '4', title: 1, files: 'many' }],
        error: {},
        autoDownload: 'yes',
      },
      { service: 'fanbox', creatorId: '9' },
      { service: 'evil@nowhere', creatorId: '1' },
      { service: 'fanbox', creatorId: '../../x' },
    ]);
    expect(coerceWatchlist([{ service: 'fanbox', creatorId: '9' }])).toHaveLength(1);
    expect(watch).toMatchObject({
      key: 'fanbox:9',
      name: '9',
      lastCheckedAt: null,
      seenIds: [],
      newPosts: [{ id: '4', title: '', published: null, files: 0 }],
      error: null,
      autoDownload: false,
    });
    expect(typeof watch?.addedAt).toBe('number');
    const favorites = coerceFavorites([
      { kind: 'post', service: 'patreon', creatorId: '1' },
      { kind: 'post', service: 'patreon', creatorId: '1', postId: '2', title: null, note: 5 },
      { kind: 'other', service: 'patreon', creatorId: '1' },
    ]);
    expect(favorites).toEqual([
      expect.objectContaining({ key: 'p:patreon:1:2', title: '2', note: '' }),
    ]);
    const [history] = coerceHistory([
      { id: 'h', creator: { service: 1 }, files: null, refs: [null, { service: 'patreon' }] },
      { title: 'no id' },
    ]);
    expect(history).toMatchObject({
      id: 'h',
      title: '',
      creator: null,
      mode: 'individual',
      status: 'done',
      files: { done: 0, failed: 0, skipped: 0 },
      refs: [],
      errors: [],
    });
  });

  it('never lists a post twice', () => {
    const page = [
      { id: '3', title: 'C', published: null, files: [] },
      { id: '3', title: 'C', published: null, files: [] },
      { id: '1', title: 'A', published: null, files: [] },
    ] as never;
    const first = applyCheck(createWatchEntry('fanbox', '9', 'Cat', 5), [
      { id: '1', title: 'A', published: null, files: [] },
    ] as never).entry;
    const { entry, found } = applyCheck(first, page);
    expect(found.map((p) => p.id)).toEqual(['3']);
    expect(entry.newPosts.map((p) => p.id)).toEqual(['3']);
    const [restored] = coerceWatchlist([
      { ...entry, newPosts: [...entry.newPosts, ...entry.newPosts], seenIds: ['1', '1', '3'] },
    ]);
    expect(restored?.newPosts.map((p) => p.id)).toEqual(['3']);
    expect(restored?.seenIds).toEqual(['1', '3']);
  });

  it('restores a backup whose lists are junk without failing', () => {
    const backup = parseBackup(
      JSON.stringify({
        format: BACKUP_FORMAT,
        settings: 'x',
        watchlist: junk,
        favorites: { a: 1 },
        history: junk,
        reads: [1, 'ok', null],
      }),
    );
    expect(backup).not.toBeNull();
    expect(backup?.watchlist).toEqual([]);
    expect(backup?.favorites).toEqual([]);
    expect(backup?.history.map((h) => h.id)).toEqual(['x']);
    expect(backup?.reads).toEqual(['ok']);
    expect(backup?.settings).toEqual(DEFAULT_SETTINGS);
  });
});

describe('backup corners', () => {
  it('takes nothing that is not an object for a backup', () => {
    for (const text of ['null', '7', '"text"']) expect(parseBackup(text)).toBeNull();
  });

  it('keeps the date of a new post and the last error of a watched creator', () => {
    const [watch] = coerceWatchlist([
      {
        service: 'fanbox',
        creatorId: '9',
        error: 'e'.repeat(600),
        newPosts: [{ id: '1', published: `2026-01-01T00:00:00${' '.repeat(40)}` }],
      },
    ]);
    expect(watch!.error).toBe('e'.repeat(500));
    expect(watch!.newPosts[0]!.published).toHaveLength(40);
  });

  it('lists a favorite once, named by its creator when it has no title', () => {
    const creator = { kind: 'creator', service: 'fanbox', creatorId: '9' };
    const favorites = coerceFavorites([creator, { ...creator, title: 'again' }]);
    expect(favorites).toHaveLength(1);
    expect(favorites[0]).toMatchObject({ key: 'c:fanbox:9', title: '9' });
  });

  it('names a creator of the history by id when the name is lost', () => {
    const [entry] = coerceHistory([{ id: 'a', creator: { service: 'fanbox', id: '9' } }]);
    expect(entry!.creator).toEqual({ service: 'fanbox', id: '9', name: '9' });
  });

  it('takes only posts and creators from pasted links', () => {
    const found = parseFavorites('https://pawchive.pw/posts?q=x\npawchive.pw/fanbox/user/9', 1);
    expect(found.map((f) => f.key)).toEqual(['c:fanbox:9']);
  });
});
