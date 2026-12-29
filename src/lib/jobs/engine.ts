import { goneKey, isThumbnail, type GoneFiles } from '../gone';
import type { Logger } from '../log';
import {
  abortError,
  isAbortError,
  untilAborted,
  type Release,
  type SiteLimiter,
} from '../net/limiter';
import type { PawchiveClient } from '../pawchive/client';
import { fileMark } from '../pawchive/normalize';
import { findRelay, isLiveRelay, type RelayIndex } from '../pawchive/relay';
import type { Post } from '../pawchive/types';
import { pageUrls } from '../pawchive/urls';
import { sanitizePath } from '../download/sanitize';
import type { FileRecord, HistoryEntry, PostRecord, Whole } from '../storage/db';
import { isNameOf, postKey } from '../storage/db';
import type { Settings } from '../settings';
import { isWebPageFor, NOT_A_FILE } from '../net/answer';
import { uniqueNames, type ZipResult, type ZipSpec } from '../zip/builder';
import {
  announcementsItem,
  announcementsText,
  commentsText,
  computeStats,
  hashesOf,
  optionsFromSettings,
  planPost,
  textsOf,
} from './plan';
import { creatorPosts } from './creator';
import type {
  TextItem,
  FileItem,
  FileSource,
  ZipEntry,
  Item,
  Job,
  JobOptions,
  JobRequest,
  JobStatus,
  JobSummary,
  PostItem,
  PostRef,
  ZipItem,
} from './types';
import { siteOfService, siteOrigin } from '../pawchive/sites';

/** The site an item belongs to, as a URL the limiter can key on. */
function siteUrlOf(item: { post: { service: string } }): string {
  return `${siteOrigin(siteOfService(item.post.service))}/`;
}

export type DownloadState = 'in_progress' | 'interrupted' | 'complete';

export interface DownloadSnapshot {
  id: number;
  state: DownloadState;
  bytesReceived: number;
  totalBytes: number;
  error?: string;
  /** What the server said the file is. */
  mime?: string;
  /** Where the browser saves it. */
  filename?: string;
}

export interface DownloadsPort {
  start(options: {
    url: string;
    filename: string;
    conflictAction: Settings['conflictAction'];
  }): Promise<number>;
  cancel(id: number): Promise<void>;
  erase(id: number): Promise<void>;
  /** Deletes the finished download's file from the disk. */
  removeFile(id: number): Promise<void>;
  get(id: number): Promise<DownloadSnapshot | null>;
  /** The downloads under way that this extension started. */
  running(): Promise<number[]>;
}

export interface ObjectUrl {
  url: string;
  revoke(): void;
}

export interface ZipPort {
  /** Builds the archive and returns object URLs for its parts. */
  run(
    spec: ZipSpec,
    hooks: { progress(bytes: number): void },
    signal: AbortSignal,
  ): Promise<
    Omit<ZipResult, 'parts'> & { parts: Array<ObjectUrl & { size: number; names?: string[] }> }
  >;
}

export interface EngineDeps {
  client: PawchiveClient;
  limiter: SiteLimiter;
  downloads: DownloadsPort;
  zip: ZipPort;
  textUrl(text: string, mime: string): Promise<ObjectUrl>;
  settings(): Settings;
  /** Files remembered as no longer on the site. */
  gone: Pick<GoneFiles, 'load' | 'has' | 'add' | 'delete'>;
  /** The status a file's own server answers its address with, or null. */
  statusOf(url: string): Promise<number | null>;
  store: { load(): Promise<Job[]>; save(jobs: Job[]): Promise<void> };
  history: {
    knownHashes(hashes: string[]): Promise<Set<string>>;
    /** What was taken of those of these posts that were read in full. */
    wholePosts(keys: string[]): Promise<Map<string, Whole>>;
    /** The kinds of text saved with these posts. */
    savedTexts(keys: string[]): Promise<Map<string, string[]>>;
    record(files: FileRecord[], posts: PostRecord[]): Promise<void>;
    add(entry: HistoryEntry): Promise<void>;
  };
  log: Logger;
  onChange(): void;
  onJobFinished(job: Job): void;
  /** The queue cannot be written: said once, until it can be again. */
  onUnsaved(): void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  newId?: () => string;
}

export type JobAction = 'pause' | 'resume' | 'cancel' | 'retry' | 'remove';

/** Interrupt reasons that a later attempt will not fix. */
const FATAL_ERRORS = new Set([
  'FILE_ACCESS_DENIED',
  'FILE_NO_SPACE',
  'FILE_NAME_TOO_LONG',
  'FILE_TOO_LARGE',
  'FILE_VIRUS_INFECTED',
  'FILE_BLOCKED',
  'FILE_SECURITY_CHECK_FAILED',
  'SERVER_BAD_CONTENT',
  // The builder tried every file as often as it may.
  'ZIP_EMPTY',
  // The server said it does not have the file.
  'GONE',
  // Neither the site's answer nor the post page had a link to it.
  'NO_LINK',
]);

/** Whether the item needs links that only work for a limited time (the relay). */
function isTemporary(item: Item): boolean {
  if (item.kind === 'zip') return item.entries.some((e) => e.source?.relay);
  return item.kind === 'file' && item.source.relay;
}

/** Why a file could not be fetched: the server does not have it (any more). */
const GONE = /^HTTP 4(04|10)$/;
/** Interrupt reasons behind which the server may have said exactly that. */
const MAY_BE_GONE = new Set(['SERVER_BAD_CONTENT', 'SERVER_FAILED']);

interface Active {
  jobId: string;
  itemId: string;
  /** The post and the files it is for: no other job fetches them meanwhile. */
  post: string;
  hashes: string[];
  abort: AbortController;
  release?: Release;
  /** The browser download it waits for, once there is one. */
  downloadId?: number;
  /** The engine itself stopped it: its job was paused, cancelled or removed. */
  stopping?: boolean;
}

interface Waiter {
  resolve(state: DownloadSnapshot): void;
}

const RELAY_TTL_MS = 10 * 60 * 1000;
const FINISHED: ReadonlySet<JobStatus> = new Set(['done', 'failed', 'cancelled']);

/** Same JSON for the same value, whatever order its keys were written in. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The files the items have yet to save; one that took its thumbnail still lacks its own. */
function comingHashes(items: readonly Item[]): Set<string | null> {
  return new Set(
    items.map((i) => {
      if (i.kind !== 'file' || i.status === 'skipped') return null;
      if (i.full) return i.full.hash;
      return i.status === 'done' ? null : i.hash;
    }),
  );
}

/** The checksums of the files an item is for. */
function filesOf(item: Item): string[] {
  const hashes =
    item.kind === 'zip'
      ? item.entries.map((e) => e.hash)
      : item.kind === 'file'
        ? [item.full?.hash ?? item.hash]
        : [];
  return hashes.filter((h): h is string => Boolean(h));
}

/** A post to plan, and what is known of how it was come by. */
interface Planned {
  post: Post;
  fileIndexes?: number[];
  /** Saved whole before: only what its files still need. */
  again?: boolean;
  list?: Item['list'];
}

const refOf = (post: Post): PostRef => ({
  service: post.service,
  creatorId: post.creatorId,
  postId: post.id,
});

/** Whether a post from a list is missing something this download wants. */
function needsFull(post: Post, options: JobOptions): boolean {
  if (post.incomplete) return true;
  if (!post.partial) return false;
  // The text is cut short there, and with it the pictures that are in it.
  return (
    options.saveContent !== 'none' ||
    options.saveMetadata ||
    options.saveLinks ||
    options.categories.includes('image')
  );
}

/** A download of files, and nothing written beside them. */
const NO_TEXTS = {
  saveContent: 'none',
  saveMetadata: false,
  saveLinks: false,
  saveComments: false,
} as const;

/** A post to look up: by its number, or as a list has it. */
interface Wanted {
  ref: PostRef;
  listed?: Post;
  fileIndexes?: number[];
}

/** Posts read by themselves are planned, and saved, so many at a time. */
const PLAN_AFTER = 25;
/** So many posts in a row that do not load mean that the site is down. */
const GIVE_UP_AFTER = 5;

/** The kinds of files a download takes, and of text beside them. */
const tookOf = (options: JobOptions): string[] => [...options.categories, ...textsOf(options)];

/** The files picked in the posts of a request, by post. */
function picksOf(request: JobRequest): Record<string, number[]> | undefined {
  if (request.kind === 'refs') return request.picks;
  if (request.kind !== 'posts') return undefined;
  const picked = request.posts.flatMap((p) =>
    p.fileIndexes ? [[postKey(refOf(p.post)), p.fileIndexes] as const] : [],
  );
  return picked.length > 0 ? Object.fromEntries(picked) : undefined;
}

/** What makes two requests the same download. */
export function signatureOf(request: JobRequest): string {
  if (request.kind === 'posts') {
    return stable({
      kind: 'posts',
      posts: request.posts.map((p) => [
        p.post.service,
        p.post.creatorId,
        p.post.id,
        p.fileIndexes ?? null,
      ]),
      options: request.options ?? {},
    });
  }
  const {
    title: _title,
    creator: _creator,
    ...rest
  } = request as JobRequest & {
    title?: unknown;
    creator?: unknown;
  };
  return stable({ ...rest, options: request.options ?? {} });
}

export class DownloadEngine {
  private jobs: Job[] = [];
  /** Requests still being planned, by signature. */
  private creating = new Map<string, Promise<string>>();
  private readonly active = new Map<string, Active>();
  private readonly waiters = new Map<number, Waiter>();
  /** Relay links per post, shared by every file of the post (in flight too). */
  private readonly relays = new Map<string, { index: Promise<RelayIndex>; at: number }>();
  private readonly speed = new Map<string, Array<{ at: number; bytes: number }>>();
  private readonly resolving = new Map<string, AbortController>();
  /** Files handed to the browser that it has not named yet. */
  private starting = 0;
  private wakeTimer: unknown = null;
  private saveTimer: unknown = null;
  private saveDue = 0;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly newId: () => string;
  private loaded = false;
  /** How often the saved jobs could not be read; 0 once they are here. */
  private unread = 0;
  /** They are being read again right now. */
  private reading: Promise<void> | null = null;
  /** The last save failed, and it was said. */
  private unsaved = false;
  /** When files (by checksum) and posts were saved, by any of the jobs. */
  private readonly gotFiles = new Map<string, number>();
  private readonly gotPosts = new Map<string, number>();

  constructor(private readonly deps: EngineDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      deps.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  // ---------------------------------------------------------------- state

  /** Loads saved jobs and reconciles them with the browser's downloads. */
  async init(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    await this.deps.gone
      .load()
      .catch((error) => this.deps.log.warn('Could not load the missing files', error));
    await this.loadJobs();
    await this.endStrays().catch((error) => this.deps.log.debug('No list of downloads', error));
    this.persist();
    this.pump();
  }

  /** Puts the saved jobs before those there are, and takes them up again. */
  private async loadJobs(): Promise<void> {
    let saved: Job[];
    try {
      saved = await this.deps.store.load();
    } catch (error) {
      this.unread += 1;
      if (this.unread === 1) this.deps.log.error('Could not load saved jobs', error);
      return;
    }
    this.jobs = [...saved, ...this.jobs];
    for (const job of saved) {
      if (job.status === 'resolving') {
        void this.resolve(job);
        continue;
      }
      for (const item of job.items) {
        if (item.status === 'done')
          for (const hash of filesOf(item)) this.gotFiles.set(hash, this.now());
        if (item.status !== 'active') continue;
        if (item.kind === 'file' && item.downloadId !== undefined) {
          const snapshot = await this.deps.downloads.get(item.downloadId).catch(() => null);
          // Finished meanwhile, it still has to be looked at and recorded.
          // (Firefox gives the same numbers to other files after a restart.)
          const ours =
            job.options.conflictAction === 'prompt' || isNameOf(snapshot?.filename, item.path);
          if (snapshot && snapshot.state !== 'interrupted' && ours) {
            this.adopt(job, item, snapshot);
            continue;
          }
        }
        // Whatever was in flight when the browser stopped us starts over, but
        // for a job cancelled in that moment.
        item.status = job.status === 'cancelled' ? 'cancelled' : 'pending';
        item.downloadId = undefined;
      }
      // What another job was to save as well: it may have waited for this one.
      for (const { key } of this.savedPosts(job, job.items, 0)) this.gotPosts.set(key, this.now());
      this.checkFinished(job);
    }
    // (Not before: their downloads would be taken for nobody's.)
    this.unread = 0;
  }

  list(): JobSummary[] {
    return this.jobs.map((job) => this.summary(job));
  }

  get(jobId: string): Job | undefined {
    return this.jobs.find((j) => j.id === jobId);
  }

  get busy(): boolean {
    return this.jobs.some((j) => !FINISHED.has(j.status) && j.status !== 'paused');
  }

  get activeCount(): number {
    return this.jobs.filter(
      (j) => j.status === 'running' || j.status === 'resolving' || j.status === 'queued',
    ).length;
  }

  private summary(job: Job): JobSummary {
    const stats = computeStats(job.items);
    return {
      id: job.id,
      title: job.title,
      subtitle: job.subtitle,
      creator: job.creator,
      status: job.status,
      mode: job.options.mode,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      postCount: job.postCount,
      stats,
      scan: job.scan,
      error: job.error,
      speed: this.speedOf(job.id, stats.bytes),
      current: job.items
        .filter((i) => i.status === 'active')
        .slice(0, 3)
        .map((i) => i.label),
    };
  }

  private speedOf(jobId: string, bytes: number): number {
    const now = this.now();
    const samples = (this.speed.get(jobId) ?? []).filter((s) => now - s.at <= 5000);
    const last = samples[samples.length - 1];
    if (!last || now - last.at >= 400) samples.push({ at: now, bytes });
    this.speed.set(jobId, samples);
    const first = samples[0];
    if (!first || samples.length < 2) return 0;
    const span = (now - first.at) / 1000;
    return span > 0 ? Math.max(0, (bytes - first.bytes) / span) : 0;
  }

  private changed(): void {
    this.deps.onChange();
    this.persist();
  }

  /**
   * Saves the queue: within a second normally, or within 200 ms when it
   * matters (a browser download just started and its id must survive the
   * worker stopping). Saves are coalesced either way: a creator with
   * thousands of files would otherwise write the whole queue for every file.
   */
  private persist(soon = false): void {
    // (A very long queue takes its time to write: less often then.)
    const items = this.jobs.reduce((n, job) => n + job.items.length, 0);
    const delay = Math.max(soon ? 200 : 1000, Math.min(items / 10, 5000));
    if (this.saveTimer !== null) {
      if (!soon || this.saveDue <= this.now() + delay) return;
      this.clearTimer(this.saveTimer);
    }
    this.saveDue = this.now() + delay;
    this.saveTimer = this.setTimer(() => this.save(), delay);
  }

  private save(): void {
    this.saveTimer = null;
    // Saving would write over saved jobs that could not be read: they are read
    // first. Those that stay unreadable are lost, and no reason to lose more.
    if (this.unread > 0 && this.unread < 5) {
      this.reading ??= this.loadJobs().then(() => {
        this.reading = null;
        this.changed();
        this.pump();
      });
      return;
    }
    void this.deps.store.save(this.jobs).then(
      () => (this.unsaved = false),
      (error) => {
        this.deps.log.warn('Could not save jobs', error);
        if (!this.unsaved) this.deps.onUnsaved();
        this.unsaved = true;
      },
    );
  }

  /** Saves at once: a job just queued is lost if the browser stops before the next save. */
  private saveNow(): void {
    this.clearTimer(this.saveTimer);
    this.save();
  }

  // ------------------------------------------------------------ creating

  async create(request: JobRequest): Promise<string> {
    return (await this.createChecked(request)).jobId;
  }

  /**
   * Starts a job, unless the same request is still queued or running: then
   * that job is returned with `duplicate`, so a second click adds nothing.
   */
  async createChecked(request: JobRequest): Promise<{ jobId: string; duplicate: boolean }> {
    const signature = signatureOf(request);
    const pending = this.creating.get(signature);
    if (pending) return { jobId: await pending, duplicate: true };
    const existing = this.jobs.find((j) => !FINISHED.has(j.status) && j.signature === signature);
    if (existing) return { jobId: existing.id, duplicate: true };
    const making = this.make(request, signature);
    this.creating.set(signature, making);
    try {
      return { jobId: await making, duplicate: false };
    } finally {
      this.creating.delete(signature);
    }
  }

  private async make(request: JobRequest, signature: string): Promise<string> {
    const settings = this.deps.settings();
    const options = optionsFromSettings(settings, request.options);
    const job: Job = {
      id: this.newId(),
      createdAt: this.now(),
      title: '',
      subtitle: '',
      creator: null,
      status: 'resolving',
      options,
      postCount: 0,
      items: [],
      refs: [],
      signature,
      ...(request.options ? { asked: request.options } : {}),
    };
    const picks = picksOf(request);
    if (picks) job.picks = picks;

    if (request.kind === 'posts') {
      job.creator = request.creator ?? null;
      job.title = request.title ?? request.posts[0]?.post.title ?? 'Posts';
      job.subtitle = job.creator?.name ?? '';
      // Posts that have to be read first are looked up like any others.
      if (request.posts.some((p) => !p.fileIndexes && needsFull(p.post, options)))
        job.request = request;
      else {
        await this.planPosts(
          job,
          request.posts.map(({ post, fileIndexes }) => ({
            post,
            fileIndexes,
            list: post.partial ? 'short' : undefined,
          })),
        );
        job.status = 'queued';
      }
    } else {
      job.request = request;
      if (request.kind === 'refs') {
        job.creator = request.creator ?? null;
        job.title = request.title ?? `${request.refs.length} posts`;
      } else {
        job.title = request.creatorId;
        job.creator = { service: request.service, id: request.creatorId, name: request.creatorId };
      }
    }

    this.jobs.push(job);
    this.deps.log.info(
      job.request
        ? `Queued "${job.title}", looking up posts`
        : `Queued "${job.title}" (${job.items.length} items)`,
    );
    this.changed();
    this.saveNow();
    if (job.status === 'resolving') void this.resolve(job);
    else {
      this.checkFinished(job);
      this.pump();
    }
    return job.id;
  }

  private async planPosts(
    job: Job,
    posts: readonly Planned[],
    signal?: AbortSignal,
    /** The item of a post that could not be read before: these take its place. */
    replacing?: PostItem,
  ): Promise<void> {
    const known = job.options.skipDownloaded
      ? await this.deps.history
          .knownHashes(hashesOf(posts.map((p) => p.post)))
          .catch(() => new Set<string>())
      : new Set<string>();
    // Where all the files of a post are there, its texts may still not be.
    const texts =
      known.size > 0
        ? await this.deps.history
            .savedTexts(posts.map((p) => postKey(refOf(p.post))))
            .catch(() => new Map<string, string[]>())
        : new Map<string, string[]>();
    // Paused or cancelled meanwhile: nothing of this look-up may count.
    signal?.throwIfAborted();
    if (replacing) {
      job.items = job.items.filter((i) => i !== replacing);
      job.refs = job.refs.filter((r) => postKey(r) !== postKey(replacing.post));
    }
    // Files the job fetches already, from posts planned before.
    if (job.options.skipDownloaded) {
      for (const item of job.items)
        if (
          item.kind === 'file' &&
          item.hash &&
          ['pending', 'active', 'done'].includes(item.status)
        )
          known.add(item.hash);
    }
    const now = new Date(this.now());
    const planned = new Set(job.refs.map((r) => `${r.service}:${r.creatorId}:${r.postId}`));
    const ids = new Set(job.items.map((i) => i.id));
    const taken = pathsOf(job);
    for (const { post, fileIndexes, again, list } of posts) {
      // A post asked for twice is saved once.
      const ref = postKey(refOf(post));
      if (planned.has(ref)) continue;
      planned.add(ref);
      // Saved before, text and all: the list has only the start of that.
      const options = again ? { ...job.options, ...NO_TEXTS } : job.options;
      const saved = texts.get(ref);
      const items = planPost(post, job.creator, options, fileIndexes, known, now, saved);
      // Posts of two sites or services can share an id; their items must not.
      for (const item of items) {
        if (list) item.list = list;
        if (ids.has(item.id)) item.id = `${post.service}:${post.creatorId}:${item.id}`;
        ids.add(item.id);
        item.path = freePath(job, item.path, taken);
      }
      // The same file often appears in several posts: fetch it once per job.
      if (job.options.skipDownloaded) {
        for (const item of items)
          if (item.kind === 'file' && item.hash && item.status === 'pending') known.add(item.hash);
      }
      job.items.push(...items);
      job.refs.push(refOf(post));
    }
    job.postCount = planned.size;
    if (
      job.options.saveAnnouncements &&
      job.creator &&
      posts.length > 0 &&
      !job.items.some((i) => i.id === 'creator:announcements')
    ) {
      job.items.push(announcementsItem(job.options, job.creator, now));
    }
  }

  /** Looks up the posts a job asked for, then plans its items. */
  private async resolve(job: Job): Promise<void> {
    const request = job.request;
    if (!request) return;
    const controller = new AbortController();
    this.resolving.set(job.id, controller);
    const { client, log } = this.deps;
    try {
      const { signal } = controller;
      if (request.kind === 'refs') {
        await this.nameCreator(job, request.refs, signal);
        const wanted = request.refs.map((ref) => ({
          ref,
          fileIndexes: request.picks?.[postKey(ref)],
        }));
        const untitled = !request.title;
        const rest = (left: Wanted[], named: boolean): JobRequest => ({
          ...request,
          title: named ? job.title : undefined,
          refs: left.map((w) => w.ref),
        });
        await this.readPosts(job, wanted, rest, signal, untitled);
      } else if (request.kind === 'posts') {
        await this.readListed(job, request, request.posts, signal);
      } else {
        const creator = await client
          .getCreator(request.service, request.creatorId, signal)
          .catch(() => null);
        job.creator = {
          service: request.service,
          id: request.creatorId,
          name: creator?.name ?? request.creatorId,
        };
        job.title = creator?.name ?? request.creatorId;
        // A queue and a history tell the tags of one creator apart.
        if (request.tag) job.title = `${job.title} #${request.tag}`;
        job.scan = { pages: 0, posts: 0, matched: 0 };
        const listed = await creatorPosts(client, request, {
          signal,
          onProgress: (progress) => {
            job.scan = {
              pages: progress.pages,
              posts: progress.posts,
              matched: 0,
            };
            this.deps.onChange();
          },
        });
        job.scan.matched = listed.length;
        await this.readListed(
          job,
          { options: request.options },
          listed.map((post) => ({ post })),
          signal,
        );
      }
      job.subtitle =
        job.creator?.name && job.creator.name !== job.title ? job.creator.name : job.subtitle;
      delete job.request;
      const unread = job.items.filter((i) => i.kind === 'post');
      if (job.refs.length === unread.length) {
        // Offline or the site down, the job says why none could be read.
        job.error = unread.at(-1)?.error ?? 'nothing-found';
      }
      job.status = 'queued';
      log.info(`Resolved "${job.title}": ${job.refs.length} posts, ${job.items.length} items`);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      job.status = 'failed';
      job.error = error instanceof Error ? error.message : String(error);
      job.gone = (error as { notFound?: boolean }).notFound === true;
      job.finishedAt = this.now();
      log.error(`Could not look up "${job.title}"`, error);
      this.deps.onJobFinished(job);
    } finally {
      // Resumed since: the entry is the new look-up's.
      if (this.resolving.get(job.id) === controller) this.resolving.delete(job.id);
    }
    this.checkFinished(job);
    this.changed();
    this.pump();
  }

  /** A single creator's posts go in folders of their name. */
  private async nameCreator(
    job: Job,
    refs: readonly PostRef[],
    signal: AbortSignal,
  ): Promise<void> {
    const [first] = refs;
    if (job.creator || !first) return;
    if (refs.some((r) => r.service !== first.service || r.creatorId !== first.creatorId)) return;
    const creator = await this.deps.client
      .getCreator(first.service, first.creatorId, signal)
      .catch(() => null);
    if (creator) job.creator = { service: creator.service, id: creator.id, name: creator.name };
  }

  private unreadItem({ service, creatorId, postId }: PostRef, error: unknown): PostItem {
    return {
      id: `${service}:${creatorId}:${postId}:post`,
      kind: 'post',
      post: { service, creatorId, postId },
      label: `#${postId}`,
      path: pageUrls.post(service, creatorId, postId),
      status: 'failed',
      attempts: 1,
      bytes: 0,
      totalBytes: 0,
      error: error instanceof Error ? error.message : String(error),
      failedAt: this.now(),
      // One the site does not have any more is not tried by itself.
      gone: (error as { notFound?: boolean }).notFound === true,
    };
  }

  /** The posts of a list, those read by themselves that it has not whole. */
  private async readListed(
    job: Job,
    request: { options?: Partial<JobOptions> },
    posts: ReadonlyArray<{ post: Post; fileIndexes?: number[] }>,
    signal: AbortSignal,
  ): Promise<void> {
    const wanted = posts.map(({ post, fileIndexes }) => ({
      ref: refOf(post),
      listed: post,
      fileIndexes,
    }));
    const rest = (left: Wanted[]): JobRequest => ({
      kind: 'posts',
      title: job.title,
      creator: job.creator,
      options: request.options,
      posts: left.map((w) => ({ post: w.listed!, fileIndexes: w.fileIndexes })),
    });
    // (Looked up again after a break, the list need not be.)
    job.request = rest(wanted);
    await this.readPosts(job, wanted, rest, signal);
  }

  /**
   * Reads the posts a list has not whole, or that only their numbers are known
   * of, unless all of one is downloaded already, and plans them. What is read
   * stays: after a break or a restart it goes on with the `rest`. One that
   * cannot be read is a failed item, for Retry to read.
   */
  private async readPosts(
    job: Job,
    wanted: readonly Wanted[],
    rest: (left: Wanted[], named: boolean) => JobRequest,
    signal: AbortSignal,
    untitled = false,
  ): Promise<void> {
    const cut = (w: Wanted) =>
      w.listed && !w.fileIndexes && needsFull(w.listed, job.options) ? w.listed : null;
    const saved = await this.savedWhole(
      job,
      wanted.map(cut).filter((p) => p !== null),
    );
    const asks = (w: Wanted) => !w.listed || (cut(w) !== null && !saved.has(postKey(w.ref)));
    const scan = (job.scan ??= { pages: 0, posts: 0, matched: 0 });
    scan.read = 0;
    scan.toRead = wanted.filter(asks).length;
    let read: Planned[] = [];
    let missed: PostItem[] = [];
    /** Posts in a row that did not load, and why the last one did not. */
    let misses = 0;
    let why: unknown = null;
    /** A download that turns out to be of one post is called like it. */
    const given = job.title;
    let loaded = 0;
    const plan = async (done: number, until?: AbortSignal) => {
      const [posts, items] = [read, missed];
      [read, missed] = [[], []];
      await this.planPosts(job, posts, until);
      for (const item of items) {
        if (job.refs.some((r) => postKey(r) === postKey(item.post))) continue;
        job.items.push(item);
        job.refs.push(item.post);
        job.postCount += 1;
      }
      // (Broken off at the first post, it is not called like that one.)
      if (untitled && loaded === 1 && done < wanted.length) job.title = given;
      job.request = rest(wanted.slice(done), !untitled || loaded > 0);
      this.changed();
    };
    for (const [i, w] of wanted.entries()) {
      const { ref, listed, fileIndexes } = w;
      if (!asks(w)) {
        const post = listed!;
        if (cut(w)) read.push({ post, again: true });
        else read.push({ post, fileIndexes, list: post.partial ? 'short' : undefined });
        continue;
      }
      // The site is down: the others are not asked for one by one.
      if (misses >= GIVE_UP_AFTER) {
        missed.push(this.unreadItem(ref, why));
        scan.read += 1;
        continue;
      }
      try {
        const post = await this.deps.client.getPost(ref.service, ref.creatorId, ref.postId, signal);
        loaded += 1;
        if (untitled) job.title = loaded === 1 ? post.title || post.id : given;
        read.push({ post, fileIndexes });
        misses = 0;
      } catch (error) {
        if (signal.aborted) {
          // What was read until now is kept, and not asked for again.
          if (job.status === 'paused') await plan(i);
          throw error;
        }
        this.deps.log.warn(`Could not load post ${ref.postId}`, error);
        const gone = (error as { notFound?: boolean }).notFound === true;
        // All there still is of it is what the list has.
        if (gone && listed) read.push({ post: listed, fileIndexes, list: 'unread' });
        else missed.push(this.unreadItem(ref, error));
        misses = gone ? 0 : misses + 1;
        why = error;
      }
      scan.read += 1;
      this.deps.onChange();
      if (read.length >= PLAN_AFTER) await plan(i + 1, signal);
    }
    await plan(wanted.length, signal);
  }

  /** The posts of which everything this download would take is there already. */
  private async savedWhole(job: Job, posts: readonly Post[]): Promise<Set<string>> {
    const found = new Set<string>();
    const { history } = this.deps;
    if (!job.options.skipDownloaded || posts.length === 0) return found;
    const whole = await history
      .wholePosts(posts.map((p) => postKey(refOf(p))))
      .catch(() => new Map<string, Whole>());
    const wanted = tookOf(job.options);
    // A list that leaves files out cannot tell whether all of them are there,
    // and what was not asked for then is not.
    const saved = posts.flatMap((post) => {
      const record = whole.get(postKey(refOf(post)));
      const enough = record && !post.incomplete && wanted.every((w) => record.took.includes(w));
      return enough ? [{ post, hashes: record.hashes }] : [];
    });
    if (saved.length === 0) return found;
    const hashes = [...hashesOf(saved.map((s) => s.post)), ...saved.flatMap((s) => s.hashes)];
    const known = await history.knownHashes([...new Set(hashes)]).catch(() => new Set<string>());
    for (const { post, hashes } of saved) {
      const files = post.files.filter((f) => job.options.categories.includes(f.category));
      // (Also the pictures in the text, which the list does not name.)
      const there = hashes.every((h) => known.has(h));
      // (A file with neither has no record: `null` is in no set.)
      const saved = (f: Post['files'][number]) => known.has(fileMark(post, f) as string);
      if (files.length > 0 && there && files.every(saved)) found.add(postKey(refOf(post)));
    }
    return found;
  }

  // ----------------------------------------------------------- scheduling

  /**
   * How long an item has to wait yet: for its next try, or because its site
   * asked for a break (`breaks`, by service). Items of other sites take its
   * place meanwhile.
   */
  private waitOf(item: Item, now: number, breaks: Map<string, number>): number {
    const { limiter } = this.deps;
    const wait = (item.notBefore ?? 0) - now;
    // (Longer than any wait there is, the clock was set back.)
    const retry = wait > limiter.policy.backoffCapMs ? 0 : wait;
    if (item.kind === 'text' && !item.fetch) return retry;
    const { service } = item.post;
    const rest = breaks.get(service) ?? limiter.remaining(siteUrlOf(item));
    breaks.set(service, rest);
    return Math.max(retry, rest);
  }

  /** What other jobs are at that this one must not do as well. */
  private othersOf(job: Job): Active[] {
    if (!job.options.skipDownloaded) return [];
    return [...this.active.values()].filter((a) => a.jobId !== job.id);
  }

  /** Whether one of the others is at this post or one of these files right now. */
  private isElsewhere(others: readonly Active[], item: Item): boolean {
    if (others.length === 0) return false;
    const post = postKey(item.post);
    const hashes = filesOf(item);
    return others.some((a) => a.post === post || a.hashes.some((h) => hashes.includes(h)));
  }

  /**
   * Whether another job saved this since the item was planned. The records and
   * the disk have the last word: it may be deleted again.
   */
  private async isThereByNow(job: Job, item: Item): Promise<boolean> {
    if (!job.options.skipDownloaded) return false;
    const { history } = this.deps;
    const since = (at: number | undefined) => at !== undefined && at >= job.createdAt;
    const post = postKey(item.post);
    if (item.kind !== 'file' && !since(this.gotPosts.get(post))) return false;
    // A file whose content nobody knows may be new.
    if (item.kind === 'zip' && item.entries.some((e) => e.source && !e.hash)) return false;
    // A file goes by itself; a text or an archive by all that is of the post.
    const hashes =
      item.kind === 'file'
        ? filesOf(item)
        : job.items.filter((i) => postKey(i.post) === post).flatMap(filesOf);
    if (hashes.length === 0 || !hashes.every((h) => since(this.gotFiles.get(h)))) return false;
    const known = await history.knownHashes(hashes).catch(() => new Set<string>());
    if (!hashes.every((h) => known.has(h))) return false;
    if (item.kind === 'file') return true;
    const texts = await history.savedTexts([post]).catch(() => new Map<string, string[]>());
    return textsOf(job.options).every((kind) => texts.get(post)?.includes(kind));
  }

  /**
   * Starts as many pending items as the concurrency setting allows. Files that
   * are only there for a limited time go first; the rest keep their order.
   */
  pump(): void {
    if (this.wakeTimer !== null) {
      this.clearTimer(this.wakeTimer);
      this.wakeTimer = null;
    }
    const concurrency = this.deps.settings().concurrency;
    const now = this.now();
    let nextWake = Number.POSITIVE_INFINITY;
    const open = this.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    // (Asked once each: thousands of files may be waiting.)
    const breaks = new Map<string, number>();
    for (const temporary of [true, false]) {
      for (const job of open) {
        const others = this.othersOf(job);
        for (const item of job.items) {
          if (this.active.size >= concurrency) break;
          if (item.status !== 'pending' || isTemporary(item) !== temporary) continue;
          if (this.isElsewhere(others, item)) continue;
          const wait = this.waitOf(item, now, breaks);
          if (wait > 0) {
            nextWake = Math.min(nextWake, now + wait);
            continue;
          }
          this.start(job, item);
        }
      }
    }
    if (Number.isFinite(nextWake) && this.active.size < concurrency) {
      this.wakeTimer = this.setTimer(
        () => {
          this.wakeTimer = null;
          this.pump();
        },
        Math.max(50, nextWake - now),
      );
    }
  }

  private start(job: Job, item: Item): void {
    item.status = 'active';
    item.error = undefined;
    if (job.status === 'queued') {
      job.status = 'running';
      job.startedAt ??= this.now();
    }
    const active = this.activate(job, item);
    this.deps.onChange();
    void this.run(job, item, active)
      .then(() => this.settle(job, item, active, null))
      .catch((error: unknown) => this.settle(job, item, active, error));
  }

  private activate(job: Job, item: Item): Active {
    const active: Active = {
      jobId: job.id,
      itemId: item.id,
      post: postKey(item.post),
      hashes: filesOf(item),
      abort: new AbortController(),
    };
    this.active.set(item.id + job.id, active);
    return active;
  }

  private async run(job: Job, item: Item, active: Active): Promise<void> {
    if (await this.isThereByNow(job, item)) {
      item.status = 'skipped';
      item.skipReason = 'duplicate';
      return;
    }
    const { signal } = active.abort;
    if (signal.aborted) throw abortError(signal);
    return item.kind === 'zip' ? this.runZip(job, item, active) : this.runSingle(job, item, active);
  }

  /** Re-attaches to a browser download that survived a restart. */
  private adopt(job: Job, item: FileItem, { id: downloadId, state: was }: DownloadSnapshot): void {
    const active = this.activate(job, item);
    active.downloadId = downloadId;
    void (async () => {
      if (was === 'in_progress')
        active.release = await this.deps.limiter.acquire(siteUrlOf(item), active.abort.signal);
      await this.finishFile(item, downloadId, active);
    })()
      .then(() => this.settle(job, item, active, null))
      .catch((error: unknown) => this.settle(job, item, active, error));
  }

  /**
   * Hands a file to the browser, unless the job was stopped before or while
   * the browser was starting it. The browser names the download only once the
   * server answers, which may take minutes: a stopped one is not waited for,
   * but taken back when its name comes.
   */
  private async startDownload(
    job: Job,
    item: Item,
    active: Active,
    options: Parameters<DownloadsPort['start']>[0],
  ): Promise<number> {
    const { signal } = active.abort;
    if (signal.aborted) throw abortError(signal);
    this.starting += 1;
    const named = this.deps.downloads
      .start(options)
      .then((id) => {
        // (At once: until it has its number it could be taken for a stray.)
        if (!signal.aborted) active.downloadId = id;
        return id;
      })
      .finally(() => (this.starting -= 1));
    try {
      return await untilAborted(named, signal);
    } catch (error) {
      if (signal.aborted)
        void named.then((id) => this.takeBack(job, item, id)).catch(() => undefined);
      throw error;
    }
  }

  /** Ends a download whose job was stopped before the browser named it. */
  private async takeBack(job: Job, item: Item, id: number): Promise<void> {
    const { downloads } = this.deps;
    await downloads.cancel(id).catch(() => undefined);
    const state = await downloads.get(id).catch(() => null);
    if (state?.state !== 'complete') return downloads.erase(id);
    // A small file may be on the disk already: then it counts as saved, unless
    // it was started once more meanwhile.
    if (item.kind !== 'file' || !['pending', 'cancelled'].includes(item.status)) return;
    await this.finishDownload(item, state);
    item.downloadId = id;
    item.status = 'done';
    this.recordDone(job, item);
    item.downloadId = undefined;
    this.checkFinished(job);
    this.changed();
  }

  /**
   * Ends downloads of this extension that belong to nothing in the queue: the
   * worker was stopped before the browser had named them, and they were started
   * once more, or cancelled, since.
   */
  async endStrays(): Promise<void> {
    // One that is just being started looks the same, and so do all of a queue
    // that is still to be read.
    if (this.starting > 0 || this.unread > 0) return;
    const { downloads } = this.deps;
    const running = await downloads.running();
    const ours = new Set([...this.active.values()].map((a) => a.downloadId));
    for (const id of running) {
      if (this.starting > 0 || ours.has(id)) continue;
      await downloads.cancel(id).catch(() => undefined);
      await downloads.erase(id).catch(() => undefined);
    }
  }

  /** A post that could not be read before: read it, and plan it in its place. */
  private async readPost(job: Job, item: PostItem, active: Active): Promise<void> {
    const { service, creatorId, postId } = item.post;
    const { signal } = active.abort;
    const post = await this.deps.client
      .getPost(service, creatorId, postId, signal)
      .catch((error: unknown) => {
        if ((error as { notFound?: boolean }).notFound) Object.assign(error!, { code: 'GONE' });
        throw error;
      });
    await this.nameCreator(job, job.refs, signal);
    const fileIndexes = job.picks?.[postKey(item.post)];
    await this.planPosts(job, [{ post, fileIndexes }], signal, item);
  }

  private async runSingle(job: Job, item: Exclude<Item, ZipItem>, active: Active): Promise<void> {
    const { limiter } = this.deps;
    if (item.kind === 'post') return this.readPost(job, item, active);
    if (item.kind === 'text') {
      if (item.fetch) {
        const text = await this.fetchText(item, active.abort.signal);
        if (text === null) {
          item.status = 'skipped';
          item.skipReason = 'empty';
          return;
        }
        item.text = text;
      }
      const object = await this.deps.textUrl(item.text, item.mime);
      try {
        const id = await this.startDownload(job, item, active, {
          url: object.url,
          filename: item.path,
          conflictAction: job.options.conflictAction,
        });
        item.downloadId = id;
        await this.finishDownload(item, await this.waitFor(id, item));
      } finally {
        object.revoke();
      }
      return;
    }

    if (this.knownGone(job, item, item.source, item.hash)) {
      if (!this.fallBackToThumbnail(job, item, 'No longer on the site')) {
        backToFullFile(item);
        item.status = 'skipped';
        item.skipReason = 'gone';
      }
      return;
    }

    let url = item.source.url;
    if (item.source.relay) {
      url = await this.relayUrl(item.post, item.source, item.attempts > 0, active.abort.signal);
      if (!url) {
        // A large file that is there for some weeks only: failed, so that it
        // is told of and tried again. (The link may come later.)
        if (!item.source.path)
          throw Object.assign(new Error('No download link'), { code: 'NO_LINK' });
        item.status = 'skipped';
        item.skipReason = 'no-relay';
        return;
      }
    }
    if (!url) throw new Error('No download link');
    active.release = await limiter.acquire(url, active.abort.signal);
    const id = await this.startDownload(job, item, active, {
      url,
      filename: item.path,
      conflictAction: job.options.conflictAction,
    });
    item.downloadId = id;
    this.persist(true);
    await this.finishFile(item, id, active);
  }

  /** Whether the file is remembered as gone, in a download that does not ask again. */
  private knownGone(job: Job, item: Item, source: FileSource, hash: string | null): boolean {
    // Temporary links say nothing lasting about a file.
    if (job.options.askAgain || item.askAgain || source.relay || !source.url) return false;
    return this.deps.gone.has(goneKey(item.post.service, hash, source.url));
  }

  /**
   * Waits for a file's download. The browser does not say what the server
   * answered, so after a failure the file's address is asked once: only a 404
   * or 410 from there counts as gone.
   */
  private async finishFile(item: FileItem, id: number, active: Active): Promise<void> {
    try {
      await this.finishDownload(item, await this.waitFor(id, item));
    } catch (error) {
      const { url, relay } = item.source;
      if (relay || !url || !MAY_BE_GONE.has((error as { code: string }).code)) throw error;
      // The transfer is over: its slot must not hold up the pacing.
      active.release?.();
      await this.deps.limiter.pace(url, active.abort.signal);
      const status = await this.deps.statusOf(url);
      if (status !== 404 && status !== 410) throw error;
      await this.remember(item.post, item.hash, url);
      throw Object.assign(new Error(`HTTP ${status}`), { code: 'GONE' });
    }
  }

  private async remember(post: PostRef, hash: string | null, url: string): Promise<void> {
    await this.deps.gone
      .add(goneKey(post.service, hash, url))
      .catch((error) => this.deps.log.warn('Could not remember a missing file', error));
  }

  /** A file asked for again that was there after all. */
  private forgetGone(job: Job, item: Item): void {
    if (!job.options.askAgain && !item.askAgain) return;
    const files =
      item.kind === 'file'
        ? [item]
        : item.kind === 'zip'
          ? item.entries.filter((e) => !item.missing?.includes(e.name))
          : [];
    for (const { source, hash } of files) {
      if (source && !source.relay && source.url)
        void this.deps.gone
          .delete(goneKey(item.post.service, hash, source.url))
          .catch(() => undefined);
    }
  }

  /** The text of a comments or announcements item, or null when there is none. */
  private async fetchText(item: TextItem, signal: AbortSignal): Promise<string | null> {
    const { client } = this.deps;
    const meta = item.meta ?? { title: item.post.postId, url: '', name: item.post.creatorId };
    if (item.fetch === 'comments') {
      const list = await client.getComments(
        item.post.service,
        item.post.creatorId,
        item.post.postId,
        signal,
      );
      return list.length > 0 ? commentsText(meta.title, meta.url, list) : null;
    }
    const list = await client.getAnnouncements(item.post.service, item.post.creatorId, signal);
    return list.length > 0 ? announcementsText(meta.name, list) : null;
  }

  /**
   * Puts failed files back in the queue once they have waited `afterMs`; each
   * file gets `max` such second chances. Servers that were down are often back
   * by then. Returns how many items were queued again.
   */
  autoRetry(afterMs: number, max: number): number {
    const now = this.now();
    let count = 0;
    // (Either way: the clock may have been set back.)
    const waited = (since: number) => Math.abs(now - since) >= afterMs;
    for (const job of this.jobs) {
      // The look-up of its posts failed: nothing else tries that again.
      if (job.status === 'failed' && job.request) {
        const tries = job.autoRetries ?? 0;
        if (job.gone || tries >= max || !waited(job.finishedAt!)) continue;
        job.autoRetries = tries + 1;
        job.status = 'resolving';
        job.finishedAt = undefined;
        job.error = undefined;
        void this.resolve(job);
        count += 1;
        continue;
      }
      if (job.status === 'paused' || job.status === 'cancelled' || job.status === 'resolving')
        continue;
      let any = false;
      for (const item of job.items) {
        // Asking again for a file that is gone is left to the user.
        if (item.status !== 'failed' || item.failedAt === undefined || item.gone) continue;
        if ((item.autoRetries ?? 0) >= max || !waited(item.failedAt)) continue;
        item.status = 'pending';
        item.attempts = 0;
        item.error = undefined;
        item.notBefore = undefined;
        item.failedAt = undefined;
        item.autoRetries = (item.autoRetries ?? 0) + 1;
        any = true;
        count += 1;
      }
      if (any && FINISHED.has(job.status)) {
        job.status = 'queued';
        job.finishedAt = undefined;
        job.error = undefined;
      }
    }
    if (count > 0) {
      this.deps.log.info(`Trying ${count} failed files or look-ups again automatically`);
      this.persist();
      this.changed();
      this.pump();
    }
    return count;
  }

  /**
   * Switches a file to its thumbnail when the full file cannot be had (its
   * media server is down or the file is gone), as the desktop app does.
   */
  private fallBackToThumbnail(job: Job, item: Item, reason: string, taken = pathsOf(job)): boolean {
    if (item.kind !== 'file' || item.fallback || !item.thumbnail) return false;
    if (!job.options.thumbnailFallback) return false;
    item.fallback = true;
    item.full = { source: item.source, hash: item.hash, path: item.path, label: item.label };
    item.source = { url: item.thumbnail, relay: false, path: item.source.path, name: item.label };
    item.hash = null;
    item.attempts = 0;
    item.status = 'pending';
    item.notBefore = undefined;
    item.error = undefined;
    const dot = item.path.lastIndexOf('.');
    const slash = item.path.lastIndexOf('/');
    const ext = item.thumbnail.match(/\.([a-z0-9]{2,5})(?:$|\?)/i)?.[1]?.toLowerCase() ?? 'jpg';
    const stem = dot > slash ? item.path.slice(0, dot) : item.path;
    item.path = freePath(job, `${stem}_preview.${ext}`, taken);
    item.label = item.path.slice(item.path.lastIndexOf('/') + 1);
    this.deps.log.warn(`Saving the thumbnail of ${item.label} instead`, reason);
    return true;
  }

  private async finishDownload(item: Item, state: DownloadSnapshot): Promise<void> {
    if (state.state === 'complete') {
      if (item.kind === 'file' && isWebPageFor(item.path, state.mime)) {
        await this.deps.downloads.removeFile(state.id).catch(() => undefined);
        item.bytes = 0;
        throw Object.assign(new Error(NOT_A_FILE), { code: 'SERVER_FAILED' });
      }
      item.bytes = item.totalBytes = Math.max(state.totalBytes, state.bytesReceived, item.bytes);
      return;
    }
    throw Object.assign(new Error(state.error ?? 'Download interrupted'), {
      code: state.error ?? 'FAILED',
    });
  }

  private async runZip(job: Job, item: ZipItem, active: Active): Promise<void> {
    const { limiter, log } = this.deps;
    const signal = active.abort.signal;
    active.release = await limiter.acquire(siteUrlOf(item), signal);

    // The names the archive will use, so its report can be matched to them.
    const names = uniqueNames(item.entries.map((e) => e.name));
    item.entries.forEach((entry, i) => (entry.name = names[i] as string));

    const entries: ZipSpec['entries'] = [];
    const noRelay = new Set<string>();
    // Left out of the archive, and listed beside it like the failed ones.
    const gone: ZipEntry[] = [];
    for (const entry of item.entries) {
      if (entry.text !== undefined) {
        entries.push({ name: entry.name, text: entry.text, category: entry.category });
        continue;
      }
      if (entry.source && this.knownGone(job, item, entry.source, entry.hash)) {
        gone.push(entry);
        continue;
      }
      let url = entry.source?.url ?? null;
      if (entry.source?.relay) {
        url = await this.relayUrl(item.post, entry.source, item.attempts > 0, signal);
        // (A large one that is there for some weeks only is listed as failed.)
        if (!url && entry.source.path) noRelay.add(entry.name);
      }
      entries.push({ name: entry.name, url: url ?? undefined, category: entry.category });
    }
    item.holds = undefined;

    const settings = this.deps.settings();
    const result = await this.deps.zip.run(
      {
        entries,
        maxPartBytes: job.options.zipMaxSizeMb * 1024 * 1024,
        separateOverBytes: job.options.zipSeparateOverMb * 1024 * 1024,
        maxRetries: settings.maxRetries,
      },
      {
        progress: (bytes) => {
          item.bytes = bytes;
          this.deps.onChange();
        },
      },
      signal,
    );

    const lost = new Set<string>();
    try {
      if (signal.aborted) throw abortError(signal);
      for (const { name, error } of result.failed) {
        const entry = item.entries.find((e) => e.name === name);
        const source = entry?.source;
        if (!GONE.test(error) || !source?.url || source.relay) continue;
        lost.add(name);
        await this.remember(item.post, entry!.hash, source.url);
      }
      // Nothing but the texts came, and not because the files are gone (the
      // server or the connection is down): trying again builds the archive.
      const left = new Set([...result.failed, ...result.deferred, ...gone].map((f) => f.name));
      const packed = item.entries.some((e) => e.source && !left.has(e.name));
      const down = result.failed.find((f) => !noRelay.has(f.name) && !GONE.test(f.error));
      if (down && !packed && (result.parts.length > 0 || result.deferred.length === 0))
        throw Object.assign(new Error(down.error), { code: 'ZIP_EMPTY' });
      const total = result.parts.length;
      item.parts = total;
      for (let i = 0; i < total; i++) {
        const part = result.parts[i] as (typeof result.parts)[number];
        const filename =
          total > 1 ? item.path.replace(/\.zip$/i, ` (part ${i + 1} of ${total}).zip`) : item.path;
        const id = await this.startDownload(job, item, active, {
          url: part.url,
          filename,
          conflictAction: job.options.conflictAction,
        });
        for (const name of part.names ?? []) (item.holds ??= {})[name] = id;
        await this.finishDownload(item, await this.waitFor(id, item));
      }
    } finally {
      for (const part of result.parts) part.revoke();
    }
    item.totalBytes = item.bytes = result.parts.reduce((sum, p) => sum + p.size, 0);
    item.missing = [...result.failed, ...result.deferred, ...gone].map((f) => f.name);
    if (result.failed.length)
      log.warn(
        `${result.failed.length} files missing from ${item.label}`,
        result.failed.map((f) => `${f.name}: ${f.error}`),
      );

    // Files too large for the archive are saved next to it, and those that
    // could not be fetched are listed there: to be seen, and tried again.
    const folder = item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : '';
    const archiveStem = (item.path.split('/').pop() as string).replace(/\.zip$/i, '');
    const taken = pathsOf(job);
    const beside = (name: string, source: FileSource, totalBytes: number): FileItem => {
      const entry = item.entries.find((e) => e.name === name) as ZipEntry;
      // (A folder more than the archive, which must not make it too long.)
      const path = sanitizePath(`${folder ? `${folder}/` : ''}${archiveStem}/${name}`);
      return {
        id: `${item.id}:${name}`,
        kind: 'file',
        post: item.post,
        label: name,
        // Long names can be the same once they are cut.
        path: freePath(job, path, taken),
        status: 'pending',
        attempts: 0,
        bytes: 0,
        totalBytes,
        source,
        hash: entry.hash,
        category: entry.category,
        thumbnail: entry.thumbnail,
      };
    };
    const extras = result.deferred.map(({ name, url, size }) => {
      const source = item.entries.find((e) => e.name === name)?.source;
      // A temporary link may have expired by its turn: a new one is asked for.
      return beside(name, source?.relay ? source : { url, relay: false, path: '', name }, size);
    });
    for (const { name } of result.failed) {
      const source = item.entries.find((e) => e.name === name)?.source;
      extras.push(beside(name, source ?? { url: null, relay: false, path: '', name }, 0));
    }
    // Each takes its thumbnail or is skipped when its turn comes.
    const later = gone.map((e) => beside(e.name, e.source!, 0));
    for (const [i, { name, error }] of result.failed.entries()) {
      const extra = extras[result.deferred.length + i] as FileItem;
      if (lost.has(name)) extra.gone = true;
      if (noRelay.has(name)) {
        extra.status = 'skipped';
        extra.skipReason = 'no-relay';
      } else if (!this.fallBackToThumbnail(job, extra, error, taken)) {
        extra.status = 'failed';
        extra.error = error;
        extra.failedAt = this.now();
      }
    }
    if (result.parts.length === 0) {
      if (
        extras.some((e) => e.status === 'failed') &&
        !extras.some((e) => e.status === 'pending')
      ) {
        const reason = (result.failed[0] as { error: string }).error;
        throw Object.assign(new Error(reason), { code: 'ZIP_EMPTY' });
      }
      item.status = 'skipped';
      item.skipReason = 'empty';
    }
    job.items.push(...extras, ...later);
  }

  private waitFor(downloadId: number, item: Item): Promise<DownloadSnapshot> {
    return new Promise<DownloadSnapshot>((resolve) => {
      this.waiters.set(downloadId, {
        resolve: (state) => {
          this.waiters.delete(downloadId);
          resolve(state);
        },
      });
      // The download may have finished before the listener was attached,
      // or be gone already (removed from the browser's list).
      void this.deps.downloads.get(downloadId).then(
        (state) => {
          if (!state) this.onDownloadErased(downloadId);
          else if (state.state !== 'in_progress') this.waiters.get(downloadId)?.resolve(state);
          else {
            item.bytes = state.bytesReceived;
            item.totalBytes = state.totalBytes;
          }
        },
        () => this.onDownloadErased(downloadId),
      );
    });
  }

  /**
   * A download removed from the browser's list while the engine waited on
   * it: without this its item would stay active for good and hold a slot.
   */
  onDownloadErased(id: number): void {
    this.waiters.get(id)?.resolve({
      id,
      state: 'interrupted',
      bytesReceived: 0,
      totalBytes: 0,
      error: 'USER_CANCELED',
    });
  }

  /** Feed from the browser's downloads.onChanged event. */
  onDownloadChanged(id: number, state: DownloadState | undefined, error?: string): void {
    const waiter = this.waiters.get(id);
    if (!waiter || !state || state === 'in_progress') return;
    // That is how it ended, also when it is taken off the list right after.
    this.waiters.delete(id);
    const end = { id, state, bytesReceived: 0, totalBytes: 0, error };
    void this.deps.downloads.get(id).then(
      (snapshot) => waiter.resolve(snapshot ?? end),
      () => waiter.resolve(end),
    );
  }

  /** Polls byte counts of running browser downloads (call every ~second). */
  async refreshProgress(): Promise<void> {
    let touched = false;
    for (const active of this.active.values()) {
      const job = this.get(active.jobId);
      const item = job?.items.find((i) => i.id === active.itemId);
      if (!item || item.kind === 'zip' || item.downloadId === undefined) continue;
      const state = await this.deps.downloads.get(item.downloadId).catch(() => null);
      if (!state) continue;
      item.bytes = state.bytesReceived;
      item.totalBytes = Math.max(state.totalBytes, 0);
      touched = true;
    }
    if (touched) this.deps.onChange();
  }

  private settle(job: Job, item: Item, active: Active, error: unknown): void {
    active.release?.();
    this.active.delete(item.id + job.id);
    const { log } = this.deps;

    if (error === null) {
      if (item.status === 'active') item.status = 'done';
      if (item.status === 'done') {
        this.recordDone(job, item);
        this.forgetGone(job, item);
      }
    } else if (job.status === 'cancelled') {
      item.status = 'cancelled';
    } else if (active.stopping || isAbortError(error)) {
      // Paused; or cancelled and tried again before this came to an end.
      item.status = 'pending';
    } else {
      const code = (error as { code?: string }).code ?? '';
      const message = error instanceof Error ? error.message : String(error);
      item.attempts += 1;
      // Chrome ends the download with a code, Firefox refuses it with words.
      if (code === 'USER_CANCELED' || /cancell?ed by the user/i.test(message)) {
        item.status = 'cancelled';
        item.error = 'Cancelled in the browser';
      } else if (
        FATAL_ERRORS.has(code) ||
        /invalid filename/i.test(message) ||
        item.attempts > this.deps.settings().maxRetries
      ) {
        // A file the server does not have, or one that kept failing: its
        // thumbnail is better than nothing. Disk errors are not the server's.
        const serverSide = !code.startsWith('FILE_') && !/invalid filename/i.test(message);
        if (!(serverSide && this.fallBackToThumbnail(job, item, message))) {
          backToFullFile(item);
          item.status = 'failed';
          item.error = message;
          item.failedAt = this.now();
          item.gone = code === 'GONE';
          log.warn(`Failed: ${item.label}`, message);
        }
      } else {
        // Network and server errors may be the site throttling us: slow
        // everyone down, and fetch relay links afresh in case they expired.
        if (code.startsWith('SERVER') || code.startsWith('NETWORK') || code === 'FAILED') {
          const url = item.kind === 'file' ? (item.source.url ?? siteUrlOf(item)) : siteUrlOf(item);
          this.deps.limiter.penalize(url, item.attempts - 1);
        }
        if (item.kind === 'file' && item.source.relay) this.relays.delete(postKey(item.post));
        item.status = 'pending';
        item.notBefore = this.now() + this.deps.limiter.backoff(item.attempts - 1);
        item.error = message;
        log.info(`Retrying ${item.label} (attempt ${item.attempts + 1})`, message);
      }
    }
    if (item.downloadId !== undefined && item.status !== 'done') {
      const id = item.downloadId;
      void this.deps.downloads.erase(id).catch(() => undefined);
    }
    item.downloadId = undefined;
    this.checkFinished(job);
    this.changed();
    this.pump();
  }

  private recordDone(job: Job, item: Item): void {
    // (A post read on a second try has its items in the job by now.)
    if (!this.deps.settings().recordHistory || item.kind === 'post') return;
    const at = this.now();
    const files: FileRecord[] = [];
    const downloadId = item.downloadId;
    // A thumbnail is not the file: its checksum is not on the disk for it.
    const thumbnail = (source?: FileSource) => Boolean(source?.url && isThumbnail(source.url));
    if (item.kind === 'file' && item.hash && !thumbnail(item.source))
      files.push({ hash: item.hash, post: postKey(item.post), path: item.path, at, downloadId });
    if (item.kind === 'zip') {
      const missing = new Set(item.missing);
      for (const entry of item.entries) {
        if (entry.hash && !missing.has(entry.name) && !thumbnail(entry.source)) {
          const zipDownloadId = item.holds?.[entry.name];
          files.push({
            hash: entry.hash,
            post: postKey(item.post),
            path: item.path,
            at,
            ...(zipDownloadId === undefined ? {} : { zipDownloadId }),
          });
        }
      }
    }
    const { service, creatorId, postId } = item.post;
    const ofPost = job.items.filter(
      ({ post }) =>
        post.postId === postId && post.creatorId === creatorId && post.service === service,
    );
    this.record(files, this.savedPosts(job, ofPost, at));
  }

  private record(files: FileRecord[], posts: PostRecord[]): void {
    for (const { hash, at } of files) this.gotFiles.set(hash, at);
    for (const { key, at } of posts) this.gotPosts.set(key, at);
    void this.deps.history
      .record(files, posts)
      .catch((error) => this.deps.log.warn('Could not record download', error));
  }

  /**
   * The posts of these items that count as downloaded: every item of theirs is
   * saved or skipped, none failed, cancelled or still to come.
   */
  private savedPosts(job: Job, items: readonly Item[], at: number): PostRecord[] {
    let coming: Set<string | null> | null = null;
    interface Of {
      saved: boolean;
      open: boolean;
      hashes: Set<string>;
      /** Planned from the post itself, not from what a list has of it. */
      full: boolean;
    }
    const posts = new Map<string, Of>();
    for (const item of items) {
      // (The announcements of a creator are no post.)
      if (!item.post.postId) continue;
      const key = postKey(item.post);
      const post = posts.get(key) ?? {
        saved: false,
        open: false,
        hashes: new Set(),
        full: true,
      };
      posts.set(key, post);
      for (const hash of filesOf(item)) post.hashes.add(hash);
      const duplicate = item.kind !== 'text' && item.skipReason === 'duplicate';
      if (item.status === 'done' || duplicate) post.saved = true;
      else if (item.status !== 'skipped') post.open = true;
      // A duplicate of a file the job has yet to get is not there yet.
      if (duplicate) {
        coming ??= comingHashes(job.items);
        if (filesOf(item).some((hash) => coming!.has(hash))) post.open = true;
      }
      if (item.list === 'unread' || this.standsIn(job, item)) post.open = true;
      if (item.list) post.full = false;
    }
    return [...posts]
      .filter(([, post]) => post.saved && !post.open)
      .map(([key, { full, hashes }]) => ({
        key,
        title: job.title,
        at,
        texts: full ? textsOf(job.options) : [],
        // (Some files picked by hand are not all of it.)
        ...(full && !job.picks?.[key]
          ? { whole: { hashes: [...hashes], took: tookOf(job.options) } }
          : {}),
      }));
  }

  /** Whether a thumbnail was saved where the file itself can still be had. */
  private standsIn(job: Job, item: Item): boolean {
    if (item.status !== 'done') return false;
    if (job.options.thumbnailsOnly && item.kind !== 'text') return true;
    const full = item.kind === 'file' ? item.full : undefined;
    if (!full?.source.url) return false;
    return !this.deps.gone.has(goneKey(item.post.service, full.hash, full.source.url));
  }

  private checkFinished(job: Job): void {
    if (job.status === 'resolving' || job.status === 'paused' || FINISHED.has(job.status)) return;
    if (job.items.some((i) => i.status === 'pending' || i.status === 'active')) return;
    const stats = computeStats(job.items);
    // Nothing came of it but what was cancelled: then it was cancelled.
    if (stats.cancelled > 0 && stats.done + stats.failed === 0) job.status = 'cancelled';
    else job.status = stats.failed > 0 && stats.done === 0 ? 'failed' : 'done';
    job.finishedAt = this.now();
    this.finalize(job);
  }

  private finalize(job: Job): void {
    this.speed.delete(job.id);
    const stats = computeStats(job.items);
    this.deps.log.info(
      `Finished "${job.title}": ${stats.done} saved, ${stats.failed} failed, ${stats.skipped} skipped`,
    );
    if (this.deps.settings().recordHistory && (job.items.length > 0 || job.error)) {
      // Also the posts none of whose items ran: all there already.
      const saved = this.savedPosts(job, job.items, this.now());
      if (saved.length > 0) this.record([], saved);
      const paths = job.items.filter((i) => i.status === 'done').map((i) => i.path);
      const entry: HistoryEntry = {
        id: job.id,
        title: job.title,
        subtitle: job.subtitle,
        creator: job.creator,
        mode: job.options.mode,
        status: job.status as HistoryEntry['status'],
        createdAt: job.createdAt,
        startedAt: job.startedAt ?? null,
        finishedAt: job.finishedAt as number,
        postCount: job.postCount,
        files: { done: stats.done, failed: stats.failed, skipped: stats.skipped },
        bytes: stats.bytes,
        folder: commonFolder(paths),
        firstFile: paths[0],
        refs: job.refs,
        ...(job.asked ? { asked: job.asked } : {}),
        ...(job.picks ? { picks: job.picks } : {}),
        errors: job.items
          .filter((i) => i.status === 'failed')
          .slice(0, 25)
          .map((i) => `${i.label}: ${i.error ?? ''}`),
      };
      void this.deps.history
        .add(entry)
        .catch((error) => this.deps.log.warn('Could not save history', error));
    }
    this.deps.onJobFinished(job);
  }

  // ---------------------------------------------------------------- relay

  private async relayUrl(
    post: PostRef,
    source: FileSource,
    again: boolean,
    signal: AbortSignal,
  ): Promise<string | null> {
    // The link the site's answer had, while it works. After a failure the post
    // page is asked first, which may have a newer one.
    const given = () => (source.url && isLiveRelay(source.url, this.now()) ? source.url : null);
    if (!again && given()) return given();
    const key = postKey(post);
    let cached = this.relays.get(key);
    if (!cached || this.now() - cached.at > RELAY_TTL_MS) {
      // Not tied to one item's signal: other files of the post wait on it too.
      const index = this.deps.client.getRelayIndex(post.service, post.creatorId, post.postId);
      cached = { index, at: this.now() };
      this.relays.set(key, cached);
      index.catch(() => {
        if (this.relays.get(key)?.index === index) this.relays.delete(key);
      });
    }
    const index = await untilAborted(cached.index, signal);
    return findRelay(index, source, this.now())?.url ?? given();
  }

  // -------------------------------------------------------------- actions

  async act(jobId: string, action: JobAction): Promise<void> {
    const job = this.get(jobId);
    if (!job) return;
    switch (action) {
      case 'pause':
        if (FINISHED.has(job.status)) return;
        job.status = 'paused';
        this.stopActive(job);
        this.resolving.get(job.id)?.abort();
        break;
      case 'resume':
        if (job.status !== 'paused') return;
        job.status = job.request ? 'resolving' : 'queued';
        if (job.request) void this.resolve(job);
        // The last file may have been settled while the job was paused.
        else this.checkFinished(job);
        break;
      case 'cancel':
        if (FINISHED.has(job.status)) return;
        this.resolving.get(job.id)?.abort();
        job.status = 'cancelled';
        for (const item of job.items) if (item.status === 'pending') item.status = 'cancelled';
        this.stopActive(job);
        job.finishedAt = this.now();
        this.finalize(job);
        break;
      case 'retry':
        // (It is looking them up right now.)
        if (job.status === 'resolving') return;
        {
          const again = job.items.filter(
            (i) => i.status === 'failed' || i.status === 'cancelled' || i.skipReason === 'gone',
          );
          // Nothing to try again would leave it waiting for ever.
          if (again.length === 0 && !job.request) return;
          for (const item of again) {
            backToFullFile(item);
            item.status = 'pending';
            item.attempts = 0;
            item.error = undefined;
            item.skipReason = undefined;
            item.notBefore = undefined;
            item.gone = undefined;
            item.askAgain = true;
          }
        }
        job.status = job.request ? 'resolving' : 'queued';
        job.finishedAt = undefined;
        job.error = undefined;
        if (job.request) void this.resolve(job);
        break;
      case 'remove':
        if (!FINISHED.has(job.status)) {
          this.resolving.get(job.id)?.abort();
          job.status = 'cancelled';
          this.stopActive(job);
        }
        this.jobs = this.jobs.filter((j) => j.id !== jobId);
        break;
    }
    this.changed();
    this.persist(true);
    this.pump();
  }

  async actAll(action: 'pause' | 'resume'): Promise<void> {
    for (const job of [...this.jobs]) await this.act(job.id, action);
  }

  clearFinished(): void {
    this.jobs = this.jobs.filter((j) => !FINISHED.has(j.status));
    this.changed();
    this.persist(true);
  }

  private stopActive(job: Job): void {
    for (const active of this.active.values()) {
      if (active.jobId !== job.id) continue;
      active.stopping = true;
      active.abort.abort(abortError());
      const id = active.downloadId;
      if (id !== undefined) {
        void this.deps.downloads.cancel(id).catch(() => undefined);
        this.waiters.get(id)?.resolve({
          id,
          state: 'interrupted',
          bytesReceived: 0,
          totalBytes: 0,
          error: 'USER_CANCELED',
        });
      }
    }
  }
}

/** Gives up a thumbnail that was not saved: trying again starts from the full file. */
function backToFullFile(item: Item): void {
  if (item.kind !== 'file' || !item.full) return;
  Object.assign(item, item.full);
  item.full = undefined;
  item.fallback = false;
}

/** The paths the items use, or go back to when a thumbnail is given up. */
const pathsOf = ({ items }: Pick<Job, 'items'>) =>
  new Set(
    items
      .flatMap((i) => (i.kind === 'file' && i.full ? [i.path, i.full.path] : [i.path]))
      .map((path) => path.toLowerCase()),
  );

/**
 * The path, numbered when another file of the job has it. Only where files
 * replace what is there: else the browser keeps both by itself.
 */
function freePath(job: Job, path: string, taken = pathsOf(job)): string {
  if (job.options.conflictAction !== 'overwrite') return path;
  const start = path.lastIndexOf('/') + 1;
  const dot = path.lastIndexOf('.');
  const end = dot > start ? dot : path.length;
  let free = path;
  for (let n = 2; taken.has(free.toLowerCase()); n++)
    free = `${path.slice(0, end)} (${n})${path.slice(end)}`;
  taken.add(free.toLowerCase());
  return free;
}

/** The deepest folder shared by every path, for "open folder" hints. */
export function commonFolder(paths: readonly string[]): string {
  if (paths.length === 0) return '';
  const split = paths.map((p) => p.split('/').slice(0, -1));
  const first = split[0] as string[];
  let depth = first.length;
  for (const parts of split) {
    let i = 0;
    while (i < depth && parts[i] === first[i]) i++;
    depth = i;
  }
  return first.slice(0, depth).join('/');
}
