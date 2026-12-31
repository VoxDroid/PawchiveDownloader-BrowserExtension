<script lang="ts">
  import { fade } from 'svelte/transition';
  import { call } from '../../../lib/messages';
  import { historyToCsv, type HistoryEntry } from '../../../lib/storage/db';
  import { pageUrls } from '../../../lib/pawchive/urls';
  import { app, fmt, t, updateSettings } from '../../../ui/state/app.svelte';
  import { describeFailure, sayError } from '../../../ui/state/errors';
  import { sayLeftOut } from '../../../ui/state/appnote';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Checkbox from '../../../ui/components/Checkbox.svelte';
  import Dialog from '../../../ui/components/Dialog.svelte';
  import Empty from '../../../ui/components/Empty.svelte';
  import IconButton from '../../../ui/components/IconButton.svelte';
  import Segmented from '../../../ui/components/Segmented.svelte';
  import TextInput from '../../../ui/components/TextInput.svelte';
  import PageHeader from '../PageHeader.svelte';
  import { saveTextFile, stamp } from '../download';

  let entries = $state<HistoryEntry[] | null>(null);
  let stats = $state({ files: 0, posts: 0, history: 0 });
  let query = $state('');
  let status = $state<'all' | 'done' | 'problems'>('all');
  let clearOpen = $state(false);
  let forgetFiles = $state(false);
  let clearing = $state(false);
  let limit = $state(60);

  const all = $derived(entries ?? []);
  const filtered = $derived(
    all.filter((e) => {
      const q = query.trim().toLowerCase();
      if (q && !`${e.title} ${e.creator?.name ?? ''} ${e.folder}`.toLowerCase().includes(q))
        return false;
      if (status === 'done') return e.status === 'done' && e.files.failed === 0;
      if (status === 'problems') return e.status !== 'done' || e.files.failed > 0;
      return true;
    }),
  );
  const facts = $derived(
    stats.history
      ? [
          { value: fmt.number(stats.history), label: t('history.statJobs') },
          { value: fmt.number(stats.posts), label: t('history.statPosts') },
          { value: fmt.number(stats.files), label: t('history.statFiles') },
          { value: fmt.bytes(all.reduce((sum, e) => sum + e.bytes, 0)), label: '' },
        ]
      : undefined,
  );

  // Group rows by day for a calmer, scannable list.
  const groups = $derived.by(() => {
    const result: Array<{ day: string; items: HistoryEntry[] }> = [];
    for (const entry of filtered.slice(0, limit)) {
      const day = fmt.date(entry.finishedAt);
      const last = result[result.length - 1];
      if (last?.day === day) last.items.push(entry);
      else result.push({ day, items: [entry] });
    }
    return result;
  });

  async function load() {
    [entries, stats] = await Promise.all([call('history:list'), call('history:stats')]);
  }

  // New entries appear as jobs finish.
  $effect(() => {
    void app.saved;
    void load();
  });

  // The entry being queued again: a double click queues it once.
  let requeuing: string | null = null;

  async function requeue(entry: HistoryEntry) {
    if (requeuing === entry.id) return;
    requeuing = entry.id;
    let result;
    try {
      result = await call('history:requeue', { id: entry.id });
    } catch (error) {
      sayError(error);
      return;
    } finally {
      requeuing = null;
    }
    sayLeftOut(result);
    if (result?.inApp)
      toast(t(result.duplicate ? 'bridge.sentDuplicate' : 'bridge.sent'), 'success');
    else if (result?.duplicate) toast(t('toast.alreadyQueued'), 'info');
    else if (result) toast(t('history.requeued', { title: entry.title }), 'success');
    else toast(t('history.requeueFailed'), 'error');
  }

  async function reveal(entry: HistoryEntry) {
    const found = entry.firstFile
      ? await call('app:show-file', { path: entry.firstFile }).catch(() => false)
      : false;
    if (!found) {
      toast(t('history.folderMissing'), 'warning', {
        action: {
          label: t('history.openDownloads'),
          run: () => void call('app:open-downloads-folder'),
        },
      });
    }
  }

  async function remove(entry: HistoryEntry) {
    try {
      await call('history:remove', { ids: [entry.id] });
      entries = all.filter((e) => e.id !== entry.id);
    } catch (error) {
      sayError(error);
    }
  }

  async function clearAll() {
    clearing = true;
    try {
      await call('history:clear', { forgetFiles });
      clearOpen = false;
      await load();
      toast(t('history.cleared'), 'success');
    } catch (error) {
      sayError(error);
    } finally {
      clearing = false;
    }
  }

  function exportCsv() {
    saveTextFile(`pawchive-history-${stamp()}.csv`, historyToCsv(filtered), 'text/csv');
  }

  function exportJson() {
    saveTextFile(
      `pawchive-history-${stamp()}.json`,
      `${JSON.stringify(filtered, null, 2)}\n`,
      'application/json',
    );
  }
</script>

<PageHeader title={t('nav.history')} {facts}>
  {#snippet actions()}
    <Button icon="export" disabled={!filtered.length} onclick={exportCsv}>CSV</Button>
    <Button icon="json" disabled={!filtered.length} onclick={exportJson}>JSON</Button>
    <Button
      variant="danger"
      icon="trash"
      disabled={!entries?.length && stats.files === 0}
      onclick={() => {
        // (What was ticked for the last time is not meant for this one.)
        forgetFiles = false;
        clearOpen = true;
      }}
    >
      {t('history.clear')}
    </Button>
  {/snippet}
</PageHeader>

{#if !app.settings.recordHistory}
  <div class="banner" in:fade>
    <span>{t('history.recordingOff')}</span>
    <Button size="sm" variant="subtle" onclick={() => updateSettings({ recordHistory: true })}>
      {t('history.turnOn')}
    </Button>
  </div>
{/if}

<div class="toolbar">
  <TextInput
    label={t('history.search')}
    placeholder={t('history.search')}
    icon="search"
    type="search"
    clearable
    bind:value={query}
  />
  <Segmented
    label={t('history.status')}
    size="sm"
    bind:value={status}
    options={[
      { value: 'all', label: t('history.all') },
      { value: 'done', label: t('history.ok') },
      { value: 'problems', label: t('history.problems') },
    ]}
  />
</div>

{#if entries === null}
  <p class="muted">{t('common.loading')}</p>
{:else if filtered.length === 0}
  <Empty
    icon="history"
    title={entries.length ? t('history.noMatches') : t('history.emptyTitle')}
    body={entries.length ? undefined : t('history.emptyBody')}
  />
{:else}
  {#each groups as group (group.day)}
    <h2 class="day">{group.day}</h2>
    <div class="rows">
      {#each group.items as entry (entry.id)}
        <article class="row" class:bad={entry.status !== 'done' || entry.files.failed > 0}>
          <div class="main">
            <span class="title truncate">{entry.title || t('common.untitled')}</span>
            <span class="meta">
              <!-- That it went well goes without saying. -->
              {#if entry.status !== 'done' || entry.files.failed}
                <span class="status">
                  {entry.status === 'done' ? t('status.partial') : t(`status.${entry.status}`)}
                </span>
              {/if}
              {#if entry.creator}
                <a
                  href={pageUrls.creator(entry.creator.service, entry.creator.id)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {entry.creator.name}
                </a>
              {/if}
              <span class="mono-num">{t('history.rowFiles', { count: entry.files.done })}</span>
              {#if entry.files.failed}<span class="fail mono-num">
                  {t('jobs.failed', { count: entry.files.failed })}
                </span>{/if}
              {#if entry.files.skipped}<span class="mono-num">
                  {t('jobs.skipped', { count: entry.files.skipped })}
                </span>{/if}
              <span class="mono-num">{fmt.bytes(entry.bytes)}</span>
              {#if entry.startedAt}<span class="mono-num">
                  {fmt.duration(entry.finishedAt - entry.startedAt)}
                </span>{/if}
            </span>
            {#if entry.errors.length}
              <details>
                <summary>{t('history.showErrors', { count: entry.errors.length })}</summary>
                <ul>
                  {#each entry.errors.map(describeFailure) as error, i (i)}
                    <li>{error}</li>
                  {/each}
                </ul>
              </details>
            {/if}
          </div>
          <div class="actions quiet">
            <IconButton
              icon="folderOpen"
              label={t('history.showFolder')}
              onclick={() => reveal(entry)}
            />
            <IconButton
              icon="retry"
              label={t('history.again')}
              disabled={!entry.refs.length}
              onclick={() => requeue(entry)}
            />
            <IconButton
              icon="trash"
              label={t('common.remove')}
              tipSide="left"
              onclick={() => remove(entry)}
            />
          </div>
          <span class="time faint mono-num" title={fmt.date(entry.finishedAt, true)}>
            {fmt.relative(entry.finishedAt)}
          </span>
        </article>
      {/each}
    </div>
  {/each}
  {#if filtered.length > limit}
    <div class="more">
      <Button variant="ghost" onclick={() => (limit += 100)}>
        {t('history.more', { count: filtered.length - limit })}
      </Button>
    </div>
  {/if}
{/if}

<Dialog
  open={clearOpen}
  title={t('history.clearTitle')}
  confirmLabel={t('history.clear')}
  busy={clearing}
  onconfirm={clearAll}
  oncancel={() => (clearOpen = false)}
>
  <p>{t('history.clearBody')}</p>
  <Checkbox bind:checked={forgetFiles}>{t('history.forgetFiles')}</Checkbox>
</Dialog>

<style>
  .banner {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: -28px calc(-1 * var(--pad, 0px)) 26px;
    padding: 12px var(--pad, 0px);
    background: var(--warning);
    color: #1b0a02;
    font-weight: 700;
  }
  .banner span {
    flex: 1;
  }
  .toolbar {
    display: flex;
    gap: 12px;
    margin-bottom: 16px;
    align-items: center;
  }
  .toolbar > :global(.field) {
    flex: 1;
  }
  /* At least this wide, and wider for longer words. */
  .toolbar > :global(.segmented) {
    min-width: 300px;
  }
  .day {
    margin: 34px 0 8px;
    font-size: var(--fs-xl);
    font-weight: 800;
    letter-spacing: -0.02em;
  }
  .rows {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    margin: 0 calc(-1 * var(--pad, 0px));
  }
  .row {
    display: flex;
    align-items: center;
    gap: 18px;
    padding: 12px var(--pad, 0px);
    transition: background-color var(--dur-fast) var(--ease);
    animation: pdl-fade-in var(--dur) var(--ease);
  }
  .row:hover {
    background: var(--bg-elev);
  }
  .status {
    color: var(--success);
    font-weight: 700;
  }
  .bad .status {
    color: var(--warning);
  }
  .main {
    flex: 1;
    overflow-wrap: anywhere;
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .title {
    font-size: var(--fs-lg);
    font-weight: 700;
  }
  .meta a {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: inherit;
  }
  .meta a:hover {
    color: var(--second);
  }
  .meta {
    color: var(--text-dim);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    column-gap: 16px;
  }
  .fail {
    color: var(--danger);
  }
  details {
    font-size: var(--fs-sm);
    color: var(--text-dim);
    margin-top: 4px;
  }
  summary {
    cursor: pointer;
    color: var(--danger);
  }
  details ul {
    margin: 6px 0 0;
    padding-left: 16px;
    display: grid;
    gap: 2px;
  }
  .time {
    min-width: 118px;
    color: var(--text-dim);
    text-align: right;
    white-space: nowrap;
  }
  .actions {
    display: flex;
    gap: 2px;
  }
  .more {
    display: flex;
    justify-content: center;
    margin-top: 16px;
  }
  /* Phones: the time and the buttons on a line of their own. */
  @media (max-width: 760px) {
    /* The search gets the whole width, the status filter its own line. */
    .toolbar {
      flex-wrap: wrap;
    }
    .toolbar > :global(.field) {
      flex-basis: 100%;
    }
    .toolbar > :global(.segmented) {
      width: 100%;
    }
    .row {
      flex-wrap: wrap;
      gap: 6px 12px;
      padding-block: 12px;
    }
    .main {
      flex: 1 1 100%;
    }
    .time {
      min-width: 0;
    }
    .actions {
      order: 1;
      margin-left: auto;
    }
  }
</style>
