<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    label,
    description,
    children,
    stacked = false,
  }: { label: string; description?: string; children: Snippet; stacked?: boolean } = $props();
</script>

<div class="row" class:stacked>
  <div class="text">
    <span class="label">{label}</span>
    {#if description}<span class="description">{description}</span>{/if}
  </div>
  <div class="control">{@render children()}</div>
</div>

<style>
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px 24px;
    padding: 14px 18px;
    border-bottom: 1px solid var(--border);
  }
  .row:last-child {
    border-bottom: 0;
  }
  .stacked {
    flex-direction: column;
    flex-wrap: nowrap;
    align-items: stretch;
  }
  .stacked .text {
    flex: none;
  }
  .text {
    display: grid;
    gap: 3px;
    min-width: 0;
    /* Without room for the text beside it, the control goes below. */
    flex: 1 1 240px;
  }
  .label {
    font-weight: 600;
  }
  .description {
    font-size: var(--fs-sm);
    color: var(--text-dim);
    max-width: 560px;
  }
  .control {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
  }
  .control > :global(*) {
    min-width: 0;
    max-width: 100%;
  }
  .stacked .control {
    display: grid;
    gap: 10px;
  }
</style>
