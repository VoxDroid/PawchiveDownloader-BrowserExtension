<script lang="ts">
  import { fly, slide } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { call } from '../../lib/messages';
  import { app, overallProgress, t } from '../../ui/state/app.svelte';
  import IconButton from '../../ui/components/IconButton.svelte';
  import Icon from '../../ui/components/Icon.svelte';
  import JobCard from '../../ui/components/JobCard.svelte';
  import Logo from '../../ui/components/Logo.svelte';
  import type { CardController } from './cards';
  import { page } from './page.svelte';
  import PostView from './views/PostView.svelte';
  import CreatorView from './views/CreatorView.svelte';
  import ListingView from './views/ListingView.svelte';
  import OtherView from './views/OtherView.svelte';
  import MediaDownDialog from './MediaDownDialog.svelte';
  import SiteFavoritesView from './views/SiteFavoritesView.svelte';

  let { cards }: { cards: CardController | null } = $props();

  const side = $derived(app.settings.panelSide);
  const live = $derived(
    app.jobs.filter(
      (j) => j.status !== 'done' && j.status !== 'failed' && j.status !== 'cancelled',
    ),
  );
  const recent = $derived(
    app.jobs
      .filter((j) => j.finishedAt && Date.now() - j.finishedAt < 120_000)
      .slice(-2)
      .reverse(),
  );
  const shown = $derived([...live, ...recent].slice(0, 3));
  // In a low window the files to pick need the room more.
  let jobsOpen = $state(window.innerHeight >= 860);
  const progress = $derived(overallProgress(app.jobs));

  /** The page the favorites of the site were opened on; elsewhere they close. */
  let favoritesOn = $state<string | null>(null);
  const favorites = $derived(favoritesOn === page.url);

  const heading = $derived(
    favorites
      ? t('nav.favorites')
      : page.ref.kind === 'post'
        ? t('panel.post')
        : page.ref.kind === 'creator'
          ? t('panel.creator')
          : page.ref.kind === 'listing'
            ? t('panel.listing')
            : t('app.name'),
  );
</script>

<aside
  class={`panel ${side}`}
  aria-label={t('app.name')}
  tabindex="-1"
  transition:fly={{ x: side === 'right' ? 480 : -480, duration: 320, easing: cubicOut, opacity: 1 }}
>
  <header class="frame">
    <Logo size={40} />
    <h1>{heading}</h1>
    <IconButton
      icon="queue"
      label={t('nav.downloads')}
      tipSide="bottom"
      onclick={() => call('app:open-dashboard', { tab: 'downloads' })}
    />
    <IconButton
      icon="star"
      label={t('sitefav.open')}
      tipSide="bottom"
      active={favorites}
      onclick={() => (favoritesOn = favorites ? null : page.url)}
    />
    <IconButton
      icon="settings"
      label={t('nav.settings')}
      tipSide="bottom"
      onclick={() => call('app:open-dashboard', { tab: 'settings' })}
    />
    <IconButton
      icon="close"
      label={t('common.close')}
      tipSide="left"
      onclick={() => (page.panelOpen = false)}
    />
  </header>

  <div class="body">
    {#key page.url}
      {#if favorites}
        <SiteFavoritesView />
      {:else if page.ref.kind === 'post'}
        <PostView ref={page.ref} />
      {:else if page.ref.kind === 'creator'}
        <CreatorView ref={page.ref} {cards} />
      {:else if page.ref.kind === 'listing'}
        <ListingView {cards} />
      {:else}
        <OtherView {cards} />
      {/if}
    {/key}
  </div>

  {#if shown.length}
    <section class="jobs" transition:slide={{ duration: 220 }}>
      <button
        type="button"
        class="jobs-toggle"
        onclick={() => (jobsOpen = !jobsOpen)}
        aria-expanded={jobsOpen}
      >
        <span>{t('panel.activity')}</span>
        {#if live.length}<span class="count mono-num">{live.length}</span>{/if}
        {#if live.length && !jobsOpen}
          <span class="mono-num">{`${Math.round(progress.ratio * 100)}%`}</span>
        {/if}
        <Icon name={jobsOpen ? 'chevronDown' : 'chevronUp'} class="chev" />
      </button>
      {#if jobsOpen}
        <div class="job-list" transition:slide={{ duration: 200 }}>
          {#each shown as job (job.id)}
            <JobCard {job} compact />
          {/each}
        </div>
      {/if}
    </section>
  {/if}
  <MediaDownDialog />
</aside>

<style>
  /* A sheet as tall as the window, at its edge. */
  .panel {
    outline: none;
    --pad: 20px;
    position: fixed;
    top: 0;
    bottom: 0;
    width: min(480px, 100vw);
    display: flex;
    flex-direction: column;
    background: var(--bg);
    box-shadow: var(--shadow-lg);
    overflow: hidden;
    font-size: var(--fs-md);
  }
  .right {
    right: 0;
  }
  .left {
    left: 0;
  }
  header {
    display: flex;
    align-items: center;
    gap: 4px;
    min-height: 66px;
    padding: 8px 10px 8px var(--pad);
    background: var(--frame);
  }
  h1 {
    flex: 1;
    min-width: 0;
    margin-left: 10px;
    font-size: 19px;
    font-weight: 800;
    letter-spacing: -0.03em;
    line-height: 1.15;
    overflow-wrap: anywhere;
    hyphens: auto;
  }
  @media (max-width: 400px) {
    /* Four buttons and a title on a narrow window. */
    header {
      gap: 0;
    }
    header > :global(.icon-btn) {
      width: 36px;
      min-width: 0;
    }
    h1 {
      margin-left: 6px;
      font-size: 16px;
      letter-spacing: -0.02em;
    }
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .body > :global(.view) {
    flex: 1;
    min-height: 0;
  }
  .jobs {
    flex: none;
    background: var(--bg-elev-2);
    padding: 0 var(--pad);
  }
  .jobs-toggle {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    height: 48px;
    border: 0;
    background: none;
    color: var(--text);
    font-weight: 700;
    padding: 0;
  }
  .jobs-toggle:hover {
    color: var(--second);
  }
  .jobs-toggle :global(.chev) {
    margin-left: auto;
  }
  .count {
    color: var(--second);
  }
  .job-list {
    display: grid;
    max-height: min(240px, 24vh);
    padding-bottom: 6px;
    overflow-y: auto;
  }
</style>
