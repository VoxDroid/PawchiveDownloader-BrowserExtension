import {
  abortError,
  isTransientStatus,
  SiteLimiter,
  systemClock,
  type Clock,
} from '../net/limiter';
import {
  isRawPost,
  normalizeAnnouncement,
  normalizeComment,
  normalizeCreator,
  normalizeCreatorEntry,
  normalizeLinkedAccount,
  normalizePost,
  tagsOf,
} from './normalize';
import { parseRelayLinks, type RelayIndex } from './relay';
import { siteOfService, type Site } from './sites';
import type {
  Announcement,
  Comment,
  Creator,
  CreatorEntry,
  LinkedAccount,
  Post,
  RawAnnouncement,
  RawComment,
  RawCreatorEntry,
  RawPost,
  RawProfile,
  Service,
} from './types';
import { apiUrls, PAGE_SIZE, pageUrls } from './urls';

const defined = <T>(value: T | null): value is T => value !== null;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
    /** No answer within the time limit. */
    readonly timedOut = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  get notFound(): boolean {
    return this.status === 404;
  }

  /** No answer at all: offline, or the server is unreachable. */
  get unreachable(): boolean {
    return this.status === 0;
  }
}

export interface ClientOptions {
  fetch?: typeof fetch;
  limiter?: SiteLimiter;
  clock?: Clock;
  /** Attempts for network errors and 5xx answers (rate limits do not count). */
  maxRetries?: number;
  /**
   * Attempts when the server cannot be reached at all. A page someone is
   * looking at sets 1, to say so within seconds instead of waiting for the
   * network as downloads do.
   */
  maxNetworkRetries?: number;
  /** Rate-limited answers one request may receive before it fails. */
  maxRateLimitRetries?: number;
  /**
   * How long one attempt may take, answer included, before it counts as a
   * network failure. A site that never answers would otherwise hold a page
   * or a download for ever.
   */
  timeoutMs?: number;
  /**
   * Whether an attempt that ran out of time is made again. A page someone is
   * looking at says so at once instead, with a button to try again.
   */
  retryTimeouts?: boolean;
  /** Minimum gap between two API calls, in ms. */
  minIntervalMs?: number;
  onRetry?: (info: { url: string; attempt: number; delayMs: number; reason: string }) => void;
}

/**
 * Whether a list entry may be one of the tag's posts. Where an entry has tags,
 * they decide, so a site that ignores `tag` does not hand over everything; one
 * without any is taken as the site sent it. Case is ignored.
 */
function mayHaveTag(post: RawPost, tag: string): boolean {
  const tags = tagsOf(post.tags);
  const wanted = tag.toLowerCase();
  return tags.length === 0 || tags.some((t) => t.toLowerCase() === wanted);
}

export interface CreatorScanProgress {
  pages: number;
  posts: number;
  offset: number;
}

/**
 * Small client for the JSON API that Pawchive, Kemono and Coomer share. The
 * sites serve JSON only to requests that ask for `text/css`, which is what
 * their own front end sends. Services carry their site (`patreon@kemono`), and
 * every request goes to that site.
 */
export class PawchiveClient {
  readonly limiter: SiteLimiter;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly maxRetries: number;
  private readonly maxNetworkRetries: number;
  private readonly maxRateLimitRetries: number;
  private readonly timeoutMs: number;
  private readonly retryTimeouts: boolean;
  private readonly minIntervalMs: number;
  private readonly onRetry?: ClientOptions['onRetry'];
  private nextCallAt = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: ClientOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.clock = options.clock ?? systemClock;
    this.limiter = options.limiter ?? new SiteLimiter({ clock: this.clock });
    this.maxRetries = Math.max(0, options.maxRetries ?? 4);
    this.maxNetworkRetries = Math.max(0, options.maxNetworkRetries ?? this.maxRetries);
    this.maxRateLimitRetries = Math.max(0, options.maxRateLimitRetries ?? 8);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 120_000);
    this.retryTimeouts = options.retryTimeouts ?? true;
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 250);
    this.onRetry = options.onRetry;
  }

  async getPost(
    service: Service,
    creatorId: string,
    postId: string,
    signal?: AbortSignal,
  ): Promise<Post> {
    const raw = await this.json<RawPost | { post: RawPost }>(
      apiUrls.post(service, creatorId, postId),
      signal,
    );
    // Kemono wraps the post in { post }, Pawchive returns it bare; accept both.
    const post = raw && typeof raw === 'object' && 'post' in raw && raw.post ? raw.post : raw;
    if (!isRawPost(post)) {
      throw new ApiError('Unexpected post response', 200, apiUrls.post(service, creatorId, postId));
    }
    return normalizePost(post, siteOfService(service));
  }

  async getCreator(service: Service, creatorId: string, signal?: AbortSignal): Promise<Creator> {
    const url = apiUrls.profile(service, creatorId);
    const raw = await this.json<RawProfile>(url, signal);
    try {
      return normalizeCreator(raw, siteOfService(service), { service, id: creatorId });
    } catch {
      throw new ApiError('Unexpected profile response', 200, url);
    }
  }

  /** Comments under a post, oldest first as the site sends them. */
  async getComments(
    service: Service,
    creatorId: string,
    postId: string,
    signal?: AbortSignal,
  ): Promise<Comment[]> {
    try {
      const raw = await this.json<RawComment[]>(
        apiUrls.comments(service, creatorId, postId),
        signal,
      );
      return Array.isArray(raw) ? raw.map(normalizeComment).filter(defined) : [];
    } catch (error) {
      // Posts without comments answer 404 on some sites.
      if (error instanceof ApiError && error.notFound) return [];
      throw error;
    }
  }

  async getAnnouncements(
    service: Service,
    creatorId: string,
    signal?: AbortSignal,
  ): Promise<Announcement[]> {
    try {
      const raw = await this.json<RawAnnouncement[]>(
        apiUrls.announcements(service, creatorId),
        signal,
      );
      return Array.isArray(raw) ? raw.map(normalizeAnnouncement).filter(defined) : [];
    } catch (error) {
      if (error instanceof ApiError && error.notFound) return [];
      throw error;
    }
  }

  /** The creator's accounts on other services, as the site links them. */
  async getLinkedAccounts(
    service: Service,
    creatorId: string,
    signal?: AbortSignal,
  ): Promise<LinkedAccount[]> {
    const site = siteOfService(service);
    try {
      const raw = await this.json<Array<{ id: string; service: string; name?: string }>>(
        apiUrls.linked(service, creatorId),
        signal,
      );
      if (!Array.isArray(raw)) return [];
      const seen = new Set<string>();
      return raw
        .map((r) => normalizeLinkedAccount(r, site))
        .filter(defined)
        .filter((a) => !seen.has(`${a.service}:${a.id}`) && seen.add(`${a.service}:${a.id}`));
    } catch (error) {
      if (error instanceof ApiError && error.notFound) return [];
      throw error;
    }
  }

  /** Every creator on a site (tens of thousands; cache it). */
  async getCreatorList(site: Site, signal?: AbortSignal): Promise<CreatorEntry[]> {
    const raw = await this.json<RawCreatorEntry[]>(apiUrls.creators(site), signal);
    if (!Array.isArray(raw))
      throw new ApiError('Unexpected creator list', 200, apiUrls.creators(site));
    return raw.map((r) => normalizeCreatorEntry(r, site)).filter(defined);
  }

  /** A page of posts, and how many entries the site sent (paging goes by those). */
  async getCreatorPage(
    service: Service,
    creatorId: string,
    offset = 0,
    query: string | null = null,
    signal?: AbortSignal,
    tag: string | null = null,
  ): Promise<{ posts: Post[]; sent: number }> {
    const url = apiUrls.creatorPosts(service, creatorId, offset, query, tag);
    const raw = await this.json<RawPost[]>(url, signal);
    if (!Array.isArray(raw)) throw new ApiError('Unexpected posts response', 200, url);
    const site = siteOfService(service);
    // A broken entry is left out; the rest of the page still counts.
    const posts = raw
      .filter(isRawPost)
      .filter((p) => !tag || mayHaveTag(p, tag))
      .map((p) => normalizePost(p, site));
    return { posts, sent: raw.length };
  }

  /** Every post of a creator, newest first, fetched page by page. */
  async getAllCreatorPosts(
    service: Service,
    creatorId: string,
    options: {
      query?: string | null;
      /** Only posts with this tag. */
      tag?: string | null;
      signal?: AbortSignal;
      maxPosts?: number;
      onProgress?: (progress: CreatorScanProgress, page: Post[]) => void;
      /** Stop early once this returns true for a page (e.g. reached known posts). */
      stopWhen?: (page: Post[]) => boolean;
    } = {},
  ): Promise<Post[]> {
    const posts: Post[] = [];
    const seen = new Set<string>();
    const maxPosts = options.maxPosts ?? Number.POSITIVE_INFINITY;
    let offset = 0;
    let pages = 0;
    for (;;) {
      const { posts: page, sent } = await this.getCreatorPage(
        service,
        creatorId,
        offset,
        options.query ?? null,
        options.signal,
        options.tag ?? null,
      );
      pages += 1;
      const before = posts.length;
      for (const post of page) {
        if (seen.has(post.id)) continue;
        seen.add(post.id);
        posts.push(post);
      }
      options.onProgress?.({ pages, posts: posts.length, offset }, page);
      if (sent < PAGE_SIZE || posts.length >= maxPosts || options.stopWhen?.(page)) break;
      // The same posts again: the site does not turn the page.
      if (page.length > 0 && posts.length === before) break;
      offset += PAGE_SIZE;
    }
    return posts.slice(0, maxPosts);
  }

  async getRecentPosts(
    offset = 0,
    query: string | null = null,
    signal?: AbortSignal,
    site: Site = 'pawchive',
  ): Promise<Post[]> {
    const raw = await this.json<RawPost[] | { posts?: RawPost[] }>(
      apiUrls.recentPosts(offset, query, site),
      signal,
    );
    // Kemono wraps listings in { posts } when searching; accept both.
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.posts) ? raw.posts : [];
    return list.filter(isRawPost).map((p) => normalizePost(p, site));
  }

  /** Temporary relay links for the post's preview-only files. */
  async getRelayIndex(
    service: Service,
    creatorId: string,
    postId: string,
    signal?: AbortSignal,
  ): Promise<RelayIndex> {
    const html = await this.text(pageUrls.post(service, creatorId, postId), signal, 'text/html');
    return parseRelayLinks(html);
  }

  /**
   * The favorites of the signed-in account, as the site sends them (see
   * account.ts). `url` is on the site's own page, so the browser adds the
   * sign-in itself.
   */
  getAccountFavorites(url: string, signal?: AbortSignal): Promise<unknown> {
    return this.json<unknown>(url, signal);
  }

  private async json<T>(url: string, signal?: AbortSignal): Promise<T> {
    const body = await this.text(url, signal, 'text/css');
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new ApiError('The site answered with something other than JSON', 200, url);
    }
  }

  private async pace(signal?: AbortSignal): Promise<void> {
    const turn = this.chain.then(async () => {
      const wait = this.nextCallAt - this.clock.now();
      if (wait > 0) await this.clock.sleep(wait, signal);
      this.nextCallAt = this.clock.now() + this.minIntervalMs;
    });
    this.chain = turn.catch(() => undefined);
    await turn;
  }

  private async text(
    url: string,
    signal: AbortSignal | undefined,
    accept: string,
  ): Promise<string> {
    let failures = 0;
    let rateLimits = 0;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      await this.limiter.waitForSite(url, signal);
      await this.pace(signal);
      let response: Response;
      let body: string | null = null;
      // One attempt, its answer read in full, within the time limit.
      const attempt = new AbortController();
      const done = new AbortController();
      let timedOut = false;
      const cancel = () => attempt.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      this.clock.sleep(this.timeoutMs, done.signal).then(
        () => {
          timedOut = true;
          attempt.abort();
        },
        () => undefined,
      );
      try {
        response = await this.fetchImpl(url, {
          headers: { Accept: accept },
          credentials: 'include',
          signal: attempt.signal,
        });
        if (response.ok) body = await response.text();
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        if (
          failures >= Math.min(this.maxRetries, this.maxNetworkRetries) ||
          (timedOut && !this.retryTimeouts)
        ) {
          const message = timedOut
            ? 'The site took too long to answer'
            : error instanceof Error
              ? error.message
              : 'Network error';
          throw new ApiError(message, 0, url, timedOut);
        }
        const delayMs = this.limiter.backoff(failures);
        this.onRetry?.({ url, attempt: failures + 1, delayMs, reason: 'network' });
        failures += 1;
        await this.clock.sleep(delayMs, signal);
        continue;
      } finally {
        done.abort();
        signal?.removeEventListener('abort', cancel);
      }

      const cooldown = this.limiter.note(url, response.status, response.headers.get('Retry-After'));
      if (body !== null) return body;
      if (cooldown !== null && rateLimits < this.maxRateLimitRetries) {
        rateLimits += 1;
        this.onRetry?.({
          url,
          attempt: rateLimits,
          delayMs: cooldown,
          reason: `HTTP ${response.status}`,
        });
        continue;
      }
      if (isTransientStatus(response.status) && cooldown === null && failures < this.maxRetries) {
        const delayMs = this.limiter.backoff(failures);
        this.onRetry?.({ url, attempt: failures + 1, delayMs, reason: `HTTP ${response.status}` });
        failures += 1;
        await this.clock.sleep(delayMs, signal);
        continue;
      }
      throw new ApiError(`HTTP ${response.status}`, response.status, url);
    }
  }
}
