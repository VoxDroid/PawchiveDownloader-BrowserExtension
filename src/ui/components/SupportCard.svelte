<script lang="ts">
  import { fade } from 'svelte/transition';
  import { LINKS } from '../../lib/links';
  import { t } from '../state/app.svelte';
  import Cat from './Cat.svelte';
  import IconButton from './IconButton.svelte';

  interface Props {
    /** compact: only the link, for the foot of the menu. */
    variant?: 'full' | 'compact';
    ondismiss?: () => void;
  }

  let { variant = 'full', ondismiss }: Props = $props();
</script>

{#if variant === 'compact'}
  <a class="compact" href={LINKS.kofi} target="_blank" rel="noopener noreferrer">
    {t('support.kofi')}
  </a>
{:else}
  <section class="card" aria-label={t('support.title')} out:fade={{ duration: 180 }}>
    <div class="art" aria-hidden="true">
      <Cat size={150} />
    </div>
    <div class="text">
      <h2>{t('support.title')}</h2>
      <p>{t('support.body')}</p>
      <div class="actions">
        <a class="btn primary" href={LINKS.kofi} target="_blank" rel="noopener noreferrer">
          <span>{t('support.kofi')}</span>
        </a>
        <a class="btn" href={LINKS.repo} target="_blank" rel="noopener noreferrer">
          <span>{t('support.star')}</span>
        </a>
      </div>
    </div>
    {#if ondismiss}
      <div class="close">
        <IconButton icon="close" label={t('support.dismiss')} tipSide="left" onclick={ondismiss} />
      </div>
    {/if}
  </section>
{/if}

<style>
  .card {
    --look-line: var(--hello-text);
    display: flex;
    gap: 36px;
    align-items: center;
    margin: 0 calc(-1 * var(--pad, 0px));
    padding: 28px var(--pad, 0px);
    background: var(--hello);
    color: var(--hello-text);
  }
  .art {
    flex: none;
    transition: transform var(--dur-slow) var(--spring);
  }
  .card:hover .art {
    transform: rotate(-3deg) scale(1.04);
  }
  .text {
    display: grid;
    gap: 8px;
    min-width: 0;
  }
  h2 {
    font-size: 28px;
    font-weight: 800;
    letter-spacing: -0.03em;
    line-height: 1.15;
  }
  p {
    max-width: 640px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 10px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    height: 48px;
    padding: 0 22px;
    background: color-mix(in oklab, var(--hello-text) 13%, var(--hello));
    color: var(--hello-text);
    font-weight: 700;
    text-decoration: none;
    transition:
      background-color var(--dur-fast) linear,
      transform var(--dur) var(--spring);
  }
  .btn.primary {
    background: var(--act, var(--accent));
    color: var(--act-text, var(--accent-contrast));
  }
  .btn:hover {
    background: var(--hello-text);
    color: var(--hello);
  }
  .btn:active {
    transform: scale(0.95);
  }
  .close {
    margin-left: auto;
    align-self: flex-start;
  }
  .compact {
    color: var(--text-dim);
    font-weight: 600;
    text-decoration: none;
  }
  .compact:hover {
    color: var(--second);
    text-decoration: none;
  }
  @media (max-width: 560px) {
    .card {
      position: relative;
      flex-direction: column;
      align-items: flex-start;
    }
    .close {
      position: absolute;
      top: 12px;
      right: 12px;
    }
  }
</style>
