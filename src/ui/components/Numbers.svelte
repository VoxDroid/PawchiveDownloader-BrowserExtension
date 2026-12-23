<script lang="ts">
  /** A page's totals: figures with their word beside them. */
  interface Item {
    value: string;
    label: string;
  }

  let { items }: { items: Item[] } = $props();
</script>

<div class="stats">
  {#each items as item (item.label)}
    <div class="stat">
      <span class="value mono-num">{item.value}</span>
      {#if item.label}<span class="label">{item.label}</span>{/if}
    </div>
  {/each}
</div>

<style>
  .stats {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 24px;
  }
  .stat {
    display: flex;
    align-items: baseline;
    gap: 7px;
    min-width: 0;
  }
  .value {
    font-weight: 800;
  }
</style>
