<script lang="ts">
  import { onMount } from 'svelte';
  import { flip } from 'svelte/animate';
  import { slide } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { call } from '../../../lib/messages';
  import { pageUrls } from '../../../lib/pawchive/urls';
  import { watchName, type WatchEntry } from '../../../lib/watch';
  import { app, fmt, t } from '../../../ui/state/app.svelte';
  import { describeText, sayError } from '../../../ui/state/errors';
  import { sayLeftOut, sayWatchNote } from '../../../ui/state/appnote';
  import AppWatches from '../AppWatches.svelte';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Dialog from '../../../ui/components/Dialog.svelte';
  import Empty from '../../../ui/components/Empty.svelte';
  import Avatar from '../../../ui/components/Avatar.svelte';
  import IconButton from '../../../ui/components/IconButton.svelte';
  import Switch from '../../../ui/components/Switch.svelte';
  import TextInput from '../../../ui/components/TextInput.svelte';
  import PageHeader from '../PageHeader.svelte';
  import { pickTextFile, saveTextFile, stamp } from '../download';

  let entries = $state<WatchEntry[] | null>(null);
  let checking = $state<string | null>(null);
  let link = $state('');
  let adding = $state(false);
  let expanded = $state<string | null>(null);
  /** Asked before it is removed, with its settings. */
  let removing = $state<WatchEntry | null>(null);

  const sorted = $derived(
    [...entries!].sort(
      (a, b) => b.newPosts.length - a.newPosts.length || watchName(a).localeCompare(watchName(b)),
    ),
  );
  const interval = $derived(app.settings.watchIntervalMinutes);

  async function remove(entry: WatchEntry) {
    removing = null;
    try {
      const { app: inApp } = await call('watch:remove', { key: entry.key });
      toast(t('watch.removed', { name: watchName(entry) }));
      sayWatchNote('unwatch', inApp);
      await load();
    } catch (error) {
      sayError(error);
    }
  }

  async function load() {
    entries = await call('watch:list');
  }

  onMount(load);

  $effect(() => {
    void app.watchNew;
    void load();
  });

  async function check(key?: string) {
    checking = key ?? 'all';
    try {
      const { found, failed } = await call('watch:check', key ? { key } : {});
      if (found) toast(t('watch.foundNew', { count: found }), 'success');
      if (failed) toast(t('watch.checkFailed', { count: failed }), 'warning');
      else if (!found) toast(t('watch.nothingNew'), 'info');
      await load();
    } catch (error) {
      sayError(error);
    } finally {
      checking = null;
    }
  }

  const sayNotAdded = (count: number, error = '') =>
    toast(t('links.notAdded', { count, error: describeText(error) }), 'warning');

  async function add() {
    if (!link.trim()) return;
    adding = true;
    try {
      const { added, failed, error, app: inApp } = await call('watch:import', { lines: [link] });
      if (added) {
        toast(t('watch.addedCount', { count: added }), 'success');
        sayWatchNote('watch', inApp);
        link = '';
        await load();
      } else if (failed) sayNotAdded(failed, error);
      else toast(t('watch.addInvalid'), 'warning');
    } catch (error) {
      sayError(error);
    } finally {
      adding = false;
    }
  }

  /** The creator whose new posts are being queued. */
  let queuing = $state<string | null>(null);

  async function downloadNew(entry: WatchEntry) {
    queuing = entry.key;
    try {
      const result = await call('watch:download-new', { key: entry.key });
      if (result) toast(t('toast.queuedPosts', { count: entry.newPosts.length }), 'success');
      sayLeftOut(result);
      await load();
    } catch (error) {
      sayError(error);
    } finally {
      queuing = null;
    }
  }

  async function importList() {
    const text = await pickTextFile('.txt,text/plain');
    if (text === null) return;
    try {
      const lines = text.split(/\r?\n/);
      const { added, failed, error, app: inApp } = await call('watch:import', { lines });
      toast(t('watch.addedCount', { count: added }), added ? 'success' : 'info');
      sayWatchNote('watch', inApp);
      if (failed) sayNotAdded(failed, error);
      await load();
    } catch (error) {
      sayError(error);
    }
  }

  function exportList() {
    saveTextFile(
      `pawchive-watchlist-${stamp()}.txt`,
      `${entries!.map((e) => pageUrls.creator(e.service, e.creatorId, e.tag)).join('\n')}\n`,
    );
  }
</script>

<PageHeader title={t('nav.watchlist')}>
  {#snippet actions()}
    <Button icon="import" onclick={importList}>{t('common.import')}</Button>
    <Button icon="export" disabled={!entries?.length} onclick={exportList}>
      {t('common.export')}
    </Button>
    <Button
      variant="primary"
      icon="sync"
      loading={checking === 'all'}
      disabled={!entries?.length}
      onclick={() => check()}
    >
      {t('watch.checkAll')}
    </Button>
  {/snippet}
</PageHeader>

<div class="add">
  <TextInput
    label={t('watch.addLabel')}
    placeholder="https://pawchive.pw/patreon/user/..."
    icon="link"
    type="url"
    bind:value={link}
    onkeydown={(e) => e.key === 'Enter' && !e.isComposing && add()}
  />
  <Button icon="plus" loading={adding} disabled={!link.trim()} onclick={add}>
    {t('watch.add')}
  </Button>
</div>
<p class="schedule faint">
  {interval > 0
    ? t('watch.schedule', { interval: t(`interval.${interval}`) })
    : t('watch.scheduleOff')}
</p>

<AppWatches />

{#if entries === null}
  <p class="muted">{t('common.loading')}</p>
{:else if entries.length === 0}
  <Empty icon="eye" title={t('watch.emptyTitle')} body={t('watch.emptyBody')} />
{:else}
  <div class="grid">
    {#each sorted as entry (entry.key)}
      <article
        class="card"
        class:fresh={entry.newPosts.length > 0}
        animate:flip={{ duration: 260, easing: cubicOut }}
      >
        <Avatar
          src={pageUrls.icon(entry.service, entry.creatorId)}
          name={entry.name}
          size={92}
          radius="0"
        />
        <div class="who">
          <a
            class="name truncate"
            title={watchName(entry)}
            href={pageUrls.creator(entry.service, entry.creatorId, entry.tag)}
            target="_blank"
            rel="noreferrer"
          >
            {watchName(entry)}
          </a>
          <span class="faint checked">
            {`${entry.service}, ${entry.lastCheckedAt ? t('watch.checked', { time: fmt.relative(entry.lastCheckedAt) }) : t('watch.neverChecked')}`}
          </span>
          {#if entry.error}<p class="error">{describeText(entry.error)}</p>{/if}
          {#if entry.newPosts.length}
            <button
              type="button"
              class="expander mono-num"
              aria-expanded={expanded === entry.key}
              onclick={() => (expanded = expanded === entry.key ? null : entry.key)}
            >
              {t('watch.newCount', { count: entry.newPosts.length })}, {expanded === entry.key
                ? t('watch.hidePosts')
                : t('watch.showPosts')}
            </button>
          {/if}
        </div>
        <div class="bottom">
          <div class="actions quiet">
            {#if entry.newPosts.length}
              <IconButton
                icon="check"
                label={t('watch.markSeen')}
                onclick={() => call('watch:mark-seen', { key: entry.key }).then(load)}
              />
            {/if}
            <IconButton
              icon="sync"
              label={t('watch.checkNow')}
              disabled={checking !== null}
              onclick={() => check(entry.key)}
            />
            <IconButton
              icon="trash"
              label={t('common.remove')}
              tipSide="left"
              onclick={() => (removing = entry)}
            />
          </div>
          {#if entry.newPosts.length}
            <Button
              variant="primary"
              icon="download"
              loading={queuing === entry.key}
              onclick={() => downloadNew(entry)}
            >
              {t('watch.downloadNew', { count: entry.newPosts.length })}
            </Button>
          {/if}
          <label class="auto">
            <Switch
              label={t('watch.auto')}
              checked={entry.autoDownload}
              onchange={(on) =>
                call('watch:update', { key: entry.key, patch: { autoDownload: on } }).then(load)}
            />
            <span>{t('watch.auto')}</span>
          </label>
        </div>
        {#if expanded === entry.key && entry.newPosts.length}
          <ul class="posts" transition:slide={{ duration: 200 }}>
            {#each entry.newPosts as post (post.id)}
              <li>
                <a
                  class="truncate"
                  href={pageUrls.post(entry.service, entry.creatorId, post.id)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {post.title || post.id}
                </a>
                <span class="faint mono-num">{fmt.date(post.published)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </article>
    {/each}
  </div>
{/if}

<Dialog
  open={removing !== null}
  title={t('watch.removeTitle', { name: watchName({ name: '', ...removing }) })}
  confirmLabel={t('common.remove')}
  onconfirm={() => remove(removing!)}
  oncancel={() => (removing = null)}
>
  <p>{t('watch.removeBody')}</p>
</Dialog>

<style>
  .add {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  /* On a narrow phone the button goes under the field. */
  .add > :global(.field) {
    flex: 1 1 200px;
    min-width: 0;
  }
  .schedule {
    margin: 12px 0 36px;
    color: var(--text-dim);
  }
  .grid {
    display: grid;
    gap: 10px;
    margin: 0 calc(-1 * var(--pad, 0px));
  }
  /* One creator a line: who it is, what is new, what can be done. */
  .card {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: 4px 24px;
    align-items: start;
    padding: 0 var(--pad, 0px);
    min-height: 92px;
  }
  .card:hover {
    background: var(--bg-elev);
  }
  .who {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
    min-width: 0;
    align-self: center;
    justify-items: start;
    padding: 10px 0;
  }
  .name {
    max-width: 100%;
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .checked {
    max-width: 100%;
    color: var(--text-dim);
  }
  .error {
    color: var(--warning);
    overflow-wrap: anywhere;
  }
  .expander {
    padding: 4px 0;
    border: 0;
    background: none;
    color: var(--second);
    font-weight: 700;
  }
  .expander:hover {
    color: var(--text);
  }
  .posts {
    list-style: none;
    margin: 0;
    padding: 0 0 16px;
    display: grid;
    gap: 6px;
    grid-column: 2 / -1;
    max-height: 260px;
    overflow-y: auto;
  }
  .posts li {
    display: flex;
    align-items: baseline;
    gap: 16px;
    min-width: 0;
  }
  .posts a {
    min-width: 0;
  }
  .posts span {
    flex: none;
    white-space: nowrap;
  }
  .bottom {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    align-self: center;
    gap: 8px 24px;
    padding: 12px 0;
  }
  .auto {
    display: flex;
    max-width: 260px;
    align-items: center;
    gap: 12px;
  }
  .actions {
    display: flex;
    gap: 2px;
  }
  /* Something to download takes more of the line than is left. */
  @media (max-width: 1500px) {
    .fresh {
      grid-template-columns: auto minmax(0, 1fr);
      padding-bottom: 14px;
    }
    .fresh > .bottom {
      grid-column: 2 / -1;
      flex-direction: row-reverse;
      justify-content: flex-end;
      padding: 0;
    }
  }
  /* No room beside: what can be done goes under who it is. */
  @media (max-width: 1179px) {
    .card {
      grid-template-columns: auto minmax(0, 1fr);
      padding-bottom: 14px;
    }
    .bottom {
      grid-column: 2 / -1;
      flex-wrap: wrap-reverse;
      padding: 0;
    }
    .bottom:has(.quiet) .actions {
      margin-left: -10px;
    }
  }
  /* Narrow windows: the buttons get the picture's room, too. */
  @media (max-width: 560px) {
    .name {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .card > .bottom {
      grid-column: 1 / -1;
    }
  }
</style>
