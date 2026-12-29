<script lang="ts">
  import { isBrief } from '../../../lib/pawchive/normalize';
  import type { PostFile } from '../../../lib/pawchive/types';
  import type { IconName } from '../../../ui/icons';
  import Icon from '../../../ui/components/Icon.svelte';
  import { t } from '../../../ui/state/app.svelte';

  interface Props {
    file: PostFile;
    selected: boolean;
    downloaded: boolean;
    /** A preview-only file that the open page has a temporary link for. */
    relay: boolean;
    onselect: (event: MouseEvent) => void;
  }

  let { file, selected, downloaded, relay, onselect }: Props = $props();

  const CATEGORY_ICON: Record<PostFile['category'], IconName> = {
    image: 'image',
    video: 'video',
    audio: 'audio',
    archive: 'archive',
    document: 'document',
    text: 'text',
    other: 'file',
  };

  let loaded = $state(false);
  let failed = $state(false);
  const link = $derived(file.url ?? file.thumbnailUrl);
</script>

<div
  class="tile"
  class:selected
  role="option"
  aria-selected={selected}
  tabindex="0"
  title={file.name}
  onclick={onselect}
  onkeydown={(e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      onselect(e as unknown as MouseEvent);
    }
  }}
>
  <div class="thumb">
    {#if file.thumbnailUrl && !failed}
      <img
        src={file.thumbnailUrl}
        alt=""
        loading="lazy"
        decoding="async"
        class="blurrable"
        class:loaded
        onload={() => (loaded = true)}
        onerror={() => (failed = true)}
      />
    {/if}
    {#if !file.thumbnailUrl || failed || !loaded}
      <span class="placeholder"><Icon name={CATEGORY_ICON[file.category]} size={40} /></span>
    {/if}
    <span class="check" aria-hidden="true">
      <svg viewBox="0 0 16 16"><path d="M3 8.500l3.500 3.500L13 4.500" /></svg>
    </span>
    {#if file.ext}<span class="ext">{file.ext}</span>{/if}
    {#if link}
      <a
        class="open"
        href={link}
        target="_blank"
        rel="noreferrer noopener"
        aria-label={t('file.open')}
        onclick={(e) => e.stopPropagation()}
      >
        <Icon name="external" />
      </a>
    {/if}
  </div>
  <div class="name">{file.name}</div>
  <div class="tags">
    {#if downloaded}
      <span class="tag ok" data-tip={t('file.downloadedHint')}>
        {t('file.downloaded')}
      </span>
    {/if}
    {#if isBrief(file)}
      <span
        class={relay ? 'tag relay' : 'tag warn'}
        data-tip={t(relay ? 'file.briefHint' : 'file.briefNoLink')}
      >
        {t('file.relay')}
      </span>
    {:else if file.previewOnly}
      {#if relay}
        <span class="tag relay" data-tip={t('file.relayHint')}>
          {t('file.relay')}
        </span>
      {:else}
        <span class="tag warn" data-tip={t('file.previewHint')}>
          {t('file.preview')}
        </span>
      {/if}
    {/if}
  </div>
</div>

<style>
  .tile {
    display: grid;
    gap: 6px;
    align-content: start;
    cursor: pointer;
    user-select: none;
    min-width: 0;
    outline: none;
    transition: transform var(--dur) var(--spring);
  }
  .tile:active {
    transform: scale(0.97);
  }
  .tile:focus-visible {
    box-shadow: var(--focus-ring);
  }
  .thumb {
    position: relative;
    aspect-ratio: 1;
    overflow: hidden;
    background: var(--bg-elev-2);
  }
  /* Picked: a thick edge in the color of the tick. */
  .thumb::after {
    content: '';
    position: absolute;
    inset: 0;
    border: 0 solid var(--act);
    pointer-events: none;
    transition: border-width var(--dur-fast) var(--ease);
  }
  .selected .thumb::after {
    border-width: 5px;
  }
  .tile:not(.selected):hover .thumb::after {
    border-width: 3px;
    border-color: var(--text);
  }
  img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity var(--dur-slow) var(--ease);
  }
  img.loaded {
    opacity: 1;
  }
  .placeholder {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--text-dim);
  }
  .check {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 1;
    width: 30px;
    height: 30px;
    display: grid;
    place-items: center;
    background: rgb(14 12 19 / 0.72);
    transition: background-color var(--dur-fast) linear;
  }
  .check::before {
    content: '';
    width: 14px;
    height: 14px;
    border: 2px solid #fff;
    grid-area: 1 / 1;
  }
  .selected .check {
    background: var(--act);
  }
  .selected .check::before {
    display: none;
  }
  .check svg {
    grid-area: 1 / 1;
    width: 20px;
    height: 20px;
    fill: none;
    stroke: var(--act-text);
    stroke-width: 2.6;
    stroke-dasharray: 17;
    stroke-dashoffset: 17;
    transition: stroke-dashoffset var(--dur) var(--ease-out);
  }
  .selected .check svg {
    stroke-dashoffset: 0;
  }
  .ext {
    position: absolute;
    bottom: 0;
    left: 0;
    z-index: 1;
    padding: 0 8px;
    background: rgb(14 12 19 / 0.82);
    color: #fff;
    font-size: 12px;
    font-weight: 700;
    line-height: 22px;
    text-transform: uppercase;
  }
  .open {
    position: absolute;
    top: 0;
    right: 0;
    z-index: 1;
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    background: rgb(14 12 19 / 0.82);
    color: #fff;
    opacity: 0;
    transition: opacity var(--dur-fast) var(--ease);
    text-decoration: none;
  }
  /* A finger cannot hover: what it can press shows. */
  @media (hover: none) {
    .open {
      opacity: 1;
    }
  }
  .open:hover {
    background: #fff;
    color: #0e0c13;
  }
  .tile:hover .open,
  .open:focus-visible {
    opacity: 1;
  }
  .name {
    font-size: var(--fs-xs);
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    /* At a dash or a space first, inside a word only if it must. */
    overflow-wrap: anywhere;
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0 10px;
    font-size: var(--fs-xs);
    font-weight: 700;
  }
  .tags:empty {
    display: none;
  }
  .ok {
    color: var(--success);
  }
  .warn {
    color: var(--warning);
  }
  .relay {
    color: var(--info);
  }
</style>
