<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { fade, slide } from 'svelte/transition';
  import { call } from '../../../lib/messages';
  import type { Creator, Post } from '../../../lib/pawchive/types';
  import { findWatch, watchKey, type WatchEntry } from '../../../lib/watch';
  import { app, fmt, t } from '../../../ui/state/app.svelte';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Avatar from '../../../ui/components/Avatar.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Checkbox from '../../../ui/components/Checkbox.svelte';
  import Empty from '../../../ui/components/Empty.svelte';
  import Icon from '../../../ui/components/Icon.svelte';
  import IconButton from '../../../ui/components/IconButton.svelte';
  import Progress from '../../../ui/components/Progress.svelte';
  import TextInput from '../../../ui/components/TextInput.svelte';
  import VirtualList from '../../../ui/components/VirtualList.svelte';
  import type { CardController } from '../cards';
  import { panel } from '../panel';
  import { cardKey, page, siteClient } from '../page.svelte';
  import { describeError } from '../../../ui/state/errors';
  import DownloadFooter, { type FooterChoice } from './DownloadFooter.svelte';
  import FavoriteStar from './FavoriteStar.svelte';
  import { bareService, siteName, siteOfService } from '../../../lib/pawchive/sites';
  import { pageUrls } from '../../../lib/pawchive/urls';
  import type { LinkedAccount } from '../../../lib/pawchive/types';
  import SelectionBar from './SelectionBar.svelte';
  import { choiceOptions, queueJob, saveFileLinks } from './jobs';
  import { linksFileName } from '../../../lib/filelinks';

  interface Props {
    ref: { service: string; creatorId: string; tag: string | null };
    cards: CardController | null;
  }

  let { ref, cards }: Props = $props();

  // A tag's page means only its posts, until all of them are asked for.
  let everything = $state(panel.everything === page.url);
  const tag = $derived(everything ? null : ref.tag);
  const listKey = () => `${watchKey(ref.service, ref.creatorId)}?${tag ?? ''}`;
  /** The creator's name, with the tag where only its posts are taken. */
  const named = () => (tag ? `${creatorInfo().name} #${tag}` : creatorInfo().name);

  let creator = $state<Creator | null>(null);
  let watched = $state<WatchEntry[]>([]);
  // For exactly what is shown: the tag, or the whole creator.
  const watch = $derived(findWatch(watched, ref.service, ref.creatorId, tag));
  let watchBusy = $state(false);
  let linked = $state<LinkedAccount[]>([]);
  let posts = $state<Post[] | null>(null);
  let scanning = $state(false);
  let scanned = $state({ pages: 0, posts: 0 });
  let scanError = $state<string | null>(null);
  let known = $state(new Set<string>());
  let selected = $state(new Set<string>());
  let query = $state('');
  let from = $state('');
  let to = $state('');
  let onlyFiles = $state(true);
  let hideDownloaded = $state(false);
  let showFilters = $state(false);
  let busy = $state(false);
  let controller: AbortController | null = null;
  /** Posts being read in full for their file links. */
  let reading = $state<{ done: number; total: number } | null>(null);
  let linksController: AbortController | null = null;
  const stopLinks = () => linksController?.abort();
  let lastClicked: number | null = null;

  const filtered = $derived.by(() => {
    // (Only read once the posts are there.)
    const q = query.trim().toLowerCase();
    // Posts without a title are listed as "Untitled": find them by that too.
    const untitled = t('common.untitled').toLowerCase();
    return posts!.filter((p) => {
      const title = p.title ? p.title.toLowerCase() : untitled;
      if (q && !title.includes(q) && !p.id.includes(q)) return false;
      const day = (p.published ?? '').slice(0, 10);
      if (from && day < from) return false;
      if (to && day > to) return false;
      if (onlyFiles && p.files.length === 0) return false;
      if (
        hideDownloaded &&
        known.has(cardKey({ service: p.service, creatorId: p.creatorId, postId: p.id }))
      )
        return false;
      return true;
    });
  });
  const selectedPosts = $derived(filtered.filter((p) => selected.has(p.id)));
  const selectedFiles = $derived(selectedPosts.reduce((sum, p) => sum + p.files.length, 0));
  const allSelected = $derived(filtered.length > 0 && filtered.every((p) => selected.has(p.id)));
  const someSelected = $derived(filtered.some((p) => selected.has(p.id)));
  const activeFilters = $derived(
    [query, from, to].filter(Boolean).length + (hideDownloaded ? 1 : 0) + (onlyFiles ? 0 : 1),
  );

  $effect(() => {
    void siteClient
      .getLinkedAccounts(ref.service, ref.creatorId)
      .then(
        (list) =>
          (linked = list.filter((a) => a.id !== ref.creatorId || a.service !== ref.service)),
      )
      .catch(() => undefined);
  });

  onMount(async () => {
    const kept = panel.posts;
    if (kept?.key === listKey()) {
      ({ selected, known, query, from, to, onlyFiles, hideDownloaded } = kept);
      posts = kept.posts;
    }
    siteClient
      .getCreator(ref.service, ref.creatorId)
      .then((c) => (creator = c))
      .catch(() => undefined);
    watched = await call('watch:list').catch(() => []);
  });

  // Closing the panel, even by mistake, keeps the posts, filters and picks.
  onDestroy(() => {
    controller?.abort();
    stopLinks();
    if (!posts) return;
    const key = listKey();
    panel.posts = { key, posts, selected, known, query, from, to, onlyFiles, hideDownloaded };
  });

  async function refreshKnown() {
    const keys = (posts ?? []).map((p) =>
      cardKey({ service: p.service, creatorId: p.creatorId, postId: p.id }),
    );
    if (!keys.length) return;
    known = new Set(await call('history:known-posts', { keys }).catch(() => [] as string[]));
  }

  // Mark posts as saved as soon as a download finishes.
  $effect(() => {
    if (app.saved > 0) void refreshKnown();
  });

  async function scan() {
    controller?.abort();
    stopLinks();
    controller = new AbortController();
    const { signal } = controller;
    scanning = true;
    scanError = null;
    scanned = { pages: 0, posts: 0 };
    try {
      const all = await siteClient.getAllCreatorPosts(ref.service, ref.creatorId, {
        tag,
        signal,
        onProgress: (p) => (scanned = { pages: p.pages, posts: p.posts }),
      });
      posts = all;
      selected = new Set(all.filter((p) => p.files.length > 0).map((p) => p.id));
      void refreshKnown();
    } catch (error) {
      if (!signal.aborted) {
        scanError = describeError(error);
        // (A list that is there stays, and a note says it.)
        if (posts) toast(scanError, 'error');
      }
    } finally {
      // Another look-up started since: the bar is its own.
      if (controller.signal === signal) scanning = false;
    }
  }

  /** Between the tag's posts and all of them; a list on screen is read anew. */
  function takeEverything() {
    const listed = posts !== null || scanning;
    controller?.abort();
    stopLinks();
    everything = !everything;
    panel.everything = everything ? page.url : undefined;
    posts = null;
    selected = new Set();
    scanning = false;
    scanError = null;
    lastClicked = null;
    if (listed) void scan();
  }

  function toggle(post: Post, index: number, event: MouseEvent | KeyboardEvent) {
    const next = new Set(selected);
    if ('shiftKey' in event && event.shiftKey && lastClicked !== null) {
      const [a, b] = lastClicked < index ? [lastClicked, index] : [index, lastClicked];
      const on = !selected.has(post.id);
      for (const p of filtered.slice(a, b + 1)) {
        if (on) next.add(p.id);
        else next.delete(p.id);
      }
    } else if (next.has(post.id)) next.delete(post.id);
    else next.add(post.id);
    lastClicked = index;
    selected = next;
  }

  function selectAll(on: boolean) {
    const next = new Set(selected);
    for (const p of filtered) {
      if (on) next.add(p.id);
      else next.delete(p.id);
    }
    selected = next;
  }

  /** A full file of these posts, to check the media server before downloading. */
  function probeUrl(list: readonly Post[]): string | null {
    for (const post of list) for (const file of post.files) if (file.url) return file.url;
    return null;
  }

  function creatorInfo() {
    return { service: ref.service, id: ref.creatorId, name: creator?.name ?? ref.creatorId };
  }

  /**
   * The file links of the picked posts. Lists leave some files of a post out,
   * so those posts are read in full first.
   */
  async function saveLinks() {
    const picked = selectedPosts;
    const name = linksFileName(named());
    const { categories } = app.settings;
    linksController = new AbortController();
    const { signal } = linksController;
    const partial = picked.filter((p) => p.incomplete);
    const full = new Map<string, Post>();
    let unread = 0;
    for (const [done, p] of partial.entries()) {
      reading = { done, total: partial.length };
      try {
        full.set(p.id, await siteClient.getPost(p.service, p.creatorId, p.id, signal));
      } catch {
        if (signal.aborted) break;
        unread += 1;
      }
    }
    reading = null;
    // Stopped: a list with files missing would look complete.
    if (signal.aborted) return;
    const files = picked.flatMap((p) => (full.get(p.id) ?? p).files);
    await saveFileLinks(
      name,
      files.filter((f) => categories[f.category]),
      unread,
    );
  }

  async function downloadSelected(choice: FooterChoice) {
    // A second click before the button shows it is busy queues nothing.
    if (busy) return;
    busy = true;
    await queueJob(
      {
        kind: 'posts',
        title: named(),
        creator: creatorInfo(),
        posts: selectedPosts.map((post) => ({ post })),
        options: choiceOptions(choice),
      },
      t('toast.queuedPosts', { count: selectedPosts.length }),
      probeUrl(selectedPosts),
    );
    busy = false;
  }

  async function downloadEverything(choice: FooterChoice) {
    if (busy) return;
    busy = true;
    await queueJob(
      {
        kind: 'creator',
        service: ref.service,
        creatorId: ref.creatorId,
        ...(tag ? { tag } : {}),
        options: choiceOptions(choice),
      },
      t('toast.queuedCreator', { name: named() }),
      probeUrl(posts ?? []),
    );
    busy = false;
  }

  async function toggleWatch() {
    watchBusy = true;
    const name = named();
    try {
      if (watch) {
        const { key } = watch;
        await call('watch:remove', { key });
        watched = watched.filter((e) => e.key !== key);
        toast(t('watch.removed', { name }));
      } else {
        const request = {
          service: ref.service,
          creatorId: ref.creatorId,
          name: creatorInfo().name,
          ...(tag ? { tag } : {}),
        };
        const entry = await call('watch:add', request);
        watched = [...watched, entry];
        toast(t('watch.added', { name }), 'success');
        // With downloads going to the desktop app, it watches it too.
        if (app.settings.sendToApp) {
          const inApp = await call('bridge:watch', request).catch(() => null);
          if (inApp?.ok) toast(t('bridge.watchedInApp'), 'success');
          else if (inApp?.code === 'tag-app') toast(t('bridge.watchTagOld'), 'warning');
        }
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      watchBusy = false;
    }
  }

  function countBy(post: Post) {
    const counts: Partial<Record<'image' | 'video' | 'archive' | 'other', number>> = {};
    for (const f of post.files) {
      const key =
        f.category === 'image' || f.category === 'video' || f.category === 'archive'
          ? f.category
          : 'other';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }

  const KINDS = [
    ['image', 'image'],
    ['video', 'video'],
    ['archive', 'archive'],
    ['other', 'file'],
  ] as const;
</script>

<div class="view">
  <div class="profile light">
    {#if creator}
      <!-- A creator without a banner: no broken-image symbol, just the color. -->
      <img
        class="banner blurrable"
        src={creator.bannerUrl}
        alt=""
        loading="lazy"
        in:fade
        onerror={(e) => ((e.currentTarget as HTMLImageElement).style.visibility = 'hidden')}
      />
    {/if}
    <div class="profile-row">
      <Avatar src={creator?.iconUrl} name={creator?.name ?? ref.creatorId} size={72} radius="0" />
      <div class="who">
        <h2 class="truncate">{creator?.name ?? ref.creatorId}</h2>
        <span class="muted">
          {bareService(ref.service)}, {siteName(siteOfService(ref.service))}{#if creator?.updated}, {t(
              'creator.updated',
              {
                date: fmt.date(creator.updated),
              },
            )}{/if}
        </span>
      </div>
      <div class="profile-actions">
        {#key tag}
          <FavoriteStar
            kind="creator"
            service={ref.service}
            creatorId={ref.creatorId}
            {tag}
            title={named()}
          />
        {/key}
        <Button
          variant={watch ? 'subtle' : 'secondary'}
          icon={watch ? 'bellRing' : 'bell'}
          loading={watchBusy}
          onclick={toggleWatch}
        >
          {watch ? t('creator.watching') : t('creator.watch')}
        </Button>
      </div>
    </div>
    {#if linked.length}
      <div class="linked">
        {#each linked as account (`${account.service}:${account.id}`)}
          <a
            class="linked-chip"
            href={pageUrls.creator(account.service, account.id)}
            title={account.name}
          >
            {bareService(account.service)}<span class="muted">{account.name}</span>
          </a>
        {/each}
      </div>
    {/if}
  </div>

  {#if ref.tag}
    <div class="tag-bar">
      <p>
        {everything ? t('creator.tagOff', { tag: ref.tag }) : t('creator.tagOn', { tag: ref.tag })}
      </p>
      <Button size="sm" variant="ghost" onclick={takeEverything}>
        {everything ? t('creator.tagOnly') : t('creator.tagAll')}
      </Button>
    </div>
  {/if}

  {#if app.settings.cardSelectors}
    <SelectionBar {cards} />
  {/if}

  {#if posts === null}
    <div class="scan">
      {#if scanning}
        <div class="scan-progress" in:fade>
          <div class="scan-text">
            <span>{t('creator.scanning')}</span>
            <span class="mono-num muted">
              {t('creator.scanCount', { pages: scanned.pages, posts: scanned.posts })}
            </span>
          </div>
          <Progress indeterminate label={t('creator.scanning')} />
          <Button size="sm" variant="ghost" icon="stop" onclick={() => controller?.abort()}>
            {t('common.cancel')}
          </Button>
        </div>
      {:else}
        <Empty
          compact
          icon="layers"
          title={t('creator.scanTitle')}
          body={scanError ?? t('creator.scanBody')}
        >
          <Button variant="primary" icon="search" onclick={scan}>
            {scanError ? t('common.retry') : t('creator.scan')}
          </Button>
        </Empty>
      {/if}
    </div>
  {:else}
    <div class="list-tools" in:fade>
      <div class="search-row">
        <TextInput
          label={t('creator.search')}
          placeholder={t('creator.search')}
          icon="search"
          type="search"
          clearable
          bind:value={query}
        />
        <IconButton
          icon="filter"
          label={t('creator.filters')}
          active={showFilters || activeFilters > 0}
          onclick={() => (showFilters = !showFilters)}
        />
        <IconButton
          icon="sync"
          label={t('creator.rescan')}
          tipSide="left"
          disabled={scanning}
          onclick={scan}
        />
      </div>
      {#if showFilters}
        <div class="filters" transition:slide={{ duration: 200 }}>
          <label class="date">
            <span>{t('creator.from')}</span><TextInput
              label={t('creator.from')}
              type="date"
              bind:value={from}
            />
          </label>
          <label class="date">
            <span>{t('creator.to')}</span><TextInput
              label={t('creator.to')}
              type="date"
              bind:value={to}
            />
          </label>
          <Checkbox bind:checked={onlyFiles}>{t('creator.onlyFiles')}</Checkbox>
          <Checkbox bind:checked={hideDownloaded}>{t('creator.hideDownloaded')}</Checkbox>
        </div>
      {/if}
      <div class="summary">
        <Checkbox
          checked={allSelected}
          indeterminate={someSelected && !allSelected}
          label={t('common.selectAll')}
          onchange={(on) => selectAll(on)}
        />
        <span class="mono-num">
          {t('creator.selectedSummary', {
            count: selectedPosts.length,
            total: filtered.length,
            files: selectedFiles,
          })}
        </span>
        <span class="links">
          <Button
            size="sm"
            variant="ghost"
            icon="link"
            title={t('links.hint')}
            disabled={selectedPosts.length === 0 || reading !== null}
            onclick={saveLinks}
          >
            {t('links.save')}
          </Button>
        </span>
      </div>
      {#if reading}
        <div class="reading">
          <div class="scan-text">
            <span>{t('links.reading')}</span>
            <span class="mono-num muted">
              {t('links.readCount', { done: reading.done, total: reading.total })}
            </span>
          </div>
          <Progress value={reading.done / reading.total} label={t('links.reading')} />
          <Button size="sm" variant="ghost" icon="stop" onclick={stopLinks}>
            {t('common.cancel')}
          </Button>
        </div>
      {/if}
    </div>
    <div class="list">
      <VirtualList items={filtered} rowHeight={66} key={(p) => p.id}>
        {#snippet row(post, index)}
          {@const counts = countBy(post)}
          {@const isKnown = known.has(
            cardKey({ service: post.service, creatorId: post.creatorId, postId: post.id }),
          )}
          <div
            class="post-row"
            class:selected={selected.has(post.id)}
            role="option"
            aria-selected={selected.has(post.id)}
            tabindex="0"
            onclick={(e) => toggle(post, index, e)}
            onkeydown={(e) =>
              (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), toggle(post, index, e))}
          >
            <Checkbox
              checked={selected.has(post.id)}
              label={post.title || t('common.untitled')}
              onchange={(_, e) => toggle(post, index, e)}
            />
            <div class="post-main">
              <span class="post-title truncate">{post.title || t('common.untitled')}</span>
              <span class="post-meta">
                <span class="mono-num">{fmt.date(post.published)}</span>
                {#each KINDS as [kind, icon] (kind)}
                  {#if counts[kind]}<span class="files mono-num">
                      <Icon name={icon} />{counts[kind]}
                    </span>{/if}
                {/each}
                {#if post.files.length === 0}<span class="faint">{t('creator.textOnly')}</span>{/if}
              </span>
            </div>
            {#if isKnown}<span
                class="known"
                data-tip={t('file.downloadedHint')}
                data-tip-side="left"
              >
                <Icon name="success" />
              </span>{/if}
            <a
              class="open"
              href={post.url}
              aria-label={t('creator.openPost')}
              onclick={(e) => e.stopPropagation()}
            >
              <Icon name="chevronRight" />
            </a>
          </div>
        {/snippet}
        {#snippet empty()}
          <Empty
            compact
            icon="search"
            title={t(posts?.length ? 'creator.noMatches' : 'posts.none')}
          />
        {/snippet}
      </VirtualList>
    </div>
  {/if}
</div>

<DownloadFooter
  label={posts
    ? t('creator.download', { count: selectedPosts.length })
    : t(tag ? 'creator.downloadTag' : 'creator.downloadAll')}
  disabled={posts !== null && selectedPosts.length === 0}
  {busy}
  ondownload={(choice) => (posts ? downloadSelected(choice) : downloadEverything(choice))}
/>

<style>
  .view {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 0 var(--pad);
    /* In a low window the list keeps its height and all of this scrolls. */
    overflow: hidden auto;
    overscroll-behavior: contain;
    --list-overscroll: auto;
  }
  .profile {
    position: relative;
    flex: none;
    margin: 0 calc(-1 * var(--pad));
    padding: 0 var(--pad) 0 0;
    overflow: hidden;
  }
  .banner {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0.16;
  }
  .profile-row {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
  }
  .who {
    display: grid;
    gap: 2px;
    min-width: 0;
    padding: 10px 0;
    /* Room for a name: on a narrow screen the buttons go under it. */
    flex: 1 1 130px;
  }
  .profile-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  h2 {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.03em;
    line-height: 1.2;
  }
  .who .muted {
    font-size: var(--fs-sm);
  }
  .linked {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    gap: 2px 20px;
    padding: 6px 0 12px var(--pad);
    font-size: var(--fs-sm);
  }
  .linked-chip {
    display: inline-flex;
    gap: 8px;
    align-items: baseline;
    max-width: 100%;
    padding: 4px 0;
    overflow-wrap: anywhere;
    color: var(--text);
    font-weight: 700;
    text-decoration: none;
  }
  .linked-chip .muted {
    font-weight: 400;
  }
  .linked-chip:hover {
    text-decoration: underline;
  }
  .tag-bar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 4px 16px;
    margin: 0 calc(-1 * var(--pad));
    padding: 8px var(--pad);
    background: var(--bg-elev-2);
  }
  .tag-bar p {
    /* A long tag wraps instead of pushing the button out. */
    flex: 1 1 150px;
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: var(--fs-sm);
    font-weight: 700;
  }
  .scan {
    flex: none;
  }
  .scan-progress {
    display: grid;
    gap: 14px;
    padding: 26px 0;
  }
  .scan-progress > :global(button) {
    justify-self: start;
  }
  .scan-text {
    display: flex;
    justify-content: space-between;
    font-weight: 700;
    gap: 12px;
  }
  .list-tools {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    flex: none;
  }
  .search-row {
    display: flex;
    gap: 4px;
    align-items: center;
  }
  .search-row > :global(.field) {
    flex: 1;
    min-width: 0;
  }
  .filters {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px 20px;
    margin: 0 calc(-1 * var(--pad));
    padding: 14px var(--pad);
    background: var(--bg-elev);
    font-size: var(--fs-sm);
  }
  .date {
    display: grid;
    gap: 2px;
    color: var(--text-dim);
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 12px;
    font-weight: 700;
  }
  .links {
    margin-left: auto;
  }
  .reading {
    display: grid;
    gap: 8px;
  }
  .reading > :global(button) {
    justify-self: start;
  }
  .list {
    flex: 1 0 min(264px, 100%);
    min-height: 0;
    margin: 0 calc(-1 * var(--pad));
  }
  .post-row {
    display: flex;
    align-items: center;
    gap: 14px;
    height: 100%;
    padding: 0 10px 0 var(--pad);
    cursor: pointer;
    outline: none;
  }
  .post-row:hover {
    background: var(--bg-elev);
  }
  .post-row:focus-visible {
    box-shadow: inset 0 0 0 3px var(--second);
  }
  .post-row.selected {
    background: var(--pick);
  }
  .post-main {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 3px;
  }
  .post-title {
    font-size: 16px;
    font-weight: 700;
  }
  .post-meta {
    white-space: nowrap;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 14px;
    font-size: var(--fs-sm);
    color: var(--text-dim);
  }
  .files {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .known {
    color: var(--success);
    display: inline-flex;
    font-size: 20px;
  }
  .open {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    color: var(--text);
    font-size: 20px;
    text-decoration: none;
  }
  .open:hover {
    background: var(--text);
    color: var(--bg);
    text-decoration: none;
  }
</style>
