import { ApiError, PawchiveClient } from '../../lib/pawchive/client';
import { SiteLimiter } from '../../lib/net/limiter';
import { t } from '../../ui/state/app.svelte';
import type { PageRef } from '../../lib/pawchive/types';
import type { PostRef as JobPostRef } from '../../lib/jobs/types';
import { parsePageUrl } from '../../lib/pawchive/urls';

/** A jump within the page changes the address, but not what it shows. */
const shown = (url: string) => url.split('#', 1)[0]!;

/** What the content script knows about the page it runs on. */
export const page = $state({
  url: shown(location.href),
  ref: parsePageUrl(location.href) as PageRef,
  panelOpen: false,
  selecting: false,
  /** Post cards selected on the page, keyed by `service:creator:post`. */
  selected: {} as Record<string, JobPostRef & { title: string }>,
  /** Cards on the page, in page order. */
  cards: [] as Array<JobPostRef & { title: string }>,
  /** Goes up when the cards change, or their marks must be put back. */
  cardsRev: 0,
});

export const selectedCount = () => Object.keys(page.selected).length;

export function setUrl(url: string): void {
  if (shown(url) === page.url) return;
  page.url = shown(url);
  page.ref = parsePageUrl(url);
  page.selected = {};
}

export function cardKey(ref: JobPostRef): string {
  return `${ref.service}:${ref.creatorId}:${ref.postId}`;
}

export function toggleCard(card: JobPostRef & { title: string }, on?: boolean): void {
  const key = cardKey(card);
  const next = on ?? !page.selected[key];
  if (next) page.selected[key] = card;
  else delete page.selected[key];
}

export function selectAllCards(on: boolean): void {
  if (!on) {
    page.selected = {};
    return;
  }
  for (const card of page.cards) page.selected[cardKey(card)] = card;
}

/**
 * The content script runs on the site's own origin, so API requests are
 * same-origin and carry the user's session like the site's own requests.
 */
// Someone is looking at the panel: it says what is wrong within seconds
// instead of waiting as long as downloads do. No connection fails after one
// more try, a server error after two, a site that does not answer after
// 30 seconds, and a site asking to slow down is waited out once, briefly.
export const siteClient = new PawchiveClient({
  fetch: (input, init) => window.fetch(input, init),
  minIntervalMs: 200,
  maxNetworkRetries: 1,
  maxRetries: 2,
  maxRateLimitRetries: 1,
  timeoutMs: 30_000,
  retryTimeouts: false,
  limiter: new SiteLimiter({ policy: { maxCooldownMs: 15_000 } }),
});

/** An error from the site, in words for the panel (as the desktop app says it). */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  const status = error.status;
  if (error.timedOut) return t('error.timeout');
  if (error.unreachable) return t('error.unreachable');
  // The site answered, but not with what it should have.
  if (status === 200) return t('error.badAnswer');
  if (status === 404 || status === 410) return t('error.http404', { status });
  if (status === 401 || status === 403) return t('error.http403', { status });
  if (status === 429) return t('error.http429', { status });
  if (status >= 500) return t('error.http5xx', { status });
  return t('error.http', { status });
}
