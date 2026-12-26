/**
 * Links to outside file hosts (Mega, Google Drive, Dropbox and the like) and
 * archive passwords found in a post's text. Creators often share the large
 * files there instead of attaching them. A port of the desktop app's
 * `links.rs`, so both find exactly the same links.
 */
import { isPublicHost } from '../net/address';
import { htmlToText, trimTail } from './text';

/** Hosts that serve downloads. Matched against the end of the host name. */
const FILE_HOSTS: readonly string[] = [
  'mega.nz',
  'mega.co.nz',
  'mega.io',
  'drive.google.com',
  'docs.google.com',
  'dropbox.com',
  'db.tt',
  'mediafire.com',
  'gofile.io',
  'pixeldrain.com',
  'catbox.moe',
  'workupload.com',
  '1drv.ms',
  'onedrive.live.com',
  'sharepoint.com',
  'box.com',
  'terabox.com',
  '1024terabox.com',
  'krakenfiles.com',
  'files.fm',
  'wetransfer.com',
  'we.tl',
  'send.cm',
  'buzzheavier.com',
  'cyberdrop.me',
  'uploadhaven.com',
  '4shared.com',
  'yadi.sk',
  'disk.yandex.com',
  'disk.yandex.ru',
  'pan.baidu.com',
  'alipan.com',
  'aliyundrive.com',
  'icloud.com',
  'drive.proton.me',
  'swisstransfer.com',
  'filen.io',
  'gigafile.nu',
  'firestorage.jp',
  'xgf.nu',
  'getuploader.com',
  'axfc.net',
  'fileditchfiles.me',
  'qiwi.gg',
  'ranoz.gg',
  'bowfile.com',
];

/** Domains with numbered or changing top-level names (bunkr.si, bunkr.cr...). */
const FILE_HOST_NAMES: readonly string[] = ['bunkr', 'bunkrr'];

/** A document written in Google Docs, Sheets or Slides: its kind and its id. */
const GOOGLE_DOC_RE =
  /^https?:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([\w-]{10,})/;

/** What a link leads to: the same document whatever is asked about it. */
function target(url: URL): string {
  const document = GOOGLE_DOC_RE.exec(url.href);
  return document ? `${document[1]}/${document[2]}` : url.href;
}

/** Hosts the desktop app downloads from itself; the rest are only listed. */
export const APP_DOWNLOADABLE_HOSTS: readonly string[] = [
  'mega.nz',
  'mega.co.nz',
  'mega.io',
  'drive.google.com',
  'docs.google.com',
  'dropbox.com',
  'db.tt',
  'pixeldrain.com',
  'gofile.io',
  'mediafire.com',
];

const HREF_RE = /href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
const URL_RE = /\bhttps?:\/\/[^\s<>"'\])]+/gi;
/**
 * "Password: abc", "pass：abc", "PW=abc", "パスワード：abc", "密码：abc". A
 * separator is required, so ordinary text such as "pass the test" is not taken
 * for a password.
 */
const PASSWORD_RE =
  /(?:(?<![\p{L}\p{N}_])(?:password|passwd|pass|pwd|pw|contraseña|senha|passwort|mot de passe|пароль)(?![\p{L}\p{N}_])|パスワード|解凍パス|パス|密码|解压码|提取码|비밀번호|비번)\s*[:：=]\s*[「『"']?([^\s「」『』"'<>]{2,64})/giu;

function hostMatches(host: string, list: readonly string[]): boolean {
  return list.some((h) => host === h || host.endsWith(`.${h}`));
}

function isFileHost(url: URL): boolean {
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (hostMatches(host, FILE_HOSTS)) {
    // (A form or a drawing is no download.)
    return (
      host !== 'docs.google.com' || url.pathname.includes('/file/') || GOOGLE_DOC_RE.test(url.href)
    );
  }
  const labels = host.split('.');
  const name = labels[labels.length - 2];
  // (Not `bunkr.local`, which is somebody's home network.)
  return name !== undefined && FILE_HOST_NAMES.includes(name) && isPublicHost(url);
}

/** True when the desktop app can download the link itself. */
export function appCanDownload(link: string): boolean {
  try {
    const url = new URL(link);
    return hostMatches(url.hostname.replace(/^www\./, '').toLowerCase(), APP_DOWNLOADABLE_HOSTS);
  } catch {
    return false;
  }
}

function clean(raw: string): URL | null {
  // The punctuation of the sentence around it is not part of the address.
  const text = trimTail(raw.trim().replace(/&amp;/g, '&'), /[.,;:!?>]/);
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * A Mega key written after a link that lacks it: posts often put it after a
 * space ("mega.nz/file/ID #KEY") or label it ("Key: KEY"). 22 characters for
 * a folder, 43 for a file. Same rule as the desktop app.
 */
// Spaces and colons before the label and behind it are two runs that only a
// label or a `=` divides: a text of spaces is not tried every way apart.
const MEGA_KEY_AFTER_RE =
  /^[\s:：]*(?:(?:(?:decryption\s+)?key|キー|復号キー|密钥|密鑰|키)[\s:：=]*|=[\s:：=]*)?[#!]?([A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{22})(?:[^A-Za-z0-9_-]|$)/i;

function isMega(url: URL): boolean {
  return ['mega.nz', 'mega.co.nz', 'mega.io'].includes(
    url.hostname.replace(/^www\./, '').toLowerCase(),
  );
}

/** An address as the links list writes it, or null when it is not `http(s)`. */
export function linkAddress(raw: string): string | null {
  return clean(raw)?.href ?? null;
}

/**
 * File-host links in a post's HTML, in order, without duplicates. `embedUrl`,
 * the post's embedded video or page, counts too, whatever its host, but not one
 * in the home network.
 */
export function fileHostLinks(contentHtml: string, embedUrl: string | null = null): string[] {
  // (A word right after a link is not part of its address.)
  const text = htmlToText(contentHtml.replaceAll('</a>', '</a> '));
  const written = Array.from(text.matchAll(URL_RE), (m) => {
    const raw = m[0];
    const lacksKey = !raw.includes('#') && (clean(raw) ? isMega(clean(raw) as URL) : false);
    const after = MEGA_KEY_AFTER_RE.exec(text.slice(m.index + raw.length));
    return lacksKey && after ? `${raw}#${after[1]}` : raw;
  });
  const candidates = [
    ...Array.from(contentHtml.matchAll(HREF_RE), (m) => (m[1] ?? m[2]) as string),
    ...written,
  ];
  const urls: URL[] = [];
  const targets = new Set<string>();
  for (const raw of candidates) {
    const url = clean(raw);
    if (!url || !isFileHost(url)) continue;
    // The words of a link can be its address, up to where one written in a text
    // would end; and a document can be linked in more than one way.
    const cut = ({ href }: URL) =>
      href.startsWith(url.href) && /^[)'\]]/.test(href.slice(url.href.length));
    if (!targets.has(target(url)) && !urls.some(cut)) urls.push(url);
    targets.add(target(url));
    if (urls.length >= 200) break;
  }
  const embed = embedUrl ? clean(embedUrl) : null;
  if (embed && isPublicHost(embed) && !urls.some((u) => u.href === embed.href)) urls.push(embed);
  // A Mega link without its key cannot be opened: dropped when the same
  // link with its key is there too.
  const keyed = new Set(
    urls.filter((u) => isMega(u) && u.hash.length > 1).map((u) => u.href.split('#')[0]),
  );
  return urls.filter((u) => !(isMega(u) && u.hash === '' && keyed.has(u.href))).map((u) => u.href);
}

/** Passwords written next to "password", "pass", "パスワード" and the like. */
export function findPasswords(contentHtml: string): string[] {
  const text = htmlToText(contentHtml);
  const out: string[] = [];
  for (const match of text.matchAll(PASSWORD_RE)) {
    const value = (match[1] as string).replace(/[.,;)）]+$/, '');
    // A link is not a password ("Download: https://...").
    if (value.length < 2 || value.startsWith('http') || value.includes('://')) continue;
    if (!out.includes(value)) out.push(value);
    if (out.length >= 20) break;
  }
  return out;
}

/** The text of a `links.txt` file, or null when the post has neither. */
export function linksText(
  title: string,
  url: string,
  links: readonly string[],
  passwords: readonly string[],
): string | null {
  if (links.length === 0 && passwords.length === 0) return null;
  let out = `${title}\n${url}\n`;
  if (links.length > 0) out += `\nLinks\n${links.map((l) => `${l}\n`).join('')}`;
  if (passwords.length > 0) out += `\nPasswords\n${passwords.map((p) => `${p}\n`).join('')}`;
  return out;
}
