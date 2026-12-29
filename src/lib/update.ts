/**
 * Whether a newer version of the extension is published. Only when the person
 * asks for it: GitHub lets any page read this, so no permission is needed. No
 * cookies, referrer or languages go along; what a browser cannot leave out
 * (address, browser and system, the extension's origin) is named in PRIVACY.md.
 */
export const LATEST_RELEASE_API =
  'https://api.github.com/repos/VoxDroid/PawchiveDownloader-BrowserExtension/releases/latest';

/** At most one look a day on its own. */
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
/** After one that failed, the next comes sooner. */
export const RETRY_AFTER_MS = 60 * 60 * 1000;

export interface UpdateState {
  /** The newest version published, as last read. */
  latest: string | null;
  /** When it was last looked for. */
  checkedAt: number | null;
}

export const NO_UPDATE: UpdateState = { latest: null, checkedAt: null };

const parts = (version: string): number[] | null =>
  /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())?.slice(1).map(Number) ?? null;

/** Whether `latest` is a later version than `current`; unclear ones are not. */
export function isNewer(latest: string | null, current: string): boolean {
  const a = parts(latest ?? '');
  const b = parts(current);
  if (!a || !b) return false;
  const at = a.findIndex((n, i) => n !== b[i]);
  return at >= 0 && a[at]! > b[at]!;
}

/** Whether it is time to look again. (Either way: the clock may be set back.) */
export function isDue(state: UpdateState, now = Date.now()): boolean {
  return state.checkedAt === null || Math.abs(now - state.checkedAt) >= CHECK_EVERY_MS;
}

/** The newest published version (`1.5.0`), or null when it cannot be read. */
export async function readLatest(send: typeof fetch, timeoutMs = 15_000): Promise<string | null> {
  try {
    const response = await send(LATEST_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'Accept-Language': '*' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const { tag_name: tag } = (await response.json()) as { tag_name?: unknown };
    const version = typeof tag === 'string' ? parts(tag) : null;
    return version ? version.join('.') : null;
  } catch {
    return null;
  }
}
