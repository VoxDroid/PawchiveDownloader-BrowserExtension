import type { CreatorInfo, JobOptions, JobStatus, PostRef } from '../jobs/types';
import { siteOfService } from '../pawchive/sites';
import type { DownloadMode } from '../settings';

/**
 * IndexedDB holds what can grow large: the download history and the set of
 * files and posts already downloaded (used to skip duplicates and to mark
 * posts on the site). Small state lives in extension storage instead.
 */

export interface FileRecord {
  hash: string;
  post: string;
  path: string;
  at: number;
  /** The browser's download id, to ask later whether the file still exists. */
  downloadId?: number;
  /** The download id of an archive that holds the file. */
  zipDownloadId?: number;
}

/** Tells which recorded files are still on disk (the rest download again). */
export type PresenceCheck = (records: FileRecord[]) => Promise<Set<string>>;

/** What was taken of a post that was read in full. */
export interface Whole {
  /** The checksums of its files, also of the pictures in its text. */
  hashes: string[];
  /** The kinds of files, and of text beside them, that were asked for. */
  took: string[];
}

export interface PostRecord {
  key: string;
  title: string;
  at: number;
  /**
   * Saved from the post read in full. Records without it may come from a list,
   * which shortens the text and so misses the pictures in it.
   */
  whole?: Whole;
  /** The kinds of text saved with it. Records of 1.3 and before do not say. */
  texts?: string[];
}

export interface HistoryEntry {
  id: string;
  title: string;
  subtitle: string;
  creator: CreatorInfo | null;
  mode: DownloadMode;
  status: Extract<JobStatus, 'done' | 'failed' | 'cancelled'>;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number;
  postCount: number;
  files: { done: number; failed: number; skipped: number };
  bytes: number;
  folder: string;
  /** One saved file, used to reveal the folder in the file manager. */
  firstFile?: string;
  refs: PostRef[];
  errors: string[];
  /**
   * The options given for this download, and the files picked in its posts
   * (by post key), so that "Download again" repeats exactly that.
   */
  asked?: Partial<JobOptions>;
  picks?: Record<string, number[]>;
}

const DB_NAME = 'pawchive-downloader';
const DB_VERSION = 1;

let opening: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      // Version 1 starts from nothing. A later one must go by oldVersion.
      db.createObjectStore('files', { keyPath: 'hash' });
      db.createObjectStore('posts', { keyPath: 'key' });
      const store = db.createObjectStore('history', { keyPath: 'id' });
      store.createIndex('finishedAt', 'finishedAt');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = null;
      };
      // Closed by the browser itself (its data cleared, the disk failed).
      db.onclose = () => {
        opening = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      opening = null;
      reject(request.error ?? new Error('Could not open the database'));
    };
  });
  return opening;
}

/** Closes the connection (tests delete the database between runs). */
export async function closeDb(): Promise<void> {
  if (!opening) return;
  const db = await opening.catch(() => null);
  db?.close();
  opening = null;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Request failed'));
  });
}

export const postKey = (ref: PostRef): string => `${ref.service}:${ref.creatorId}:${ref.postId}`;

/**
 * The records that say a file is saved. A large file the site gives no link to
 * just now (its mark ends in a bare `|`, see fileMark) goes by its post and
 * name, whichever link it had when it was saved.
 */
async function recordsOf(store: IDBObjectStore, mark: string): Promise<FileRecord[]> {
  if (mark.startsWith('temp:') && mark.endsWith('|')) {
    const all = IDBKeyRange.bound(mark, `${mark}\uffff`);
    const records = (await result(store.getAll(all))) as FileRecord[];
    return records.map((record) => ({ ...record, hash: mark }));
  }
  const record = (await result(store.get(mark))) as FileRecord | undefined;
  return record ? [record] : [];
}

/**
 * Which of these files were downloaded before. With `present`, only those
 * still on disk count: a file deleted since is downloaded again.
 */
export async function knownHashes(
  hashes: readonly string[],
  present?: PresenceCheck,
): Promise<Set<string>> {
  const found = new Set<string>();
  if (hashes.length === 0) return found;
  const db = await openDb();
  const tx = db.transaction('files', 'readonly');
  const store = tx.objectStore('files');
  const records: FileRecord[] = [];
  await Promise.all(
    hashes.map(async (hash) => void records.push(...(await recordsOf(store, hash)))),
  );
  if (!present) return new Set(records.map((r) => r.hash));
  return present(records).catch(() => new Set(records.map((r) => r.hash)));
}

/**
 * The files still where the browser saved them. Extensions cannot look at
 * the disk, but the browser's download list knows (`exists`), and searching
 * it makes the browser check again. A file whose download was cleared from
 * the list cannot be checked and counts as still there.
 */
/**
 * Whether the browser's download can be the one saved as `path`: Firefox counts
 * its downloads anew after a restart, so a number may be another file's by
 * then. (The browser may have put a number behind the name.)
 */
export function isNameOf(filename: string | undefined, path: string): boolean {
  const last = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
  const name = last(path);
  return !filename || last(filename).startsWith(name.replace(/\.[^.]*$/, ''));
}

export function presenceFrom(
  records: readonly FileRecord[],
  exists: ReadonlyMap<number, { there: boolean; filename?: string }>,
): Set<string> {
  const found = new Set<string>();
  for (const record of records) {
    // There as long as one place that had it is: the file or the archive.
    const ids = [record.downloadId, record.zipDownloadId].filter((id) => id !== undefined);
    const there = (id: number) => {
      const download = exists.get(id);
      return !download || download.there || !isNameOf(download.filename, record.path);
    };
    if (ids.length === 0 || ids.some(there)) found.add(record.hash);
  }
  return found;
}

export async function knownPosts(keys: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (keys.length === 0) return found;
  const db = await openDb();
  const store = db.transaction('posts', 'readonly').objectStore('posts');
  await Promise.all(
    keys.map(async (key) => {
      if ((await result(store.getKey(key))) !== undefined) found.add(key);
    }),
  );
  return found;
}

/** Something of the records of these posts, where they have it. */
async function ofPosts<T>(
  keys: readonly string[],
  pick: (record: PostRecord) => T | undefined,
): Promise<Map<string, T>> {
  const found = new Map<string, T>();
  if (keys.length === 0) return found;
  const db = await openDb();
  const store = db.transaction('posts', 'readonly').objectStore('posts');
  await Promise.all(
    keys.map(async (key) => {
      const record = (await result(store.get(key))) as PostRecord | undefined;
      const value = record && pick(record);
      if (value) found.set(key, value);
    }),
  );
  return found;
}

/** What was taken of those of these posts that were read in full. */
export const wholePosts = (keys: readonly string[]): Promise<Map<string, Whole>> =>
  ofPosts(keys, (record) => record.whole);

/**
 * The kinds of text saved with a post. Where an old record does not say, all of
 * them count as saved; but on Kemono and Coomer they were cut short then.
 */
function textsWith({ key, texts }: PostRecord): string[] {
  if (texts) return texts;
  const [service] = key.split(':', 1) as [string];
  return siteOfService(service) === 'pawchive' ? ['text', 'html', 'links', 'comments'] : [];
}

/** The kinds of text saved with these posts. */
export const savedTexts = (keys: readonly string[]): Promise<Map<string, string[]>> =>
  ofPosts(keys, textsWith);

/**
 * The record of a file saved again. An archive holding it says nothing about
 * the file saved by itself, and the other way round: both are kept.
 */
function merged(before: FileRecord | undefined, now: FileRecord): FileRecord {
  if (!before) return now;
  const zipDownloadId = now.zipDownloadId ?? before.zipDownloadId;
  // Saved in an archive: what is known of the file by itself stays.
  const alone = now.downloadId === undefined && before.downloadId !== undefined;
  const record = alone ? { ...now, ...before } : { ...now };
  if (zipDownloadId !== undefined) record.zipDownloadId = zipDownloadId;
  return record;
}

export async function recordDownloads(
  files: readonly FileRecord[],
  posts: readonly PostRecord[],
): Promise<void> {
  if (files.length === 0 && posts.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(['files', 'posts'], 'readwrite');
  const fileStore = tx.objectStore('files');
  const postStore = tx.objectStore('posts');
  // Read all first: the writes then go out together.
  const [filesBefore, postsBefore] = await Promise.all([
    Promise.all(files.map((file) => result<FileRecord | undefined>(fileStore.get(file.hash)))),
    Promise.all(posts.map((post) => result<PostRecord | undefined>(postStore.get(post.key)))),
  ]);
  const next = new Map<string, FileRecord>();
  files.forEach((file, i) => {
    next.set(file.hash, merged(next.get(file.hash) ?? filesBefore[i], file));
  });
  for (const file of next.values()) fileStore.put(file);
  posts.forEach((post, i) => {
    // Read in full once is enough, also when a later save did without it.
    const before = postsBefore[i];
    const whole = post.whole ?? before?.whole;
    // A text once saved is there, also when a later save was not asked for it.
    const texts = [...new Set([...(before ? textsWith(before) : []), ...(post.texts ?? [])])];
    postStore.put({ ...post, texts, ...(whole ? { whole } : {}) });
  });
  await done(tx);
}

export async function addHistory(entry: HistoryEntry): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('history', 'readwrite');
  tx.objectStore('history').put(entry);
  await done(tx);
}

export async function listHistory(): Promise<HistoryEntry[]> {
  const db = await openDb();
  const store = db.transaction('history', 'readonly').objectStore('history');
  const all = await result(store.index('finishedAt').getAll());
  return (all as HistoryEntry[]).reverse();
}

export async function removeHistory(ids: readonly string[]): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('history', 'readwrite');
  const store = tx.objectStore('history');
  for (const id of ids) store.delete(id);
  await done(tx);
}

/** Clears the history list; `alsoKnownFiles` also forgets downloaded files. */
export async function clearHistory(alsoKnownFiles: boolean): Promise<void> {
  const db = await openDb();
  const stores = alsoKnownFiles ? ['history', 'files', 'posts'] : ['history'];
  const tx = db.transaction(stores, 'readwrite');
  for (const name of stores) tx.objectStore(name).clear();
  await done(tx);
}

export async function countKnown(): Promise<{ files: number; posts: number; history: number }> {
  const db = await openDb();
  const tx = db.transaction(['files', 'posts', 'history'], 'readonly');
  const [files, posts, history] = await Promise.all([
    result(tx.objectStore('files').count()),
    result(tx.objectStore('posts').count()),
    result(tx.objectStore('history').count()),
  ]);
  return { files, posts, history };
}

/** Rows for a CSV export of the history. */
export function historyToCsv(entries: readonly HistoryEntry[]): string {
  const header = [
    'finished',
    'title',
    'creator',
    'service',
    'status',
    'mode',
    'posts',
    'files_done',
    'files_failed',
    'files_skipped',
    'bytes',
    'folder',
  ];
  const escape = (value: unknown) => {
    // (A spreadsheet would work out a title that begins like a formula.)
    const text = String(value).replace(/^(?=[=+\-@\t\r])/, "'");
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const rows = entries.map((e) =>
    [
      new Date(e.finishedAt).toISOString(),
      e.title,
      e.creator?.name ?? '',
      e.creator?.service ?? '',
      e.status,
      e.mode,
      e.postCount,
      e.files.done,
      e.files.failed,
      e.files.skipped,
      e.bytes,
      e.folder,
    ]
      .map(escape)
      .join(','),
  );
  return `${[header.join(','), ...rows].join('\r\n')}\r\n`;
}
