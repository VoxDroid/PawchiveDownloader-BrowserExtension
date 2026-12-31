import type { PostFile, RelayLink } from './types';
import { anchors, decodeEntities as decode, tags } from './text';
import { canonicalPath, isSiteHost } from './urls';

/**
 * Preview-only files have no permanent URL. The post page instead links them
 * to a signed relay (`https://t4.pawchive.pw/f/<id>/<name>?e=<expiry>&s=<sig>`)
 * that serves the full file for a limited time; a large video comes from
 * `/d/<id>/<name>`, always from its beginning (`/v/` is only for watching it).
 * The API does not always have these links, so they are scraped from the page.
 *
 * This parser is regex based on purpose: it has to run in Chrome's service
 * worker, which has no DOMParser.
 */

// A name is only read from its first letter on, so a long word is read once.
const ATTR_RE = /(?<![:\w-])([:\w-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;

function attributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of source.matchAll(ATTR_RE)) {
    const name = (match[1] as string).toLowerCase();
    attrs[name] = decode((match[3] ?? match[4] ?? match[5]) as string);
  }
  return attrs;
}

export function isRelayUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      isSiteHost(parsed.hostname) &&
      /^t\d*\./i.test(parsed.hostname) &&
      (parsed.pathname.startsWith('/f/') || parsed.pathname.startsWith('/d/'))
    );
  } catch {
    return false;
  }
}

function expiryOf(url: string): number | null {
  const value = Number(new URL(url).searchParams.get('e'));
  return Number.isFinite(value) && value > 0 ? value * 1000 : null;
}

export interface RelayIndex {
  /** Keyed by canonical storage path (`/aa/bb/<hash>.<ext>`). */
  byPath: Map<string, RelayLink>;
  /** Keyed by the file name the page offers. */
  byName: Map<string, RelayLink>;
}

/** The URL's file name, or '' when it is not valid percent-encoding. */
function lastSegment(url: string): string {
  const segment = new URL(url).pathname.split('/').pop() as string;
  try {
    return decodeURIComponent(segment);
  } catch {
    return '';
  }
}

export function parseRelayLinks(html: string): RelayIndex {
  const index: RelayIndex = { byPath: new Map(), byName: new Map() };
  /** Names that stand for two different files. */
  const shared = new Set<string>();
  for (const anchor of anchors(html)) {
    const attrs = attributes(anchor.attrs);
    const href = attrs.href;
    if (!href || !isRelayUrl(href)) continue;
    const name = attrs.download?.trim() || lastSegment(href) || null;
    const link: RelayLink = { url: href, expiresAt: expiryOf(href), name };

    const img = tags(anchor.inner, 'img').next().value;
    if (img) {
      const imgAttrs = attributes(img.attrs);
      const src = imgAttrs['data-src'] || imgAttrs.src;
      if (src) {
        try {
          const path = new URL(src, 'https://img.pawchive.pw').pathname.replace(
            /^\/thumbnail\/data/,
            '',
          );
          const canonical = canonicalPath(path);
          if (canonical) index.byPath.set(canonical, link);
        } catch {
          // ignore malformed thumbnail URLs
        }
      }
    }
    if (!name) continue;
    const other = index.byName.get(name);
    if (!other) index.byName.set(name, link);
    else if (other.url !== href) shared.add(name);
  }
  // A name two links have tells neither: a thumbnail or no link, never the
  // other file.
  for (const name of shared) index.byName.delete(name);
  return index;
}

/** Whether this is a temporary link that still works, as far as it tells. */
export function isLiveRelay(url: string, now = Date.now()): boolean {
  if (!isRelayUrl(url)) return false;
  const expiresAt = expiryOf(url);
  // Leave a minute of slack so a download does not start on a dying link.
  return expiresAt === null || expiresAt - 60_000 > now;
}

/** The relay link for a file, if the page offered one that has not expired. */
export function findRelay(
  index: RelayIndex,
  file: Pick<PostFile, 'path' | 'name'>,
  now = Date.now(),
): RelayLink | null {
  const canonical = canonicalPath(file.path);
  const link = (canonical && index.byPath.get(canonical)) || index.byName.get(file.name) || null;
  if (!link) return null;
  // Leave a minute of slack so a download does not start on a dying link.
  if (link.expiresAt !== null && link.expiresAt - 60_000 <= now) return null;
  return link;
}
