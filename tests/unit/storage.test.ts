import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  addHistory,
  clearHistory,
  closeDb,
  countKnown,
  historyToCsv,
  knownHashes,
  knownPosts,
  listHistory,
  openDb,
  postKey,
  presenceFrom,
  recordDownloads,
  removeHistory,
  savedTexts,
  wholePosts,
  type FileRecord,
  type HistoryEntry,
} from '../../src/lib/storage/db';
import {
  exportSettings,
  loadSettings,
  parseSettingsFile,
  resetSettings,
  saveSettings,
  watchSettings,
  settingsReader,
} from '../../src/lib/storage/settings-store';
import { supportCardDismissed, updateAsk } from '../../src/lib/storage/prefs';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';

function entry(id: string, finishedAt: number, extra: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id,
    title: `Job ${id}`,
    subtitle: '',
    creator: { service: 'patreon', id: '1', name: 'Histy' },
    mode: 'individual',
    status: 'done',
    createdAt: finishedAt - 1000,
    startedAt: finishedAt - 900,
    finishedAt,
    postCount: 1,
    files: { done: 2, failed: 0, skipped: 1 },
    bytes: 2048,
    folder: 'Pawchive/Histy',
    refs: [{ service: 'patreon', creatorId: '1', postId: '2' }],
    errors: [],
    ...extra,
  };
}

describe('download database', () => {
  beforeEach(async () => {
    await closeDb();
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase('pawchive-downloader');
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    });
  });

  it('remembers downloaded files and posts', async () => {
    const post = postKey({ service: 'patreon', creatorId: '1', postId: '2' });
    expect(post).toBe('patreon:1:2');
    await recordDownloads(
      [{ hash: 'aaa', post, path: 'x/a.png', at: 1 }],
      [{ key: post, title: 'Post', at: 1 }],
    );
    await recordDownloads([], []);
    expect([...(await knownHashes(['aaa', 'bbb']))]).toEqual(['aaa']);
    expect([...(await knownHashes([]))]).toEqual([]);
    expect([...(await knownPosts([post, 'other']))]).toEqual([post]);
    expect([...(await knownPosts([]))]).toEqual([]);
    expect(await countKnown()).toEqual({ files: 1, posts: 1, history: 0 });
  });

  it('keeps both places of a file: by itself and in an archive', async () => {
    const own: FileRecord = { hash: 'h', post: 'p:1:1', path: 'x/a.png', at: 1, downloadId: 7 };
    const zipped: FileRecord = {
      hash: 'h',
      post: 'p:1:2',
      path: 'x/b.zip',
      at: 2,
      zipDownloadId: 8,
    };
    const only = (downloads: Array<[number, boolean]>, records: FileRecord[]) =>
      presenceFrom(records, new Map(downloads.map(([id, there]) => [id, { there }]))).size === 1;
    const stored = async () => {
      const db = await openDb();
      return new Promise<FileRecord>((resolve) => {
        const request = db.transaction('files').objectStore('files').get('h');
        request.onsuccess = () => resolve(request.result as FileRecord);
      });
    };
    // As 1.3.0 wrote it: an archive left no download behind.
    await recordDownloads([{ hash: 'h', post: 'p:1:0', path: 'x/old.zip', at: 0 }], []);
    await recordDownloads([zipped], []);
    expect(await stored()).toEqual(zipped);
    // Saved by itself: the archive is still known.
    await recordDownloads([own], []);
    expect(await stored()).toEqual({ ...own, zipDownloadId: 8 });
    // And into an archive again: the file of its own stays what it was.
    await recordDownloads([{ ...zipped, zipDownloadId: 9 }], []);
    const both = await stored();
    expect(both).toEqual({ ...own, zipDownloadId: 9 });
    expect(only([[7, false]], [both])).toBe(true);
    expect(
      only(
        [
          [7, false],
          [9, false],
        ],
        [both],
      ),
    ).toBe(false);
    expect(only([[9, false]], [zipped])).toBe(true);
    expect(only([[8, false]], [zipped])).toBe(false);
    // Twice in one save, and saved anew by itself.
    await recordDownloads(
      [
        { ...own, downloadId: 10 },
        { ...zipped, zipDownloadId: 11 },
      ],
      [],
    );
    expect(await stored()).toEqual({ ...own, downloadId: 10, zipDownloadId: 11 });
  });

  it('remembers what was taken of the posts read in full', async () => {
    const whole = { hashes: ['a'], took: ['image', 'text'] };
    await recordDownloads(
      [],
      [
        { key: 'whole', title: 'W', at: 1, whole },
        // As 1.3.0 wrote every post.
        { key: 'listed', title: 'L', at: 1 },
      ],
    );
    await recordDownloads([], [{ key: 'whole', title: 'W', at: 2 }]);
    expect([...(await wholePosts(['whole', 'listed', 'other']))]).toEqual([['whole', whole]]);
    expect([...(await wholePosts([]))]).toEqual([]);
  });

  it('downloads files again that were deleted from disk', async () => {
    await recordDownloads(
      [
        { hash: 'kept', post: 'p', path: 'a.png', at: 1, downloadId: 1 },
        { hash: 'gone', post: 'p', path: 'b.png', at: 1, downloadId: 2 },
        { hash: 'old', post: 'p', path: 'c.png', at: 1 },
        { hash: 'cleared', post: 'p', path: 'd.png', at: 1, downloadId: 9 },
      ],
      [],
    );
    // The browser's download list: 2 was deleted, 9 was cleared from it.
    const list = new Map([
      [1, { there: true }],
      [2, { there: false, filename: 'C:\\Downloads\\b (1).png' }],
    ]);
    const check = async (records: Parameters<typeof presenceFrom>[0]) =>
      presenceFrom(records, list);
    const all = ['kept', 'gone', 'old', 'cleared', 'never'];
    expect([...(await knownHashes(all, check))].sort()).toEqual(['cleared', 'kept', 'old']);
    // The number is another file's by now (Firefox, after a restart).
    const anew = new Map([[2, { there: false, filename: '/home/me/other.png' }]]);
    const later = async (records: Parameters<typeof presenceFrom>[0]) =>
      presenceFrom(records, anew);
    expect((await knownHashes(['gone'], later)).size).toBe(1);
    // Without a check (or when it fails) the records alone count.
    expect((await knownHashes(all)).size).toBe(4);
    const broken = async () => Promise.reject(new Error('no downloads permission'));
    expect((await knownHashes(all, broken)).size).toBe(4);
  });

  it('keeps history newest first and removes entries', async () => {
    await addHistory(entry('old', 1000));
    await addHistory(entry('new', 5000));
    expect((await listHistory()).map((e) => e.id)).toEqual(['new', 'old']);
    await removeHistory(['old']);
    expect((await listHistory()).map((e) => e.id)).toEqual(['new']);
  });

  it('clears history, optionally forgetting files', async () => {
    await addHistory(entry('a', 1));
    await recordDownloads([{ hash: 'h', post: 'p', path: 'f', at: 1 }], []);
    await clearHistory(false);
    expect(await countKnown()).toEqual({ files: 1, posts: 0, history: 0 });
    await clearHistory(true);
    expect(await countKnown()).toEqual({ files: 0, posts: 0, history: 0 });
  });

  it('keeps a title that begins like a formula as text in the CSV', () => {
    const titles = ['=1+1', '+1', '-1', '@SUM(A1)', '\tx'];
    const rows = historyToCsv(
      titles.map((title, i) =>
        entry(String(i), 0, { title, creator: { service: 'patreon', id: '1', name: title } }),
      ),
    )
      .trim()
      .split('\r\n')
      .slice(1);
    expect(rows.map((row) => row.split(',').slice(1, 3))).toEqual(
      titles.map((title) => [`'${title}`, `'${title}`]),
    );
  });

  it('exports CSV with quoting', () => {
    const csv = historyToCsv([entry('a', Date.UTC(2026, 10, 17), { title: 'Say "hi", world' })]);
    const [header, row] = csv.trim().split('\r\n');
    expect(header).toBe(
      'finished,title,creator,service,status,mode,posts,files_done,files_failed,files_skipped,bytes,folder',
    );
    expect(row).toBe(
      '2026-11-17T00:00:00.000Z,"Say ""hi"", world",Histy,patreon,done,individual,1,2,0,1,2048,Pawchive/Histy',
    );
  });
});

describe('settings storage', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('loads defaults and saves validated changes', async () => {
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
    const saved = await saveSettings({ theme: 'forest', concurrency: 99 });
    expect(saved.theme).toBe('forest');
    expect(saved.concurrency).toBe(5);
    expect((await loadSettings()).theme).toBe('forest');
    expect(await resetSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps every change when saves start together', async () => {
    const [, , last] = await Promise.all([
      saveSettings({ theme: 'plum' }),
      saveSettings({ look: 'riso' }),
      saveSettings({ concurrency: 4 }),
    ]);
    expect(last).toMatchObject({ theme: 'plum', look: 'riso', concurrency: 4 });
    expect(await loadSettings()).toMatchObject({ theme: 'plum', look: 'riso', concurrency: 4 });
  });

  it('notifies watchers', async () => {
    const seen: string[] = [];
    const stop = watchSettings((s) => seen.push(s.theme));
    await saveSettings({ theme: 'plum' });
    await new Promise((r) => setTimeout(r, 0));
    stop();
    expect(seen).toContain('plum');
  });

  it('round-trips settings files', () => {
    const text = exportSettings({ ...DEFAULT_SETTINGS, theme: 'ember' });
    expect(JSON.parse(text).app).toBe('pawchive-downloader');
    expect(parseSettingsFile(text).theme).toBe('ember');
    expect(parseSettingsFile('{"theme":"light"}').theme).toBe('light');
    expect(() => parseSettingsFile('not json')).toThrow();
    // Another kind of file is refused instead of resetting everything.
    expect(() => parseSettingsFile('{"format":"pawchive-backup","favorites":[]}')).toThrow();
    expect(() => parseSettingsFile('[1, 2]')).toThrow();
    expect(() => parseSettingsFile('{"settings": []}')).toThrow();
    // What the file does not name keeps its current value.
    const current = { ...DEFAULT_SETTINGS, concurrency: 5, theme: 'plum' as const };
    expect(parseSettingsFile('{"theme":"light"}', current)).toMatchObject({
      theme: 'light',
      concurrency: 5,
    });
  });
});

describe('a database that fails', () => {
  const drop = () =>
    new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase('pawchive-downloader');
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    });

  beforeEach(async () => {
    await closeDb();
    await drop();
  });

  /** A request that fails without the browser naming a reason. */
  function failing<T extends IDBRequest>(): T {
    const request = { error: null } as unknown as T;
    queueMicrotask(() => request.onerror?.(new Event('error')));
    return request;
  }

  const file = { hash: 'h', post: 'p', path: 'f', at: 1 };

  it('steps aside for a newer version, then says it cannot open it', async () => {
    await openDb();
    // Blocked for good if the old connection stayed open.
    const newer = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('pawchive-downloader', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    newer.close();
    await expect(openDb()).rejects.toMatchObject({ name: 'VersionError' });
    // The failed try is forgotten: the next one starts afresh.
    await drop();
    await expect(openDb()).resolves.toBeTruthy();
  });

  it('gives a reason when the browser gives none', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => failing<IDBOpenDBRequest>());
    await expect(openDb()).rejects.toThrow('Could not open the database');
    vi.spyOn(IDBObjectStore.prototype, 'getKey').mockImplementationOnce(() => failing());
    await expect(knownPosts(['k'])).rejects.toThrow('Request failed');
  });

  it('closes without complaint while an open is failing', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => failing<IDBOpenDBRequest>());
    const opened = expect(openDb()).rejects.toThrow();
    await expect(closeDb()).resolves.toBeUndefined();
    await opened;
  });

  it('reports a count the browser breaks off', async () => {
    const count = IDBObjectStore.prototype.count;
    let asked = 0;
    vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore) {
      const request = count.call(this);
      // After the last of the three: none can be asked once it is broken off.
      if (++asked === 3) this.transaction.abort();
      return request;
    });
    await expect(countKnown()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([
    ['while it is being written', false, 'Transaction failed'],
    ['just before it is kept', true, 'Transaction aborted'],
  ])('keeps nothing of a write broken off %s', async (_name, late, message) => {
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      value: unknown,
    ) {
      const request = put.call(this, value);
      const transaction = this.transaction;
      if (late) request.onsuccess = () => transaction.abort();
      else transaction.abort();
      return request;
    });
    await expect(recordDownloads([file], [])).rejects.toThrow(message);
    expect((await countKnown()).files).toBe(0);
  });

  it('reports a write the database refuses', async () => {
    const files = [file, { ...file, hash: 'i' }];
    await recordDownloads(files, []);
    // Adding what is already there is refused.
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
    ) {
      return this.add(value);
    });
    await expect(recordDownloads(files, [])).rejects.toThrow('Transaction failed');
  });
});

describe('history rows of jobs without a creator', () => {
  it('leaves the creator columns empty', () => {
    const csv = historyToCsv([entry('a', 0, { creator: null, title: 'Two\nlines' })]);
    expect(csv).toContain('1970-01-01T00:00:00.000Z,"Two\nlines",,,done');
  });
});

describe('settings storage when a save fails', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('reports the failure and still takes the next change', async () => {
    vi.spyOn(fakeBrowser.storage.sync, 'set').mockRejectedValueOnce(new Error('quota'));
    const first = saveSettings({ theme: 'plum' });
    const second = saveSettings({ concurrency: 4 });
    await expect(first).rejects.toThrow('quota');
    expect(await second).toMatchObject({ concurrency: 4 });
    expect((await loadSettings()).concurrency).toBe(4);
  });
});

describe('interface state', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('shows the support card until it is dismissed', async () => {
    expect(await supportCardDismissed.getValue()).toBe(false);
    await supportCardDismissed.setValue(true);
    expect(await supportCardDismissed.getValue()).toBe(true);
    expect(await fakeBrowser.storage.local.get('supportCardDismissed')).toEqual({
      supportCardDismissed: true,
    });
  });

  it('knows nothing of the question about new versions until the popup was opened', async () => {
    expect(await updateAsk.getValue()).toBeNull();
    await updateAsk.setValue('opened');
    expect(await fakeBrowser.storage.local.get('updateAsk')).toEqual({ updateAsk: 'opened' });
  });
});

describe('the texts saved with a post', () => {
  const at = { title: 'P', at: 1 };
  const texts = async (key: string) => (await savedTexts([key])).get(key);

  it('are those of all its downloads', async () => {
    expect(await savedTexts([])).toEqual(new Map());
    await recordDownloads([], [{ key: 'patreon:9:1', ...at, texts: ['text'] }]);
    await recordDownloads([], [{ key: 'patreon:9:1', ...at, texts: ['links'] }]);
    expect(await texts('patreon:9:1')).toEqual(['text', 'links']);
    expect(await texts('patreon:9:none')).toBeUndefined();
  });

  it('are taken as saved where an old record does not say, unless they were cut short', async () => {
    // As 1.3 wrote them.
    const db = await openDb();
    const store = db.transaction('posts', 'readwrite').objectStore('posts');
    store.put({ key: 'patreon:9:2', ...at });
    store.put({ key: 'patreon@kemono:9:2', ...at });
    expect(await texts('patreon:9:2')).toContain('text');
    expect(await texts('patreon@kemono:9:2')).toEqual([]);
    await recordDownloads([], [{ key: 'patreon:9:2', ...at, texts: [] }]);
    expect(await texts('patreon:9:2')).toContain('links');
    // One that names none, saved again, still names what it has.
    await recordDownloads([], [{ key: 'patreon@kemono:9:2', ...at }]);
    expect(await texts('patreon@kemono:9:2')).toEqual([]);
  });
});

describe('a database the browser closes by itself', () => {
  it('is opened again', async () => {
    await recordDownloads([{ hash: 'closed', post: 'p', path: 'x', at: 1 }], []);
    const db = await openDb();
    db.close();
    db.onclose!(new Event('close'));
    expect(await knownHashes(['closed'])).toEqual(new Set(['closed']));
  });
});

describe('settings that cannot be read at first', () => {
  it('are read again the next time, and then no more', async () => {
    await saveSettings({ theme: 'plum' });
    const get = vi.spyOn(fakeBrowser.storage.sync, 'get');
    get.mockRejectedValueOnce(new Error('in use'));
    const taken: string[] = [];
    const failed = vi.fn();
    const read = settingsReader((settings) => taken.push(settings.theme), { error: failed });
    await read();
    expect(failed).toHaveBeenCalledOnce();
    expect(taken).toEqual([]);
    await read();
    await read();
    expect(taken).toEqual(['plum']);
    expect(failed).toHaveBeenCalledOnce();
  });
});
