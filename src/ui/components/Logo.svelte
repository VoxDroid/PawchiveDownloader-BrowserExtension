<script lang="ts">
  import { logoColors, logoMatrix } from '../logo';
  import { activeLook, app, themeAttributes } from '../state/app.svelte';
  import { DEFAULT_SETTINGS } from '../../lib/settings';
  import { browser } from 'wxt/browser';

  let { size = 28 }: { size?: number } = $props();
  const id = $props.id();

  // The hand-drawn icon. Loaded through the extension URL so it also works
  // inside the panel on Pawchive pages (icons are web accessible).
  // Small logos use the bolder small-size drawing on standard screens.
  const big = browser.runtime.getURL('/icon/128.png');
  const bold = browser.runtime.getURL('/icon/48.png');
  const src = $derived(size <= 40 ? bold : big);
  const srcset = $derived(size <= 40 ? `${bold} 1x, ${big} 2x` : undefined);

  // The same picture everywhere, in the colors of the theme or look in use.
  const colors = $derived(
    logoColors(
      activeLook(),
      themeAttributes().theme,
      app.settings.accent,
      app.settings.accent === DEFAULT_SETTINGS.accent,
    ),
  );
</script>

{#if colors}
  <svg width="0" height="0" aria-hidden="true">
    <filter {id} color-interpolation-filters="sRGB">
      <feColorMatrix values={logoMatrix(colors)} />
    </filter>
  </svg>
{/if}
<img
  class="logo"
  {src}
  {srcset}
  width={size}
  height={size}
  style:filter={colors ? `url(#${id})` : undefined}
  alt=""
  draggable="false"
/>

<style>
  svg {
    position: absolute;
  }
  .logo {
    flex: none;
    display: block;
    object-fit: contain;
    user-select: none;
  }
</style>
