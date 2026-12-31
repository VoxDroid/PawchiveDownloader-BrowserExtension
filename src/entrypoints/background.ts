import { browser, type Browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { storage } from 'wxt/utils/storage';
import { translate, type MessageKey, type Params } from '../lib/i18n';
import { creatorPosts } from '../lib/jobs/creator';
import { DownloadEngine, type DownloadState } from '../lib/jobs/engine';
import type { Job, JobRequest } from '../lib/jobs/types';
import { computeStats } from '../lib/jobs/plan';
import { LogBook, type LogEntry } from '../lib/log';
import {
  LIVE_PORT,
  type BackgroundApi,
  type BackgroundRequest,
  type LiveEvent,
  type OffscreenReport,
  type Reply,
  type TabMessage,
} from '../lib/messages';
import { SiteLimiter } from '../lib/net/limiter';
import { ApiError, PawchiveClient } from '../lib/pawchive/client';
import {
  AppBridge,
  appReadsTags,
  BridgeError,
  EMPTY_BRIDGE,
  type BridgeState,
} from '../lib/bridge';
import { favoriteKey, parseFavorites, type Favorite } from '../lib/favorites';
import { AppWatchQueue, pendingId, type PendingWatch, type SyncOutcome } from '../lib/appwatch';
import type { SiteFavorite } from '../lib/pawchive/account';
import {
  CHECK_EVERY_MS,
  isDue,
  isNewer,
  NO_UPDATE,
  readLatest,
  RETRY_AFTER_MS,
  type UpdateState,
} from '../lib/update';
import { GoneFiles, type GoneFile } from '../lib/gone';
import {
  coerceFavorites,
  coerceHistory,
  coerceWatchlist,
  createBackup,
  missingWatches,
  parseBackup,
  planRestore,
} from '../lib/backup';
import { SITE_PAGE_MATCHES, SITES, SITE_IDS } from '../lib/pawchive/sites';
import { parsePageUrl } from '../lib/pawchive/urls';
import {
  AUTO_RETRY_LIMIT,
  coerceSettings,
  DEFAULT_SETTINGS,
  resolveLocale,
  type Locale,
  type Settings,
} from '../lib/settings';
import * as db from '../lib/storage/db';
import { lookAccent } from '../ui/looks/info';
import { editor, serial } from '../lib/storage/editor';
import {
  loadSettings,
  saveSettings,
  settingsReader,
  watchSettings,
} from '../lib/storage/settings-store';
import { updateAsk } from '../lib/storage/prefs';
import {
  applyCheck,
  createWatchEntry,
  findWatch,
  lookForLatePosts,
  markSeen,
  readOn,
  totalNew,
  watchId,
  watchName,
  type WatchEntry,
} from '../lib/watch';
import { localZipPort, offscreenZipPort, textObjectUrl } from '../lib/zip/hosts';

const IS_FIREFOX = import.meta.env.BROWSER === 'firefox';
const WATCH_ALARM = 'watch-check';
const RETRY_ALARM = 'auto-retry';
/** A media server that did not answer is skipped for this long. */
const MEDIA_DOWN_MS = 10 * 60_000;
const SITE_DOMAINS = SITE_IDS.flatMap((s) => SITES[s].domains);
const POST_LINKS = SITE_DOMAINS.flatMap((d) => [
  `https://${d}/*/user/*/post/*`,
  `https://www.${d}/*/user/*/post/*`,
]);
const CREATOR_LINKS = SITE_DOMAINS.flatMap((d) => [
  `https://${d}/*/user/*`,
  `https://www.${d}/*/user/*`,
]);

const jobsItem = storage.defineItem<Job[]>('local:jobs', { fallback: [] });
const watchItem = storage.defineItem<WatchEntry[]>('local:watchlist', { fallback: [] });
const logsItem = storage.defineItem<LogEntry[]>('local:logs', { fallback: [] });
const bridgeItem = storage.defineItem<BridgeState>('local:bridge', { fallback: EMPTY_BRIDGE });
const favoritesItem = storage.defineItem<Favorite[]>('local:favorites', { fallback: [] });
/** Posts opened before, newest first (read markers). */
const readsItem = storage.defineItem<string[]>('local:reads', { fallback: [] });
const MAX_READS = 20_000;
/** Files no longer on the site (see lib/gone.ts). Not part of backups. */
const goneItem = storage.defineItem<GoneFile[]>('local:gone', { fallback: [] });
/** Watch changes the desktop app has not taken yet (see lib/appwatch.ts). */
const pendingItem = storage.defineItem<PendingWatch[]>('local:appPending', { fallback: [] });
/**
 * The one-time offer to give the app what was watched before (`since`) it was
 * told of each change. Without a time it starts with the first change told, or
 * the first time it is asked for.
 */
const offerItem = storage.defineItem<{ since: number | null; done: boolean; declined?: boolean }>(
  'local:appOffer',
  { fallback: { since: null, done: false } },
);
/** "Watch in the app too" as last acted on, so that no change of it is missed. */
const switchItem = storage.defineItem<boolean>('local:appSwitch', { fallback: true });
/** The newest version of the extension, as last looked up (see lib/update.ts). */
const updateItem = storage.defineItem<UpdateState>('local:update', { fallback: NO_UPDATE });

const editWatchlist = editor(watchItem);
const editFavorites = editor(favoritesItem);
const editReads = editor(readsItem);
const editPending = editor(pendingItem);
const goneFiles = new GoneFiles(goneItem);

export default defineBackground({
  type: 'module',
  main() {
    let settings: Settings = { ...DEFAULT_SETTINGS };
    const logbook = new LogBook(2000, settings.logLevel);
    const log = logbook.logger('background');
    const limiter = new SiteLimiter({ maxActive: 5, minIntervalMs: settings.requestIntervalMs });
    const client = new PawchiveClient({
      limiter,
      onRetry: ({ url, attempt, delayMs, reason }) =>
        log.info(
          `Retrying ${new URL(url).pathname} (${reason}, attempt ${attempt}) in ${Math.round(delayMs / 1000)} s`,
        ),
    });
    const ports = new Set<Browser.runtime.Port>();
    const offscreen = IS_FIREFOX ? null : offscreenZipPort(limiter);

    /** A step that fails is no reason to go without the others, least of all the queue. */
    const attempt = (what: string, step: () => Promise<unknown>) =>
      step().catch((error) => log.error(`Could not ${what}`, error));
    const locale = (): Locale => resolveLocale(settings.language, browser.i18n.getUILanguage());
    const t = (key: MessageKey, params?: Params) => translate(locale(), key, params);

    // ------------------------------------------------------------- live UI

    let broadcastQueued = false;
    function broadcast(event: LiveEvent): void {
      for (const port of ports) {
        try {
          port.postMessage(event);
        } catch {
          ports.delete(port);
        }
      }
    }
    function scheduleJobsBroadcast(): void {
      if (broadcastQueued) return;
      broadcastQueued = true;
      setTimeout(() => {
        broadcastQueued = false;
        broadcast({ type: 'jobs', jobs: engine.list() });
        void updateBadge();
        updateHeartbeat();
      }, 200);
    }

    logbook.subscribe((entry) => {
      broadcast({ type: 'log', entry });
      scheduleLogSave();
    });
    let logSave: ReturnType<typeof setTimeout> | null = null;
    function scheduleLogSave(): void {
      logSave ??= setTimeout(() => {
        logSave = null;
        void logsItem.setValue(logbook.list().slice(-500));
      }, 3000);
    }

    // -------------------------------------------------------------- engine

    /**
     * Which recorded files are still on disk, from the browser's download
     * list (see db.presenceFrom). Files deleted since download again.
     */
    async function stillOnDisk(records: db.FileRecord[]): Promise<Set<string>> {
      if (!records.some((r) => r.downloadId !== undefined || r.zipDownloadId !== undefined)) {
        return new Set(records.map((r) => r.hash));
      }
      const look = async () => {
        const list = await browser.downloads.search({ limit: 0 });
        return new Map(
          list.map((d) => [d.id, { there: d.exists !== false, filename: d.filename }] as const),
        );
      };
      // Searching makes the browser check its files again (Chromium at most
      // every 10 seconds); the answer arrives a moment later, about 140 ms
      // in tests, so look twice.
      await look();
      await new Promise((resolve) => setTimeout(resolve, 250));
      return db.presenceFrom(records, await look());
    }

    // The desktop app, when it runs and was paired (see lib/bridge.ts).
    const bridge = new AppBridge({
      fetch: (input, init) => fetch(input, init),
      load: async () => ({ ...EMPTY_BRIDGE, ...(await bridgeItem.getValue()) }),
      save: (state) => bridgeItem.setValue(state),
      list: async (request) => {
        const creator = await client
          .getCreator(request.service, request.creatorId)
          .catch(() => null);
        const posts = await creatorPosts(client, request);
        return {
          name: creator?.name ?? request.creatorId,
          refs: posts.map((p) => ({ service: p.service, creatorId: p.creatorId, postId: p.id })),
        };
      },
    });

    /** Runs a bridge call, turning "app closed" and similar into a result. */
    async function viaBridge<T extends object>(
      run: () => Promise<T>,
    ): Promise<({ ok: true } & T) | { ok: false; code: string }> {
      try {
        return { ok: true, ...(await run()) };
      } catch (error) {
        if (error instanceof BridgeError) return { ok: false, code: error.code };
        return { ok: false, code: 'network' };
      }
    }

    // ------------------------------------------------- watching in the app

    const appWatches = new AppWatchQueue({
      load: () => pendingItem.getValue(),
      edit: editPending,
      watch: (service, creatorId, name, tag, at) => bridge.watch(service, creatorId, name, tag, at),
      unwatch: (service, creatorId, tag, at) => bridge.unwatch(service, creatorId, tag, at),
      dropped: (entry, why) =>
        log.warn(`Not told Pawchive Downloader: ${entry.op} ${watchName(entry)}`, why),
    });

    const paired = async (): Promise<boolean> => Boolean((await bridgeItem.getValue())?.token);

    /**
     * Tells the paired app of creators watched or no longer watched, at once or
     * when it runs. Says what became of it: the worst of them.
     */
    async function tellApp(
      op: PendingWatch['op'],
      entries: ReadonlyArray<
        Pick<WatchEntry, 'service' | 'creatorId' | 'tag' | 'name'> & { addedAt?: number }
      >,
      /** Picked for the app by hand, whatever the switch says. */
      byHand = false,
    ): Promise<SyncOutcome | undefined> {
      if (entries.length === 0 || !(await paired())) return undefined;
      const at = Date.now();
      // From here on the app hears of changes: what is watched now is not to
      // be offered.
      const offer = await offerItem.getValue();
      if (op === 'watch' && offer.since === null) {
        const since = Math.min(at, ...entries.map((e) => e.addedAt ?? at));
        await offerItem.setValue({ ...offer, since });
      }
      const changes = entries.map(({ service, creatorId, tag, name }) => ({
        op,
        service,
        creatorId,
        ...(tag ? { tag } : {}),
        name,
        at,
        ...(byHand ? { byHand } : {}),
      }));
      await appWatches.add(changes);
      const outcomes = await flushWaiting();
      // (The app may have forgotten this browser just now: nothing to promise.)
      if (!(await paired())) return undefined;
      const all = changes.map((change) => outcomes.get(pendingId(change)));
      const worst = ['unknown-browser', 'old-app', 'waiting', 'refused'] as const;
      return worst.find((o) => all.includes(o)) ?? 'sent';
    }

    /** The same, where the settings say that watching goes to the app too. */
    const syncApp = (...args: Parameters<typeof tellApp>) =>
      settings.watchInApp ? tellApp(...args) : Promise.resolve(undefined);

    const switchTurn = serial();
    /**
     * Acts on "Watch in the app too" where it is not as it was last time: the
     * worker may have slept through the change. `on` is what a change says.
     */
    const followSwitch = (on?: boolean): Promise<unknown> =>
      attempt('act on "Watch in the app too"', () =>
        switchTurn(async () => {
          const now = on ?? (await loadSettings()).watchInApp;
          if (now === (await switchItem.getValue())) return;
          // Off, nothing more goes to the app but what was picked for it by
          // hand; on again, what was watched meanwhile can be offered to it.
          await editPending((list) => list.filter((p) => p.byHand));
          await offerItem.setValue({ since: now ? Date.now() : null, done: false });
          await switchItem.setValue(now);
        }),
      );

    // What a change of the settings sets off. Listened to at once: only then
    // does a change wake a sleeping worker.
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' || !changes.settings) return;
      const { oldValue, newValue } = changes.settings;
      const read = (stored: unknown) =>
        coerceSettings({ ...DEFAULT_SETTINGS, ...(stored as Partial<Settings> | undefined) });
      const next = read(newValue);
      void followSwitch(next.watchInApp);
      if (next.checkUpdates !== read(oldValue).checkUpdates) {
        // Decided by hand: the question is not to come up any more.
        void updateAsk.setValue('answered');
        if (next.checkUpdates) void lookForUpdate();
      }
    });

    /** Sends what waits, as the switch stands now. */
    async function flushWaiting(): Promise<Map<string, SyncOutcome>> {
      await followSwitch();
      return appWatches.flush();
    }

    /** Sends what waits, when there is something and someone to send it to. */
    async function sendPending(): Promise<void> {
      if ((await pendingItem.getValue()).length > 0 && (await paired())) await flushWaiting();
    }

    /** What was watched before the app heard of each change. */
    async function beforeSync(): Promise<WatchEntry[]> {
      let offer = await offerItem.getValue();
      if (offer.since === null) {
        offer = { ...offer, since: Date.now() };
        await offerItem.setValue(offer);
      }
      if (offer.done && !offer.declined) return [];
      return (await watchItem.getValue()).filter((e) => e.addedAt < offer.since!);
    }

    /**
     * A new pairing (`since`), or none. Ended, what waited goes. A new one
     * keeps what nothing else would bring back: what was picked by hand, and
     * stops of what is not watched again. The other watches are offered again.
     */
    async function forgetSync(since: number | null): Promise<void> {
      const watched = new Set((await watchItem.getValue()).map(pendingId));
      await editPending((list) =>
        since === null
          ? []
          : list.filter((p) => (p.op === 'unwatch' ? !watched.has(pendingId(p)) : p.byHand)),
      );
      await offerItem.setValue({ since, done: false });
    }

    /** Where no page is open to hear it: the app may leave large files out. */
    function warnLeftOut(sent: { large?: boolean } | null): void {
      if (sent?.large) void notifyProblem('large', 'bridge.largeLeftOut');
    }

    /**
     * Starts a download where the settings want it: in the desktop app when
     * downloads go to it and it runs, else here.
     */
    async function startDownload(
      request: JobRequest,
    ): Promise<{ duplicate: boolean; inApp: boolean; large?: boolean }> {
      if (settings.sendToApp) {
        const sent = await viaBridge(() => bridge.send(request));
        if (sent.ok) {
          if (sent.large)
            log.warn('The desktop app is too old for the large temporary files of Pawchive');
          const { duplicate, large } = sent;
          return { duplicate, inApp: true, ...(large ? { large } : {}) };
        }
        // It may have it all the same: then it is not for the browser, too.
        if (sent.code === 'unsure') throw new BridgeError('unsure');
        log.info(`The desktop app did not take a download (${sent.code})`);
      }
      return { duplicate: (await engine.createChecked(request)).duplicate, inApp: false };
    }

    /** What a file's server answers, asking for its first byte only. */
    async function fileStatus(url: string): Promise<number | null> {
      try {
        const response = await fetch(url, {
          headers: { Range: 'bytes=0-0' },
          signal: AbortSignal.timeout(10_000),
        });
        void response.body?.cancel();
        limiter.note(url, response.status, response.headers.get('Retry-After'));
        return response.status;
      } catch {
        return null;
      }
    }

    const engine = new DownloadEngine({
      client,
      limiter,
      gone: goneFiles,
      statusOf: fileStatus,
      settings: () => settings,
      log: logbook.logger('engine'),
      zip: IS_FIREFOX ? localZipPort(limiter) : offscreen!,
      textUrl: textObjectUrl,
      downloads: {
        async start({ url, filename, conflictAction }) {
          return browser.downloads.download({
            url,
            filename,
            conflictAction: conflictAction === 'prompt' ? 'uniquify' : conflictAction,
            saveAs: conflictAction === 'prompt',
          });
        },
        async cancel(id) {
          await browser.downloads.cancel(id);
        },
        async erase(id) {
          await browser.downloads.erase({ id });
        },
        async removeFile(id) {
          await browser.downloads.removeFile(id);
        },
        async running() {
          const list = await browser.downloads.search({ state: 'in_progress', limit: 0 });
          // (Not a text of ours that waits in a "Save as" window.)
          return list
            .filter((d) => d.byExtensionId === browser.runtime.id && /^http/.test(d.url))
            .map((d) => d.id);
        },
        async get(id) {
          const [item] = await browser.downloads.search({ id });
          if (!item) return null;
          return {
            id,
            state: item.state as DownloadState,
            bytesReceived: item.bytesReceived ?? 0,
            totalBytes: item.totalBytes ?? 0,
            error: item.error ?? undefined,
            mime: item.mime,
            filename: item.filename,
          };
        },
      },
      store: { load: () => jobsItem.getValue(), save: (jobs) => jobsItem.setValue(jobs) },
      history: {
        knownHashes: (hashes) => db.knownHashes(hashes, stillOnDisk),
        wholePosts: (keys) => db.wholePosts(keys),
        savedTexts: (keys) => db.savedTexts(keys),
        record: (files, posts) => db.recordDownloads(files, posts),
        add: async (entry) => {
          await db.addHistory(entry);
          broadcast({ type: 'saved' });
        },
      },
      onChange: scheduleJobsBroadcast,
      onJobFinished: (job) => notifyJob(job),
      onUnsaved: () => {
        broadcast({ type: 'unsaved' });
        void notifyProblem('unsaved', 'downloads.unsaved');
      },
    });

    browser.downloads.onChanged.addListener((delta) => {
      engine.onDownloadChanged(
        delta.id,
        delta.state?.current as DownloadState | undefined,
        delta.error?.current,
      );
    });
    browser.downloads.onErased.addListener((id) => engine.onDownloadErased(id));

    // Keep the worker alive and progress fresh while something downloads. Also
    // while the watchlist is checked: waiting for a site that asked for a break,
    // or does not answer, is nothing to do for the browser, which stops it then.
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    function updateHeartbeat(): void {
      const busy = engine.busy || checking !== null;
      if (busy && !heartbeat) {
        heartbeat = setInterval(() => {
          void engine.refreshProgress();
          void browser.runtime.getPlatformInfo();
        }, 1000);
      } else if (!busy && heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    }

    // --------------------------------------------------------------- badge

    async function updateBadge(): Promise<void> {
      const running = engine.activeCount;
      if (running > 0) {
        await browser.action.setBadgeBackgroundColor({
          color: lookAccent(settings.look, settings.accent),
        });
        await browser.action.setBadgeText({ text: String(running) });
        return;
      }
      const fresh = totalNew(await watchItem.getValue());
      await browser.action.setBadgeBackgroundColor({ color: '#3ccf91' });
      await browser.action.setBadgeText({
        text: fresh > 0 ? (fresh > 99 ? '99+' : String(fresh)) : '',
      });
    }

    // --------------------------------------------------------- new versions

    async function lookForUpdate(): Promise<boolean> {
      const latest = await readLatest((input, init) => fetch(input, init));
      const now = Date.now();
      await updateItem.setValue(
        latest
          ? { latest, checkedAt: now }
          : {
              latest: (await updateItem.getValue()).latest,
              checkedAt: now - CHECK_EVERY_MS + RETRY_AFTER_MS,
            },
      );
      return latest !== null;
    }

    /** The published version, when it is newer than this one. */
    async function newerVersion(): Promise<string | null> {
      const { latest } = await updateItem.getValue();
      return isNewer(latest, browser.runtime.getManifest().version) ? latest : null;
    }

    // ------------------------------------------------------- notifications

    async function notify(id: string, title: string, message: string): Promise<void> {
      try {
        await browser.notifications.create(id, {
          type: 'basic',
          iconUrl: browser.runtime.getURL('/icon/128.png'),
          title,
          message,
        });
      } catch (error) {
        log.debug('Notification failed', error);
      }
    }

    /** Something went wrong that no page may be open to say. */
    async function notifyProblem(id: string, message: MessageKey): Promise<void> {
      if (settings.notifications !== 'none') await notify(id, t('app.name'), t(message));
    }

    function notifyJob(job: Job): void {
      const stats = computeStats(job.items);
      if (settings.notifications === 'none') return;
      const failed = job.status === 'failed' || stats.failed > 0;
      if (settings.notifications === 'errors' && !failed) return;
      if (job.status === 'cancelled') return;
      // Private notifications never show post titles or creator names.
      const name = settings.privateNotifications ? t('notify.aDownload') : job.title;
      const title =
        job.status === 'failed'
          ? t('notify.jobFailed', { title: name })
          : t('notify.jobDone', { title: name });
      const message =
        job.error === 'nothing-found'
          ? t('error.nothingFound')
          : stats.failed > 0
            ? t('notify.jobPartial', { count: stats.failed, done: stats.done })
            : t('notify.jobDoneBody', { count: stats.done });
      void notify(`job:${job.id}`, title, message);
    }

    /**
     * Like a message, a click or an alarm may be what woke the worker: it waits
     * until the settings and the queue are loaded.
     */
    const whenReady = (run: () => void): void => void prepared().then(run);

    browser.notifications.onClicked.addListener((id) => {
      whenReady(() => {
        void openDashboard(id.startsWith('watch') ? 'watchlist' : 'downloads');
        void browser.notifications.clear(id);
      });
    });

    async function openDashboard(tab = 'downloads'): Promise<void> {
      const url = browser.runtime.getURL(`/options.html#${tab}`);
      const [existing] = await browser.tabs.query({ url: browser.runtime.getURL('/options.html') });
      if (existing?.id !== undefined) {
        await browser.tabs.update(existing.id, { active: true, url });
        if (existing.windowId !== undefined)
          await browser.windows.update(existing.windowId, { focused: true });
      } else {
        await browser.tabs.create({ url });
      }
    }

    // ----------------------------------------------------------- watchlist

    let checking: Promise<{ found: number; failed: number }> | null = null;
    async function checkWatchlist(
      only?: ReadonlySet<string>,
    ): Promise<{ found: number; failed: number }> {
      if (checking) {
        // A creator just added is not in the running check: check it after.
        return only ? checking.then(() => checkWatchlist(only)) : checking;
      }
      checking = (async () => {
        // A check takes a while (one request per creator); each result is
        // applied to the entry as it is by then, so creators added, removed
        // or changed meanwhile stay as they are.
        // Those checked longest ago go first: a check broken off half way goes
        // on with the others the next time.
        const last = (e: WatchEntry) => e.lastCheckedAt ?? 0;
        const targets = (await watchItem.getValue())
          .filter((e) => !only || only.has(e.key))
          .sort((a, b) => last(a) - last(b));
        let found = 0;
        let failed = 0;
        const fresh: string[] = [];
        for (const target of targets) {
          let page: Awaited<ReturnType<typeof readOn>> | null = null;
          let late: Awaited<ReturnType<typeof lookForLatePosts>> | undefined;
          let failure: unknown = null;
          // An entry for a tag reads the tag's list, not the whole one. A page is
          // read once, whoever asks for it.
          const pages = new Map<number, ReturnType<typeof client.getCreatorPage>>();
          const list = (offset: number) => {
            const { service, creatorId, tag } = target;
            const read =
              pages.get(offset) ??
              client.getCreatorPage(service, creatorId, offset, null, undefined, tag);
            pages.set(offset, read);
            return read;
          };
          try {
            const first = await list(0);
            const found = await readOn(target, first, list);
            late = await lookForLatePosts(target, first, {
              updated: async () =>
                (await client.getCreator(target.service, target.creatorId)).updated,
              page: list,
            });
            if (late.error)
              log.warn(`Could not look for late posts of ${watchName(target)}`, late.error);
            late.posts.push(...found.late);
            page = found;
          } catch (error) {
            failure = error;
            failed += 1;
            log.warn(`Could not check ${watchName(target)}`, error);
          }
          let entry: WatchEntry | null = null;
          let newIds: string[] = [];
          let autoIds: string[] = [];
          const written = await editWatchlist((entries) => {
            const current = entries.find((e) => e.key === target.key);
            if (!current) return entries;
            if (page) {
              const result = applyCheck(current, page.page, Date.now(), late);
              newIds = result.found.map((p) => p.id);
              autoIds = current.autoDownload ? result.auto : [];
              entry = result.entry;
            } else {
              entry = {
                ...current,
                lastCheckedAt: Date.now(),
                error: failure instanceof Error ? failure.message : String(failure),
              };
            }
            const next = entry;
            return entries.map((e) => (e.key === target.key ? next : e));
          }).catch((error) => log.warn(`Could not note the check of ${watchName(target)}`, error));
          // (No room on the disk: the others are looked at all the same.)
          if (!written && page) failed += 1;
          const checked = entry as WatchEntry | null;
          if (!written || !checked || newIds.length === 0) continue;
          found += newIds.length;
          fresh.push(watchName(checked));
          log.info(`${newIds.length} new posts from ${watchName(checked)}`);
          // What could not be queued stays among the new posts.
          if (autoIds.length > 0)
            await downloadNew(checked.key, autoIds)
              .then(warnLeftOut)
              .catch((error) =>
                log.error(`Could not download the new posts of ${watchName(checked)}`, error),
              );
        }
        const entries = await watchItem.getValue();
        if (found > 0 && settings.notifications === 'all') {
          void notify(
            `watch:${Date.now()}`,
            t('notify.newPosts', { count: found }),
            settings.privateNotifications ? '' : fresh.slice(0, 5).join(', '),
          );
        }
        broadcast({ type: 'watch', newCount: totalNew(entries) });
        void updateBadge();
        return { found, failed };
      })().finally(() => {
        checking = null;
        updateHeartbeat();
      });
      updateHeartbeat();
      return checking;
    }

    const oneByOne = serial();
    /**
     * Downloads the new posts of a watched creator, or those of `only`, and then
     * takes them off the new ones. Stopped in between they are still new, not
     * lost. Two clicks (or two tabs) queue them once: one goes after the other.
     */
    const downloadNew = (key: string, only?: string[]) =>
      oneByOne(async () => {
        const entry = (await watchItem.getValue()).find((e) => e.key === key);
        const ids = (entry?.newPosts ?? [])
          .map((p) => p.id)
          .filter((id) => !only || only.includes(id));
        if (!entry || ids.length === 0) return null;
        const started = await startDownload({
          kind: 'creator',
          service: entry.service,
          creatorId: entry.creatorId,
          ...(entry.tag ? { tag: entry.tag } : {}),
          postIds: ids,
        });
        await updateWatch(key, (e) => markSeen(e, ids));
        return started;
      });

    async function updateWatch(
      key: string,
      change: (entry: WatchEntry) => WatchEntry | null,
    ): Promise<void> {
      const next = await editWatchlist((entries) =>
        entries.flatMap((e) =>
          e.key === key ? [change(e)].filter((x): x is WatchEntry => x !== null) : [e],
        ),
      );
      broadcast({ type: 'watch', newCount: totalNew(next) });
      void updateBadge();
    }

    /** Watches a creator or a tag of theirs; `added` is false where it was already. */
    async function addWatch(
      service: string,
      creatorId: string,
      name?: string,
      tag?: string | null,
    ): Promise<{ entry: WatchEntry; added: boolean }> {
      let existing: WatchEntry | undefined;
      const found = name ? null : await client.getCreator(service, creatorId).catch(() => null);
      // (One the site cannot describe goes by its id.)
      const known = name ?? found?.name ?? creatorId;
      const entry = createWatchEntry(service, creatorId, known, Date.now(), tag);
      await editWatchlist((entries) => {
        existing = findWatch(entries, service, creatorId, tag);
        return existing ? entries : [...entries, entry];
      });
      if (existing) return { entry: existing, added: false };
      log.info(`Watching ${watchName(entry)}`);
      // Take a baseline right away so the next check can find new posts.
      void checkWatchlist(new Set([entry.key]));
      return { entry, added: true };
    }

    // ------------------------------------------------- favorites of a site

    async function addSiteFavorites(
      items: readonly SiteFavorite[],
      list: 'watch' | 'favorites',
      where: 'extension' | 'app',
    ): Promise<
      | { ok: true; added: number; already: number; skipped?: number; app?: SyncOutcome }
      | { ok: false; code: string }
    > {
      // (Posts cannot be watched.)
      const creators = items.filter((i) => i.kind === 'creator');
      if (where === 'app') {
        if (list === 'watch') {
          const app = await tellApp('watch', creators, true);
          if (!app) return { ok: false, code: 'not-paired' };
          return { ok: true, added: creators.length, already: 0, app };
        }
        return viaBridge(async () => {
          const { added, skipped } = await bridge.addFavorites(
            items.map(({ service, creatorId, postId, name }) => ({
              service,
              creatorId,
              postId,
              title: name,
            })),
          );
          const already = items.length - added - skipped;
          return { added, already, ...(skipped ? { skipped } : {}) };
        });
      }
      const now = Date.now();
      if (list === 'favorites') {
        let added = 0;
        await editFavorites((all) => {
          const have = new Set(all.map((f) => f.key));
          const fresh = items.flatMap(({ kind, service, creatorId, postId, name }) => {
            const key = favoriteKey(kind, service, creatorId, postId);
            if (have.has(key)) return [];
            const favorite = { key, kind, service, creatorId, postId };
            return [{ ...favorite, title: name, note: '', addedAt: now }];
          });
          added = fresh.length;
          return added ? [...fresh, ...all] : all;
        });
        return { ok: true, added, already: items.length - added };
      }
      let fresh: WatchEntry[] = [];
      await editWatchlist((entries) => {
        fresh = creators
          .filter((c) => !findWatch(entries, c.service, c.creatorId))
          .map((c) => createWatchEntry(c.service, c.creatorId, c.name, now));
        return fresh.length ? [...entries, ...fresh] : entries;
      });
      if (fresh.length) {
        log.info(`Watching ${fresh.length} creators from a site's favorites`);
        void checkWatchlist(new Set(fresh.map((e) => e.key)));
      }
      const app = await syncApp('watch', fresh);
      return {
        ok: true,
        added: fresh.length,
        already: creators.length - fresh.length,
        ...(app ? { app } : {}),
      };
    }

    /**
     * Keeps an alarm that has the right period: the worker starts often, and one
     * made anew each time would fire a minute later, or never come due.
     */
    async function keepAlarm(name: string, periodInMinutes: number): Promise<void> {
      if (periodInMinutes <= 0) {
        await browser.alarms.clear(name);
        return;
      }
      const set = await browser.alarms.get(name);
      if (set?.periodInMinutes !== periodInMinutes)
        await browser.alarms.create(name, { periodInMinutes, delayInMinutes: 1 });
    }

    const scheduleWatchAlarm = (): void =>
      void keepAlarm(WATCH_ALARM, settings.watchIntervalMinutes);

    // Failed files go back in the queue by themselves after a while (the
    // check runs every minute; the setting decides how long they wait).
    void keepAlarm(RETRY_ALARM, 1);

    browser.alarms.onAlarm.addListener((alarm) => {
      whenReady(() => {
        if (alarm.name === WATCH_ALARM) void checkWatchlist();
        if (alarm.name === RETRY_ALARM && settings.autoRetryMinutes > 0) {
          engine.autoRetry(settings.autoRetryMinutes * 60_000, AUTO_RETRY_LIMIT);
        }
        if (alarm.name === RETRY_ALARM) void engine.endStrays();
        // Once a minute while paired: lets the desktop app show this browser
        // as connected (a local request, nothing leaves the computer).
        if (alarm.name === RETRY_ALARM) void bridge.checkIn().then(sendPending);
        // Once a day, for whoever asked for it.
        if (alarm.name === RETRY_ALARM && settings.checkUpdates)
          void updateItem.getValue().then((state) => isDue(state) && lookForUpdate());
      });
    });

    /** How the app lists this pairing: browser and extension name. */
    function extensionName(): string {
      const agent = navigator.userAgent;
      const brave = (navigator as Navigator & { brave?: unknown }).brave !== undefined;
      const browserName = IS_FIREFOX
        ? 'Firefox'
        : /Edg\//.test(agent)
          ? 'Edge'
          : /OPR\//.test(agent)
            ? 'Opera'
            : /Vivaldi\//.test(agent)
              ? 'Vivaldi'
              : brave
                ? 'Brave'
                : 'Chrome';
      return `${browserName}: ${browser.runtime.getManifest().name}`;
    }

    // ------------------------------------------------------- media servers

    const mediaDown = new Map<string, number>();

    /**
     * Whether the media server behind a file URL answers, with one tiny
     * request (the first byte), as the desktop app checks before a download.
     */
    async function checkMedia(url: string): Promise<{ reachable: boolean; host: string }> {
      let host = '';
      try {
        host = new URL(url).hostname;
      } catch {
        return { reachable: true, host };
      }
      const until = mediaDown.get(host);
      if (until !== undefined && until > Date.now()) return { reachable: false, host };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        await fetch(url, { headers: { Range: 'bytes=0-0' }, signal: controller.signal });
        mediaDown.delete(host);
        return { reachable: true, host };
      } catch {
        // No answer at all (timeout or refused): the server is down. Any
        // answer, even an error status, means it is up.
        mediaDown.set(host, Date.now() + MEDIA_DOWN_MS);
        log.warn(`The media server ${host} does not answer`);
        return { reachable: false, host };
      } finally {
        clearTimeout(timer);
      }
    }

    // -------------------------------------------------------- context menu

    async function buildMenus(): Promise<void> {
      await browser.contextMenus.removeAll();
      const create = (props: Browser.contextMenus.CreateProperties) =>
        browser.contextMenus.create(props, () => void browser.runtime.lastError);
      create({
        id: 'download-post-link',
        title: t('menu.downloadPost'),
        contexts: ['link'],
        targetUrlPatterns: POST_LINKS,
      });
      create({
        id: 'download-creator-link',
        title: t('menu.downloadCreator'),
        contexts: ['link'],
        targetUrlPatterns: CREATOR_LINKS,
      });
      create({
        id: 'watch-creator-link',
        title: t('menu.watchCreator'),
        contexts: ['link'],
        targetUrlPatterns: CREATOR_LINKS,
      });
      create({
        id: 'open-panel',
        title: t('menu.openPanel'),
        contexts: ['page'],
        documentUrlPatterns: [...SITE_PAGE_MATCHES],
      });
    }

    browser.contextMenus.onClicked.addListener((info, tab) => {
      void (async () => {
        await prepared();
        const target = parsePageUrl(info.linkUrl ?? '');
        if (info.menuItemId === 'open-panel' && tab?.id !== undefined) {
          await sendToTab(tab.id, { type: 'panel:open' });
          return;
        }
        if (target.kind === 'post' && info.menuItemId === 'download-post-link') {
          const { service, creatorId, postId } = target;
          warnLeftOut(
            await startDownload({ kind: 'refs', refs: [{ service, creatorId, postId }] }),
          );
          return;
        }
        // (These two are there on the link of a post, too: its creator is meant.)
        if (target.kind !== 'creator' && target.kind !== 'post') return;
        const tag = target.kind === 'creator' ? target.tag : undefined;
        if (info.menuItemId === 'download-creator-link') {
          warnLeftOut(
            await startDownload({
              kind: 'creator',
              service: target.service,
              creatorId: target.creatorId,
              ...(tag ? { tag } : {}),
            }),
          );
        } else if (info.menuItemId === 'watch-creator-link') {
          const { entry, added } = await addWatch(target.service, target.creatorId, undefined, tag);
          if (added) await syncApp('watch', [entry]);
        }
      })().catch((error) => {
        log.error('Context menu action failed', error);
        if (error instanceof BridgeError) void notifyProblem('unsure', 'bridge.unsure');
      });
    });

    async function sendToTab(tabId: number, message: TabMessage): Promise<void> {
      await browser.tabs
        .sendMessage(tabId, message)
        .catch((error) => log.debug('Tab did not answer', error));
    }

    browser.commands.onCommand.addListener((command) => {
      whenReady(() => {
        void browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
          if (tab?.id === undefined) return;
          if (command === 'toggle-panel') void sendToTab(tab.id, { type: 'panel:toggle' });
          if (command === 'download-page') void sendToTab(tab.id, { type: 'panel:quick-download' });
        });
      });
    });

    // ------------------------------------------------------------- routing

    type Handler<K extends keyof BackgroundApi> = (
      req: BackgroundApi[K]['req'],
    ) => Promise<BackgroundApi[K]['res']>;
    const handlers: { [K in keyof BackgroundApi]: Handler<K> } = {
      'jobs:create': ({ request }) => engine.createChecked(request),
      'jobs:start': ({ request }) => startDownload(request),
      'jobs:action': async ({ jobId, action }) => {
        await engine.act(jobId, action);
        return null;
      },
      'jobs:all': async ({ action }) => {
        await engine.actAll(action);
        return null;
      },
      'jobs:clear-finished': async () => {
        engine.clearFinished();
        return null;
      },
      'jobs:list': async () => engine.list(),
      'jobs:detail': async ({ jobId }) => engine.get(jobId) ?? null,
      'history:list': async () => coerceHistory(await db.listHistory()),
      'history:remove': async ({ ids }) => {
        await db.removeHistory(ids);
        return null;
      },
      'history:clear': async ({ forgetFiles }) => {
        await db.clearHistory(forgetFiles);
        log.info(forgetFiles ? 'History and downloaded-file records cleared' : 'History cleared');
        return null;
      },
      'history:known-hashes': async ({ hashes }) => [
        ...(await db.knownHashes(hashes, stillOnDisk)),
      ],
      'history:known-posts': async ({ keys }) => [...(await db.knownPosts(keys))],
      'history:stats': () => db.countKnown(),
      'history:requeue': async ({ id }) => {
        const entry = (await db.listHistory()).find((h) => h.id === id);
        if (!entry || entry.refs.length === 0) return null;
        return startDownload({
          kind: 'refs',
          title: entry.title,
          creator: entry.creator,
          refs: entry.refs,
          ...(entry.picks ? { picks: entry.picks } : {}),
          // What was asked for then, and again even what is there already.
          options: { ...entry.asked, mode: entry.mode, skipDownloaded: false, askAgain: true },
        });
      },
      // The panel on the site cannot use the downloads API itself.
      'links:save': async ({ name, text }) => {
        const file = await textObjectUrl(text, 'text/plain');
        try {
          await browser.downloads.download({
            url: file.url,
            filename: name,
            conflictAction: 'uniquify',
          });
        } finally {
          file.revoke();
        }
        return null;
      },
      'watch:list': () => watchItem.getValue(),
      'watch:add': async ({ service, creatorId, name, tag }) => {
        const { entry, added } = await addWatch(service, creatorId, name, tag);
        const app = added ? await syncApp('watch', [entry]) : undefined;
        return { ...entry, ...(app ? { app } : {}) };
      },
      'watch:remove': async ({ key }) => {
        const entry = (await watchItem.getValue()).find((e) => e.key === key);
        await updateWatch(key, () => null);
        const app = entry ? await syncApp('unwatch', [entry]) : undefined;
        return app ? { app } : {};
      },
      'watch:update': async ({ key, patch }) => {
        await updateWatch(key, (e) => ({ ...e, ...patch }));
        return null;
      },
      'watch:check': ({ key }) => checkWatchlist(key ? new Set([key]) : undefined),
      'watch:download-new': ({ key }) => downloadNew(key),
      'watch:mark-seen': async ({ key, ids }) => {
        const entries = await watchItem.getValue();
        for (const entry of entries)
          if (!key || entry.key === key) await updateWatch(entry.key, (e) => markSeen(e, ids));
        return null;
      },
      'watch:import': async ({ lines }) => {
        const added: WatchEntry[] = [];
        const failures: unknown[] = [];
        const existing = new Set(
          (await watchItem.getValue()).map((e) => watchId(e.service, e.creatorId, e.tag)),
        );
        for (const line of lines) {
          const ref = parsePageUrl(line.trim());
          if (ref.kind !== 'creator' && ref.kind !== 'post') continue;
          const tag = ref.kind === 'creator' ? ref.tag : null;
          if (existing.has(watchId(ref.service, ref.creatorId, tag))) continue;
          let name;
          try {
            name = (await client.getCreator(ref.service, ref.creatorId)).name;
          } catch (error) {
            // A creator the site does not know is no creator to watch. One
            // that could not be looked up would have its id for a name, for
            // good.
            if (!(error instanceof ApiError && error.notFound)) failures.push(error);
            continue;
          }
          added.push((await addWatch(ref.service, ref.creatorId, name, tag)).entry);
          existing.add(watchId(ref.service, ref.creatorId, tag));
        }
        // (Looking up many takes a while: some may be off the list again.)
        const still = new Set((await watchItem.getValue()).map((e) => e.key));
        const app = await syncApp(
          'watch',
          added.filter((e) => still.has(e.key)),
        );
        const [first] = failures;
        return {
          added: added.length,
          ...(app ? { app } : {}),
          failed: failures.length,
          ...(first ? { error: (first as Error).message } : {}),
        };
      },
      'media:check': async ({ url }) => checkMedia(url),
      'reads:mark': async ({ key }) => {
        await editReads((reads) =>
          reads[0] === key ? reads : [key, ...reads.filter((k) => k !== key)].slice(0, MAX_READS),
        );
        return null;
      },
      'favorites:list': async () => favoritesItem.getValue(),
      'backup:create': async () =>
        createBackup({
          settings: await loadSettings(),
          watchlist: await watchItem.getValue(),
          favorites: await favoritesItem.getValue(),
          history: await db.listHistory(),
          reads: await readsItem.getValue(),
        }),
      'backup:restore': async ({ text }) => {
        const backup = parseBackup(text);
        if (!backup) return { ok: false };
        const plan = planRestore(backup, {
          settings: await loadSettings(),
          watchlist: await watchItem.getValue(),
          favorites: await favoritesItem.getValue(),
          history: await db.listHistory(),
          reads: await readsItem.getValue(),
        });
        await saveSettings(plan.settings);
        // Added to the lists as they are now: nothing changed meanwhile is lost.
        const addMissing = <T extends { key: string }>(list: T[], extra: T[]) => {
          const have = new Set(list.map((x) => x.key));
          const add = extra.filter((x) => !have.has(x.key));
          return add.length ? [...list, ...add] : list;
        };
        let restored: WatchEntry[] = [];
        await editWatchlist((list) => {
          restored = missingWatches(list, backup.watchlist);
          return restored.length ? [...list, ...restored] : list;
        });
        await syncApp('watch', restored);
        await editFavorites((list) => addMissing(list, backup.favorites));
        for (const entry of plan.newHistory) await db.addHistory(entry);
        await editReads((reads) => {
          const merged = [...new Set([...reads, ...backup.reads])].slice(0, MAX_READS);
          return merged.length === reads.length ? reads : merged;
        });
        scheduleWatchAlarm();
        void updateBadge();
        log.info(
          `Restored a backup: ${plan.report.watch} watched creators, ${plan.report.favorites} favorites, ${plan.report.history} downloads`,
        );
        return { ok: true, ...plan.report };
      },
      'favorites:toggle': async ({ favorite }) => {
        const key = favoriteKey(
          favorite.kind,
          favorite.service,
          favorite.creatorId,
          favorite.postId,
          favorite.tag,
        );
        let on = false;
        await editFavorites((list) => {
          on = !list.some((f) => f.key === key);
          return on
            ? [{ ...favorite, key, note: '', addedAt: Date.now() }, ...list]
            : list.filter((f) => f.key !== key);
        });
        return { favorite: on };
      },
      'favorites:remove': async ({ keys }) => {
        const drop = new Set(keys);
        await editFavorites((list) => list.filter((f) => !drop.has(f.key)));
        return null;
      },
      'favorites:restore': async ({ favorite, at }) => {
        await editFavorites((list) => {
          const rest = list.filter((f) => f.key !== favorite.key);
          // The newest come first; those of one import share their time.
          const newer = rest.filter((f) => f.addedAt > favorite.addedAt).length;
          const same = rest.filter((f) => f.addedAt === favorite.addedAt).length;
          return rest.toSpliced(Math.min(Math.max(at, newer), newer + same), 0, favorite);
        });
        return null;
      },
      'favorites:update': async ({ key, title, note }) => {
        await editFavorites((list) =>
          list.map((f) =>
            f.key === key
              ? {
                  ...f,
                  ...(title !== undefined ? { title } : {}),
                  ...(note !== undefined ? { note } : {}),
                }
              : f,
          ),
        );
        return null;
      },
      'favorites:import': async ({ text }) => {
        const parsed = parseFavorites(text);
        let added = 0;
        await editFavorites((list) => {
          const have = new Set(list.map((f) => f.key));
          const fresh = parsed.filter((f) => !have.has(f.key));
          added = fresh.length;
          return added ? [...fresh, ...list] : list;
        });
        return { added, found: parsed.length };
      },
      'reads:known': async ({ keys }) => {
        const reads = new Set(await readsItem.getValue());
        return keys.filter((k) => reads.has(k));
      },
      'bridge:status': async () => {
        const status = await bridge.status();
        if (status.paired) void sendPending();
        return { ...status, pairedAt: (await bridgeItem.getValue()).pairedAt ?? null };
      },
      'bridge:pair': async ({ code }) =>
        viaBridge(async () => {
          const status = await bridge.pair(code, extensionName());
          await forgetSync(Date.now());
          log.info(`Paired with Pawchive Downloader ${status.version}`.trim());
          return status;
        }),
      'bridge:unpair': async () => {
        await bridge.unpair();
        await forgetSync(null);
        log.info('Unpaired from the desktop app');
        return null;
      },
      'bridge:send': async ({ request }) =>
        viaBridge(async () => {
          const result = await bridge.send(request);
          const label =
            request.kind === 'creator' ? request.creatorId : (request.title ?? request.kind);
          log.info(`Sent "${label}" to the desktop app`);
          return result;
        }),
      'bridge:jobs': async () => bridge.jobs().catch(() => []),
      'bridge:action': async ({ jobId, action }) => {
        await bridge.act(jobId, action);
        return null;
      },
      'app:watches': async () => {
        if (!(await paired())) return { waiting: 0, blocked: [], offer: 0, later: 0 };
        await followSwitch();
        // (Nothing is sent from here: the page reads this again after each
        // change, which would try a failing entry over and over.)
        const status = await bridge.status();
        const pending = await pendingItem.getValue();
        // What the app that runs is too old for.
        const blocked = status.paired
          ? pending.filter((p) =>
              p.op === 'unwatch'
                ? !status.features.includes('unwatch')
                : p.tag !== undefined && !appReadsTags(status.version),
            )
          : [];
        const before = settings.watchInApp ? (await beforeSync()).length : 0;
        // Said no to: not asked again, but still there to be done.
        const { declined } = await offerItem.getValue();
        return {
          waiting: pending.length,
          blocked: blocked.map(watchName),
          offer: declined ? 0 : before,
          later: declined ? before : 0,
        };
      },
      'app:offer': async ({ add }) => {
        const entries = add ? await beforeSync() : [];
        await offerItem.setValue({
          ...(await offerItem.getValue()),
          done: true,
          declined: !add,
        });
        const app = await tellApp('watch', entries);
        return app ? { app } : {};
      },
      'sitefav:add': ({ items, list, where }) => addSiteFavorites(items, list, where),
      'update:status': async () => ({ version: await newerVersion() }),
      'update:check': async () => ({ ok: await lookForUpdate(), version: await newerVersion() }),
      'logs:list': async () => logbook.list(),
      'logs:clear': async () => {
        logbook.clear();
        await logsItem.setValue([]);
        return null;
      },
      'app:open-dashboard': async ({ tab }) => {
        await openDashboard(tab);
        return null;
      },
      'app:show-file': async ({ path }) => {
        const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]');
        const [match] = await browser.downloads.search({
          filenameRegex: `${escaped}$`,
          exists: true,
          limit: 1,
          orderBy: ['-startTime'],
        });
        if (match?.id === undefined) return false;
        browser.downloads.show(match.id);
        return true;
      },
      'app:open-downloads-folder': async () => {
        browser.downloads.showDefaultFolder();
        return null;
      },
    };

    browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
      const msg = message as BackgroundRequest | OffscreenReport | { target?: string };
      if ('target' in msg && msg.target === 'offscreen') return false;
      if (offscreen && typeof msg === 'object' && msg && 'runId' in msg) {
        const answer = offscreen.handle(msg as OffscreenReport);
        if (!answer) return false;
        void answer.then(sendResponse);
        return true;
      }
      const request = msg as BackgroundRequest;
      // Only the handlers above: not `constructor` or `toString` of the object.
      if (typeof request?.type !== 'string' || !Object.hasOwn(handlers, request.type)) return false;
      const handler = handlers[request.type as keyof BackgroundApi] as Handler<keyof BackgroundApi>;
      void prepared()
        .then(() => handler(request as never))
        .then(
          (data) => sendResponse({ ok: true, data } satisfies Reply<unknown>),
          (error: unknown) => {
            log.error(`Request ${request.type} failed`, error);
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            } satisfies Reply<unknown>);
          },
        );
      return true;
    });

    browser.runtime.onConnect.addListener((port) => {
      if (port.name !== LIVE_PORT) return;
      ports.add(port);
      port.onDisconnect.addListener(() => ports.delete(port));
      void prepared().then(async () => {
        port.postMessage({ type: 'jobs', jobs: engine.list() } satisfies LiveEvent);
        port.postMessage({
          type: 'watch',
          newCount: totalNew(await watchItem.getValue()),
        } satisfies LiveEvent);
      });
    });

    browser.runtime.onInstalled.addListener((details) => {
      if (details.reason === 'install') void openDashboard('about');
    });

    // ------------------------------------------------------------- startup

    function applySettings(next: Settings): void {
      const languageChanged = next.language !== settings.language;
      takeSettings(next);
      if (languageChanged) void buildMenus();
      scheduleWatchAlarm();
      engine.pump();
    }

    // (Until they could be read, the defaults hold, but not for the schedule.)
    const readSettings = settingsReader(applySettings, log);
    let started = false;
    let changedWhileStarting = false;
    function takeSettings(next: Settings): void {
      settings = next;
      logbook.level = next.logLevel;
      limiter.configure({ minIntervalMs: next.requestIntervalMs });
    }
    const ready = (async () => {
      await readSettings();
      // Listen at once: a change saved while the rest of startup runs would
      // otherwise go unseen until the next one. Until then only the settings
      // are taken; the steps below read them.
      watchSettings((next) => {
        if (started) return applySettings(next);
        changedWhileStarting = true;
        takeSettings(next);
      });
      await attempt('read the log', async () => logbook.restore(await logsItem.getValue()));
      await followSwitch();
      // Entries an older version took from a damaged backup could break the
      // pages: rebuilt or dropped once. Sound lists are left as they are.
      const heal =
        <T>(coerce: (list: unknown) => T[]) =>
        (list: T[]): T[] => {
          const healed = coerce(list);
          return JSON.stringify(healed) === JSON.stringify(list) ? list : healed;
        };
      await attempt('read the watchlist', () => editWatchlist(heal(coerceWatchlist)));
      await attempt('read the favorites', () => editFavorites(heal(coerceFavorites)));
      await attempt('make the menus', buildMenus);
      await engine.init();
      started = true;
      if (changedWhileStarting) {
        // The menus and the watch schedule may have been set up from older values.
        void buildMenus();
        scheduleWatchAlarm();
        engine.pump();
      }
      void updateBadge();
      updateHeartbeat();
      log.debug('Background ready');
    })();
    /** Ready, and with the user's settings: read again where the start could not. */
    const prepared = async (): Promise<void> => {
      await ready;
      await readSettings();
    };
  },
});
