/**
 * Reading a text file the user picked (settings, favorites, a watchlist, a
 * backup). A wrong file picked must neither fill memory nor be taken for an
 * empty list, so the size is capped and anything that is not text is said so.
 */

/** Settings, favorites and watchlist files, as in the desktop app. */
export const MAX_TEXT_FILE_MB = 8;
/** Backups carry the whole history; still far within a message's 64 MB. */
export const MAX_BACKUP_FILE_MB = 48;

/**
 * The text of a file's bytes, or null when they are not text. UTF-8 is read
 * by default; a byte order mark selects UTF-16 (Windows Notepad's
 * "Unicode"). A NUL never occurs in text, while images, archives and
 * programs are full of them.
 */
export function decodeText(bytes: Uint8Array): string | null {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  const text = new TextDecoder(encoding).decode(bytes);
  return text.includes('\u0000') ? null : text;
}
