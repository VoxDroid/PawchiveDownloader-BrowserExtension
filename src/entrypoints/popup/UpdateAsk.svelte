<script lang="ts">
  import { onMount } from 'svelte';
  import { updateAsk } from '../../lib/storage/prefs';
  import { app, t, updateSettings } from '../../ui/state/app.svelte';
  import Button from '../../ui/components/Button.svelte';

  /**
   * Asked once, from the second time the popup is opened: most would never find
   * the switch. Nothing goes to GitHub before a yes.
   */
  let ask = $state(false);

  onMount(async () => {
    const before = await updateAsk.getValue();
    ask = before === 'opened';
    if (!before) await updateAsk.setValue('opened');
  });

  async function answer(yes: boolean) {
    ask = false;
    await updateAsk.setValue('answered');
    if (yes) await updateSettings({ checkUpdates: true });
  }
</script>

{#if ask && !app.settings.checkUpdates}
  <section aria-label={t('update.check')}>
    <p>{t('update.ask')}</p>
    <div>
      <Button variant="primary" onclick={() => answer(true)}>{t('update.askYes')}</Button>
      <Button onclick={() => answer(false)}>{t('update.askNo')}</Button>
    </div>
  </section>
{/if}

<style>
  section {
    flex: none;
    display: grid;
    gap: 8px;
    margin-top: 3px;
    padding: 12px var(--pad);
    background: var(--bg-elev);
  }
  p {
    font-weight: 700;
  }
  div {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  div > :global(.btn) {
    min-width: 96px;
  }
</style>
