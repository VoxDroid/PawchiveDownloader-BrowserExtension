<script lang="ts">
  import { t } from '../../../ui/state/app.svelte';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import IconButton from '../../../ui/components/IconButton.svelte';

  interface Props {
    links: readonly string[];
    passwords: readonly string[];
    /** Names for links, where the site gives one; the others go by their host. */
    names?: Record<string, string>;
  }

  let { links, passwords, names = {} }: Props = $props();

  // Every link here was read as an address before it was listed.
  const hostOf = (link: string) => new URL(link).hostname.replace(/^www\./, '');

  async function copy(text: string) {
    await navigator.clipboard.writeText(text);
    toast(t('common.copied'), 'success');
  }

  const everything = $derived(
    [...links, ...passwords.map((p) => `${t('post.password')}: ${p}`)].join('\n'),
  );
</script>

<div class="links-view">
  <p class="hint">{t('post.linksHint')}</p>
  <div class="tools">
    <Button size="sm" variant="ghost" icon="copy" onclick={() => copy(everything)}>
      {t('post.copyAll')}
    </Button>
  </div>
  <ul class="list">
    {#each links as link (link)}
      <li class="row">
        <span class="text">
          <span class="host truncate" title={names[link]}>{names[link] ?? hostOf(link)}</span>
          <span class="url truncate" title={link}>{link}</span>
        </span>
        <IconButton icon="copy" label={t('common.copy')} onclick={() => copy(link)} />
        <IconButton
          icon="external"
          label={hostOf(link)}
          tipSide="left"
          onclick={() => window.open(link, '_blank', 'noopener,noreferrer')}
        />
      </li>
    {/each}
    {#each passwords as password (password)}
      <li class="row">
        <span class="text">
          <span class="host">{t('post.password')}</span>
          <code class="url truncate">{password}</code>
        </span>
        <IconButton
          icon="copy"
          label={t('common.copy')}
          tipSide="left"
          onclick={() => copy(password)}
        />
      </li>
    {/each}
  </ul>
</div>

<style>
  .links-view {
    display: grid;
    gap: 8px;
  }
  .hint {
    color: var(--text-dim);
    font-size: var(--fs-sm);
  }
  .tools {
    display: flex;
    justify-content: flex-end;
  }
  .list {
    display: grid;
    margin: 0 calc(-1 * var(--pad));
    padding: 0;
    list-style: none;
  }
  .row {
    display: flex;
    align-items: center;
    padding: 8px 10px 8px var(--pad);
  }
  .row:hover {
    background: var(--bg-elev);
  }
  .text {
    display: grid;
    min-width: 0;
    flex: 1;
  }
  .host {
    font-size: 16px;
    font-weight: 700;
  }
  .url {
    color: var(--text-dim);
    font-size: var(--fs-sm);
  }
</style>
