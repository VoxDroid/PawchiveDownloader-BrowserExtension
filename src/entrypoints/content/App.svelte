<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { app, t, themeAttributes, themed } from '../../ui/state/app.svelte';
  import Toaster from '../../ui/components/Toaster.svelte';
  import Tooltip from '../../ui/components/Tooltip.svelte';
  import { createCardController, type CardController } from './cards';
  import { call } from '../../lib/messages';
  import { cardKey, page } from './page.svelte';
  import Fab from './Fab.svelte';
  import Panel from './Panel.svelte';

  let shell = $state<HTMLElement>();
  let cards: CardController | null = $state(null);

  /** Escape leaves the select mode, then closes the panel. */
  function onKey(event: KeyboardEvent) {
    // A dialog in the panel closes itself with it.
    if (event.key !== 'Escape' || (event.target as Element).closest?.('[role="dialog"]')) return;
    if (page.selecting) cards?.setSelecting(false);
    else page.panelOpen = false;
  }

  onMount(() => {
    const controller = createCardController(t('select.card'));
    cards = controller;
    controller.scan();
    // Cards that come and go; not the marks and boxes added to them.
    const stopObserving = controller.observe();

    window.addEventListener('keydown', onKey);
    return () => {
      stopObserving();
      window.removeEventListener('keydown', onKey);
      controller.destroy();
    };
  });

  // The button makes room for the panel and the other way round: whoever uses
  // the keyboard goes on in the one that came.
  $effect.pre(() => {
    const [from, to] = page.panelOpen ? ['.fab', '.panel'] : ['.panel', '.fab'];
    if (!shell?.querySelector(`${from}:focus-visible, ${from} :focus-visible`)) return;
    void tick().then(() => shell?.querySelector<HTMLElement>(to)?.focus({ preventScroll: true }));
  });

  // The marks on the site's own cards are outside: hand them the colors.
  $effect(() => {
    void themeAttributes();
    void tick().then(() => {
      if (!shell) return;
      const colors = getComputedStyle(shell);
      for (const name of ['--act', '--act-text'])
        document.documentElement.style.setProperty(
          name.replace('--', '--pdl-'),
          colors.getPropertyValue(name).trim(),
        );
    });
  });

  // Re-mark downloaded posts when the cards, the setting or finished jobs change.
  $effect(() => {
    void page.cardsRev;
    void app.saved;
    void cards?.markDownloaded(
      app.settings.markDownloaded && app.settings.cardSelectors,
      t('cards.downloaded'),
    );
  });

  // Read markers: remember the post this page shows, and mark the ones on lists.
  $effect(() => {
    const ref = page.ref;
    if (ref.kind === 'post' && app.settings.readMarkers)
      void call('reads:mark', { key: cardKey(ref) }).catch(() => undefined);
  });
  $effect(() => {
    void page.cardsRev;
    void cards?.markRead(app.settings.readMarkers && app.settings.cardSelectors, t('cards.read'));
  });

  $effect(() => {
    void Object.keys(page.selected).length;
    cards?.sync();
  });
  $effect(() => cards?.relabel(t('select.card')));

  $effect(() => {
    if (!app.settings.cardSelectors && page.selecting) cards?.setSelecting(false);
  });
</script>

<!-- Keys pressed in here are kept from the page, and so from its window. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div bind:this={shell} class="shell" id="pdl-shell" use:themed onkeydown={onKey}>
  {#if app.settings.showFloatingButton || page.selecting}
    <Fab />
  {/if}
  {#if page.panelOpen}
    <Panel {cards} />
  {/if}
  <Toaster beside={page.panelOpen ? app.settings.panelSide : undefined} />
  <Tooltip />
</div>

<style>
  .shell {
    position: relative;
    z-index: 2147483646;
    font-family: var(--font);
    font-size: var(--fs-md);
    color: var(--text);
  }
</style>
