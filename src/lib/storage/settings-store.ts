import { storage } from 'wxt/utils/storage';
import type { Logger } from '../log';
import { coerceSettings, DEFAULT_SETTINGS, type Settings } from '../settings';

/**
 * Settings sync across the user's browsers through `storage.sync`. Values are
 * always passed through coerceSettings, so a newer or older stored shape can
 * never break the extension.
 */
const item = storage.defineItem<Partial<Settings>>('sync:settings', {
  fallback: {},
  version: 1,
});

export async function loadSettings(): Promise<Settings> {
  return coerceSettings({ ...DEFAULT_SETTINGS, ...(await item.getValue()) });
}

/**
 * Gives the stored settings to `take` when it is called for the first time.
 * Where they cannot be read, they are read again at each call until they are.
 */
export function settingsReader(
  take: (settings: Settings) => void,
  log: Pick<Logger, 'error'>,
): () => Promise<void> {
  let read = false;
  return async () => {
    if (read) return;
    try {
      take(await loadSettings());
      read = true;
    } catch (error) {
      log.error('Could not read the settings', error);
    }
  };
}

let saving: Promise<unknown> = Promise.resolve();

/**
 * Lays `patch` over the stored settings. Saves run one after the other: two
 * started together would both read the old settings, and the second would
 * write back what the first changed.
 */
export function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const run = saving.then(async () => {
    const next = coerceSettings({ ...(await loadSettings()), ...patch });
    await item.setValue(next);
    return next;
  });
  saving = run.catch(() => undefined);
  return run;
}

export async function resetSettings(): Promise<Settings> {
  await item.setValue({ ...DEFAULT_SETTINGS });
  return { ...DEFAULT_SETTINGS };
}

export function watchSettings(callback: (settings: Settings) => void): () => void {
  return item.watch((value) => callback(coerceSettings({ ...DEFAULT_SETTINGS, ...value })));
}

export function exportSettings(settings: Settings): string {
  return `${JSON.stringify({ app: 'pawchive-downloader', version: 1, settings }, null, 2)}\n`;
}

/**
 * The settings in an exported file, laid over `current`: what the file does
 * not name (a setting newer than the file) stays as it is. Throws when the
 * file is not settings (a backup, a favorites list), which would otherwise
 * reset every setting to its default.
 */
export function parseSettingsFile(text: string, current: Settings = DEFAULT_SETTINGS): Settings {
  const parsed: unknown = JSON.parse(text);
  const body =
    parsed && typeof parsed === 'object' && 'settings' in parsed
      ? (parsed as { settings: unknown }).settings
      : parsed;
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !Object.keys(body).some((key) => key in DEFAULT_SETTINGS)
  ) {
    throw new Error('Not a settings file');
  }
  // Also one by one: a file that names one kind of file keeps the others.
  const { categories } = body as Partial<Settings>;
  return coerceSettings({
    ...current,
    ...body,
    categories: { ...current.categories, ...categories },
  });
}
