<script lang="ts">
  import { onMount } from 'svelte';
  import { fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { browser } from 'wxt/browser';
  import { app, overallProgress, t, themeDocument } from '../../ui/state/app.svelte';
  import Cat from '../../ui/components/Cat.svelte';
  import Logo from '../../ui/components/Logo.svelte';
  import Toaster from '../../ui/components/Toaster.svelte';
  import Tooltip from '../../ui/components/Tooltip.svelte';
  import SupportCard from '../../ui/components/SupportCard.svelte';
  import DownloadsPage from './pages/DownloadsPage.svelte';
  import HistoryPage from './pages/HistoryPage.svelte';
  import WatchlistPage from './pages/WatchlistPage.svelte';
  import FavoritesPage from './pages/FavoritesPage.svelte';
  import LogsPage from './pages/LogsPage.svelte';
  import SettingsPage from './pages/SettingsPage.svelte';
  import AboutPage from './pages/AboutPage.svelte';

  themeDocument();

  type Route = 'downloads' | 'history' | 'watchlist' | 'favorites' | 'logs' | 'settings' | 'about';
  const ROUTES: Route[] = [
    'downloads',
    'history',
    'watchlist',
    'favorites',
    'logs',
    'settings',
    'about',
  ];

  function fromHash(): Route {
    const id = location.hash.replace('#', '') as Route;
    return ROUTES.includes(id) ? id : 'downloads';
  }

  let route = $state<Route>(fromHash());
  let tabs = $state<HTMLUListElement>();
  const progress = $derived(overallProgress(app.jobs));
  const version = browser.runtime.getManifest().version;

  onMount(() => {
    const onHash = () => (route = fromHash());
    // (The page lives as long as its tab: nothing to take off again.)
    window.addEventListener('hashchange', onHash);
  });

  $effect(() => {
    document.title = `${t(`nav.${route}`)} - ${t('app.name')}`;
  });

  // On a narrow screen the pages are a strip of tabs: keep the open one in
  // view, centred where the strip allows.
  $effect(() => {
    const list = tabs;
    const link = list?.querySelector<HTMLElement>(`a[href="#${route}"]`);
    if (!list || !link || list.scrollWidth <= list.clientWidth) return;
    const left = link.offsetLeft - (list.clientWidth - link.offsetWidth) / 2;
    list.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
  });

  function go(id: Route) {
    if (location.hash !== `#${id}`) history.pushState(null, '', `#${id}`);
    route = id;
  }
</script>

<div class="layout">
  <nav class="frame" aria-label={t('app.name')}>
    <div class="brand">
      <Logo size={44} />
      <strong>{t('app.name')}</strong>
    </div>
    <ul bind:this={tabs}>
      {#each ROUTES as id (id)}
        <li>
          <a
            href={`#${id}`}
            class:active={route === id}
            aria-current={route === id ? 'page' : undefined}
            onclick={(e) => {
              e.preventDefault();
              go(id);
            }}
          >
            {#if route === id}<span class="stroke"></span>{/if}
            <span class="label">{t(`nav.${id}`)}</span>
            {#if id === 'downloads' && progress.active > 0}
              <span class="badge mono-num">{progress.active}</span>
            {:else if id === 'watchlist' && app.watchNew > 0}
              <span class="badge ok mono-num">{app.watchNew}</span>
            {/if}
          </a>
        </li>
      {/each}
    </ul>
    <div class="nav-foot">
      <span class="cat"><Cat size={92} /></span>
      {#if progress.active > 0}
        <div class="now" style={`--p:${progress.ratio}`}>
          <span>{t('nav.activeJobs', { count: progress.active })}</span>
          <div class="bar"><div></div></div>
        </div>
      {/if}
      <SupportCard variant="compact" />
      <span class="conn" class:off={!app.connected}>
        <span class="lamp"></span><span>
          {app.connected ? t('nav.connected') : t('nav.reconnecting')}
        </span>
        <span class="version mono-num">{`v${version}`}</span>
      </span>
    </div>
  </nav>

  <main>
    {#key route}
      <div class="page" in:fly={{ y: 10, duration: 260, easing: cubicOut }}>
        {#if route === 'downloads'}
          <DownloadsPage />
        {:else if route === 'history'}
          <HistoryPage />
        {:else if route === 'watchlist'}
          <WatchlistPage />
        {:else if route === 'favorites'}
          <FavoritesPage />
        {:else if route === 'logs'}
          <LogsPage />
        {:else if route === 'settings'}
          <SettingsPage />
        {:else}
          <AboutPage />
        {/if}
      </div>
    {/key}
  </main>
</div>
<Toaster />
<Tooltip />

<style>
  .layout {
    display: grid;
    grid-template-columns: 236px minmax(0, 1fr);
    min-height: 100vh;
  }
  nav {
    position: sticky;
    top: 0;
    height: 100vh;
    display: flex;
    flex-direction: column;
    gap: 26px;
    padding: 24px 0 18px;
    background: var(--bg-elev);
    overflow: hidden auto;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 0 20px;
  }
  .brand strong {
    font-size: 17px;
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
  }
  li a {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--text);
    text-decoration: none;
    position: relative;
    transition: transform var(--dur) var(--spring);
  }
  li a:hover {
    text-decoration: none;
  }
  li a:active {
    transform: scale(0.96);
  }
  /* The block behind the open page. */
  .stroke {
    position: absolute;
    inset: 0;
    animation: block var(--dur-slow) var(--ease-out);
  }
  @keyframes block {
    from {
      clip-path: inset(0 100% 0 0);
    }
  }
  .label {
    position: relative;
  }
  .badge {
    position: relative;
    margin-left: auto;
    color: var(--second);
    font-weight: 700;
  }
  .nav-foot {
    margin-top: auto;
    display: grid;
    justify-items: start;
    gap: 12px;
    padding: 0 20px !important;
    font-size: var(--fs-sm);
  }
  .nav-foot > :global(a) {
    height: auto !important;
    padding: 0 !important;
    font-size: inherit !important;
  }
  .now {
    width: 100%;
    display: grid;
    gap: 7px;
    font-weight: 700;
  }
  .bar {
    height: 8px;
    background: var(--bg-elev-3);
    overflow: hidden;
  }
  .bar div {
    height: 100%;
    background: var(--second);
    transform-origin: left;
    transform: scaleX(var(--p));
    transition: transform 500ms var(--ease-out);
  }
  .conn {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    color: var(--text-dim);
  }
  .lamp {
    width: 10px;
    height: 10px;
    background: #3fd394;
  }
  .off .lamp {
    background: var(--warning);
    animation: pdl-pulse 1.2s var(--ease) infinite;
  }
  .version {
    margin-left: auto;
  }
  main {
    --pad: clamp(18px, 2.6vw, 36px);
    min-width: 0;
    padding: 24px var(--pad) 48px;
  }
  /* A low window keeps the room for the pages. */
  @media (max-height: 760px) {
    .cat {
      display: none;
    }
  }
  @media (max-width: 760px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto 1fr;
    }
    nav {
      position: static;
      height: auto;
      min-width: 0;
      gap: 12px;
      padding: 14px 0 0;
    }
    ul {
      display: flex;
      overflow-x: auto;
      overscroll-behavior-x: contain;
      scrollbar-width: none;
    }
    ul::-webkit-scrollbar {
      display: none;
    }
    li {
      flex: none;
    }
    li a {
      gap: 8px;
      white-space: nowrap;
    }
    .nav-foot {
      display: none;
    }
  }
</style>
