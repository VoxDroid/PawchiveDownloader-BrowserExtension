<script lang="ts">
  import { fade, scale } from 'svelte/transition';
  import { spring } from '../../ui/motion';
  import { app, overallProgress, t } from '../../ui/state/app.svelte';
  import Logo from '../../ui/components/Logo.svelte';
  import { page, selectedCount } from './page.svelte';

  const progress = $derived(overallProgress(app.jobs));
  const corner = $derived(app.settings.buttonCorner);
  const hidden = $derived(page.panelOpen && corner.endsWith(app.settings.panelSide));
  const count = $derived(selectedCount());
</script>

{#if !hidden}
  <button
    type="button"
    class={`fab frame ${corner}`}
    class:busy={progress.active > 0}
    aria-label={t('fab.label')}
    data-tip={t('fab.tooltip')}
    data-tip-side={corner.startsWith('top') ? 'bottom' : undefined}
    onclick={() => (page.panelOpen = !page.panelOpen)}
    transition:scale={{ start: 0.6, duration: 320, easing: spring }}
  >
    <span class="glyph"><Logo size={46} /></span>
    {#if progress.active > 0}
      <span class="bar" transition:fade={{ duration: 200 }}>
        <span style:transform="scaleX({Math.max(0.04, progress.ratio)})"></span>
      </span>
    {/if}
    {#if count > 0 || progress.active > 0}
      <span class="badge mono-num" transition:scale={{ duration: 180 }}>
        {count > 0 ? count : progress.active}
      </span>
    {/if}
  </button>
{/if}

<style>
  .fab {
    position: fixed;
    width: 64px;
    height: 64px;
    border: 0;
    background: var(--frame);
    box-shadow: var(--shadow-lg);
    display: grid;
    place-items: center;
    padding: 0;
    transition:
      transform var(--dur) var(--spring),
      background-color var(--dur-fast) linear;
  }
  .fab:hover {
    transform: scale(1.06);
  }
  .fab:active {
    transform: scale(0.94);
  }
  .fab:focus-visible {
    box-shadow: var(--focus-ring);
  }
  .bottom-right {
    right: 22px;
    bottom: 22px;
  }
  .bottom-left {
    left: 22px;
    bottom: 22px;
  }
  .top-right {
    right: 22px;
    top: 22px;
  }
  .top-left {
    left: 22px;
    top: 22px;
  }
  /* How far the downloads are, along the bottom. */
  .bar {
    position: absolute;
    inset: auto 0 0;
    height: 7px;
    background: var(--bg-elev-3);
  }
  .bar span {
    display: block;
    height: 100%;
    background: var(--act);
    transform-origin: left;
    transition: transform 600ms var(--ease-out);
  }
  .glyph {
    display: grid;
    place-items: center;
    transform-origin: 50% 80%;
    transition: transform var(--dur) var(--spring);
  }
  .busy .glyph {
    margin-bottom: 7px;
  }
  .fab:hover .glyph {
    transform: rotate(-10deg) scale(1.06);
  }
  /* While downloading, the paw taps like a cat batting at something. */
  .busy .glyph {
    animation: paw-tap 1.4s var(--ease) infinite;
  }
  @keyframes paw-tap {
    0%,
    55%,
    100% {
      transform: translateY(0) rotate(0) scale(1);
    }
    20% {
      transform: translateY(-4px) rotate(-8deg) scale(1.04);
    }
    35% {
      transform: translateY(1px) rotate(2deg) scale(0.96, 1.02);
    }
  }
  .badge {
    position: absolute;
    top: -8px;
    right: -8px;
    min-width: 26px;
    height: 26px;
    padding: 0 7px;
    background: var(--act);
    color: var(--act-text);
    font-size: 14px;
    font-weight: 800;
    line-height: 26px;
  }
</style>
