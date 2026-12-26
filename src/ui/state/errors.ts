import { NOT_A_FILE } from '../../lib/net/answer';
import { ApiError } from '../../lib/pawchive/client';
import { t } from './app.svelte';
import { toast } from './toasts.svelte';

function describeStatus(status: number): string {
  if (status === 404 || status === 410) return t('error.http404', { status });
  if (status === 401 || status === 403) return t('error.http403', { status });
  if (status === 429) return t('error.http429', { status });
  if (status >= 500) return t('error.http5xx', { status });
  return t('error.http', { status });
}

/** What the browser says of a download or a request that broke off. */
const CODES: Array<[RegExp, string]> = [
  [/^nothing-found$/, 'error.nothingFound'],
  [/^NETWORK_TIMEOUT$/, 'error.timeout'],
  [/^(NETWORK_|SERVER_UNREACHABLE|CRASH$|USER_SHUTDOWN$)/, 'error.connection'],
  [/^Download interrupted$/, 'error.connection'],
  [/^(Failed to fetch|NetworkError|Load failed)/, 'error.unreachable'],
  [/^FILE_NO_SPACE$/, 'error.diskFull'],
  [/^FILE_NAME_TOO_LONG$|invalid filename/i, 'error.fileName'],
  [/^FILE_(VIRUS_INFECTED|BLOCKED|SECURITY_CHECK_FAILED)$/, 'error.blocked'],
  [/^FILE_[A-Z_]+$/, 'error.folder'],
  [/^No download link$/, 'error.noLink'],
  [/^Cancelled in the browser$/, 'error.cancelled'],
  [/^SERVER_[A-Z_]+$/, 'error.notSent'],
  [/^unsure$/, 'bridge.unsure'],
];

/**
 * An error as downloads and the watchlist keep it, in words for people.
 * Unknown ones are shown as they are.
 */
export function describeText(raw: string): string {
  const status = /^HTTP (\d{3})$/.exec(raw)?.[1];
  if (status) return describeStatus(Number(status));
  if (raw === 'SERVER_UNAUTHORIZED') return describeStatus(401);
  if (raw === 'SERVER_FORBIDDEN') return describeStatus(403);
  if (raw === NOT_A_FILE) return t('error.notSent');
  const code = CODES.find(([is]) => is.test(raw));
  return code ? t(code[1]) : raw;
}

/** A line of the history, "file: error", with the error in words. */
export function describeFailure(line: string): string {
  // (A name can have the same characters in it.)
  for (let at = line.indexOf(': '); at >= 0; at = line.indexOf(': ', at + 1)) {
    const error = line.slice(at + 2);
    const words = describeText(error);
    if (words !== error) return `${line.slice(0, at)}: ${words}`;
  }
  return line;
}

/** An error from the site or the background, as the desktop app says it. */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError))
    return describeText(error instanceof Error ? error.message : String(error));
  if (error.timedOut) return t('error.timeout');
  if (error.unreachable) return t('error.unreachable');
  // The site answered, but not with what it should have.
  if (error.status === 200) return t('error.badAnswer');
  return describeStatus(error.status);
}

/** Says why something did not work. */
export const sayError = (error: unknown) => toast(describeError(error), 'error');
