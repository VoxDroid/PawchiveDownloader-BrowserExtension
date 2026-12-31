<script lang="ts">
  import { fitText } from '../../ui/actions/fitText';
  import { onMount } from 'svelte';
  import { fade } from 'svelte/transition';
  import { browser } from 'wxt/browser';
  import { call } from '../../lib/messages';
  import type { PageRef } from '../../lib/pawchive/types';
  import { parsePageUrl, SITE_ORIGIN } from '../../lib/pawchive/urls';
  import { isSitePageHost } from '../../lib/pawchive/sites';
  import { findWatch, type WatchEntry } from '../../lib/watch';
  import { LINKS } from '../../lib/links';
  import { app, overallProgress, t, themeDocument, fmt } from '../../ui/state/app.svelte';
  import { describeError } from '../../ui/state/errors';
  import { sayLeftOut, sayWatchNote } from '../../ui/state/appnote';
  import { toast } from '../../ui/state/toasts.svelte';
  import Button from '../../ui/components/Button.svelte';
  import Empty from '../../ui/components/Empty.svelte';
  import Icon from '../../ui/components/Icon.svelte';
  import IconButton from '../../ui/components/IconButton.svelte';
  import JobCard from '../../ui/components/JobCard.svelte';
  import AppJobs from './AppJobs.svelte';
  import UpdateAsk from './UpdateAsk.svelte';
  import Logo from '../../ui/components/Logo.svelte';
  import Toaster from '../../ui/components/Toaster.svelte';
  import Tooltip from '../../ui/components/Tooltip.svelte';

  themeDocument();

  let tab = $state<{ id?: number; url: string; title: string } | null>(null);
  let ref = $state<PageRef>({ kind: 'other' });
  let onSite = $state(false);
  let watched = $state<WatchEntry[]>([]);
  // On a tag page it is the tag that is watched.
  const tag = $derived(ref.kind === 'creator' ? ref.tag : null);
  // Only read on creator and post pages, the two that name a creator.
  const shown = $derived(ref as { service: string; creatorId: string });
  const watch = $derived(findWatch(watched, shown.service, shown.creatorId, tag));
  let busy = $state<string | null>(null);
  // On Android the popup opens as a whole page: fill the screen, whatever
  // its width.
  let phone = $state(false);
  browser.runtime.getPlatformInfo().then(
    (info) => (phone = info.os === 'android'),
    () => undefined,
  );

  const jobs = $derived(
    [...app.jobs].sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt).slice(0, 4),
  );
  const totals = $derived(overallProgress(app.jobs));

  /** What is being downloaded first, then what waits, then what is over. */
  function rank(job: { status: string }) {
    if (job.status === 'running' || job.status === 'resolving') return 0;
    return job.status === 'queued' || job.status === 'paused' ? 1 : 2;
  }

  /** A newer version of the extension, where one is known. */
  let newer = $state<string | null>(null);

  onMount(async () => {
    void call('update:status').then((found) => (newer = found.version));
    const [active] = await browser.tabs.query({ active: true, currentWindow: true });
    tab = { id: active?.id, url: active?.url ?? '', title: active?.title ?? '' };
    ref = parsePageUrl(tab.url);
    try {
      onSite = isSitePageHost(new URL(tab.url).hostname);
    } catch {
      onSite = false;
    }
    if (ref.kind === 'creator' || ref.kind === 'post') {
      watched = await call('watch:list').catch(() => []);
    }
  });

  async function run(id: string, action: () => Promise<unknown>, message?: string) {
    // One thing at a time.
    if (busy) return;
    busy = id;
    try {
      const result = await action();
      // The same download still in the queue is not added again.
      const made = result as { duplicate?: boolean; inApp?: boolean; large?: boolean } | null;
      if (made?.inApp) toast(t(made.duplicate ? 'bridge.sentDuplicate' : 'bridge.sent'), 'success');
      else if (made?.duplicate) toast(t('toast.alreadyQueued'), 'info');
      else if (message) toast(message, 'success');
      sayLeftOut(made);
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      busy = null;
    }
  }

  async function openPanel() {
    const id = tab?.id;
    if (id === undefined) return;
    try {
      await browser.tabs.sendMessage(id, { type: 'panel:open' });
      window.close();
    } catch {
      // The page was open before the extension was installed or updated.
      toast(t('popup.oldPage'), 'warning', {
        duration: 15000,
        action: {
          label: t('popup.reloadPage'),
          run: () => void browser.tabs.reload(id).then(() => window.close()),
        },
      });
    }
  }

  const cleanTitle = (title: string) => title.replace(/\s*\|\s*(Pawchive|Kemono|Coomer)\s*$/i, '');

  /** The creator in the title of their page, as each site writes it. */
  function creatorIn(title: string) {
    const clean = cleanTitle(title);
    const found = /^Posts of\s+(.+?)(?:\s+from\s+\w+.*)?$|^"(.+)" from "/i.exec(clean);
    return found?.[1] ?? found?.[2] ?? clean;
  }

  function dashboard(target = 'downloads') {
    void call('app:open-dashboard', { tab: target });
    window.close();
  }
</script>

<div class="popup" class:phone>
  <header class="frame">
    <Logo size={40} />
    <strong class="brand">{t('app.name')}</strong>
    <IconButton
      icon="queue"
      label={t('nav.downloads')}
      tipSide="bottom"
      onclick={() => dashboard('downloads')}
    />
    <IconButton
      icon="coffee"
      label={t('support.kofi')}
      tipSide="bottom"
      onclick={() => browser.tabs.create({ url: LINKS.kofi })}
    />
    <IconButton
      icon="settings"
      label={t('nav.settings')}
      tipSide="left"
      onclick={() => dashboard('settings')}
    />
  </header>

  <section>
    {#if !tab}
      <div class="ctx-skeleton"></div>
    {:else if !onSite}
      <Empty compact icon="web" title={t('popup.offSite')} body={t('popup.offSiteBody')}>
        <Button
          variant="primary"
          icon="external"
          onclick={() => browser.tabs.create({ url: `${SITE_ORIGIN}/posts` })}
        >
          {t('popup.openSite')}
        </Button>
      </Empty>
    {:else}
      <div class="ctx" in:fade={{ duration: 160 }}>
        <div class="ctx-text light">
          <span>{t(`popup.kind.${ref.kind}`)}</span>
          <span class="ctx-title truncate" title={tab.title}>{cleanTitle(tab.title)}</span>
          {#if ref.kind === 'creator' && ref.tag}
            <span class="ctx-tag">{t('popup.tag', { tag: ref.tag })}</span>
          {/if}
        </div>
        <div class="ctx-actions">
          {#if ref.kind === 'post'}
            {@const r = ref}
            <Button
              variant="primary"
              size="lg"
              icon="download"
              block
              loading={busy === 'post'}
              onclick={() =>
                run(
                  'post',
                  () =>
                    call('jobs:start', {
                      request: {
                        kind: 'refs',
                        refs: [{ service: r.service, creatorId: r.creatorId, postId: r.postId }],
                      },
                    }),
                  t('toast.queuedPost'),
                )}
            >
              {t('popup.downloadPost')}
            </Button>
          {:else if ref.kind === 'creator'}
            {@const r = ref}
            <Button
              variant="primary"
              size="lg"
              icon="downloadMultiple"
              block
              loading={busy === 'creator'}
              onclick={() =>
                run(
                  'creator',
                  () =>
                    call('jobs:start', {
                      request: {
                        kind: 'creator',
                        service: r.service,
                        creatorId: r.creatorId,
                        ...(r.tag ? { tag: r.tag } : {}),
                      },
                    }),
                  t('toast.queuedCreator', {
                    name: r.tag ? `${creatorIn(tab!.title)} #${r.tag}` : creatorIn(tab!.title),
                  }),
                )}
            >
              {t(r.tag ? 'popup.downloadTag' : 'popup.downloadCreator')}
            </Button>
          {/if}
          <div class="row">
            <Button icon="dock" block onclick={openPanel}>{t('popup.openPanel')}</Button>
            {#if ref.kind === 'creator' || ref.kind === 'post'}
              {@const r = ref}
              <Button
                icon={watch ? 'bellRing' : 'bell'}
                variant={watch ? 'subtle' : 'secondary'}
                block
                loading={busy === 'watch'}
                onclick={() =>
                  run('watch', async () => {
                    if (watch) {
                      const { app: inApp } = await call('watch:remove', { key: watch.key });
                      sayWatchNote('unwatch', inApp);
                    } else {
                      const added = await call('watch:add', {
                        service: r.service,
                        creatorId: r.creatorId,
                        ...(tag ? { tag } : {}),
                      });
                      sayWatchNote('watch', added.app);
                    }
                    watched = await call('watch:list');
                  })}
              >
                {watch ? t('creator.watching') : t('creator.watch')}
              </Button>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  </section>

  {#if newer}
    <button type="button" class="news" onclick={() => browser.tabs.create({ url: LINKS.kofi })}>
      <span>{t('update.available', { version: newer })}</span>
      <Icon name="external" />
    </button>
  {/if}

  {#if app.watchNew > 0}
    <button type="button" class="news" onclick={() => dashboard('watchlist')} in:fade>
      <span>{t('popup.newPosts', { count: app.watchNew })}</span>
      <Icon name="chevronRight" class="chev" />
    </button>
  {/if}

  <UpdateAsk />

  <div class="queues">
    <section class="jobs">
      <div class="jobs-head">
        <h2>{t('nav.downloads')}</h2>
        {#if totals.active > 0}
          <span class="mono-num muted">
            {t('popup.active', {
              count: totals.running,
            })}{#if totals.speed > 0}{`, ${fmt.bytes(totals.speed)}/s`}{/if}
          </span>
        {/if}
      </div>
      {#if jobs.length === 0}
        <p class="empty muted">{t('popup.noJobs')}</p>
      {:else}
        <div class="job-list">
          {#each jobs as job (job.id)}
            <JobCard {job} compact />
          {/each}
        </div>
      {/if}
    </section>
    <AppJobs />
  </div>

  <footer use:fitText={t('popup.folder')}>
    <button type="button" onclick={() => dashboard('history')}>
      <Icon name="history" /><span data-fit>{t('nav.history')}</span>
    </button>
    <button type="button" onclick={() => dashboard('watchlist')}>
      <Icon name="eye" /><span data-fit>{t('nav.watchlist')}</span>
    </button>
    <button type="button" onclick={() => call('app:open-downloads-folder')}>
      <Icon name="folderOpen" /><span data-fit>{t('popup.folder')}</span>
    </button>
  </footer>
</div>
<Toaster position="top" />
<Tooltip />

<style>
  .popup {
    --pad: 18px;
    width: 400px;
    max-height: 600px;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .popup.phone {
    width: auto;
    max-height: none;
    min-height: 100vh;
  }
  header {
    display: flex;
    align-items: center;
    padding: 9px 8px 9px var(--pad);
    background: var(--frame);
  }
  .brand {
    flex: 1;
    min-width: 0;
    margin-left: 12px;
    font-size: 17px;
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  .ctx-skeleton {
    height: 176px;
    background: var(--bg-elev);
    animation: pdl-pulse 1.4s var(--ease) infinite;
  }
  .ctx-text {
    display: grid;
    padding: 14px var(--pad) 16px;
  }
  .ctx-title {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.03em;
    line-height: 1.3;
  }
  .ctx-tag {
    overflow-wrap: anywhere;
    font-size: var(--fs-sm);
    font-weight: 700;
  }
  .ctx,
  .ctx-actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 3px;
  }
  .row {
    display: flex;
    gap: 3px;
  }
  .row > :global(.btn) {
    min-width: 0;
  }
  .phone .row > :global(.btn) {
    padding-inline: 10px;
  }
  .row > :global(.btn > .label) {
    white-space: normal;
    hyphens: auto;
    line-height: 1.15;
  }
  .news {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 3px;
    padding: 13px 12px 13px var(--pad);
    border: 0;
    background: var(--success);
    color: var(--bg);
    font-weight: 700;
    text-align: left;
  }
  .news:hover {
    background: var(--text);
    color: var(--bg);
  }
  .news span {
    flex: 1;
  }
  /* Both queues, the browser's and the app's, scroll as one. */
  .queues {
    flex: 1;
    min-height: 120px;
    overflow-y: auto;
  }
  .jobs {
    padding: 0 var(--pad) 8px;
  }
  .jobs-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    padding: 18px 0 4px;
    font-size: var(--fs-sm);
  }
  h2 {
    font-size: 20px;
    font-weight: 800;
    letter-spacing: -0.02em;
  }
  .job-list {
    display: grid;
  }
  .empty {
    padding: 4px 0 16px;
  }
  footer {
    display: flex;
    background: var(--bg-elev-2);
  }
  footer button {
    flex: 1 1 0;
    min-width: 0;
    display: grid;
    justify-items: center;
    gap: 2px;
    padding: 9px 4px 8px;
    border: 0;
    background: none;
    font-size: var(--fs-xs);
    font-weight: 700;
  }
  footer button > :global(.icon) {
    font-size: 24px;
  }
  footer button:hover {
    background: var(--text);
    color: var(--bg);
  }
  footer span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
