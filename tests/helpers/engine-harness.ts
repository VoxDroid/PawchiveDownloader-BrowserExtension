import { vi } from 'vitest';
import { GoneFiles, type GoneFile } from '../../src/lib/gone';
import { DownloadEngine, type DownloadSnapshot, type EngineDeps } from '../../src/lib/jobs/engine';
import type { Job } from '../../src/lib/jobs/types';
import { SiteLimiter } from '../../src/lib/net/limiter';
import type { PawchiveClient } from '../../src/lib/pawchive/client';
import type { Announcement, Comment } from '../../src/lib/pawchive/types';
import type { RelayIndex } from '../../src/lib/pawchive/relay';
import type { Post } from '../../src/lib/pawchive/types';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings';
import { FILE_CATEGORIES } from '../../src/lib/pawchive/normalize';
import type { FileRecord, HistoryEntry, PostRecord, Whole } from '../../src/lib/storage/db';

export interface FakeDownload {
  id: number;
  url: string;
  filename: string;
  state: DownloadSnapshot['state'];
  error?: string;
  bytes: number;
  mime?: string;
}

/** Stands in for browser.downloads; tests decide when transfers end. */
export class FakeDownloads {
  readonly all: FakeDownload[] = [];
  erased: number[] = [];
  cancelled: number[] = [];
  removedFiles: number[] = [];
  failStart: string | null = null;
  engine!: DownloadEngine;
  private nextId = 1;

  readonly port = {
    start: vi.fn(async ({ url, filename }: { url: string; filename: string }) => {
      if (this.failStart) throw new Error(this.failStart);
      const download: FakeDownload = {
        id: this.nextId++,
        url,
        filename,
        state: 'in_progress',
        bytes: 0,
      };
      this.all.push(download);
      return download.id;
    }),
    cancel: async (id: number) => {
      this.cancelled.push(id);
      const d = this.find(id);
      if (d) {
        d.state = 'interrupted';
        d.error = 'USER_CANCELED';
      }
    },
    erase: async (id: number) => {
      this.erased.push(id);
    },
    removeFile: async (id: number) => {
      this.removedFiles.push(id);
    },
    running: async () => this.running.map((d) => d.id),
    get: async (id: number): Promise<DownloadSnapshot | null> => {
      const d = this.find(id);
      return d
        ? {
            id,
            state: d.state,
            bytesReceived: d.bytes,
            totalBytes: d.bytes,
            error: d.error,
            mime: d.mime,
          }
        : null;
    },
  };

  find(id: number): FakeDownload | undefined {
    return this.all.find((d) => d.id === id);
  }

  get running(): FakeDownload[] {
    return this.all.filter((d) => d.state === 'in_progress');
  }

  finish(id: number, bytes = 100): void {
    const d = this.find(id);
    if (!d) throw new Error(`no download ${id}`);
    d.state = 'complete';
    d.bytes = bytes;
    this.engine.onDownloadChanged(id, 'complete');
  }

  fail(id: number, error: string): void {
    const d = this.find(id);
    if (!d) throw new Error(`no download ${id}`);
    d.state = 'interrupted';
    d.error = error;
    this.engine.onDownloadChanged(id, 'interrupted', error);
  }

  /** Removed from the browser's list, as "Remove from list" does. */
  remove(id: number): void {
    const index = this.all.findIndex((d) => d.id === id);
    if (index >= 0) this.all.splice(index, 1);
    this.engine.onDownloadErased(id);
  }

  finishAll(): void {
    for (const d of this.running) this.finish(d.id);
  }
}

const ALL = [...FILE_CATEGORIES, 'text', 'html', 'metadata', 'links', 'comments'];

export interface HarnessOptions {
  settings?: Partial<Settings>;
  known?: string[];
  /** Keys of the posts read in full, of which everything was taken, or what. */
  whole?: string[];
  took?: Partial<Whole>;
  /** The kinds of text saved with them; all when left out. */
  texts?: string[];
  /** What was downloaded is known from then on, as it is outside of a test. */
  remembers?: boolean;
  saved?: Job[];
  posts?: Post[];
  relay?: RelayIndex;
  creatorName?: string;
  comments?: Comment[];
  announcements?: Announcement[];
  /** False: what is saved is not kept, which takes long with thousands of files. */
  keepSaved?: boolean;
  /** Replaces single dependencies, for example a store that cannot be read. */
  deps?: Partial<EngineDeps>;
}

export function createHarness(options: HarnessOptions = {}) {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...options.settings };
  const downloads = new FakeDownloads();
  let saved: Job[] = options.saved ?? [];
  const history: HistoryEntry[] = [];
  const recorded: string[] = [];
  const records: FileRecord[] = [];
  const postRecords: PostRecord[] = [];
  const revoked: string[] = [];
  let ids = 1;
  const posts = options.posts ?? [];

  const client = {
    getPost: vi.fn(async (_s: string, _c: string, postId: string) => {
      const post = posts.find((p) => p.id === postId);
      if (!post) throw new Error(`HTTP 404 ${postId}`);
      return post;
    }),
    getCreator: vi.fn(async (service: string, id: string) => ({
      service,
      id,
      name: options.creatorName ?? 'Histy',
      publicId: null,
      url: '',
      iconUrl: '',
      bannerUrl: '',
      updated: null,
    })),
    getAllCreatorPosts: vi.fn(
      async (
        _s: string,
        _c: string,
        o: {
          onProgress?: (p: { pages: number; posts: number; offset: number }, page: Post[]) => void;
          stopWhen?: (page: Post[]) => boolean;
        } = {},
      ) => {
        o.onProgress?.({ pages: 1, posts: posts.length, offset: 0 }, posts);
        o.stopWhen?.(posts);
        return posts;
      },
    ),
    getRelayIndex: vi.fn(async () => options.relay ?? { byPath: new Map(), byName: new Map() }),
    getComments: vi.fn(async () => options.comments ?? []),
    getAnnouncements: vi.fn(async () => options.announcements ?? []),
  };

  const zip = {
    run: vi.fn(async () => ({
      parts: [{ url: 'blob:zip-1', size: 4096, revoke: () => revoked.push('blob:zip-1') }],
      failed: [] as Array<{ name: string; error: string }>,
      deferred: [] as Array<{ name: string; url: string; size: number }>,
    })),
  };

  const gone = new GoneFiles({
    getValue: async () => goneList,
    setValue: async (list) => {
      goneList = list;
    },
  });
  let goneList: GoneFile[] = [];
  const statusOf = vi.fn(async (_url: string): Promise<number | null> => null);
  const onFinished = vi.fn();
  const onUnsaved = vi.fn();
  const limiter = new SiteLimiter({
    maxActive: 5,
    minIntervalMs: 0,
    policy: { resumeSpreadMs: 0, minCooldownMs: 10, backoffBaseMs: 10, backoffCapMs: 40 },
  });
  const deps: EngineDeps = {
    client: client as unknown as PawchiveClient,
    limiter,
    downloads: downloads.port,
    zip: zip as unknown as EngineDeps['zip'],
    textUrl: async (text: string) => ({
      url: `data:text/plain,${encodeURIComponent(text.slice(0, 10))}`,
      revoke: () => revoked.push('text'),
    }),
    settings: () => settings,
    gone,
    statusOf,
    store: {
      load: async () => structuredClone(saved),
      save: async (jobs) => {
        if (options.keepSaved !== false) saved = structuredClone(jobs);
      },
    },
    history: {
      knownHashes: async (hashes) =>
        new Set(
          hashes.filter(
            (h) => options.known?.includes(h) || (options.remembers && recorded.includes(h)),
          ),
        ),
      savedTexts: async (keys) =>
        new Map([
          ...keys
            .filter((k) => options.whole?.includes(k))
            .map((k) => [k, options.texts ?? ALL] as const),
          ...(options.remembers ? postRecords.map((p) => [p.key, p.texts!] as const) : []),
        ]),
      wholePosts: async (keys) =>
        new Map(
          keys
            .filter((k) => options.whole?.includes(k))
            .map((k) => [k, { hashes: [], took: ALL, ...options.took }]),
        ),
      record: async (files, posts) => {
        recorded.push(...files.map((f) => f.hash));
        records.push(...files);
        postRecords.push(...posts);
      },
      add: async (entry) => {
        history.push(entry);
      },
    },
    log: {
      debug() {},
      info() {},
      warn() {},
      error() {},
      scope() {
        return this;
      },
    },
    onChange: () => undefined,
    onJobFinished: onFinished,
    onUnsaved,
    newId: () => `job-${ids++}`,
    ...options.deps,
  };
  const engine = new DownloadEngine(deps);
  downloads.engine = engine;
  return {
    engine,
    downloads,
    client,
    zip,
    history,
    recorded,
    records,
    postRecords,
    revoked,
    limiter,
    settings,
    onFinished,
    onUnsaved,
    gone,
    statusOf,
    goneList: () => goneList,
    saved: () => saved,
  };
}

/** Lets pending promises and zero-delay timers run. */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await vi.advanceTimersByTimeAsync(0);
  }
}
