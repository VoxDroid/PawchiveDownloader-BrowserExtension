export const NOT_A_FILE = 'The server sent a web page instead of the file';

/**
 * Media servers never send HTML for a file; when one does, it is an error page
 * or a login wall, which must not be saved as the file.
 */
export function isWebPageFor(name: string, type: string | null | undefined): boolean {
  return /^text\/html\b/i.test(type ?? '') && !/\.html?$/i.test(name);
}
