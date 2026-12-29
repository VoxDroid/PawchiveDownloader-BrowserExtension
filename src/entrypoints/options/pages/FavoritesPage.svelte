<script lang="ts">
  import { onMount } from 'svelte';
  import { flip } from 'svelte/animate';
  import { cubicOut } from 'svelte/easing';
  import { favoritesText, favoriteUrl, type Favorite } from '../../../lib/favorites';
  import type { JobRequest } from '../../../lib/jobs/types';
  import { call } from '../../../lib/messages';
  import { bareService, siteName, siteOfService } from '../../../lib/pawchive/sites';
  import { pageUrls } from '../../../lib/pawchive/urls';
  import { fmt, t } from '../../../ui/state/app.svelte';
  import { sayError } from '../../../ui/state/errors';
  import { sayLeftOut } from '../../../ui/state/appnote';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Avatar from '../../../ui/components/Avatar.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Empty from '../../../ui/components/Empty.svelte';
  import IconButton from '../../../ui/components/IconButton.svelte';
  import Segmented from '../../../ui/components/Segmented.svelte';
  import TextInput from '../../../ui/components/TextInput.svelte';
  import PageHeader from '../PageHeader.svelte';
  import { pickTextFile, saveTextFile, stamp } from '../download';

  let list = $state<Favorite[] | null>(null);
  let search = $state('');
  let kind = $state<'all' | 'post' | 'creator'>('all');
  let paste = $state('');

  const all = $derived(list ?? []);
  const shown = $derived(
    all.filter((f) => {
      if (kind !== 'all' && f.kind !== kind) return false;
      const q = search.trim().toLowerCase();
      return !q || f.title.toLowerCase().includes(q) || f.note.toLowerCase().includes(q);
    }),
  );

  async function refresh() {
    list = await call('favorites:list').catch(() => []);
  }

  async function addPasted() {
    let result;
    try {
      result = await call('favorites:import', { text: paste });
    } catch (error) {
      sayError(error);
      return;
    }
    const { added, found } = result;
    if (found > 0 && added === 0) toast(t('favorites.already'), 'info');
    else if (added === 0) toast(t('favorites.invalid'), 'error');
    else {
      toast(t('favorites.addedCount', { count: added }), 'success');
      paste = '';
    }
    await refresh();
  }

  async function importList() {
    const text = await pickTextFile('.txt,text/plain');
    if (text === null) return;
    try {
      const { added } = await call('favorites:import', { text });
      toast(t('favorites.addedCount', { count: added }), added ? 'success' : 'info');
      await refresh();
    } catch (error) {
      sayError(error);
    }
  }

  function exportList() {
    saveTextFile(`pawchive-favorites-${stamp()}.txt`, favoritesText(all));
    toast(t('favorites.exported', { count: all.length }), 'success');
  }

  async function remove(f: Favorite) {
    const at = all.indexOf(f);
    try {
      await call('favorites:remove', { keys: [f.key] });
      toast(t('favorites.removed'), 'info', {
        action: { label: t('common.undo'), run: () => void putBack(f, at) },
        duration: 10_000,
      });
      await refresh();
    } catch (error) {
      sayError(error);
    }
  }

  async function putBack(f: Favorite, at: number) {
    try {
      await call('favorites:restore', { favorite: $state.snapshot(f), at });
      await refresh();
    } catch (error) {
      sayError(error);
    }
  }

  async function saveNote(f: Favorite, note: string) {
    if (note === f.note) return;
    try {
      await call('favorites:update', { key: f.key, note });
      await refresh();
    } catch (error) {
      sayError(error);
    }
  }

  // The favorite being queued: a double click queues it once.
  let queuing: string | null = null;

  async function download(f: Favorite) {
    if (queuing === f.key) return;
    queuing = f.key;
    try {
      await queue(f);
    } catch (error) {
      sayError(error);
    } finally {
      queuing = null;
    }
  }

  async function queue(f: Favorite) {
    const request: JobRequest =
      f.kind === 'post' && f.postId
        ? {
            kind: 'refs',
            title: f.title,
            refs: [{ service: f.service, creatorId: f.creatorId, postId: f.postId }],
          }
        : {
            kind: 'creator',
            service: f.service,
            creatorId: f.creatorId,
            ...(f.tag ? { tag: f.tag } : {}),
          };
    const sent = await call('jobs:start', { request });
    const { duplicate, inApp } = sent;
    sayLeftOut(sent);
    if (inApp) toast(t(duplicate ? 'bridge.sentDuplicate' : 'bridge.sent'), 'success');
    else if (duplicate) toast(t('toast.alreadyQueued'), 'info');
    else toast(t('favorites.queued', { count: 1 }), 'success');
  }

  onMount(() => void refresh());
</script>

<PageHeader title={t('nav.favorites')}>
  {#snippet actions()}
    <Button icon="import" onclick={importList}>{t('common.import')}</Button>
    <Button icon="export" disabled={!list?.length} onclick={exportList}>
      {t('common.export')}
    </Button>
  {/snippet}
</PageHeader>

<div class="add">
  <TextInput
    label={t('favorites.addLabel')}
    placeholder={t('favorites.addPlaceholder')}
    icon="link"
    value={paste}
    oninput={(v) => (paste = v)}
    onkeydown={(e) => e.key === 'Enter' && !e.isComposing && paste.trim() && void addPasted()}
  />
  <Button variant="primary" icon="star" disabled={!paste.trim()} onclick={addPasted}>
    {t('favorites.add')}
  </Button>
</div>

<p class="from-site">{t('sitefav.hint')}</p>

<div class="filters">
  <Segmented
    label={t('favorites.kind')}
    size="sm"
    bind:value={kind}
    options={[
      { value: 'all', label: t('history.all') },
      { value: 'creator', label: t('favorites.creators') },
      { value: 'post', label: t('favorites.posts') },
    ]}
  />
  <TextInput
    label={t('favorites.search')}
    placeholder={t('favorites.search')}
    icon="search"
    type="search"
    value={search}
    oninput={(v) => (search = v)}
  />
</div>

{#if list && list.length === 0}
  <Empty icon="star" title={t('favorites.emptyTitle')} body={t('favorites.emptyBody')} />
{:else if list && !shown.length}
  <Empty icon="filter" title={t('history.noMatches')} />
{:else}
  <ul class="list">
    {#each shown as f (f.key)}
      <li class="row" animate:flip={{ duration: 220, easing: cubicOut }}>
        <Avatar src={pageUrls.icon(f.service, f.creatorId)} name={f.title} size={84} radius="0" />
        <div class="info">
          <a class="title truncate" href={favoriteUrl(f)} target="_blank" rel="noreferrer">
            {f.title}
          </a>
          <span class="sub muted">
            <span>{f.kind === 'post' ? t('popup.kind.post') : t('favorites.creator')}</span>
            <span>{siteName(siteOfService(f.service))}</span>
            <span>{bareService(f.service)}</span>
            {#if f.tag}<span>{`#${f.tag}`}</span>{/if}
            <span>
              {t('favorites.addedAt', { date: fmt.date(new Date(f.addedAt).toISOString()) })}
            </span>
          </span>
          <TextInput
            label={t('favorites.notePlaceholder')}
            placeholder={t('favorites.notePlaceholder')}
            value={f.note}
            onchange={(v) => void saveNote(f, v)}
          />
        </div>
        <div class="actions">
          <Button icon="download" onclick={() => download(f)}>
            {t('favorites.download')}
          </Button>
          <IconButton
            icon="trash"
            label={t('favorites.remove')}
            tipSide="left"
            onclick={() => remove(f)}
          />
        </div>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .add,
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    margin-bottom: 18px;
  }
  .filters {
    margin-bottom: 28px;
  }
  .from-site {
    max-width: 720px;
    margin-bottom: 24px;
    color: var(--text-dim);
  }
  .add > :global(.field),
  .filters > :global(.field) {
    min-width: min(180px, 100%);
  }
  @media (max-width: 480px) {
    .add > :global(*) {
      flex: 1 1 100%;
    }
  }
  .add > :global(*:first-child),
  .filters > :global(*:last-child) {
    flex: 1;
  }
  .filters > :global(.segmented) {
    width: 340px;
    max-width: 100%;
  }
  .list {
    display: grid;
    gap: 10px;
    margin: 0 calc(-1 * var(--pad, 0px));
    padding: 0;
    list-style: none;
    container-type: inline-size;
  }
  .row {
    display: flex;
    gap: 20px;
    align-items: center;
    padding: 0 var(--pad, 0px);
  }
  .row:hover {
    background: var(--bg-elev);
  }
  .info {
    display: grid;
    gap: 2px;
    flex: 1;
    min-width: 0;
  }
  .title {
    font-size: var(--fs-lg);
    font-weight: 700;
    color: var(--text);
  }
  .title:hover {
    color: var(--second);
  }
  .sub {
    display: flex;
    flex-wrap: wrap;
    gap: 0 18px;
    font-size: var(--fs-sm);
  }
  /* A note to write on, its line only there once it is pointed at. */
  .info > :global(.field) {
    height: 32px;
    max-width: 520px;
    font-size: var(--fs-sm);
  }
  .info > :global(.field:not(:hover, :focus-within)) {
    border-color: transparent;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  /* Narrow: the buttons go under the text instead of squeezing it. */
  @container (max-width: 620px) {
    .row {
      flex-wrap: wrap;
      gap: 6px 16px;
    }
    .info {
      flex-basis: calc(100% - 100px);
    }
    .actions {
      flex-basis: 100%;
      justify-content: flex-end;
    }
  }
</style>
