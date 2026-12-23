import { goneKey, type GoneFiles } from '../gone';
import type { Logger } from '../log';
import { abortError, isAbortError, type Release, type SiteLimiter } from '../net/limiter';
import type { PawchiveClient } from '../pawchive/client';
import { findRelay, type RelayIndex } from '../pawchive/relay';
import type { Post } from '../pawchive/types';
import type { FileRecord, HistoryEntry, PostRecord } from '../storage/db';
import { postKey } from '../storage/db';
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
} from './plan';
import { creatorPosts } from './creator';
import type {
  CreatorInfo,
  TextItem,
  FileItem,
  FileSource,
  ZipEntry,
  Item,
  Job,
  JobRequest,
  JobStatus,
  JobSummary,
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
  ): Promise<Omit<ZipResult, 'parts'> & { parts: Array<ObjectUrl & { size: number }> }>;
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
    record(files: FileRecord[], posts: PostRecord[]): Promise<void>;
    add(entry: HistoryEntry): Promise<void>;
  };
  log: Logger;
  onChange(): void;
  onJobFinished(job: Job): void;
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
  private wakeTimer: unknown = null;
  private saveTimer: unknown = null;
  private saveDue = 0;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly newId: () => string;
  private loaded = false;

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
    this.jobs = await this.deps.store.load().catch((error) => {
      this.deps.log.error('Could not load saved jobs', error);
      return [];
    });
    for (const job of this.jobs) {
      if (job.status === 'resolving') {
        void this.resolve(job);
        continue;
      }
      for (const item of job.items) {
        if (item.status !== 'active') continue;
        if (item.kind === 'file' && item.downloadId !== undefined) {
          const snapshot = await this.deps.downloads.get(item.downloadId).catch(() => null);
          // Finished meanwhile, it still has to be looked at and recorded.
          if (snapshot && snapshot.state !== 'interrupted') {
            this.adopt(job, item, snapshot);
            continue;
          }
        }
        // Whatever was in flight when the browser stopped us starts over.
        item.status = 'pending';
        item.downloadId = undefined;
      }
      this.checkFinished(job);
    }
    this.persist();
    this.pump();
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
    const delay = soon ? 200 : 1000;
    if (this.saveTimer !== null) {
      if (!soon || this.saveDue <= this.now() + delay) return;
      this.clearTimer(this.saveTimer);
    }
    const save = () => {
      this.saveTimer = null;
      void this.deps.store
        .save(this.jobs)
        .catch((error) => this.deps.log.warn('Could not save jobs', error));
    };
    this.saveDue = this.now() + delay;
    this.saveTimer = this.setTimer(save, delay);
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
    };

    if (request.kind === 'posts') {
      job.creator = request.creator ?? null;
      job.title = request.title ?? request.posts[0]?.post.title ?? 'Posts';
      job.subtitle = job.creator?.name ?? '';
      await this.planPosts(
        job,
        request.posts.map((p) => ({ post: p.post, fileIndexes: p.fileIndexes })),
      );
      job.status = 'queued';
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
    if (job.status === 'resolving') void this.resolve(job);
    else {
      this.checkFinished(job);
      this.pump();
    }
    return job.id;
  }

  private async planPosts(
    job: Job,
    posts: Array<{ post: Post; fileIndexes?: number[] }>,
    signal?: AbortSignal,
  ): Promise<void> {
    const known = job.options.skipDownloaded
      ? await this.deps.history
          .knownHashes(hashesOf(posts.map((p) => p.post)))
          .catch(() => new Set<string>())
      : new Set<string>();
    // Paused or cancelled meanwhile: nothing of this look-up may count.
    signal?.throwIfAborted();
    const now = new Date(this.now());
    const planned = new Set(job.refs.map((r) => `${r.service}:${r.creatorId}:${r.postId}`));
    const ids = new Set(job.items.map((i) => i.id));
    const taken = pathsOf(job);
    for (const { post, fileIndexes } of posts) {
      // A post asked for twice is saved once.
      const ref = `${post.service}:${post.creatorId}:${post.id}`;
      if (planned.has(ref)) continue;
      planned.add(ref);
      const items = planPost(post, job.creator, job.options, fileIndexes, known, now);
      // Posts of two sites or services can share an id; their items must not.
      for (const item of items) {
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
      job.refs.push({ service: post.service, creatorId: post.creatorId, postId: post.id });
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
    if (!request || request.kind === 'posts') return;
    const controller = new AbortController();
    this.resolving.set(job.id, controller);
    const { client, log } = this.deps;
    try {
      let posts: Post[] = [];
      if (request.kind === 'refs') {
        job.scan = { pages: 0, posts: 0, matched: 0 };
        const creators = new Map<string, CreatorInfo>();
        let lastError: unknown = null;
        for (const ref of request.refs) {
          try {
            posts.push(
              await client.getPost(ref.service, ref.creatorId, ref.postId, controller.signal),
            );
          } catch (error) {
            if (controller.signal.aborted) throw error;
            lastError = error;
            log.warn(`Could not load post ${ref.postId}`, error);
          }
          job.scan.posts += 1;
          job.scan.matched = posts.length;
          this.deps.onChange();
        }
        // None could be loaded (offline, the site down): fail and keep the
        // request, so Retry looks them up again. Finishing as "nothing found"
        // would lose them, such as new posts of a watched creator.
        if (posts.length === 0 && lastError !== null) throw lastError;
        const ids = new Set(posts.map((p) => `${p.service}:${p.creatorId}`));
        if (ids.size === 1 && posts[0] && !job.creator) {
          const first = posts[0];
          const creator = await client
            .getCreator(first.service, first.creatorId, controller.signal)
            .catch(() => null);
          if (creator)
            creators.set(`${first.service}:${first.creatorId}`, {
              service: creator.service,
              id: creator.id,
              name: creator.name,
            });
          job.creator = creators.values().next().value ?? null;
        }
        if (posts.length === 1 && posts[0] && !request.title)
          job.title = posts[0].title || posts[0].id;
      } else {
        const creator = await client
          .getCreator(request.service, request.creatorId, controller.signal)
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
        posts = await creatorPosts(client, request, {
          signal: controller.signal,
          onProgress: (progress) => {
            job.scan = {
              pages: progress.pages,
              posts: progress.posts,
              matched: 0,
            };
            this.deps.onChange();
          },
        });
        job.scan.matched = posts.length;
      }
      job.subtitle =
        job.creator?.name && job.creator.name !== job.title ? job.creator.name : job.subtitle;
      await this.planPosts(
        job,
        posts.map((post) => ({ post })),
        controller.signal,
      );
      delete job.request;
      if (posts.length === 0) {
        job.error = 'nothing-found';
      }
      job.status = 'queued';
      log.info(`Resolved "${job.title}": ${posts.length} posts, ${job.items.length} items`);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      job.status = 'failed';
      job.error = error instanceof Error ? error.message : String(error);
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

  // ----------------------------------------------------------- scheduling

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
    for (const temporary of [true, false]) {
      for (const job of open) {
        for (const item of job.items) {
          if (this.active.size >= concurrency) break;
          if (item.status !== 'pending' || isTemporary(item) !== temporary) continue;
          if (item.notBefore && item.notBefore > now) {
            nextWake = Math.min(nextWake, item.notBefore);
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
    const active: Active = { jobId: job.id, itemId: item.id, abort: new AbortController() };
    this.active.set(item.id + job.id, active);
    this.deps.onChange();
    const run =
      item.kind === 'zip' ? this.runZip(job, item, active) : this.runSingle(job, item, active);
    void run
      .then(() => this.settle(job, item, active, null))
      .catch((error: unknown) => this.settle(job, item, active, error));
  }

  /** Re-attaches to a browser download that survived a restart. */
  private adopt(job: Job, item: FileItem, { id: downloadId, state: was }: DownloadSnapshot): void {
    const active: Active = {
      jobId: job.id,
      itemId: item.id,
      abort: new AbortController(),
      downloadId,
    };
    this.active.set(item.id + job.id, active);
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
   * the browser was starting it: then the download is taken back.
   */
  private async startDownload(
    active: Active,
    options: Parameters<DownloadsPort['start']>[0],
  ): Promise<number> {
    const { signal } = active.abort;
    if (signal.aborted) throw abortError(signal);
    const id = await this.deps.downloads.start(options);
    if (signal.aborted) {
      await this.deps.downloads.cancel(id).catch(() => undefined);
      const state = await this.deps.downloads.get(id).catch(() => null);
      // A small file may be on the disk already: then it counts as saved.
      if (state?.state !== 'complete') {
        void this.deps.downloads.erase(id).catch(() => undefined);
        throw abortError(signal);
      }
    }
    active.downloadId = id;
    return id;
  }

  private async runSingle(job: Job, item: Exclude<Item, ZipItem>, active: Active): Promise<void> {
    const { limiter } = this.deps;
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
        const id = await this.startDownload(active, {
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
      url = await this.relayUrl(item.post, item.source, active.abort.signal);
      if (!url) {
        item.status = 'skipped';
        item.skipReason = 'no-relay';
        return;
      }
    }
    if (!url) throw new Error('No download link');
    active.release = await limiter.acquire(url, active.abort.signal);
    const id = await this.startDownload(active, {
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
    return this.deps.gone.has(goneKey(hash, source.url));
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
      await this.remember(item.hash, url);
      throw Object.assign(new Error(`HTTP ${status}`), { code: 'GONE' });
    }
  }

  private async remember(hash: string | null, url: string): Promise<void> {
    await this.deps.gone
      .add(goneKey(hash, url))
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
        void this.deps.gone.delete(goneKey(hash, source.url)).catch(() => undefined);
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
    for (const job of this.jobs) {
      if (job.status === 'paused' || job.status === 'cancelled' || job.status === 'resolving')
        continue;
      let any = false;
      for (const item of job.items) {
        // Asking again for a file that is gone is left to the user.
        if (item.status !== 'failed' || item.failedAt === undefined || item.gone) continue;
        if ((item.autoRetries ?? 0) >= max || now - item.failedAt < afterMs) continue;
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
      this.deps.log.info(`Trying ${count} failed files again automatically`);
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
        url = await this.relayUrl(item.post, entry.source, signal);
        if (!url) noRelay.add(entry.name);
      }
      entries.push({ name: entry.name, url: url ?? undefined, category: entry.category });
    }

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

    try {
      if (signal.aborted) throw abortError(signal);
      const total = result.parts.length;
      item.parts = total;
      for (let i = 0; i < total; i++) {
        const part = result.parts[i] as ObjectUrl & { size: number };
        const filename =
          total > 1 ? item.path.replace(/\.zip$/i, ` (part ${i + 1} of ${total}).zip`) : item.path;
        const id = await this.startDownload(active, {
          url: part.url,
          filename,
          conflictAction: job.options.conflictAction,
        });
        await this.finishDownload(item, await this.waitFor(id, item));
      }
    } finally {
      for (const part of result.parts) part.revoke();
    }
    item.totalBytes = item.bytes = result.parts.reduce((sum, p) => sum + p.size, 0);
    item.missing = [...result.failed, ...result.deferred, ...gone].map((f) => f.name);
    const lost = new Set<string>();
    for (const { name, error } of result.failed) {
      const entry = item.entries.find((e) => e.name === name);
      const source = entry?.source;
      if (!GONE.test(error) || !source?.url || source.relay) continue;
      lost.add(name);
      await this.remember(entry!.hash, source.url);
    }
    if (result.failed.length)
      log.warn(
        `${result.failed.length} files missing from ${item.label}`,
        result.failed.map((f) => `${f.name}: ${f.error}`),
      );

    // Files too large for the archive are saved next to it, and those that
    // could not be fetched are listed there: to be seen, and tried again.
    const folder = item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : '';
    const archiveStem = (item.path.split('/').pop() as string).replace(/\.zip$/i, '');
    const beside = (name: string, source: FileSource, totalBytes: number): FileItem => {
      const entry = item.entries.find((e) => e.name === name) as ZipEntry;
      return {
        id: `${item.id}:${name}`,
        kind: 'file',
        post: item.post,
        label: name,
        path: `${folder ? `${folder}/` : ''}${archiveStem}/${name}`,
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
    const extras = result.deferred.map(({ name, url, size }) =>
      beside(name, { url, relay: false, path: '', name }, size),
    );
    // Nothing at all came, and not because the files are gone (the server or the
    // connection is down): trying again builds the archive, not single files.
    const down = result.failed.find((f) => !noRelay.has(f.name) && !GONE.test(f.error));
    if (down && result.parts.length === 0 && extras.length === 0)
      throw Object.assign(new Error(down.error), { code: 'ZIP_EMPTY' });
    for (const { name } of result.failed) {
      const source = item.entries.find((e) => e.name === name)?.source;
      extras.push(beside(name, source ?? { url: null, relay: false, path: '', name }, 0));
    }
    // A thumbnail must not take the name of any other file beside the archive.
    const taken = pathsOf({ items: [...job.items, ...extras] });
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
    // Each takes its thumbnail or is skipped when its turn comes.
    job.items.push(...extras, ...gone.map((e) => beside(e.name, e.source!, 0)));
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
    void this.deps.downloads.get(id).then((snapshot) => {
      waiter.resolve(snapshot ?? { id, state, bytesReceived: 0, totalBytes: 0, error });
    });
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
      if (code === 'USER_CANCELED') {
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
    if (!this.deps.settings().recordHistory) return;
    const at = this.now();
    const files: FileRecord[] = [];
    const downloadId = item.downloadId;
    if (item.kind === 'file' && item.hash)
      files.push({ hash: item.hash, post: postKey(item.post), path: item.path, at, downloadId });
    if (item.kind === 'zip') {
      const missing = new Set(item.missing);
      for (const entry of item.entries) {
        if (entry.hash && !missing.has(entry.name))
          files.push({
            hash: entry.hash,
            post: postKey(item.post),
            path: item.path,
            at,
            downloadId,
          });
      }
    }
    void this.deps.history
      .record(files, [{ key: postKey(item.post), title: job.title, at }])
      .catch((error) => this.deps.log.warn('Could not record download', error));
  }

  private checkFinished(job: Job): void {
    if (job.status === 'resolving' || job.status === 'paused' || FINISHED.has(job.status)) return;
    if (job.items.some((i) => i.status === 'pending' || i.status === 'active')) return;
    const stats = computeStats(job.items);
    job.status = stats.failed > 0 && stats.done === 0 ? 'failed' : 'done';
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
    source: { path: string; name: string },
    signal: AbortSignal,
  ): Promise<string | null> {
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
    if (signal.aborted) throw abortError(signal);
    const index = await cached.index;
    return findRelay(index, source, this.now())?.url ?? null;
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
        if (job.request) {
          job.status = 'resolving';
          job.error = undefined;
          job.finishedAt = undefined;
          void this.resolve(job);
          break;
        }
        for (const item of job.items) {
          if (
            item.status === 'failed' ||
            item.status === 'cancelled' ||
            item.skipReason === 'gone'
          ) {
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
        job.status = 'queued';
        job.finishedAt = undefined;
        job.error = undefined;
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
