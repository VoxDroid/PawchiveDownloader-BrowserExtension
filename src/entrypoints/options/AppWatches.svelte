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
  let pending = $state<{ waiting: number; blocked: string[]; offer: number } | null>(null);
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
    <p>{t('bridge.offer', { count: pending.offer })}</p>
    <div>
      <Button variant="primary" icon="link" loading={busy} onclick={() => answer(true)}>
        {t('bridge.offerYes')}
      </Button>
      <Button variant="ghost" onclick={() => answer(false)}>{t('bridge.offerNo')}</Button>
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
