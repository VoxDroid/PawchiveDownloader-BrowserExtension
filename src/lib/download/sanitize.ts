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

import { trimTail } from '../pawchive/text';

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
const SHELL_EXTENSIONS =
  /\.(lnk|local|scf|url|website|desktop|library-ms|searchconnector-ms|search-ms|theme|themepack|pif|sys|cpl|cfg|ini|\{[^.]*\})$/i;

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
const trimEnd = (value: string): string => trimTail(value, /[.\s]/u);

/**
 * The last word on a segment, also after it was shortened (cutting
 * `x.lnkfile` can leave `x.lnk`): no dot or space at the end, no device name,
 * no shell file or extension. Adds at most one character to each end.
 */
function guard(input: string): string {
  let value = trimEnd(input);
  const stem = value.split('.')[0] as string;
  // (`NUL .jpg` is the device, too, up to Windows 10.)
  if (RESERVED.test(stem.trimEnd()) || SHELL_FILES.test(value)) value = `_${value}`;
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
  return `${stem}${ext}`;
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
  const folders = cleanSegments(input);
  const name = folders.pop();
  if (name === undefined) return '_';
  fitFolders(folders);
  const taken = folders.reduce((sum, s) => sum + s.length + 1, 0);
  const file = truncateKeepingExtension(name, MAX_PATH_LENGTH - taken);
  return [...folders, file].map(guard).join('/');
}

/** Cleans a folder. It is the one a file's path in it has, however long the names. */
export function sanitizeFolder(input: string): string {
  const folders = cleanSegments(input);
  fitFolders(folders);
  return folders.map(guard).join('/');
}

const cleanSegments = (input: string): string[] =>
  input
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => sanitizeSegment(segment));

/**
 * So much of the path is for the file name. The folders share the rest,
 * whatever the file is called: all files of a post are in one.
 */
const FILE_ROOM = 60;

/** Shortens the longest folder names until they fit. */
function fitFolders(folders: string[]): void {
  const room = MAX_PATH_LENGTH - FILE_ROOM;
  // (With the slash after each.)
  const total = () => folders.reduce((sum, s) => sum + s.length + 1, 0);
  while (total() > room) {
    const lengths = folders.map((f) => f.length);
    const most = Math.max(...lengths);
    const longest = lengths.indexOf(most);
    const target = Math.max(8, most - (total() - room));
    // All of them are that short: those in the middle go.
    if (target >= most) folders.splice(1, 1);
    // A shortened name must not end in a dot or space, nor in half an emoji.
    else
      folders[longest] = trimEnd(
        takeWithin(folders[longest] as string, target, MAX_SEGMENT_BYTES - 1),
      );
  }
}
