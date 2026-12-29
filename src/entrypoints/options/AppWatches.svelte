<script lang="ts">
  import { onMount } from 'svelte';
  import { storage } from 'wxt/utils/storage';
  import { call } from '../../lib/messages';
  import { t } from '../../ui/state/app.svelte';
  import { sayWatchNote } from '../../ui/state/appnote';
  import { sayError } from '../../ui/state/errors';
  import Button from '../../ui/components/Button.svelte';

  /**
   * What the desktop app has yet to hear of watched creators: the one-time
   * offer of those watched before, and the changes that wait.
   */
  interface Props {
    /** Shown where a "no" to the offer can still be taken back. */
    settings?: boolean;
  }
  let { settings = false }: Props = $props();

  let pending = $state<{ waiting: number; blocked: string[]; offer: number; later: number } | null>(
    null,
  );
  let busy = $state(false);

  async function load() {
    pending = await call('app:watches').catch(() => null);
  }

  onMount(() => {
    void load();
    // Again when the background changes either: a pairing, a setting, what waits.
    const stop = [
      storage.watch('local:appPending', () => void load()),
      storage.watch('local:appOffer', () => void load()),
    ];
    return () => stop.forEach((unwatch) => unwatch());
  });

  async function answer(add: boolean) {
    busy = true;
    try {
      const { app } = await call('app:offer', { add });
      sayWatchNote('watch', app);
      await load();
    } catch (error) {
      sayError(error);
    } finally {
      busy = false;
    }
  }
</script>

{#if pending?.offer}
  <section class="offer" aria-label={t('settings.app')}>
    <p>
      <span>{t('bridge.offer', { count: pending.offer })}</span>
      <span class="after">{t('bridge.offerLater')}</span>
    </p>
    <div>
      <Button variant="primary" icon="link" loading={busy} onclick={() => answer(true)}>
        {t('bridge.offerYes')}
      </Button>
      <Button variant="ghost" onclick={() => answer(false)}>{t('bridge.offerNo')}</Button>
    </div>
  </section>
{:else if settings && pending?.later}
  <section class="offer" aria-label={t('settings.app')}>
    <p>{t('bridge.offerLeft', { count: pending.later })}</p>
    <div>
      <Button icon="link" loading={busy} onclick={() => answer(true)}>
        {t('bridge.offerYes')}
      </Button>
    </div>
  </section>
{/if}
{#if pending?.waiting}
  <p class="waiting" role="status">{t('bridge.waiting', { count: pending.waiting })}</p>
{/if}
{#if pending?.blocked.length}
  <p class="waiting blocked">{t('bridge.needsUpdate', { names: pending.blocked.join(', ') })}</p>
{/if}

<style>
  .offer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 20px;
    margin: 6px 0 16px;
    padding: 14px 16px;
    background: var(--bg-elev);
  }
  .offer p {
    flex: 1 1 340px;
    font-weight: 700;
  }
  .offer span {
    display: block;
  }
  .after {
    color: var(--text-dim);
    font-weight: 400;
  }
  .offer div {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .waiting {
    margin: 0 0 14px;
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }
  .blocked {
    color: var(--warning);
  }
</style>
