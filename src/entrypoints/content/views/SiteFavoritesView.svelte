<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { call } from '../../../lib/messages';
  import {
    accountFavoritesUrl,
    readFavorites,
    type FavoritesKind,
    type SiteFavorite,
    type SiteFavorites,
  } from '../../../lib/pawchive/account';
  import { ApiError } from '../../../lib/pawchive/client';
  import { bareService, siteFromHost, siteName } from '../../../lib/pawchive/sites';
  import { t } from '../../../ui/state/app.svelte';
  import { sayWatchNote } from '../../../ui/state/appnote';
  import { describeError, sayError } from '../../../ui/state/errors';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Checkbox from '../../../ui/components/Checkbox.svelte';
  import Segmented from '../../../ui/components/Segmented.svelte';
  import VirtualList from '../../../ui/components/VirtualList.svelte';
  import { siteClient } from '../page.svelte';

  const site = siteFromHost(location.hostname)!;
  const name = siteName(site);
  const controller = new AbortController();

  let reading = $state(false);
  let problem = $state<string | null>(null);
  let found = $state<{ items: SiteFavorite[]; discord: number; missing: FavoritesKind[] } | null>(
    null,
  );
  let chosen = $state(new Set<string>());
  let list = $state<'favorites' | 'watch'>('favorites');
  let where = $state<'extension' | 'app'>('extension');
  /** Paired with the desktop app, running or not. */
  let paired = $state(false);
  let adding = $state(false);

  const keyOf = (f: SiteFavorite) => `${f.service}:${f.creatorId}:${f.postId ?? ''}`;
  // (Only read once something is found.)
  const creators = $derived(found!.items.filter((f) => f.kind === 'creator'));
  const posts = $derived(found!.items.filter((f) => f.kind === 'post'));
  // Posts cannot be watched.
  const shown = $derived(list === 'watch' ? creators : found!.items);
  const picked = $derived(shown.filter((f) => chosen.has(keyOf(f))));
  const all = $derived(shown.length > 0 && picked.length === shown.length);

  onMount(async () => {
    const status = await call('bridge:status').catch(() => null);
    paired = Boolean(status?.paired || status?.pairedAt);
  });

  onDestroy(() => controller.abort());

  /** One of the two lists, or why it could not be had. */
  async function readOne(type: FavoritesKind): Promise<SiteFavorites> {
    // On the page's own address: only there the browser adds the sign-in.
    const url = accountFavoritesUrl(location.origin, type);
    const answer = await siteClient.getAccountFavorites(url, controller.signal);
    const read = readFavorites(type, answer, site);
    if (!read) throw new ApiError('No list', 200, url);
    return read;
  }

  /** What the site answered with; all that fails here comes from the client. */
  const statusOf = (error: unknown) => (error as ApiError).status;
  const signedOut = (error: unknown) => statusOf(error) === 401 || statusOf(error) === 403;

  function why(error: unknown): string {
    if (signedOut(error)) return t('sitefav.signIn', { site: name });
    // The site has no such list, or answers with a page instead of one.
    const status = statusOf(error);
    if (status === 404 || status === 200) return t('sitefav.noList', { site: name });
    return describeError(error);
  }

  async function read() {
    reading = true;
    problem = null;
    const items: SiteFavorite[] = [];
    const missing: FavoritesKind[] = [];
    let discord = 0;
    let failure: unknown;
    for (const type of ['artist', 'post'] as const) {
      try {
        const result = await readOne(type);
        items.push(...result.items);
        discord += result.discord;
      } catch (error) {
        if (controller.signal.aborted) return;
        failure = error;
        missing.push(type);
        // Not signed in: the other list says no more.
        if (signedOut(error)) break;
      }
    }
    reading = false;
    if (failure && items.length === 0 && discord === 0) {
      problem = why(failure);
      return;
    }
    found = { items, discord, missing };
    chosen = new Set(items.map(keyOf));
  }

  function toggle(item: SiteFavorite) {
    const next = new Set(chosen);
    if (!next.delete(keyOf(item))) next.add(keyOf(item));
    chosen = next;
  }

  function chooseAll(on: boolean) {
    const next = new Set(chosen);
    for (const item of shown) {
      if (on) next.add(keyOf(item));
      else next.delete(keyOf(item));
    }
    chosen = next;
  }

  async function add() {
    adding = true;
    try {
      const items = $state.snapshot(picked);
      const result = await call('sitefav:add', { items, list, where });
      if (!result.ok) {
        const why =
          result.code === 'favorites-app'
            ? 'sitefav.appOld'
            : // (It runs, or the pairing is gone: starting it would not help.)
              result.code === 'not-paired'
              ? 'bridge.forgotten'
              : 'sitefav.appOff';
        toast(t(why), 'warning');
        return;
      }
      const { added, already, skipped, app } = result;
      // In the app's watchlist and not there yet: only that is to be said.
      if (where === 'extension' || list === 'favorites')
        toast(
          t(skipped ? 'sitefav.addedSome' : 'sitefav.added', {
            added,
            already,
            skipped: skipped ?? 0,
          }),
          skipped ? 'warning' : 'success',
        );
      sayWatchNote('watch', app);
    } catch (error) {
      sayError(error);
    } finally {
      adding = false;
    }
  }
</script>

<div class="view">
  <h2>{t('sitefav.title', { site: name })}</h2>
  {#if !found}
    <p class="muted">{t('sitefav.body', { site: name })}</p>
    <Button variant="primary" size="lg" icon="star" loading={reading} onclick={read}>
      {reading ? t('sitefav.reading') : t('sitefav.read')}
    </Button>
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
  {:else}
    <p role="status">
      {found.items.length
        ? t('sitefav.found', {
            creators: t('sitefav.creators', { count: creators.length }),
            posts: t('sitefav.posts', { count: posts.length }),
          })
        : t('sitefav.none', { site: name })}
    </p>
    {#each found.missing as type (type)}
      <p class="problem">{t(type === 'artist' ? 'sitefav.noCreators' : 'sitefav.noPosts')}</p>
    {/each}
    {#if found.discord}
      <p class="muted">{t('sitefav.discord', { count: found.discord })}</p>
    {/if}
    {#if found.items.length}
      <div class="choice">
        <span>{t('sitefav.list')}</span>
        <Segmented
          label={t('sitefav.list')}
          size="sm"
          bind:value={list}
          options={[
            { value: 'favorites', label: t('nav.favorites') },
            { value: 'watch', label: t('nav.watchlist') },
          ]}
        />
      </div>
      {#if paired}
        <div class="choice">
          <span>{t('sitefav.where')}</span>
          <Segmented
            label={t('sitefav.where')}
            size="sm"
            bind:value={where}
            options={[
              { value: 'extension', label: t('sitefav.here') },
              { value: 'app', label: t('settings.app') },
            ]}
          />
        </div>
      {/if}
      {#if list === 'watch' && posts.length}
        <p class="muted">{t('sitefav.postsNotWatched')}</p>
      {/if}
      <Checkbox checked={all} indeterminate={picked.length > 0} onchange={() => chooseAll(!all)}>
        {t('common.selectAll')}
      </Checkbox>
      <div class="items">
        <VirtualList items={shown} rowHeight={52} key={keyOf}>
          {#snippet row(item)}
            <Checkbox checked={chosen.has(keyOf(item))} onchange={() => toggle(item)}>
              <span class="item">
                <span class="truncate" title={item.name}>{item.name}</span>
                <span class="kind muted">
                  {`${t(item.kind === 'post' ? 'popup.kind.post' : 'favorites.creator')}, ${bareService(item.service)}`}
                </span>
              </span>
            </Checkbox>
          {/snippet}
        </VirtualList>
      </div>
      <Button
        variant="primary"
        size="lg"
        icon="plus"
        block
        loading={adding}
        disabled={picked.length === 0}
        onclick={add}
      >
        {t('sitefav.add', { count: picked.length })}
      </Button>
    {/if}
  {/if}
</div>

<style>
  .view {
    padding: 16px var(--pad) 20px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 14px;
    overflow-y: auto;
  }
  h2 {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
  }
  .problem {
    color: var(--warning);
  }
  .choice {
    display: grid;
    gap: 6px;
    width: 100%;
    font-weight: 700;
  }
  /* The list takes the room left, and never less than a few lines. */
  .items {
    flex: 1;
    width: 100%;
    min-height: 208px;
  }
  .items :global(.checkbox) {
    display: flex;
    height: 100%;
    gap: 12px;
  }
  .items :global(.checkbox > .text) {
    flex: 1;
    min-width: 0;
  }
  .item {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    line-height: 1.3;
  }
  .kind {
    font-size: var(--fs-sm);
  }
  .view > :global(.btn.block) {
    flex: none;
  }
</style>
