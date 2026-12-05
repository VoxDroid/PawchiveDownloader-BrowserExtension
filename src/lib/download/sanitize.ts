/**
 * File name sanitizing for the downloads API. Chromium refuses a download
 * outright ("Invalid filename") when any path component is not "safe
 * portable", so every segment is cleaned to that standard, which also keeps
 * Windows, macOS, Linux and Firefox happy.
 *
 * What Chromium refuses was measured against the browser itself, every code
 * point in turn: anywhere in a name `" * : < > ? | ~` and `/ \`, control
 * characters, format characters (Unicode category Cf: soft hyphens, zero-width
 * and direction marks, the tags inside flag emoji) and noncharacters; at the
 * start or end also white space and `.`. Plus Windows device names, two shell
 * files and shell-integrated extensions.
 */

const ILLEGAL = /[<>:"/\\|?*]/g;
// Control, format and noncharacter code points, and halves of a broken
// surrogate pair: refused by Chromium, or invisible marks that can disguise a
// file's real extension.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Noncharacter_Code_Point}]/gu;
// Windows device names, also with an extension (`con.txt`).
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$|clock\$)$/i;
// Names the Windows shell keeps for itself.
const SHELL_FILES = /^(desktop\.ini|thumbs\.db)$/i;
// Extensions the shell treats as shortcuts or system hooks, and class ids
// (`.{...}`); Chromium blocks them.
const SHELL_EXTENSIONS = /\.(lnk|local|scf|url|desktop|sys|cpl|cfg|ini|\{[^.]*\})$/i;

export const MAX_SEGMENT_LENGTH = 120;
export const MAX_PATH_LENGTH = 240;
/**
 * Linux and macOS limit a name to 255 bytes of UTF-8 (a Japanese character
 * takes 3), Windows to 255 UTF-16 units. 200 bytes leaves room for the
 * ` (12)` the browser adds to a name already taken. As in the desktop app.
 */
export const MAX_SEGMENT_BYTES = 200;

const encoder = new TextEncoder();
const bytes = (value: string): number => encoder.encode(value).length;

/**
 * The longest start of `value` within `maxUnits` UTF-16 units and
 * `maxBytes` bytes, never cutting a character (or an emoji's two halves) apart.
 */
function takeWithin(value: string, maxUnits: number, maxBytes: number): string {
  let units = 0;
  let size = 0;
  let out = '';
  for (const char of value) {
    const charBytes = bytes(char);
    if (units + char.length > maxUnits || size + charBytes > maxBytes) break;
    units += char.length;
    size += charBytes;
    out += char;
  }
  return out;
}

/** No `.` or white space at the end: Windows drops them, Chromium refuses them. */
const trimEnd = (value: string): string => value.replace(/[.\s]+$/u, '');

/**
 * The last word on a segment, also after it was shortened (cutting
 * `x.lnkfile` can leave `x.lnk`): no dot or space at the end, no device name,
 * no shell file or extension. Adds at most one character to each end.
 */
function guard(input: string): string {
  let value = trimEnd(input) || '_';
  const stem = value.split('.')[0] ?? value;
  if (RESERVED.test(stem) || SHELL_FILES.test(value)) value = `_${value}`;
  if (SHELL_EXTENSIONS.test(value)) value = `${value}_`;
  return value;
}

function truncateKeepingExtension(value: string, max: number): string {
  if (value.length <= max && bytes(value) < MAX_SEGMENT_BYTES) return value;
  const dot = value.lastIndexOf('.');
  const ext = dot > 0 && value.length - dot <= 12 ? value.slice(dot) : '';
  const stem = trimEnd(
    takeWithin(value, Math.max(0, max - ext.length), MAX_SEGMENT_BYTES - 1 - bytes(ext)),
  );
  // Never a bare `.ext`: a leading dot is refused too.
  return `${stem || '_'}${ext}`;
}

export function sanitizeSegment(input: string, fallback = '_'): string {
  let value = input
    .normalize('NFC')
    .replace(/[\t\n\r]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(ILLEGAL, '_');
  value = value.replace(/\s+/gu, ' ').trim();
  value = trimEnd(value.replace(/^[.~\s]+/u, ''));
  // Chromium refuses `~` anywhere ("Thank you~" is a common title); the
  // full-width tilde reads the same.
  value = value.replace(/~/g, '～');
  if (!value) return fallback;
  return guard(truncateKeepingExtension(guard(value), MAX_SEGMENT_LENGTH));
}

/**
 * Cleans a relative path. Empty segments, `.` and `..` are dropped so a name
 * from the server can never point outside the downloads folder.
 */
export function sanitizePath(input: string): string {
  const segments = input
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => sanitizeSegment(segment));
  if (segments.length === 0) return '_';
  return fitPathLength(segments);
}

/** Shortens the longest folder names first until the whole path fits. */
function fitPathLength(segments: string[]): string {
  const total = () => segments.reduce((sum, s) => sum + s.length, 0) + segments.length - 1;
  while (total() > MAX_PATH_LENGTH) {
    let longest = 0;
    for (let i = 1; i < segments.length - 1; i++) {
      if ((segments[i]?.length ?? 0) > (segments[longest]?.length ?? 0)) longest = i;
    }
    if (segments.length === 1) longest = 0;
    const current = segments[longest] as string;
    const excess = total() - MAX_PATH_LENGTH;
    const target = Math.max(8, current.length - excess);
    if (target >= current.length) {
      // Folders are already minimal: shorten the file name itself.
      const last = segments.length - 1;
      segments[last] = truncateKeepingExtension(
        segments[last] as string,
        Math.max(16, (segments[last] as string).length - excess),
      );
      break;
    }
    // A shortened name must not end in a dot or space, nor in half an emoji.
    segments[longest] =
      longest === segments.length - 1
        ? truncateKeepingExtension(current, target)
        : takeWithin(current, target, MAX_SEGMENT_BYTES - 1);
  }
  return segments.map(guard).join('/');
}
