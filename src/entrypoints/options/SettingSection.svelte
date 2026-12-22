<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    id,
    title,
    description,
    children,
  }: { id: string; title: string; description?: string; children: Snippet } = $props();
</script>

<section {id}>
  <header>
    <h2>{title}</h2>
    {#if description}<p>{description}</p>{/if}
  </header>
  <div class="rows">{@render children()}</div>
</section>

<style>
  section {
    scroll-margin-top: 32px;
    margin-bottom: 56px;
  }
  header {
    display: grid;
    gap: 6px;
    margin-bottom: 14px;
  }
  h2 {
    font-size: 28px;
    font-weight: 800;
    letter-spacing: -0.03em;
    line-height: 1.15;
  }
  p {
    color: var(--text-dim);
  }
</style>
