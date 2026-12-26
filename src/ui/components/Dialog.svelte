<script lang="ts">
  import type { Snippet } from 'svelte';
  import { fade, scale } from 'svelte/transition';
  import { spring } from '../motion';
  import Button from './Button.svelte';
  import { t } from '../state/app.svelte';

  interface Props {
    open: boolean;
    title: string;
    confirmLabel?: string;
    busy?: boolean;
    onconfirm?: () => void;
    oncancel: () => void;
    children?: Snippet;
  }

  let { open, title, confirmLabel, busy = false, onconfirm, oncancel, children }: Props = $props();

  let dialog = $state<HTMLDivElement>();

  /** What has the focus where the dialog is: the page, or the panel's own tree. */
  const focused = (from: HTMLElement) =>
    (from.getRootNode() as Document | ShadowRoot).activeElement as HTMLElement | null;

  // The keyboard goes into the dialog, and afterwards back to where it was.
  $effect(() => {
    if (!open || !dialog) return;
    const before = focused(dialog);
    dialog.querySelector<HTMLElement>('button')?.focus();
    return () => before?.focus();
  });

  function onkeydown(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    if (event.key === 'Escape') oncancel();
    if (event.key !== 'Tab') return;
    // Round and round in here: what is behind the dialog is out of reach.
    const stops = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled, a[href], [role=checkbox]',
      ),
    ];
    const end = event.shiftKey ? stops[0] : stops.at(-1);
    if (focused(event.currentTarget) !== end) return;
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
  }
</script>

{#if open}
  <div
    class="scrim"
    transition:fade={{ duration: 160 }}
    onclick={oncancel}
    role="presentation"
  ></div>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    bind:this={dialog}
    in:scale={{ start: 0.9, duration: 340, easing: spring }}
    out:scale={{ start: 0.96, duration: 140 }}
    {onkeydown}
    tabindex="-1"
  >
    <h2>{title}</h2>
    {#if children}<div class="body">{@render children()}</div>{/if}
    <div class="actions">
      <Button variant="ghost" onclick={oncancel}>{t('common.cancel')}</Button>
      {#if onconfirm}
        <!-- What a dialog asks about here cannot be undone. -->
        <Button variant="danger" loading={busy} onclick={onconfirm}>
          {confirmLabel}
        </Button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    backdrop-filter: blur(2px);
    z-index: 1000;
  }
  .dialog {
    position: fixed;
    left: 50%;
    top: 50%;
    translate: -50% -50%;
    z-index: 1001;
    width: min(440px, calc(100vw - 32px));
    max-height: calc(100vh - 32px);
    display: flex;
    flex-direction: column;
    padding: 20px;
    border-radius: var(--radius-lg);
    background: var(--bg-elev);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    outline: none;
  }
  h2 {
    font-size: var(--fs-xl);
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.2;
    margin-bottom: 12px;
    overflow-wrap: anywhere;
  }
  .body {
    color: var(--text-dim);
    font-size: var(--fs-md);
    display: grid;
    gap: 12px;
    /* In a low window this scrolls and the buttons stay. The room at its
       sides is for the outline of what has the focus. */
    min-height: 0;
    overflow-y: auto;
    margin: 0 -20px;
    padding: 4px 20px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    flex: none;
    margin-top: 16px;
  }
</style>
