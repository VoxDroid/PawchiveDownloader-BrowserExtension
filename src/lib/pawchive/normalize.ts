import { fileHostLinks, findPasswords, linkAddress } from './links';
import { isRelayUrl } from './relay';
import { qualify, siteFromUrl, type Site } from './sites';
import { decodeEntities, htmlToText, tags } from './text';
import type {
  Announcement,
  Comment,
  Creator,
  CreatorEntry,
  FileCategory,
  FileRole,
  LinkedAccount,
  Post,
  PostFile,
  RawAnnouncement,
  RawComment,
  RawCreatorEntry,
  RawFile,
  RawPost,
  RawProfile,
} from './types';
import { fileUrl, hashFromPath, pageUrls, thumbnailUrl } from './urls';

export { htmlToText };

const CATEGORY_EXTENSIONS: Record<Exclude<FileCategory, 'other'>, readonly string[]> = {
  image: [
    'jpg',
    'jpeg',
    'png',
    'gif',
    'webp',
    'avif',
    'bmp',
    'tif',
    'tiff',
    'jfif',
    'heic',
    'psd',
    'clip',
    'svg',
  ],
  video: ['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts'],
  audio: ['mp3', 'wav', 'flac', 'ogg', 'oga', 'm4a', 'aac', 'opus', 'wma'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lzh'],
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'epub', 'rtf'],
  text: ['txt', 'md', 'json', 'csv', 'html', 'htm', 'xml', 'srt', 'ass', 'vtt'],
};

const EXT_TO_CATEGORY = new Map<string, FileCategory>(
  Object.entries(CATEGORY_EXTENSIONS).flatMap(([category, exts]) =>
    exts.map((ext) => [ext, category as FileCategory] as const),
  ),
);

/** Categories in the order the UI lists them. */
export const FILE_CATEGORIES: readonly FileCategory[] = [
  'image',
  'video',
  'audio',
  'archive',
  'document',
  'text',
  'other',
];

/** Thumbnails exist only for these; the server answers 404 for anything else. */
const THUMBNAIL_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'jfif']);

// The site's answers are read field by field: a value of the wrong type
// (a site change, a broken record) becomes empty instead of throwing, so one
// bad post cannot fail a whole creator.

/** A string, or a finite number as text; anything else is empty. */
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** An id fit for a site address: letters, digits, `_`, `.` and `-`. */
function idOf(value: unknown): string | null {
  const id = text(value).trim();
  return /^[\w.-]{1,128}$/.test(id) && !/^\.+$/.test(id) ? id : null;
}

/** A bare service name such as `patreon`, or null. */
function serviceOf(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(value) ? value : null;
}

const dateOf = (value: unknown): string | null => text(value).trim() || null;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * A post's tags. A single post has an array; Pawchive's post lists write the
 * same as one piece of text, the way its database does: `{promo,"New Patch"}`.
 */
export function tagsOf(value: unknown): string[] {
  if (Array.isArray(value))
    return value.filter((t): t is string => typeof t === 'string' && t !== '');
  if (typeof value !== 'string' || value === '') return [];
  if (!value.startsWith('{') || !value.endsWith('}')) return [value];
  const inner = value.slice(1, -1);
  const tags: string[] = [];
  let tag = '';
  let quoted = false;
  let inQuotes = false;
  const take = () => {
    // Without quotes, NULL means there is none.
    if (tag && (quoted || tag !== 'NULL')) tags.push(tag);
    tag = '';
    quoted = false;
  };
  for (let i = 0; i < inner.length; i++) {
    const c = inner.charAt(i);
    if (c === '\\') tag += inner.charAt(++i);
    else if (c === '"') {
      inQuotes = !inQuotes;
      quoted = true;
    } else if (c === ',' && !inQuotes) take();
    else tag += c;
  }
  take();
  return tags;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A post entry the extension can use at all: ids and a service. */
export function isRawPost(value: unknown): value is RawPost {
  const raw = record(value);
  return !!raw && !!idOf(raw.id) && !!idOf(raw.user) && !!serviceOf(raw.service);
}

/** The file fields the extension reads, each of its type. */
function rawFile(value: unknown): RawFile | null {
  const raw = record(value);
  if (!raw) return null;
  const path = text(raw.path);
  const name = text(raw.name);
  // Large videos and archives have no place on the site: all it tells of one
  // is a name, and in the post itself a link for some weeks.
  const brief = !path && raw.deferred === true && name.trim() !== '';
  if (!path && !brief) return null;
  return {
    path,
    name: name || undefined,
    server: text(raw.server) || undefined,
    preview_only: raw.preview_only === true,
    temp_url: text(raw.temp_url) || undefined,
    temp_download_url: text(raw.temp_download_url) || undefined,
  };
}

/** Whether nothing at all says where this file is: only the full post can. */
function unplaced(value: unknown): boolean {
  const raw = record(value);
  return !raw || (!text(raw.path) && !text(raw.temp_url) && !text(raw.temp_download_url));
}

/**
 * A post's embedded video or page: its address when it is `http(s)`, and its
 * subject. Every part may be missing or anything else.
 */
function embedOf(value: unknown): { url: string; name: string } | null {
  const raw = record(value);
  if (!raw || typeof raw.url !== 'string' || raw.url.length > 2000) return null;
  const url = linkAddress(raw.url);
  if (!url) return null;
  const name = typeof raw.subject === 'string' ? raw.subject : '';
  return { url, name: name.replace(/\s+/g, ' ').trim().slice(0, 200) };
}

/** A large file the site has for some weeks only: it has no place there. */
export const isBrief = (file: Pick<PostFile, 'path'>): boolean => file.path === '';

/**
 * What tells a file from others in the records of what is saved: its content.
 * One the site has for some weeks only has no checksum, so it goes by its post,
 * its name and where its link points.
 */
export function fileMark(
  post: Pick<Post, 'service' | 'creatorId' | 'id'>,
  file: Pick<PostFile, 'hash' | 'path' | 'name' | 'tempUrl'>,
): string | null {
  if (file.hash || !isBrief(file)) return file.hash;
  const link = file.tempUrl?.split('?')[0] ?? '';
  return `temp:${post.service}:${post.creatorId}:${post.id}:${file.name}|${link}`;
}

export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() as string;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function categoryOf(ext: string): FileCategory {
  return EXT_TO_CATEGORY.get(ext.toLowerCase()) ?? 'other';
}

function buildFile(site: Site, raw: RawFile, role: FileRole, index: number): PostFile | null {
  // (No path at all is one of the files that are there for some weeks.)
  const path = raw.path as string;
  if (path && !path.startsWith('/')) return null;
  const info = hashFromPath(path);
  const name = raw.name?.trim() || path.split('/').pop() || `file-${index}`;
  const ext = extensionOf(name) || info?.ext || '';
  const url = fileUrl(raw, site);
  // The video link first: a video's other link is only for watching it.
  const temporary = [raw.temp_download_url, raw.temp_url].find((u) => u && isRelayUrl(u));
  return {
    index,
    role,
    name,
    ext,
    hash: info?.hash ?? null,
    path,
    url,
    thumbnailUrl: THUMBNAIL_EXTENSIONS.has(ext) ? thumbnailUrl(path, site) : null,
    previewOnly: url === null,
    ...(url === null && temporary ? { tempUrl: temporary } : {}),
    category: categoryOf(ext),
  };
}

const SRC_ATTR_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/**
 * Images embedded in the post body that live on the site's own servers. On
 * Pawchive a bare `/data/...` path is only a preview; Kemono and Coomer serve
 * the full file there.
 */
export function inlineImages(contentHtml: string, site: Site = 'pawchive'): RawFile[] {
  const found: RawFile[] = [];
  for (const tag of tags(contentHtml, 'img')) {
    const match = SRC_ATTR_RE.exec(tag.attrs);
    const src = decodeEntities(match?.[1] ?? match?.[2] ?? '').trim();
    if (!src) continue;
    if (src.startsWith('/data/') || src.startsWith('/')) {
      if (!hashFromPath(src)) continue;
      const path = src.replace(/^\/data/, '').split('?')[0] as string;
      found.push({
        path,
        name: path.split('/').pop(),
        ...(site === 'pawchive' ? { preview_only: true } : {}),
      });
      continue;
    }
    if (siteFromUrl(src) === null) continue;
    const url = new URL(src);
    const path = url.pathname.replace(/^\/data/, '');
    if (!hashFromPath(path)) continue;
    const name = url.searchParams.get('f') ?? path.split('/').pop();
    found.push({ path, name, server: url.origin });
  }
  return found;
}

/**
 * Turns an API post into the extension's model. The API repeats the main file
 * among the attachments, and the body may embed the same images again, so
 * files are de-duplicated by content hash (or path when there is none).
 */
export function normalizePost(raw: RawPost, site: Site = 'pawchive'): Post {
  if (!isRawPost(raw)) throw new TypeError('Not a post');
  const id = idOf(raw.id) as string;
  const creatorId = idOf(raw.user) as string;
  const service = qualify(site, raw.service);
  const contentHtml = text(raw.content) || text(raw.substring);
  // A list of Kemono or Coomer gives the first 50 characters as `substring`;
  // a shorter one is all there is.
  const partial = raw.content === undefined && text(raw.substring).length >= 50;
  const attachments = listOf(raw.attachments);
  const candidates: Array<[RawFile, FileRole]> = [];
  const main = rawFile(raw.file);
  if (main) candidates.push([main, 'file']);
  for (const attachment of attachments) {
    const file = rawFile(attachment);
    if (file) candidates.push([file, 'attachment']);
  }
  for (const inline of inlineImages(contentHtml, site)) candidates.push([inline, 'inline']);

  const seen = new Set<string>();
  const files: PostFile[] = [];
  for (const [rawFile, role] of candidates) {
    const file = buildFile(site, rawFile, role, files.length + 1);
    if (!file) continue;
    // Without a place, by its name and link, as the app does. (The signature
    // in the link is a new one each time.)
    const key = file.hash ?? (file.path || `${file.name}|${file.tempUrl?.split('?')[0] ?? ''}`);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(file);
  }

  const embed = embedOf(raw.embed);
  const links = fileHostLinks(contentHtml, embed?.url);

  return {
    id,
    service,
    creatorId,
    title: text(raw.title).trim(),
    contentHtml,
    published: dateOf(raw.published),
    added: dateOf(raw.added),
    edited: dateOf(raw.edited),
    tags: [...new Set(tagsOf(raw.tags))],
    files,
    url: pageUrls.post(service, creatorId, id),
    nextId: idOf(raw.next),
    prevId: idOf(raw.prev),
    incomplete: attachments.some(unplaced) || (main !== null && unplaced(main)),
    ...(partial ? { partial } : {}),
    links,
    linkNames: embed?.name && links.includes(embed.url) ? { [embed.url]: embed.name } : {},
    embed: embed && { url: embed.url, title: embed.name || null },
    passwords: findPasswords(contentHtml),
  };
}

function toIsoDate(value: unknown): string | null {
  if (typeof value === 'number') {
    const date = new Date(value * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return dateOf(value);
}

/**
 * A creator's profile. `fallback` is the creator asked for, used when the
 * answer leaves out or garbles its ids.
 */
export function normalizeCreator(
  raw: RawProfile,
  site: Site = 'pawchive',
  fallback?: { service: string; id: string },
): Creator {
  const profile = record(raw) ?? {};
  const id = idOf(profile.id) ?? fallback?.id;
  const bare = serviceOf(profile.service);
  const service = bare ? qualify(site, bare) : fallback?.service;
  if (!id || !service) throw new TypeError('Not a creator');
  return {
    id,
    service,
    name: text(profile.name).trim() || id,
    publicId: text(profile.public_id) || null,
    url: pageUrls.creator(service, id),
    iconUrl: pageUrls.icon(service, id),
    bannerUrl: pageUrls.banner(service, id),
    updated: toIsoDate(profile.updated),
  };
}

function toEpochSeconds(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const ms = Date.parse(text(value));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/** An entry of a site's creator list, or null when it cannot be one. */
export function normalizeCreatorEntry(raw: RawCreatorEntry, site: Site): CreatorEntry | null {
  const entry = record(raw);
  const id = idOf(entry?.id);
  const bare = serviceOf(entry?.service);
  if (!entry || !id || !bare) return null;
  return {
    id,
    service: qualify(site, bare),
    name: text(entry.name).trim() || id,
    favorited:
      typeof entry.favorited === 'number' && Number.isFinite(entry.favorited) ? entry.favorited : 0,
    updated: toEpochSeconds(entry.updated ?? entry.indexed),
  };
}

/** A linked account, or null when it cannot be one. */
export function normalizeLinkedAccount(raw: unknown, site: Site): LinkedAccount | null {
  const account = record(raw);
  const id = idOf(account?.id);
  const bare = serviceOf(account?.service);
  if (!account || !id || !bare) return null;
  return { id, service: qualify(site, bare), name: text(account.name).trim() || id };
}

/** A comment, or null when it cannot be one. */
export function normalizeComment(raw: RawComment): Comment | null {
  const comment = record(raw);
  if (!comment) return null;
  return {
    id: text(comment.id),
    parentId: text(comment.parent_id) || null,
    author: text(comment.commenter_name).trim() || 'Anonymous',
    content: text(comment.content),
    published: dateOf(comment.published),
  };
}

/** An announcement, or null when it cannot be one. */
export function normalizeAnnouncement(raw: RawAnnouncement): Announcement | null {
  const announcement = record(raw);
  if (!announcement) return null;
  return {
    content: text(announcement.content),
    published: dateOf(announcement.published) ?? dateOf(announcement.added),
  };
}
