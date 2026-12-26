import { browser, type Browser } from 'wxt/browser';
import {
  BCP47,
  formatBytes as fmtBytes,
  formatDate as fmtDate,
  formatDuration as fmtDuration,
  formatNumber as fmtNumber,
  formatRelative as fmtRelative,
  translate,
  type MessageKey,
  type Params,
} from '../../lib/i18n';
import type { JobSummary } from '../../lib/jobs/types';
import { LIVE_PORT, type LiveEvent } from '../../lib/messages';
import type { LogEntry } from '../../lib/log';
import {
  DEFAULT_SETTINGS,
  resolveLocale,
  type Locale,
  type Look,
  type Settings,
} from '../../lib/settings';
import { loadSettings, saveSettings, watchSettings } from '../../lib/storage/settings-store';
import { isHandLook, LOOK_INFO } from '../looks/looks';
import { toast } from './toasts.svelte';

/**
 * Shared reactive state for every UI surface: settings (synced with storage),
 * the active locale, and the live job list pushed by the background.
 */
export const app = $state({
  settings: { ...DEFAULT_SETTINGS } as Settings,
  locale: 'en' as Locale,
  ready: false,
  jobs: [] as JobSummary[],
  /** Goes up when a finished download was recorded: read the history again. */
  saved: 0,
  watchNew: 0,
  connected: false,
  systemDark: true,
  /** High contrast (forced colors) is on: hand-drawn looks step aside. */
  forcedColors: false,
});

const logListeners = new Set<(entry: LogEntry) => void>();

function uiLanguage(): string {
  try {
    return browser.i18n.getUILanguage();
  } catch {
    return navigator.language;
  }
}

function applySettings(settings: Settings): void {
  app.settings = settings;
  app.locale = resolveLocale(settings.language, uiLanguage());
}

/** Settings saves this page started: the latest one, and how many still run. */
let latestSave = 0;
let savesRunning = 0;
let started: Promise<void> | null = null;

export function startApp(): Promise<void> {
  started ??= (async () => {
    applySettings(await loadSettings());
    // While this page's own saves run, their writes echo back here one by
    // one; the last save's result (read from storage) is applied instead.
    watchSettings((settings) => {
      if (savesRunning === 0) applySettings(settings);
    });
    const media = matchMedia('(prefers-color-scheme: dark)');
    app.systemDark = media.matches;
    media.addEventListener('change', (e) => (app.systemDark = e.matches));
    const forced = matchMedia('(forced-colors: active)');
    app.forcedColors = forced.matches;
    forced.addEventListener('change', (e) => (app.forcedColors = e.matches));
    app.ready = true;
    connectLive();
  })();
  return started;
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const save = ++latestSave;
  savesRunning++;
  applySettings({ ...app.settings, ...patch });
  try {
    const saved = await saveSettings(patch);
    // A change made meanwhile is on screen already; this save's result would
    // briefly undo it.
    if (save === latestSave) applySettings(saved);
  } finally {
    savesRunning--;
  }
}

/** Translation bound to the current UI language; reactive in templates. */
export function t(key: MessageKey | (string & {}), params?: Params): string {
  return translate(app.locale, key, params);
}

/** "5 minutes ago" goes on while it is looked at. */
let beat = $state(0);
setInterval(() => (beat += 1), 15_000);

export const fmt = {
  bytes: (n: number) => fmtBytes(n, app.locale),
  number: (n: number) => fmtNumber(n, app.locale),
  duration: (ms: number) => fmtDuration(ms, app.locale),
  relative: (at: number) => {
    void beat;
    return fmtRelative(at, app.locale);
  },
  date: (value: string | number | null, withTime = false) => fmtDate(value, app.locale, withTime),
};

// ------------------------------------------------------------------ theme

/**
 * The look in use: the chosen one, or Standard while high contrast is on,
 * since a hand-drawn look paints its own colors that high contrast can't
 * replace.
 */
export function activeLook(): Look {
  return app.forcedColors ? 'standard' : app.settings.look;
}

/**
 * What a theme uses in place of the default purple, so that its menu and
 * title bar belong to it. A color picked by hand is used as it is.
 */
const THEME_ACCENT: Partial<Record<string, string>> = {
  paper: '#a8743a',
  mint: '#1f9a76',
  plum: '#b45cf0',
  forest: '#2fae78',
  ember: '#d9582c',
  ocean: '#2f8fe0',
  cherry: '#e0416e',
};

export function themeAccent(theme: string, accent: string): string {
  return (accent === DEFAULT_SETTINGS.accent && THEME_ACCENT[theme]) || accent;
}

export function themeAttributes(): {
  theme: string;
  look: string;
  accent: string;
  motion: string;
  blur: string;
  style: string;
} {
  const s = app.settings;
  // A hand-drawn look brings its own colors over the dark or the light theme.
  const chosen = activeLook();
  const look = isHandLook(chosen) ? LOOK_INFO[chosen] : null;
  const theme = look
    ? look.dark
      ? 'midnight'
      : 'light'
    : s.theme === 'system'
      ? app.systemDark
        ? 'midnight'
        : 'light'
      : s.theme;
  const reduce =
    s.reduceMotion === 'on' ||
    (s.reduceMotion === 'auto' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const accent = look?.accent ?? themeAccent(theme, s.accent);
  return {
    theme,
    look: look ? chosen : 'standard',
    accent,
    motion: reduce ? 'reduced' : 'full',
    blur: s.blurPreviews ? 'on' : 'off',
    style: `--accent:${accent}`,
  };
}

function applyTheme(el: HTMLElement, attrs: ReturnType<typeof themeAttributes>): void {
  el.dataset.theme = attrs.theme;
  el.dataset.look = attrs.look;
  el.dataset.motion = attrs.motion;
  el.dataset.blur = attrs.blur;
  el.style.setProperty('--accent', attrs.accent);
}

/** Keeps an element's theme attributes and language in sync with settings. */
export function themed(node: HTMLElement): void {
  $effect(() => {
    applyTheme(node, themeAttributes());
    node.lang = BCP47[app.locale];
  });
}

/** For extension pages: themes <html> and #app, and sets the page language. */
export function themeDocument(): void {
  $effect(() => {
    const attrs = themeAttributes();
    applyTheme(document.documentElement, attrs);
    applyTheme(document.getElementById('app')!, attrs);
    document.documentElement.lang = BCP47[app.locale];
  });
}

// ------------------------------------------------------------------- live

let port: Browser.runtime.Port | null = null;
let retry = 0;

function connectLive(): void {
  try {
    port = browser.runtime.connect({ name: LIVE_PORT });
  } catch {
    scheduleReconnect();
    return;
  }
  app.connected = true;
  port.onMessage.addListener((message: unknown) => {
    retry = 0;
    const event = message as LiveEvent;
    if (event.type === 'jobs') app.jobs = event.jobs;
    else if (event.type === 'saved') app.saved += 1;
    else if (event.type === 'unsaved') toast(t('downloads.unsaved'), 'error');
    else if (event.type === 'watch') app.watchNew = event.newCount;
    else if (event.type === 'log') for (const listener of logListeners) listener(event.entry);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    app.connected = false;
    scheduleReconnect();
  });
}

function scheduleReconnect(): void {
  // The background worker may have been stopped by the browser; reconnecting
  // wakes it up again. Back off if the extension itself went away.
  retry = Math.min(retry + 1, 6);
  setTimeout(
    () => {
      if (!browser.runtime?.id) return;
      connectLive();
      // One may have been recorded while nobody listened.
      app.saved += 1;
    },
    250 * 2 ** retry,
  );
}

export function onLog(listener: (entry: LogEntry) => void): () => void {
  logListeners.add(listener);
  return () => logListeners.delete(listener);
}

// ------------------------------------------------------------------ jobs

export function overallProgress(jobs: readonly JobSummary[]): {
  active: number;
  /** Of these, the ones not waiting for their turn. */
  running: number;
  ratio: number;
  speed: number;
} {
  const active = jobs.filter(
    (j) => j.status === 'running' || j.status === 'queued' || j.status === 'resolving',
  );
  let done = 0;
  let total = 0;
  let speed = 0;
  for (const job of active) {
    done += job.stats.done + job.stats.failed + job.stats.skipped + (job.stats.partial ?? 0);
    total += job.stats.total;
    speed += job.speed;
  }
  return {
    active: active.length,
    running: active.filter((j) => j.status !== 'queued').length,
    ratio: total ? done / total : 0,
    speed,
  };
}
