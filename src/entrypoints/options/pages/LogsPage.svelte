<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { call } from '../../../lib/messages';
  import { formatLog, type LogEntry } from '../../../lib/log';
  import type { LogLevel } from '../../../lib/settings';
  import { BCP47 } from '../../../lib/i18n';
  import { app, onLog, t, updateSettings } from '../../../ui/state/app.svelte';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Empty from '../../../ui/components/Empty.svelte';
  import Select from '../../../ui/components/Select.svelte';
  import Switch from '../../../ui/components/Switch.svelte';
  import TextInput from '../../../ui/components/TextInput.svelte';
  import VirtualList from '../../../ui/components/VirtualList.svelte';
  import PageHeader from '../PageHeader.svelte';
  import { saveTextFile, stamp } from '../download';

  const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
  let entries = $state<LogEntry[]>([]);
  let levels = $state(new Set<LogLevel>(['info', 'warn', 'error']));
  let query = $state('');
  let follow = $state(true);
  let list = $state<ReturnType<typeof VirtualList<LogEntry>>>();
  let unsubscribe: (() => void) | null = null;

  const shown = $derived(
    entries.filter(
      (e) =>
        levels.has(e.level) &&
        (!query ||
          `${e.scope} ${e.message} ${e.detail ?? ''}`.toLowerCase().includes(query.toLowerCase())),
    ),
  );
  const counts = $derived(
    Object.fromEntries(
      LEVELS.map((l) => [l, entries.filter((e) => e.level === l).length]),
    ) as Record<LogLevel, number>,
  );

  onMount(async () => {
    // Listening comes first: a line written while the old ones are fetched may
    // be missing there. One that came both ways is one.
    unsubscribe = onLog((entry) => {
      entries = [...entries.slice(-1999), entry];
    });
    const all = [...(await call('logs:list')), ...entries];
    entries = [...new Map(all.map((entry) => [entry.id, entry])).values()];
  });
  onDestroy(() => unsubscribe?.());

  $effect(() => {
    if (!follow) return;
    const length = shown.length;
    void tick().then(() => list?.scrollToIndex(length));
  });

  function toggle(level: LogLevel) {
    const next = new Set(levels);
    if (next.has(level)) next.delete(level);
    else next.add(level);
    levels = next;
  }

  async function copy() {
    await navigator.clipboard.writeText(formatLog(shown));
    toast(t('common.copied'), 'success');
  }

  async function clear() {
    await call('logs:clear');
    entries = [];
  }

  function time(at: number) {
    return new Date(at).toLocaleTimeString(BCP47[app.locale], { hour12: false });
  }
</script>

<PageHeader title={t('nav.logs')}>
  {#snippet actions()}
    <Button icon="copy" disabled={!shown.length} onclick={copy}>{t('common.copy')}</Button>
    <Button
      icon="export"
      disabled={!shown.length}
      onclick={() => saveTextFile(`pawchive-downloader-${stamp()}.log`, `${formatLog(shown)}\n`)}
    >
      {t('common.save')}
    </Button>
    <Button variant="ghost" icon="trash" disabled={!entries.length} onclick={clear}>
      {t('common.clear')}
    </Button>
  {/snippet}
</PageHeader>

<div class="toolbar">
  <div class="chips">
    {#each LEVELS as level (level)}
      <button
        type="button"
        class="show"
        aria-pressed={levels.has(level)}
        onclick={() => toggle(level)}
      >
        {t(`logs.${level}`)} <span class="mono-num">{counts[level]}</span>
      </button>
    {/each}
  </div>
  <TextInput
    label={t('logs.search')}
    placeholder={t('logs.search')}
    icon="search"
    type="search"
    clearable
    bind:value={query}
  />
  <label class="follow">
    <Switch label={t('logs.follow')} bind:checked={follow} /><span>{t('logs.follow')}</span>
  </label>
  <label class="level">
    <span>{t('logs.record')}</span>
    <Select
      label={t('logs.record')}
      value={app.settings.logLevel}
      options={LEVELS.map((l) => ({ value: l, label: t(`logs.${l}`) }))}
      onchange={(v) => updateSettings({ logLevel: v })}
    />
  </label>
</div>

<div class="console">
  <VirtualList bind:this={list} items={shown} rowHeight={36} key={(e) => String(e.id)}>
    {#snippet row(entry)}
      <div class={`line ${entry.level}`} title={entry.detail ?? entry.message}>
        <span class="time mono-num">{time(entry.at)}</span>
        <span class="lvl">{entry.level}</span>
        <span class="scope truncate">{entry.scope}</span>
        <span class="msg truncate">
          {entry.message}{#if entry.detail}<span class="detail"> {entry.detail}</span>{/if}
        </span>
      </div>
    {/snippet}
    {#snippet empty()}
      <Empty compact icon="logs" title={t('logs.empty')} />
    {/snippet}
  </VirtualList>
</div>

<style>
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 12px 28px;
    align-items: center;
    margin-bottom: 20px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 22px;
  }
  .show {
    padding: 8px 0;
    border: 0;
    border-bottom: 3px solid transparent;
    background: none;
    color: var(--text-dim);
    font-weight: 600;
  }
  .show[aria-pressed='true'] {
    border-color: var(--second);
    color: var(--text);
  }
  .show:hover {
    color: var(--second);
  }
  .toolbar > :global(.field) {
    flex: 1;
    min-width: 160px;
  }
  .follow,
  .level {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: var(--fs-sm);
    color: var(--text-dim);
  }
  .level :global(select) {
    min-width: 120px;
  }
  .console {
    /* What the title and the choices above leave of the window. */
    height: calc(100vh - 300px);
    min-height: 260px;
    margin: 0 calc(-1 * var(--pad, 0px));
    overflow: hidden;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 100%;
    padding: 0 var(--pad, 0px);
  }
  .line:hover {
    background: var(--bg-elev);
  }
  .time {
    color: var(--text-faint);
    flex: none;
  }
  .lvl {
    flex: none;
    width: 56px;
    text-transform: uppercase;
    font-weight: 700;
    color: var(--text-dim);
  }
  .info .lvl {
    color: var(--info);
  }
  .warn .lvl {
    color: var(--warning);
  }
  .error .lvl {
    color: var(--danger);
  }
  .error {
    background: color-mix(in srgb, var(--danger) 14%, transparent);
  }
  .scope {
    flex: none;
    width: 110px;
    color: var(--text-dim);
  }
  .msg {
    flex: 1;
  }
  .detail {
    color: var(--text-faint);
    margin-left: 1ch;
  }
</style>
