import type { Post } from './pawchive/types';
import { PAGE_SIZE } from './pawchive/urls';

/** A creator the user follows for new posts, whole or one tag of theirs. */
export interface WatchEntry {
  key: string;
  service: string;
  creatorId: string;
  name: string;
  /** Only posts with this tag. Left out for the whole creator. */
  tag?: string;
  addedAt: number;
  lastCheckedAt: number | null;
  /** The last check that worked. */
  goodAt?: number;
  /** Ids of the newest posts already seen (bounded). */
  seenIds: string[];
  newPosts: NewPost[];
  error: string | null;
  /** Queue new posts for download automatically when found. */
  autoDownload: boolean;
  /** The profile's `updated` as last followed up, to notice posts added late. */
  updated?: string;
  /** When the later pages were last read for them. */
  lateAt?: number;
}

export interface NewPost {
  id: string;
  title: string;
  published: string | null;
  files: number;
}

export const SEEN_LIMIT = 300;
/** Pages read beyond the first one for posts added late. */
export const LATE_PAGES = 4;
/** At least this long between two such looks at one creator. */
export const LATE_LOOK_MS = 24 * 60 * 60 * 1000;
/** More late posts than this are a bulk import, not to be downloaded unasked. */
export const LATE_AUTO_LIMIT = 25;

/** Pages read at most until one with a known post, when there is none on the first. */
export const NEW_PAGES = 10;

/** What looking for posts added late came to. */
export interface LateLook {
  /** Posts of the later pages that arrived since the stored time. */
  posts: Post[];
  /** The profile's time to remember; left out to look again next time. */
  updated?: string;
  lateAt?: number;
  /** Why the look did not finish. */
  error?: unknown;
}

/** The two things a look reads, both through the site's request limiter. */
export interface LateSource {
  updated(): Promise<string | null>;
  page(offset: number): Promise<{ posts: Post[]; sent: number }>;
}

/** The site's clock, read the same way whether or not it names its zone. */
function timeOf(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const local = /[T ]/.test(value) && !/(z|[+-]\d\d(:?\d\d)?)$/i.test(value);
  return Date.parse(local ? `${value}Z` : value);
}

/**
 * The site imports some posts long after their date, below newer ones, where a
 * check of the first page never sees them. When there are more pages and the
 * profile changed since the last time, reads a few of them and keeps what
 * arrived since. The first time only remembers the profile's time. A site that
 * leaves out either time costs nothing more. Never throws: what was found
 * before a failure counts, and the time stays so that it is looked at again.
 */
export async function lookForLatePosts(
  entry: WatchEntry,
  first: { posts: readonly Post[]; sent: number },
  site: LateSource,
  now = Date.now(),
): Promise<LateLook> {
  const look: LateLook = { posts: [] };
  if (first.sent < PAGE_SIZE || !first.posts.some((p) => p.added)) return look;
  try {
    const updated = await site.updated();
    const latest = timeOf(updated);
    if (!updated || Number.isNaN(latest)) return look;
    const since = timeOf(entry.updated);
    if (Number.isNaN(since)) return { posts: [], updated };
    if (latest <= since) return look;
    // Put off: the time is not stored, so nothing is lost.
    if (entry.lateAt !== undefined && Math.abs(now - entry.lateAt) < LATE_LOOK_MS) return look;
    look.lateAt = now;
    for (let n = 1; n <= LATE_PAGES; n++) {
      const page = await site.page(n * PAGE_SIZE);
      look.posts.push(...page.posts.filter((p) => timeOf(p.added) > since));
      if (page.sent < PAGE_SIZE) break;
    }
    look.updated = updated;
  } catch (error) {
    look.error = error;
  }
  return look;
}

/**
 * A first page without one known post: more is new than fits on it. Reads on
 * until a page has a known one: what comes before that is new. Where none
 * turns up it cannot be told, and the further pages count as added late.
 */
export async function readOn(
  entry: WatchEntry,
  first: { posts: Post[]; sent: number },
  next: LateSource['page'],
): Promise<{ page: Post[]; late: Post[] }> {
  const known = new Set([...entry.seenIds, ...entry.newPosts.map((p) => p.id)]);
  const more: Post[] = [];
  let { posts, sent } = first;
  // (Nothing known at all is a first check.)
  for (let n = 1; known.size > 0; n++) {
    if (posts.some((p) => known.has(p.id))) return { page: [...first.posts, ...more], late: [] };
    if (sent < PAGE_SIZE || n >= NEW_PAGES) break;
    ({ posts, sent } = await next(n * PAGE_SIZE));
    more.push(...posts);
  }
  return { page: first.posts, late: more };
}

/** One creator can be followed whole and by tags side by side. */
export const watchKey = (service: string, creatorId: string, tag?: string | null): string =>
  tag ? `${service}:${creatorId}?${tag}` : `${service}:${creatorId}`;

/** What tells two entries apart: the site takes a tag in any case. */
export const watchId = (service: string, creatorId: string, tag?: string | null): string =>
  watchKey(service, creatorId, tag?.toLowerCase());

/** The entry for exactly this creator and tag, however the tag is written. */
export function findWatch(
  entries: readonly WatchEntry[],
  service: string,
  creatorId: string,
  tag?: string | null,
): WatchEntry | undefined {
  const id = watchId(service, creatorId, tag);
  return entries.find((e) => watchId(e.service, e.creatorId, e.tag) === id);
}

/** The name shown for an entry: `Name #tag` for one tag. */
export const watchName = ({ name, tag }: Pick<WatchEntry, 'name' | 'tag'>): string =>
  tag ? `${name} #${tag}` : name;

export function createWatchEntry(
  service: string,
  creatorId: string,
  name: string,
  now = Date.now(),
  tag?: string | null,
): WatchEntry {
  return {
    key: watchKey(service, creatorId, tag),
    service,
    creatorId,
    name,
    ...(tag ? { tag } : {}),
    addedAt: now,
    lastCheckedAt: null,
    seenIds: [],
    newPosts: [],
    error: null,
    autoDownload: false,
  };
}

/**
 * Where a newer post was taken down, an old one moves up to the end of a full
 * page. So after all that is known there, only what the site added since the
 * last check is new. As the app does.
 */
function movedUp(entry: WatchEntry, page: readonly Post[]): Set<string> {
  if (page.length < PAGE_SIZE) return new Set();
  const known = new Set([...entry.seenIds, ...entry.newPosts.map((p) => p.id)]);
  const last = page.findLastIndex((p) => known.has(p.id));
  if (last < 0) return new Set();
  // By the site's own clock, up to where all was looked through, and since the
  // last check. (A failed one says nothing of what came before it.)
  const checked = entry.error === null ? entry.lastCheckedAt : entry.goodAt;
  const times = [timeOf(entry.updated), checked ?? Number.NaN].filter((at) => !Number.isNaN(at));
  const since = times.length === 0 ? 0 : Math.min(...times);
  const old = page.slice(last + 1).filter((p) => {
    const added = timeOf(p.added);
    return Number.isNaN(added) || added <= since;
  });
  return new Set(old.map((p) => p.id));
}

/**
 * Applies a fresh first page of a creator's posts (newest first). The first
 * check only records a baseline, so following a creator does not flag their
 * whole back catalogue as new. `late` holds what was added further down.
 * `auto` names the found posts that automatic downloading may take.
 */
export function applyCheck(
  entry: WatchEntry,
  page: readonly Post[],
  now = Date.now(),
  late: LateLook = { posts: [] },
): { entry: WatchEntry; found: NewPost[]; auto: string[] } {
  const seen = new Set(entry.seenIds);
  // No good check yet: never checked, or every check so far failed (offline,
  // the site down). A failed first check must not turn the next good one
  // into "the whole first page is new".
  const baseline =
    entry.seenIds.length === 0 && (entry.lastCheckedAt === null || entry.error !== null);
  // A page can list a post twice (the site's paging shifts while posts
  // are added), or the late ones again; it is new once.
  const posts = [...page, ...late.posts];
  const moved = movedUp(entry, page);
  const found: NewPost[] = baseline
    ? []
    : posts
        .filter((post, i) => !seen.has(post.id) && posts.findIndex((p) => p.id === post.id) === i)
        .filter((post) => !moved.has(post.id))
        .map((post) => ({
          id: post.id,
          title: post.title,
          published: post.published,
          files: post.files.length,
        }));

  const known = new Set(entry.newPosts.map((p) => p.id));
  const added = found.filter((p) => !known.has(p.id));
  const onPage = new Set(page.map((p) => p.id));
  const many = added.filter((p) => !onPage.has(p.id)).length > LATE_AUTO_LIMIT;
  const auto = added.filter((p) => !many || onPage.has(p.id)).map((p) => p.id);
  const newPosts = [...added, ...entry.newPosts];
  const seenIds = [...new Set([...posts.map((p) => p.id), ...entry.seenIds])].slice(0, SEEN_LIMIT);
  return {
    entry: {
      ...entry,
      seenIds,
      newPosts,
      lastCheckedAt: now,
      goodAt: now,
      error: null,
      ...(late.updated !== undefined ? { updated: late.updated } : {}),
      ...(late.lateAt !== undefined ? { lateAt: late.lateAt } : {}),
    },
    found: added,
    auto,
  };
}

export function markSeen(entry: WatchEntry, ids?: readonly string[]): WatchEntry {
  if (!ids) return { ...entry, newPosts: [] };
  const drop = new Set(ids);
  return { ...entry, newPosts: entry.newPosts.filter((p) => !drop.has(p.id)) };
}

export function totalNew(entries: readonly WatchEntry[]): number {
  return entries.reduce((sum, e) => sum + e.newPosts.length, 0);
}
