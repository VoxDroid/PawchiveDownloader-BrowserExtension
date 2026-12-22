<script lang="ts">
  import { slide } from 'svelte/transition';
  import { app, t } from '../../../ui/state/app.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Switch from '../../../ui/components/Switch.svelte';
  import type { CardController } from '../cards';
  import { page, selectAllCards, selectedCount } from '../page.svelte';
  import { queueJob } from './jobs';

  let { cards, prominent = false }: { cards: CardController | null; prominent?: boolean } =
    $props();

  let busy = $state(false);
  const count = $derived(selectedCount());

  async function download() {
    // A second click before the button shows it is busy queues nothing.
    if (busy) return;
    const refs = Object.values(page.selected).map(({ service, creatorId, postId }) => ({
      service,
      creatorId,
      postId,
    }));
    if (refs.length === 0) return;
    busy = true;
    const ok = await queueJob(
      {
        kind: 'refs',
        title:
          refs.length === 1
            ? (Object.values(page.selected)[0]?.title ?? '')
            : t('selection.jobTitle', { count: refs.length }),
        refs,
        options: { mode: app.settings.downloadMode },
      },
      t('toast.queuedPosts', { count: refs.length }),
    );
    busy = false;
    if (ok) {
      selectAllCards(false);
      cards?.setSelecting(false);
    }
  }
</script>

<section class="selection" class:prominent class:on={page.selecting}>
  <div class="head">
    <div class="text">
      <span class="title">{t('selection.title')}</span>
      <span class="hint">
        {page.selecting
          ? t('selection.count', { count })
          : page.cards.length
            ? t('selection.hint', { count: page.cards.length })
            : t('selection.noCards')}
      </span>
    </div>
    <Switch
      label={t('selection.title')}
      checked={page.selecting}
      disabled={page.cards.length === 0}
      onchange={(on) => cards?.setSelecting(on)}
    />
  </div>
  {#if page.selecting}
    <div class="body" transition:slide={{ duration: 200 }}>
      <Button variant="ghost" onclick={() => selectAllCards(true)}>{t('selection.all')}</Button>
      <Button variant="ghost" disabled={count === 0} onclick={() => selectAllCards(false)}>
        {t('common.clear')}
      </Button>
      <Button
        variant={prominent ? 'primary' : 'subtle'}
        icon="downloadMultiple"
        block
        disabled={count === 0}
        loading={busy}
        onclick={download}
      >
        {t('selection.download', { count })}
      </Button>
    </div>
  {/if}
</section>

<style>
  .selection {
    flex: none;
    margin: 0 calc(-1 * var(--pad));
    padding: 0 var(--pad);
    transition: background-color var(--dur) var(--ease);
  }
  .on {
    background: var(--pick);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 12px 0;
  }
  .text {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .title {
    font-size: 16px;
    font-weight: 700;
  }
  .hint {
    font-size: var(--fs-sm);
    color: var(--text-dim);
  }
  .body {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
    padding: 0 0 14px;
  }
  /* The download takes the rest of the line, or one of its own. */
  .body > :global(.btn:last-child) {
    flex: 1 1 200px;
    width: auto;
  }
</style>
