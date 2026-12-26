/**
 * One file with everything worth keeping: settings, watchlist, favorites,
 * download history and read markers. Restoring adds what is missing and keeps
 * what is already here, like the desktop app's backups.
 */
import { favoriteKey, type Favorite } from './favorites';
import type { JobOptions, PostRef } from './jobs/types';
import { FILE_CATEGORIES } from './pawchive/normalize';
import { splitService } from './pawchive/sites';
import { coerceSettings, type Settings } from './settings';
import type { HistoryEntry } from './storage/db';
import { SEEN_LIMIT, watchId, watchKey, type NewPost, type WatchEntry } from './watch';

export const BACKUP_FORMAT = 'pawchive-downloader-extension-backup';

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: 1;
  createdAt: string;
  /** As the file names them: checked when laid over the current ones. */
  settings: Partial<Settings>;
  watchlist: WatchEntry[];
  favorites: Favorite[];
  history: HistoryEntry[];
  reads: string[];
}

export interface BackupState {
  settings: Settings;
  watchlist: WatchEntry[];
  favorites: Favorite[];
  history: HistoryEntry[];
  reads: string[];
}

export function createBackup(state: BackupState, now = new Date()): Backup {
  return { format: BACKUP_FORMAT, version: 1, createdAt: now.toISOString(), ...state };
}

/** The backup in a file's text, or null when it is not one. */
export function parseBackup(text: string): Backup | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const b = data as Partial<Backup>;
  if (b.format !== BACKUP_FORMAT) return null;
  return {
    format: BACKUP_FORMAT,
    version: 1,
    createdAt: typeof b.createdAt === 'string' ? b.createdAt : '',
    settings: (record(b.settings) ?? {}) as Partial<Settings>,
    watchlist: coerceWatchlist(b.watchlist),
    favorites: coerceFavorites(b.favorites),
    history: coerceHistory(b.history),
    reads: strings(b.reads, 20_000, 400),
  };
}

// ------------------------------------------------------------ coercion
//
// A backup is a file anyone can edit, and one damaged or written by hand
// must not leave entries in storage that break the pages showing them. Each
// entry is rebuilt field by field; one that cannot be a real entry (no site,
// creator or id) is dropped, any other bad field gets its default. The stored
// lists go through this at every start, too: no number of entries, and no
// length of a tag or a note, is too much. (A file has a size limit of its own.)

const SERVICE_RE = /^[a-z0-9_-]{1,32}(@[a-z]+)?$/i;
const ID_RE = /^[\w.-]{1,128}$/;

const str = (v: unknown, max = Infinity, fallback = ''): string =>
  typeof v === 'string' ? v.slice(0, max) : fallback;
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
const numOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
// The latest time a date can be: showing a later one throws.
const MAX_TIME = 8.64e15;
const time = (v: unknown, fallback = 0): number => Math.min(num(v, fallback), MAX_TIME);
const timeOrNull = (v: unknown): number | null => (numOrNull(v) === null ? null : time(v));
const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const list = (v: unknown, max = Infinity): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const strings = (v: unknown, max: number, length: number): string[] =>
  list(v, max).filter((s): s is string => typeof s === 'string' && s.length <= length);

/** A site's service as stored (`patreon`, `fanbox@kemono`), or null. */
function service(v: unknown): string | null {
  if (typeof v !== 'string' || !SERVICE_RE.test(v)) return null;
  // `x@unknown` is no site the extension knows.
  if (v.includes('@') && splitService(v).site === 'pawchive') return null;
  return v;
}
const id = (v: unknown): string | null => (typeof v === 'string' && ID_RE.test(v) ? v : null);

function postRef(v: unknown): PostRef | null {
  const r = record(v);
  const s = service(r?.service);
  const creatorId = id(r?.creatorId);
  const postId = id(r?.postId);
  return r && s && creatorId && postId ? { service: s, creatorId, postId } : null;
}

const defined = <T>(v: T | null): v is T => v !== null;

export function coerceWatchlist(input: unknown): WatchEntry[] {
  const seen = new Set<string>();
  return list(input)
    .map((v): WatchEntry | null => {
      const r = record(v);
      const s = service(r?.service);
      const creatorId = id(r?.creatorId);
      if (!r || !s || !creatorId) return null;
      // A tag of only spaces is no tag.
      const tag = str(r.tag).trim() ? str(r.tag) : '';
      const identity = watchId(s, creatorId, tag);
      if (seen.has(identity)) return null;
      seen.add(identity);
      const postIds = new Set<string>();
      const newPosts = list(r.newPosts)
        .map((p): NewPost | null => {
          const post = record(p);
          const postId = id(post?.id);
          if (!post || !postId || postIds.has(postId)) return null;
          postIds.add(postId);
          return {
            id: postId,
            title: str(post.title, 500),
            published: typeof post.published === 'string' ? post.published.slice(0, 40) : null,
            files: Math.round(num(post.files)),
          };
        })
        .filter(defined);
      return {
        key: watchKey(s, creatorId, tag),
        service: s,
        creatorId,
        name: str(r.name, 200).trim() || creatorId,
        ...(tag ? { tag } : {}),
        addedAt: time(r.addedAt, Date.now()),
        lastCheckedAt: timeOrNull(r.lastCheckedAt),
        ...(numOrNull(r.goodAt) === null ? {} : { goodAt: time(r.goodAt) }),
        seenIds: [...new Set(strings(r.seenIds, SEEN_LIMIT, 128))],
        newPosts,
        error: typeof r.error === 'string' ? r.error.slice(0, 500) : null,
        autoDownload: r.autoDownload === true,
        ...(typeof r.updated === 'string' ? { updated: r.updated.slice(0, 40) } : {}),
        ...(numOrNull(r.lateAt) === null ? {} : { lateAt: time(r.lateAt) }),
      };
    })
    .filter(defined);
}

export function coerceFavorites(input: unknown): Favorite[] {
  const seen = new Set<string>();
  return list(input)
    .map((v): Favorite | null => {
      const r = record(v);
      const kind = r?.kind === 'post' || r?.kind === 'creator' ? r.kind : null;
      const s = service(r?.service);
      const creatorId = id(r?.creatorId);
      const postId = kind === 'post' ? id(r?.postId) : null;
      if (!r || !kind || !s || !creatorId || (kind === 'post' && !postId)) return null;
      const tag = kind === 'creator' ? str(r.tag) : '';
      const key = favoriteKey(kind, s, creatorId, postId, tag);
      if (seen.has(key)) return null;
      seen.add(key);
      return {
        key,
        kind,
        service: s,
        creatorId,
        postId,
        title: str(r.title, 2000).trim() || postId || creatorId,
        note: str(r.note),
        addedAt: time(r.addedAt, Date.now()),
        ...(tag ? { tag } : {}),
      };
    })
    .filter(defined);
}

/** The options a download may be asked with; no names or folders from a file. */
const ASKED: { [K in keyof JobOptions]?: (v: unknown) => boolean } = {
  mode: (v) => v === 'zip' || v === 'individual',
  categories: (v) =>
    Array.isArray(v) &&
    v.length <= FILE_CATEGORIES.length &&
    v.every((c) => FILE_CATEGORIES.includes(c)),
  saveContent: (v) => v === 'none' || v === 'txt' || v === 'html' || v === 'both',
  previewOnly: (v) => v === 'relay' || v === 'thumbnail' || v === 'skip',
  saveMetadata: isBoolean,
  saveLinks: isBoolean,
  saveComments: isBoolean,
  saveAnnouncements: isBoolean,
  thumbnailsOnly: isBoolean,
  skipDownloaded: isBoolean,
  askAgain: isBoolean,
};

function isBoolean(v: unknown): boolean {
  return typeof v === 'boolean';
}

function asked(v: unknown): Pick<HistoryEntry, 'asked'> {
  const kept = Object.entries(record(v) ?? {}).filter(
    // (Its own only: a file can name what every object has.)
    ([key, value]) => Object.hasOwn(ASKED, key) && ASKED[key as keyof JobOptions]!(value),
  );
  return kept.length > 0 ? { asked: Object.fromEntries(kept) } : {};
}

/** The picked files by post: their numbers in it. */
function picks(v: unknown): Pick<HistoryEntry, 'picks'> {
  const kept: Array<[string, number[]]> = [];
  for (const [key, value] of Object.entries(record(v) ?? {}).slice(0, 100_000)) {
    const indexes = list(value, 10_000).filter(
      (n): n is number => Number.isInteger(n) && (n as number) > 0,
    );
    // (None at all is a pick, too: only the text.)
    const none = Array.isArray(value) && value.length === 0;
    if (key.length <= 400 && (indexes.length > 0 || none)) kept.push([key, indexes]);
  }
  return kept.length > 0 ? { picks: Object.fromEntries(kept) } : {};
}

export function coerceHistory(input: unknown): HistoryEntry[] {
  return list(input, 100_000)
    .map((v): HistoryEntry | null => {
      const r = record(v);
      const historyId = typeof r?.id === 'string' && r.id && r.id.length <= 200 ? r.id : null;
      if (!r || !historyId) return null;
      const c = record(r.creator);
      const creatorService = service(c?.service);
      const creatorId = id(c?.id);
      const files = record(r.files);
      const status = r.status === 'failed' || r.status === 'cancelled' ? r.status : 'done';
      return {
        id: historyId,
        title: str(r.title, 500),
        subtitle: str(r.subtitle, 500),
        creator:
          c && creatorService && creatorId
            ? { service: creatorService, id: creatorId, name: str(c.name, 200) || creatorId }
            : null,
        mode: r.mode === 'zip' ? 'zip' : 'individual',
        status,
        createdAt: time(r.createdAt),
        startedAt: timeOrNull(r.startedAt),
        finishedAt: time(r.finishedAt),
        postCount: Math.round(num(r.postCount)),
        files: {
          done: Math.round(num(files?.done)),
          failed: Math.round(num(files?.failed)),
          skipped: Math.round(num(files?.skipped)),
        },
        bytes: num(r.bytes),
        folder: str(r.folder, 1000),
        ...(typeof r.firstFile === 'string' ? { firstFile: r.firstFile.slice(0, 1000) } : {}),
        refs: list(r.refs, 1_000_000).map(postRef).filter(defined),
        errors: strings(r.errors, 10_000, 10_000),
        ...asked(r.asked),
        ...picks(r.picks),
      };
    })
    .filter(defined);
}

export interface RestorePlan {
  /** The current settings with those the backup names laid over them. */
  settings: Settings;
  watchlist: WatchEntry[];
  favorites: Favorite[];
  /** History entries to add (the ones missing here). */
  newHistory: HistoryEntry[];
  reads: string[];
  report: { watch: number; favorites: number; history: number };
}

/** The entries of `extra` for a creator or tag that is not in the list yet. */
export function missingWatches(
  list: readonly WatchEntry[],
  extra: readonly WatchEntry[],
): WatchEntry[] {
  const identity = (w: WatchEntry) => watchId(w.service, w.creatorId, w.tag);
  const have = new Set(list.map(identity));
  return extra.filter((w) => !have.has(identity(w)));
}

/** What restoring the backup changes: missing things are added, nothing is removed. */
export function planRestore(backup: Backup, current: BackupState, maxReads = 20_000): RestorePlan {
  const addWatch = missingWatches(current.watchlist, backup.watchlist);
  const favKeys = new Set(current.favorites.map((f) => f.key));
  const addFavorites = backup.favorites.filter((f) => !favKeys.has(f.key));
  const historyIds = new Set(current.history.map((h) => h.id));
  const newHistory = backup.history.filter((h) => !historyIds.has(h.id));
  const reads = [...new Set([...current.reads, ...backup.reads])].slice(0, maxReads);
  const { categories } = backup.settings;
  return {
    settings: coerceSettings({
      ...current.settings,
      ...backup.settings,
      // Also one by one: a file that names one kind of file keeps the others.
      categories: { ...current.settings.categories, ...categories },
    }),
    watchlist: [...current.watchlist, ...addWatch],
    favorites: [...current.favorites, ...addFavorites],
    newHistory,
    reads,
    report: { watch: addWatch.length, favorites: addFavorites.length, history: newHistory.length },
  };
}
