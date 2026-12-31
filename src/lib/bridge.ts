/**
 * The bridge to the Pawchive Downloader desktop app (docs/BRIDGE.md in the app
 * repository). The app listens on 127.0.0.1 only, on the first free port of
 * 49517 to 49519, accepts requests from browser-extension origins only, and
 * needs the token it handed out when the user paired with a six-digit code.
 *
 * Any program can listen on those ports. From 2.5.0 on the app proves in its
 * hello that it knows the token, and only then is the token sent to it.
 *
 * Jobs are sent in the app's own JobRequest shape, which is the extension's
 * with its services qualified the same way (`patreon@kemono`), so the app
 * downloads exactly what the extension would have.
 */
import type { CreatorRequest } from './jobs/creator';
import type { JobOptions, JobRequest, JobSummary, PostRef } from './jobs/types';
import { isAbortError } from './net/limiter';
import { isBrief } from './pawchive/normalize';
import { siteOfService } from './pawchive/sites';
import { postKey } from './storage/db';

export const BRIDGE_PORTS: readonly number[] = [49517, 49518, 49519];
/** How long to wait for the app before deciding it is not running. */
export const BRIDGE_TIMEOUT_MS = 1500;
/** How long the app may take to put a download in its queue. */
export const QUEUE_TIMEOUT_MS = 10_000;
/** Posts named per job, well within the 2 MB the app reads. */
export const REFS_PER_JOB = 5000;
/** So much of whole posts goes into one job, for the same limit. */
export const REQUEST_BYTES = 1_500_000;

/** Whether this is at least version 2.`minor`; anything unclear is older. */
function atLeast2(version: string | null, minor: number): boolean {
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= minor);
}

/**
 * Whether the app picks out a tag's posts itself (2.5.0 and later). An older
 * one ignores `tag` and would download the whole creator.
 */
export const appReadsTags = (version: string | null): boolean => atLeast2(version, 5);

/**
 * Whether the app downloads the large files Pawchive has for some weeks only
 * (2.7.0 and later). An older one does not see them, and numbers the other
 * files of such a post differently.
 */
export const appTakesTemporary = (version: string | null): boolean => atLeast2(version, 7);

/** Favorites named per call, well within the 2 MB the app reads. */
export const FAVORITES_PER_CALL = 500;

/** A post or creator as `POST /v1/favorites` takes it. */
export interface AppFavorite {
  service: string;
  creatorId: string;
  postId: string | null;
  title: string;
}

export interface BridgeState {
  token: string | null;
  port: number | null;
  appVersion: string | null;
  pairedAt: number | null;
  /** The paired app gives proofs, so one that does not is not it. */
  proofs: boolean;
}

export const EMPTY_BRIDGE: BridgeState = {
  token: null,
  port: null,
  appVersion: null,
  pairedAt: null,
  proofs: false,
};

export interface BridgeStatus {
  /** The app answered on one of its ports. */
  running: boolean;
  /** The app accepts this extension's token. */
  paired: boolean;
  port: number | null;
  version: string | null;
  /** What the app says it can do beyond its version (`features` of its hello). */
  features: string[];
}

/** A job of the app's queue, as `GET /v1/jobs` lists it. */
export type AppJobSummary = JobSummary & { folder?: string; browseUrl?: string | null };

export type AppJobAction = 'pause' | 'resume' | 'cancel' | 'retry';

export class BridgeError extends Error {
  constructor(
    readonly code:
      | 'not-running'
      | 'not-paired'
      | 'bad-code'
      | 'forbidden'
      | 'http'
      | 'network'
      | 'unknown-action'
      | 'tag-list'
      | 'tag-app'
      /** The app is too old for the large files that are there for some weeks. */
      | 'large-app'
      /** The app is too old for files picked in posts it reads itself. */
      | 'picks-app'
      /** The app cannot do this yet (see its `features`). */
      | 'unwatch-app'
      | 'favorites-app'
      | 'crowded'
      /** It is not known whether the app took a download. */
      | 'unsure',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'BridgeError';
  }
}

/** The app's job options: the extension's, with thumbnails-only as its own mode. */
export function toAppOptions(options: Partial<JobOptions> | undefined): Record<string, unknown> {
  const o = options ?? {};
  const out: Record<string, unknown> = {};
  if (o.thumbnailsOnly) out.mode = 'thumbnails';
  else if (o.mode) out.mode = o.mode;
  if (o.categories) out.categories = o.categories;
  if (o.saveContent) out.saveContent = o.saveContent;
  if (o.saveMetadata !== undefined) out.saveMetadata = o.saveMetadata;
  if (o.saveComments !== undefined) out.saveComments = o.saveComments;
  if (o.saveAnnouncements !== undefined) out.saveAnnouncements = o.saveAnnouncements;
  if (o.previewOnly) out.previewOnly = o.previewOnly;
  if (o.skipDownloaded !== undefined) out.skipDownloaded = o.skipDownloaded;
  return out;
}

/**
 * The request as the app reads it. The shapes already match; only the options
 * are translated, and fields the app does not know are left out.
 */
export function toAppRequest(request: JobRequest): Record<string, unknown> {
  const options = toAppOptions(request.options);
  switch (request.kind) {
    case 'posts':
      return {
        kind: 'posts',
        title: request.title ?? null,
        creator: request.creator ?? null,
        posts: request.posts.map((p) => ({
          post: p.post,
          ...(p.fileIndexes ? { fileIndexes: p.fileIndexes } : {}),
        })),
        options,
      };
    case 'refs':
      return {
        kind: 'refs',
        title: request.title ?? null,
        creator: request.creator ?? null,
        refs: request.refs,
        ...(request.picks && Object.keys(request.picks).length > 0 ? { picks: request.picks } : {}),
        options,
      };
    case 'creator':
      return {
        kind: 'creator',
        service: request.service,
        creatorId: request.creatorId,
        query: request.query ?? null,
        ...(request.tag ? { tag: request.tag } : {}),
        ...(request.postIds ? { postIds: request.postIds } : {}),
        since: request.since ?? null,
        options,
      };
  }
}

type PostsRequest = Extract<JobRequest, { kind: 'posts' }>;
/** `large`: the app is too old to get the large temporary files there may be. */
type SentJob = { jobId: string; duplicate: boolean; large?: boolean };

/** Whether the app reads Pawchive posts itself for this, which have such files. */
function readByApp(request: JobRequest): boolean {
  if (request.kind === 'creator') return siteOfService(request.service) === 'pawchive';
  return (
    request.kind === 'refs' && request.refs.some((r) => siteOfService(r.service) === 'pawchive')
  );
}

/**
 * Whether files are picked by their number in Pawchive posts the app reads
 * itself. Without the posts at hand nobody knows whether those have large
 * files, which an older app does not count: the numbers would name other files.
 */
function picksByNumber(request: JobRequest): boolean {
  return (
    request.kind === 'refs' &&
    request.refs.some(
      (ref) => request.picks?.[postKey(ref)] && siteOfService(ref.service) === 'pawchive',
    )
  );
}

/** An app that answered on a port. */
interface FoundApp {
  port: number;
  version: string;
  /** Whether it gives proofs. */
  proves: boolean;
  /** Whether it knows this browser's token. */
  paired: boolean;
  features: string[];
}

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return hex(new Uint8Array(digest));
}

/** The posts in groups small enough for the app to read. */
function bySize(posts: PostsRequest['posts']): PostsRequest['posts'][] {
  const encoder = new TextEncoder();
  const parts: PostsRequest['posts'][] = [[]];
  let size = 0;
  for (const post of posts) {
    const bytes = encoder.encode(JSON.stringify(post)).length + 1;
    if (size + bytes > REQUEST_BYTES && size > 0) {
      parts.push([]);
      size = 0;
    }
    (parts.at(-1) as PostsRequest['posts']).push(post);
    size += bytes;
  }
  return parts;
}

/** An answer read in full; `body` is undefined where it is not JSON. */
interface Answer {
  status: number;
  ok: boolean;
  body: unknown;
}

export interface BridgeDeps {
  fetch: typeof fetch;
  load: () => Promise<BridgeState>;
  save: (state: BridgeState) => Promise<void>;
  /** The creator's name and the posts a request means, read from the site. */
  list: (request: CreatorRequest) => Promise<{ name: string; refs: PostRef[] }>;
  timeoutMs?: number;
  queueTimeoutMs?: number;
}

export class AppBridge {
  private readonly timeoutMs: number;
  private readonly queueTimeoutMs: number;
  /** The version of the app the last call went to. */
  private calledVersion: string | null = null;

  constructor(private readonly deps: BridgeDeps) {
    this.timeoutMs = deps.timeoutMs ?? BRIDGE_TIMEOUT_MS;
    this.queueTimeoutMs = deps.queueTimeoutMs ?? QUEUE_TIMEOUT_MS;
  }

  /** One request with its whole answer: a program that never ends one is given up, too. */
  private async request(
    port: number,
    path: string,
    init: { method?: 'GET' | 'POST'; token?: string | null; body?: unknown } = {},
    timeoutMs = this.timeoutMs,
  ): Promise<Answer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {};
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const response = await this.deps.fetch(`http://127.0.0.1:${port}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
      });
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        // Left undefined.
      }
      return { status: response.status, ok: response.ok, body };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The app's answer to a hello on one port, or null when nothing (or something else) answers. */
  private async hello(
    port: number,
    path: string,
    token: string | null,
  ): Promise<{
    version?: unknown;
    paired?: unknown;
    proofs?: unknown;
    features?: unknown;
  } | null> {
    try {
      const response = await this.request(port, path, { token });
      if (!response.ok) return null;
      const body = response.body as {
        app?: string;
        version?: unknown;
        paired?: unknown;
        proofs?: unknown;
        features?: unknown;
      };
      return body.app === 'Pawchive Downloader' ? body : null;
    } catch {
      return null;
    }
  }

  /**
   * Asks a port who is there, without the token: an app that gives proofs shows
   * with one that it has this browser's pairing.
   */
  private async probe(port: number, token: string | null): Promise<FoundApp | null> {
    const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
    const body = await this.hello(port, `/v1/hello?nonce=${nonce}`, null);
    if (!body) return null;
    const features = Array.isArray(body.features)
      ? body.features.filter((f): f is string => typeof f === 'string')
      : [];
    const app = { port, version: String(body.version ?? ''), features };
    const { proofs } = body;
    if (!Array.isArray(proofs)) return { ...app, proves: false, paired: false };
    const paired =
      token !== null && proofs.includes(await sha256(`${nonce}:${port}:${await sha256(token)}`));
    return { ...app, proves: true, paired };
  }

  /**
   * The app to talk to, trying the port used last first: the one that proves to
   * know this browser; else one too old for proofs that takes the token; else
   * whichever answered.
   */
  private async find(state: BridgeState): Promise<FoundApp | null> {
    const { token } = state;
    const last = state.port;
    // One that gave proofs, or is new enough for them, always gives them.
    const proofs = state.proofs || (token !== null && appReadsTags(state.appVersion ?? ''));
    const rounds = last ? [[last], BRIDGE_PORTS.filter((p) => p !== last)] : [[...BRIDGE_PORTS]];
    const answered: FoundApp[] = [];
    for (const ports of rounds) {
      const apps = (await Promise.all(ports.map((port) => this.probe(port, token)))).filter(
        // Once proofs came, an app without them is not the one paired with.
        (app): app is FoundApp => app !== null && (app.proves || !proofs),
      );
      answered.push(...apps);
      if (!token) {
        if (apps.length > 0) break;
        continue;
      }
      const proven = apps.find((app) => app.paired);
      if (proven) return proven;
    }
    // An app older than 2.5.0 only says when it is shown the token: asked
    // last, when none on any port could prove itself.
    for (const app of token ? answered.filter((a) => !a.proves) : []) {
      const body = await this.hello(app.port, '/v1/hello', token);
      if (body?.paired === true) return { ...app, paired: true };
    }
    return answered[0] ?? null;
  }

  /**
   * Finds the app, and remembers where it is and what it can: only of the one
   * paired with, as any program can answer on these ports.
   */
  private async locate(state: BridgeState): Promise<FoundApp | null> {
    const found = await this.find(state);
    if (!found?.paired) return found;
    const { port, version } = found;
    const proofs = state.proofs || found.proves;
    if (port !== state.port || version !== state.appVersion || proofs !== state.proofs) {
      // Read again: the pairing may have been changed while the app was asked.
      const now = await this.deps.load();
      if (now.token === state.token)
        await this.deps.save({ ...now, port, appVersion: version, proofs });
    }
    return found;
  }

  async status(): Promise<BridgeStatus> {
    const state = await this.deps.load();
    const app = await this.locate(state);
    if (!app) {
      const version = state.appVersion;
      return { running: false, paired: false, port: null, version, features: [] };
    }
    const { paired, port, version, features } = app;
    return { running: true, paired, port, version, features };
  }

  /**
   * Pairs with the code the app shows in Settings > Browser extension. Whoever
   * gets the code can have the pairing, and the app that shows it runs. So when
   * a second program answers in its name, neither gets the code.
   */
  async pair(code: string, name: string): Promise<BridgeStatus> {
    const apps = (await Promise.all(BRIDGE_PORTS.map((port) => this.probe(port, null)))).filter(
      (app) => app !== null,
    );
    const app = apps[0];
    if (!app) throw new BridgeError('not-running');
    if (apps.length > 1) throw new BridgeError('crowded');
    const response = await this.request(app.port, '/v1/pair', {
      method: 'POST',
      body: { code: code.replace(/\D/g, ''), name },
    });
    if (response.status === 401) throw new BridgeError('bad-code');
    if (response.status === 403) throw new BridgeError('forbidden');
    if (!response.ok) throw new BridgeError('http', `HTTP ${response.status}`);
    const { token } = (response.body ?? {}) as { token?: string };
    if (!token) throw new BridgeError('http', 'No token in the answer');
    await this.deps.save({
      ...(await this.deps.load()),
      token,
      port: app.port,
      appVersion: app.version,
      pairedAt: Date.now(),
      proofs: app.proves,
    });
    const { port, version, features } = app;
    return { running: true, paired: true, port, version, features };
  }

  /** Forgets the pairing here, and asks the app to forget it too. */
  async unpair(): Promise<void> {
    const state = await this.deps.load();
    if (state.token && state.port !== null) {
      // Best effort: a closed app keeps the entry until it is removed there.
      const app = await this.find(state);
      if (app?.paired) {
        await this.request(app.port, '/v1/unpair', { method: 'POST', token: state.token }).catch(
          () => null,
        );
      }
    }
    await this.deps.save({ ...EMPTY_BRIDGE });
  }

  /**
   * Says hello while paired, so the app can show this browser as connected.
   * Cheap and local; does nothing when not paired.
   */
  async checkIn(): Promise<void> {
    const state = await this.deps.load();
    if (!state.token) return;
    const app = await this.locate(state).catch(() => null);
    // Asking for a proof does not say who asks; the token does. (An older app
    // was shown it while it was looked for.)
    if (app?.paired && app.proves) await this.hello(app.port, '/v1/hello', state.token);
  }

  /** Calls the app with the token, once it has shown to be the one paired with. */
  private async authed(
    path: string,
    init: { method?: 'GET' | 'POST'; body?: unknown } = {},
    /** It puts a download in the queue, which must not be in two places. */
    queues = false,
    time = queues ? this.queueTimeoutMs : this.timeoutMs,
  ): Promise<Answer> {
    /** The token shown last: the pairing may change while the app is asked. */
    let shown: string | null = null;
    const call = async () => {
      const state = await this.deps.load();
      if (!state.token) throw new BridgeError('not-paired');
      const app = await this.locate(state);
      if (!app) throw new BridgeError('not-running');
      // The token stays here: this may be another program, or another's app.
      if (!app.paired) throw new BridgeError('not-paired');
      shown = state.token;
      this.calledVersion = app.version;
      return this.request(app.port, path, { ...init, token: shown }, time);
    };
    // Once more when the line breaks: the app may have started on another port.
    const response = await call().catch((error: unknown) => {
      if (error instanceof BridgeError) throw error;
      // It had its time, and may have taken the download.
      if (queues && isAbortError(error)) throw new BridgeError('unsure');
      return call().catch((again: unknown) => {
        if (queues) throw new BridgeError('unsure');
        throw again instanceof BridgeError ? again : new BridgeError('network');
      });
    });
    if (response.status === 401) {
      // The app forgot this browser (removed in its Settings): forget the
      // pairing here too, so the options page offers to pair again.
      const now = await this.deps.load();
      if (now.token === shown)
        await this.deps.save({ ...now, token: null, pairedAt: null, proofs: false });
      throw new BridgeError('not-paired');
    }
    if (response.status === 403) throw new BridgeError('forbidden');
    if (response.status === 400) throw new BridgeError('unknown-action');
    if (!response.ok) throw new BridgeError('http', `HTTP ${response.status}`);
    return response;
  }

  /** Queues a download in the app. */
  async send(request: JobRequest): Promise<SentJob> {
    if (request.kind === 'posts' && request.posts.length > 0) return this.sendPosts(request);
    if (request.kind === 'refs' && Object.keys(request.picks ?? {}).length > 0) {
      const { paired, version } = await this.status();
      if (paired && picksByNumber(request) && !appTakesTemporary(version))
        throw new BridgeError('large-app');
      // Before 2.5.0 it passes over the picks and takes the posts whole.
      // (The same versions that read tags take picks.)
      if (paired && !appReadsTags(version)) throw new BridgeError('picks-app');
    }
    const sent = await this.sendRead(request);
    const old = !appTakesTemporary(this.calledVersion);
    return readByApp(request) && old ? { ...sent, large: true } : sent;
  }

  /** A request whose posts the app reads itself. */
  private async sendRead(request: JobRequest): Promise<SentJob> {
    if (request.kind === 'creator' && request.tag) {
      const status = await this.status();
      if (!status.running) throw new BridgeError('not-running');
      if (!status.paired) throw new BridgeError('not-paired');
      if (!appReadsTags(status.version)) return this.sendByPost(request);
    }
    return this.queue(request);
  }

  /**
   * Posts the app reads itself: a list has not the whole of them. An app older
   * than 2.5.0 cannot be told which files were picked, so it gets those posts
   * whole, as many as it takes at a time.
   */
  private async sendPosts(request: PostsRequest): Promise<SentJob> {
    const app = await this.status();
    if (!app.running) throw new BridgeError('not-running');
    const { title, creator, posts, options } = request;
    // An app that does not know such files would leave them out, and take the
    // picked numbers for other files.
    const large = posts.some((p) => p.post.files.some(isBrief));
    if (large && !appTakesTemporary(app.version)) throw new BridgeError('large-app');
    // (The same versions that read tags take picks.)
    if (!appReadsTags(app.version) && posts.some((p) => p.fileIndexes))
      return this.queueAll(bySize(posts).map((part) => ({ ...request, posts: part })));
    const parts: JobRequest[] = [];
    for (let from = 0; from < posts.length; from += REFS_PER_JOB) {
      const refs: PostRef[] = [];
      const picks: Record<string, number[]> = {};
      for (const { post, fileIndexes } of posts.slice(from, from + REFS_PER_JOB)) {
        const ref = { service: post.service, creatorId: post.creatorId, postId: post.id };
        refs.push(ref);
        if (fileIndexes) picks[postKey(ref)] = fileIndexes;
      }
      parts.push({ kind: 'refs', title, creator, refs, picks, options });
    }
    return this.queueAll(parts);
  }

  /** One job after the other; together they are a duplicate only if all are. */
  private async queueAll(parts: readonly JobRequest[]): Promise<SentJob> {
    const results: SentJob[] = [];
    for (const part of parts) {
      const sent = await this.queue(part).catch((error: unknown) => {
        // The app has some of it already: this is not for the browser any more.
        throw results.length > 0 ? new BridgeError('unsure') : error;
      });
      results.push(sent);
    }
    return { jobId: results[0]!.jobId, duplicate: results.every((r) => r.duplicate) };
  }

  /** A tag's posts named one by one, for an app that would take them all. */
  private async sendByPost(request: CreatorRequest): Promise<SentJob> {
    const found = await this.deps.list(request).catch(() => null);
    if (!found || found.refs.length === 0) throw new BridgeError('tag-list');
    const { service, creatorId: id } = request;
    const parts: JobRequest[] = [];
    for (let from = 0; from < found.refs.length; from += REFS_PER_JOB) {
      parts.push({
        kind: 'refs',
        title: `${found.name} #${request.tag}`,
        creator: { service, id, name: found.name },
        refs: found.refs.slice(from, from + REFS_PER_JOB),
        options: request.options,
      });
    }
    return this.queueAll(parts);
  }

  private async queue(request: JobRequest): Promise<SentJob> {
    const init = { method: 'POST', body: toAppRequest(request) } as const;
    const answer = await this.authed('/v1/jobs', init, true);
    const body = (answer.body ?? {}) as { jobId?: string; duplicate?: boolean };
    if (!body.jobId) throw new BridgeError('unsure');
    return { jobId: body.jobId, duplicate: body.duplicate === true };
  }

  /** The app's download queue. */
  async jobs(): Promise<AppJobSummary[]> {
    const { body } = await this.authed('/v1/jobs');
    return Array.isArray(body) ? (body as AppJobSummary[]) : [];
  }

  async act(jobId: string, action: AppJobAction): Promise<void> {
    await this.authed(`/v1/jobs/${encodeURIComponent(jobId)}/${action}`, { method: 'POST' });
  }

  /**
   * Adds a creator, or one tag of theirs, to the app's watchlist; false when it
   * was already there. An app that does not read `tag` would follow the whole
   * creator, so it is not told at all. `at` is when this was chosen (epoch ms),
   * for a change that waited.
   */
  async watch(
    service: string,
    creatorId: string,
    name: string,
    tag?: string,
    at?: number,
  ): Promise<boolean> {
    if (tag) {
      const status = await this.status();
      if (!status.running) throw new BridgeError('not-running');
      if (!status.paired) throw new BridgeError('not-paired');
      if (!appReadsTags(status.version)) throw new BridgeError('tag-app');
    }
    const response = await this.authed('/v1/watch', {
      method: 'POST',
      body: { service, creatorId, name, ...(tag ? { tag } : {}), at },
    });
    return (response.body as { added?: boolean } | undefined)?.added === true;
  }

  /** The running app, when it says it can do this. */
  private async able(feature: string, otherwise: 'unwatch-app' | 'favorites-app'): Promise<void> {
    const status = await this.status();
    if (!status.running) throw new BridgeError('not-running');
    if (!status.paired) throw new BridgeError('not-paired');
    if (!status.features.includes(feature)) throw new BridgeError(otherwise);
  }

  /**
   * Stops following a creator, or one tag of theirs, in the app. With `at`, the
   * app keeps one that was added there after that time.
   */
  async unwatch(service: string, creatorId: string, tag?: string, at?: number): Promise<boolean> {
    await this.able('unwatch', 'unwatch-app');
    const response = await this.authed('/v1/unwatch', {
      method: 'POST',
      body: { service, creatorId, ...(tag ? { tag } : {}), at },
    });
    return (response.body as { removed?: boolean } | undefined)?.removed === true;
  }

  /**
   * Adds posts and creators to the app's favorites: how many were new there,
   * and how many it left out because it does not accept them.
   */
  async addFavorites(
    favorites: readonly AppFavorite[],
  ): Promise<{ added: number; skipped: number }> {
    await this.able('favorites', 'favorites-app');
    let added = 0;
    let skipped = 0;
    for (let from = 0; from < favorites.length; from += FAVORITES_PER_CALL) {
      const init = {
        method: 'POST',
        body: { favorites: favorites.slice(from, from + FAVORITES_PER_CALL) },
      } as const;
      // As long as a download gets: given up early and sent again, what the
      // first call added would count as there already.
      const response = await this.authed('/v1/favorites', init, false, this.queueTimeoutMs);
      const body = response.body as { added?: unknown; skipped?: unknown } | undefined;
      added += Number(body?.added ?? 0) || 0;
      skipped += Number(body?.skipped ?? 0) || 0;
    }
    return { added, skipped };
  }
}
