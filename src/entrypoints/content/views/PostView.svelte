<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { fade } from 'svelte/transition';
  import { call } from '../../../lib/messages';
  import { FILE_CATEGORIES, fileMark, htmlToText, isBrief } from '../../../lib/pawchive/normalize';
  import { findRelay, isLiveRelay, parseRelayLinks } from '../../../lib/pawchive/relay';
  import type { Creator, FileCategory, Post } from '../../../lib/pawchive/types';
  import { app, fmt, t } from '../../../ui/state/app.svelte';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Avatar from '../../../ui/components/Avatar.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Chip from '../../../ui/components/Chip.svelte';
  import Empty from '../../../ui/components/Empty.svelte';
  import IconButton from '../../../ui/components/IconButton.svelte';
  import Segmented from '../../../ui/components/Segmented.svelte';
  import Spinner from '../../../ui/components/Spinner.svelte';
  import { panel } from '../panel';
  import { cardKey, page, siteClient } from '../page.svelte';
  import { describeError } from '../../../ui/state/errors';
  import DownloadFooter, { type FooterChoice } from './DownloadFooter.svelte';
  import FileTile from './FileTile.svelte';
  import LinksView from './LinksView.svelte';
  import FavoriteStar from './FavoriteStar.svelte';
  import { bareService, siteName, siteOfService } from '../../../lib/pawchive/sites';
  import { choiceOptions, queueJob, saveFileLinks } from './jobs';
  import { linksFileName } from '../../../lib/filelinks';

  let { ref }: { ref: { service: string; creatorId: string; postId: string } } = $props();

  let post = $state<Post | null>(null);
  let creator = $state<Creator | null>(null);
  let error = $state<string | null>(null);
  let known = $state(new Set<string>());
  let relayable = $state(new Set<number>());
  let selected = $state(new Set<number>());
  let filter = $state<Set<FileCategory>>(new Set());
  let hideDownloaded = $state(false);
  let tab = $state<'files' | 'text' | 'links'>('files');
  let busy = $state(false);
  let lastIndex: number | null = null;
  // The download shortcut, pressed before the post was there.
  let wanted = panel.wanted === page.url;
  panel.wanted = undefined;
  const controller = new AbortController();

  const counts = $derived.by(() => {
    const result = new Map<FileCategory, number>();
    for (const file of post!.files) result.set(file.category, (result.get(file.category) ?? 0) + 1);
    return result;
  });
  const visible = $derived(
    post!.files.filter(
      (f) => (filter.size === 0 || filter.has(f.category)) && !(hideDownloaded && saved(f)),
    ),
  );
  const allVisibleSelected = $derived(
    visible.length > 0 && visible.every((f) => selected.has(f.index)),
  );
  // (These are only read once the post is there.)
  const text = $derived(htmlToText(post!.contentHtml));
  const previewOnly = $derived(post!.files.filter((f) => f.previewOnly && !isBrief(f)).length);
  /** Large files that are there for some weeks only. */
  const brief = $derived(post!.files.filter(isBrief).length);

  /** Whether this file is among those saved before. */
  const saved = (file: Post['files'][number]) => known.has(fileMark(post!, file) as string);

  async function refreshKnown() {
    const hashes = (post?.files ?? [])
      .map((f) => fileMark(post!, f))
      .filter((h): h is string => Boolean(h));
    if (!hashes.length) return;
    known = new Set(await call('history:known-hashes', { hashes }).catch(() => [] as string[]));
  }

  // Mark files as saved as soon as a download finishes.
  $effect(() => {
    if (app.saved > 0) void refreshKnown();
  });

  async function load() {
    error = null;
    try {
      const [loaded, profile] = await Promise.all([
        siteClient.getPost(ref.service, ref.creatorId, ref.postId, controller.signal),
        siteClient.getCreator(ref.service, ref.creatorId, controller.signal).catch(() => null),
      ]);
      post = loaded;
      creator = profile;
      // Closing the panel, even by mistake, keeps what was picked.
      selected =
        panel.files?.key === cardKey(ref)
          ? panel.files.selected
          : new Set(
              loaded.files.filter((f) => app.settings.categories[f.category]).map((f) => f.index),
            );
      void refreshKnown();
      // The open page already carries the temporary links of preview-only files.
      if (loaded.files.some((f) => f.previewOnly)) {
        const index = parseRelayLinks(document.documentElement.outerHTML);
        relayable = new Set(
          loaded.files
            .filter(
              (f) =>
                f.previewOnly && (findRelay(index, f) || (f.tempUrl && isLiveRelay(f.tempUrl))),
            )
            .map((f) => f.index),
        );
      }
      if (wanted) quickDownload();
    } catch (e) {
      if (controller.signal.aborted) return;
      error = describeError(e);
    }
  }

  function toggleFilter(category: FileCategory) {
    const next = new Set(filter);
    if (next.has(category)) next.delete(category);
    else next.add(category);
    filter = next;
  }

  function onselect(index: number, event: MouseEvent) {
    const next = new Set(selected);
    const position = visible.findIndex((f) => f.index === index);
    if (event.shiftKey && lastIndex !== null) {
      const from = visible.findIndex((f) => f.index === lastIndex);
      const [a, b] = from < position ? [from, position] : [position, from];
      const on = !selected.has(index);
      for (const f of visible.slice(a, b + 1)) {
        if (on) next.add(f.index);
        else next.delete(f.index);
      }
    } else if (next.has(index)) next.delete(index);
    else next.add(index);
    lastIndex = index;
    selected = next;
  }

  function selectVisible(on: boolean) {
    const next = new Set(selected);
    for (const f of visible) {
      if (on) next.add(f.index);
      else next.delete(f.index);
    }
    selected = next;
  }

  function invert() {
    const next = new Set<number>();
    for (const f of post!.files) if (!selected.has(f.index)) next.add(f.index);
    selected = next;
  }

  async function download(choice: FooterChoice, indexes?: number[]) {
    // (The shortcut can ask for it once more while it is on its way.)
    if (!post || busy) return;
    const fileIndexes = indexes ?? [...selected].sort((a, b) => a - b);
    // No file picked and the text unticked: there is nothing to save.
    if (!fileIndexes.length && !choice.saveText) {
      toast(t('post.nothingToSave'), 'warning');
      return;
    }
    busy = true;
    await queueJob(
      {
        kind: 'posts',
        title: post.title || post.id,
        creator: creator
          ? { service: creator.service, id: creator.id, name: creator.name }
          : { service: post.service, id: post.creatorId, name: post.creatorId },
        posts: [{ post, fileIndexes }],
        options: choiceOptions(choice),
      },
      t('toast.queuedFiles', { count: fileIndexes.length }),
      post.files.find((f) => fileIndexes.includes(f.index) && f.url)?.url ?? null,
    );
    busy = false;
  }

  /** The addresses of the picked files, for another download manager. */
  function saveLinks() {
    const { id, title, creatorId, files } = post!;
    void saveFileLinks(
      linksFileName(creator?.name ?? creatorId, title || id),
      files.filter((f) => selected.has(f.index)),
    );
  }

  async function copyText() {
    await navigator.clipboard.writeText(text);
    toast(t('common.copied'), 'success');
  }

  /** Downloads the post as the settings say, whatever is picked. */
  function quickDownload() {
    wanted = !post;
    if (!post) return;
    void download(
      {
        mode: app.settings.downloadMode,
        saveText: app.settings.saveContent !== 'none',
        skipDownloaded: app.settings.skipDownloaded,
      },
      post.files.filter((f) => app.settings.categories[f.category]).map((f) => f.index),
    );
  }

  onMount(() => {
    panel.quickDownload = quickDownload;
    void load();
  });

  onDestroy(() => {
    controller.abort();
    panel.quickDownload = undefined;
    if (post) panel.files = { key: cardKey(ref), selected };
  });
</script>

<div class="view">
  {#if error}
    <Empty icon="cloudOff" title={t('post.loadFailed')} body={error}>
      <Button icon="retry" onclick={load}>{t('common.retry')}</Button>
    </Empty>
  {:else if !post}
    <div class="loading"><Spinner size={22} /><span>{t('post.loading')}</span></div>
  {:else}
    <div class="intro light" in:fade={{ duration: 200 }}>
      <Avatar src={creator?.iconUrl} name={creator?.name ?? post.creatorId} size={72} radius="0" />
      <div class="meta">
        <h2 class="title" title={post.title}>{post.title || t('common.untitled')}</h2>
        <p class="sub">
          {`${creator?.name ?? post.creatorId}, ${bareService(post.service)}, ${siteName(siteOfService(post.service))}`}{#if post.published}{`, ${fmt.date(post.published)}`}{/if}
        </p>
      </div>
      <FavoriteStar
        kind="post"
        service={post.service}
        creatorId={post.creatorId}
        postId={post.id}
        title={post.title || post.id}
      />
    </div>

    <div class="tabs">
      <Segmented
        label={t('post.view')}
        size="sm"
        bind:value={tab}
        options={[
          { value: 'files', label: t('post.files', { count: post.files.length }), icon: 'folder' },
          { value: 'text', label: t('post.text'), icon: 'text' },
          ...(post.links.length || post.passwords.length
            ? [
                {
                  value: 'links' as const,
                  label: t('post.links', { count: post.links.length }),
                  icon: 'link' as const,
                },
              ]
            : []),
        ]}
      />
    </div>

    {#if tab === 'files'}
      {#if post.files.length === 0}
        <Empty
          compact
          icon="folderOpen"
          title={t('post.noFiles')}
          body={text ? t('post.noFilesHint') : undefined}
        />
      {:else}
        <div class="filters">
          {#each FILE_CATEGORIES.filter((c) => counts.has(c)) as category (category)}
            <Chip
              label={t(`category.${category}`)}
              count={counts.get(category)}
              active={filter.has(category)}
              onclick={() => toggleFilter(category)}
            />
          {/each}
        </div>
        <div class="toolbar">
          <span class="muted mono-num">
            {t('post.selected', { count: selected.size, total: post.files.length })}
          </span>
          <span class="spacer"></span>
          <Button
            size="sm"
            variant="ghost"
            icon="link"
            title={t('links.hint')}
            disabled={selected.size === 0}
            onclick={saveLinks}
          >
            {t('links.save')}
          </Button>
          <!-- The three stay together when the line wraps. -->
          <span class="picks">
            <IconButton
              icon={allVisibleSelected ? 'selectNone' : 'selectAll'}
              label={allVisibleSelected ? t('common.selectNone') : t('common.selectAll')}
              onclick={() => selectVisible(!allVisibleSelected)}
            />
            <IconButton icon="invert" label={t('common.invert')} onclick={invert} />
            <IconButton
              icon={hideDownloaded ? 'eyeOff' : 'eye'}
              active={hideDownloaded}
              label={t('post.hideDownloaded')}
              tipSide="left"
              onclick={() => (hideDownloaded = !hideDownloaded)}
            />
          </span>
        </div>
        {#if previewOnly > 0}
          <p class="notice">
            <span>
              {app.settings.previewOnly === 'relay'
                ? t('post.previewNoticeRelay', { count: previewOnly })
                : t('post.previewNotice', { count: previewOnly })}
            </span>
          </p>
        {/if}
        {#if brief > 0}
          <p class="notice">
            <span>
              {app.settings.previewOnly === 'relay'
                ? t('post.briefNotice', { count: brief })
                : t('post.briefSkipped', { count: brief })}
            </span>
          </p>
        {/if}
        <div
          class="grid"
          role="listbox"
          aria-multiselectable="true"
          aria-label={t('post.filesLabel')}
        >
          {#each visible as file (file.index)}
            <FileTile
              {file}
              selected={selected.has(file.index)}
              downloaded={saved(file)}
              relay={relayable.has(file.index)}
              onselect={(e) => onselect(file.index, e)}
            />
          {/each}
        </div>
      {/if}
    {:else if tab === 'links'}
      <LinksView links={post.links} names={post.linkNames} passwords={post.passwords} />
    {:else}
      <div class="text-view">
        {#if text}
          <div class="text-tools">
            <Button size="sm" variant="ghost" icon="copy" onclick={copyText}>
              {t('common.copy')}
            </Button>
          </div>
          <pre>{text}</pre>
        {:else}
          <Empty compact icon="text" title={t('post.noText')} />
        {/if}
        {#if post.tags.length}
          <div class="tags">
            {#each post.tags as tag (tag)}<span>{tag}</span>{/each}
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>
{#if post}
  <DownloadFooter
    label={selected.size ? t('post.download', { count: selected.size }) : t('post.downloadNothing')}
    disabled={selected.size === 0 && !text}
    {busy}
    showText={Boolean(text)}
    ondownload={(choice) => download(choice)}
  />
{/if}

<style>
  .view {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0 var(--pad) 20px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 14px;
    padding: 60px 0;
    font-weight: 700;
  }
  .intro {
    display: flex;
    flex: none;
    gap: 16px;
    align-items: center;
    margin: 0 calc(-1 * var(--pad));
    padding-right: 10px;
  }
  .meta {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 3px;
    padding: 12px 0;
  }
  .title {
    font-size: 19px;
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.25;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .sub {
    font-size: var(--fs-sm);
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 3px;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    column-gap: 4px;
    margin: -6px -8px -6px 0;
    font-weight: 700;
  }
  .spacer {
    flex: 1;
  }
  .picks {
    display: flex;
    margin-left: auto;
    column-gap: 4px;
  }
  .notice {
    margin: 0 calc(-1 * var(--pad));
    padding: 12px var(--pad);
    background: var(--bg-elev-2);
    font-size: var(--fs-sm);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
    gap: 14px 3px;
  }
  .text-view {
    display: grid;
    gap: 10px;
  }
  .text-tools {
    display: flex;
    justify-content: flex-end;
  }
  pre {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font: inherit;
    line-height: 1.65;
    color: var(--text);
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 18px;
    color: var(--text-dim);
    font-size: var(--fs-sm);
  }
</style>
