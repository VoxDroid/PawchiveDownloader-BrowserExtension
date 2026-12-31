/**
 * The favorites of the account a person is signed in to on a site. The sites
 * share one software, whose interface has
 * `/api/v1/account/favorites?type=artist` and `?type=post`. It answers only
 * with the sign-in the browser holds, which the extension never reads: the
 * request is made from the site's own page, and the browser adds it there.
 */
import { isRawPost, normalizeLinkedAccount } from './normalize';
import { qualify, type Site } from './sites';

export type FavoritesKind = 'artist' | 'post';

export interface SiteFavorite {
  kind: 'creator' | 'post';
  service: string;
  creatorId: string;
  postId: string | null;
  /** The creator's name or the post's title. */
  name: string;
}

export interface SiteFavorites {
  items: SiteFavorite[];
  /** Discord servers among the creators, which the extension does not handle. */
  discord: number;
}

export function accountFavoritesUrl(origin: string, type: FavoritesKind): string {
  return `${origin}/api/v1/account/favorites?type=${type}`;
}

/** One creator of the list, or null when it cannot be one. */
function creator(raw: unknown, site: Site): SiteFavorite | null {
  const account = normalizeLinkedAccount(raw, site);
  if (!account) return null;
  const { service, id, name } = account;
  return { kind: 'creator', service, creatorId: id, postId: null, name };
}

function post(raw: unknown, site: Site): SiteFavorite | null {
  if (!isRawPost(raw)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : '';
  const postId = String(raw.id).trim();
  return {
    kind: 'post',
    service: qualify(site, raw.service),
    creatorId: String(raw.user).trim(),
    postId,
    name: title || postId,
  };
}

/**
 * The site's answer as a list of favorites, or null when it is no list at all.
 * Only names and addresses are taken from it; a broken entry is left out.
 */
export function readFavorites(
  type: FavoritesKind,
  answer: unknown,
  site: Site,
): SiteFavorites | null {
  if (!Array.isArray(answer)) return null;
  const read = type === 'artist' ? creator : post;
  const items = new Map<string, SiteFavorite>();
  let discord = 0;
  for (const raw of answer) {
    if ((raw as { service?: unknown } | null)?.service === 'discord') {
      discord += 1;
      continue;
    }
    const item = read(raw, site);
    if (item) items.set(`${item.service}:${item.creatorId}:${item.postId}`, item);
  }
  return { items: [...items.values()], discord };
}
