<script lang="ts" module>
  import type { JobOptions } from '../../../lib/jobs/types';

  export interface FooterChoice {
    mode: JobOptions['mode'];
    saveText: boolean;
    skipDownloaded: boolean;
  }
</script>

<script lang="ts">
  import { app, t } from '../../../ui/state/app.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Icon from '../../../ui/components/Icon.svelte';
  import Checkbox from '../../../ui/components/Checkbox.svelte';
  import Segmented from '../../../ui/components/Segmented.svelte';

  interface Props {
    label: string;
    disabled?: boolean;
    busy?: boolean;
    showText?: boolean;
    ondownload: (choice: FooterChoice) => void;
  }

  let { label, disabled = false, busy = false, showText = true, ondownload }: Props = $props();

  let mode = $state<JobOptions['mode']>(app.settings.downloadMode);
  let saveText = $state(app.settings.saveContent !== 'none');
  let skipDownloaded = $state(app.settings.skipDownloaded);

  // In a low window or on a phone the list above needs the room: the choices fold into one
  // line that says what is chosen.
  let height = $state(window.innerHeight);
  let width = $state(window.innerWidth);
  let opened = $state(false);
  const low = $derived(height < 760 || width <= 760);
  const chosen = $derived(
    [
      t(mode === 'zip' ? 'options.zip' : 'options.individual'),
      ...(showText && saveText ? [t('options.saveText')] : []),
      ...(skipDownloaded ? [t('options.skipDownloaded')] : []),
    ].join(', '),
  );
</script>

<svelte:window bind:innerHeight={height} bind:innerWidth={width} />

<footer>
  {#if low}
    <button type="button" class="fold" aria-expanded={opened} onclick={() => (opened = !opened)}>
      <span class="truncate">{chosen}</span>
      <Icon name={opened ? 'chevronDown' : 'chevronUp'} />
    </button>
  {/if}
  {#if !low || opened}
    <div class="choices" class:low>
      <Segmented
        label={t('options.mode')}
        size="sm"
        bind:value={mode}
        options={[
          { value: 'individual', label: t('options.individual'), icon: 'layers' },
          { value: 'zip', label: t('options.zip'), icon: 'folderZip' },
        ]}
      />
      <div class="checks">
        {#if showText}
          <Checkbox bind:checked={saveText}>{t('options.saveText')}</Checkbox>
        {/if}
        <Checkbox bind:checked={skipDownloaded}>{t('options.skipDownloaded')}</Checkbox>
      </div>
    </div>
  {/if}
  <div class="go">
    <Button
      variant="primary"
      size="lg"
      icon="download"
      block
      {disabled}
      loading={busy}
      onclick={() => ondownload({ mode, saveText, skipDownloaded })}
    >
      {label}
    </Button>
  </div>
</footer>

<style>
  footer {
    flex: none;
    background: var(--bg-elev);
  }
  .choices {
    display: grid;
    /* Long labels shorten instead of pushing past the panel's edge. */
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    padding: 14px var(--pad) 16px;
  }
  .choices.low {
    padding-top: 2px;
  }
  .fold {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    height: 42px;
    padding: 0 var(--pad);
    border: 0;
    background: none;
    font-size: var(--fs-sm);
    font-weight: 600;
    text-align: left;
  }
  .fold:hover {
    color: var(--second);
  }
  .checks {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 22px;
    font-size: var(--fs-sm);
  }
  /* The button is the floor of the panel. */
  .go > :global(.btn) {
    min-width: 0;
    border-radius: 0 !important;
  }
</style>
