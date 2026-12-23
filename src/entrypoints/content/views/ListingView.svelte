<script lang="ts">
  import { t } from '../../../ui/state/app.svelte';
  import type { CardController } from '../cards';
  import SelectionBar from './SelectionBar.svelte';

  let { cards }: { cards: CardController | null } = $props();
</script>

<div class="view">
  <SelectionBar {cards} prominent />
  <ul class="tips">
    <li>{t('listing.tipClick')}</li>
    <li>{t('listing.tipShift')}</li>
    <li>{t('listing.tipContext')}</li>
  </ul>
</div>

<style>
  .view {
    padding: 0 var(--pad) 20px;
    display: flex;
    flex-direction: column;
    gap: 18px;
    overflow-y: auto;
  }
  .tips {
    padding: 0 0 0 1.4em;
    margin: 0;
    display: grid;
    gap: 12px;
    color: var(--text-dim);
  }
  li::marker {
    color: var(--second);
  }
</style>
