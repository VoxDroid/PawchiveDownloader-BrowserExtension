<script lang="ts">
  import { onMount } from 'svelte';
  import type { AppJobAction, AppJobSummary } from '../../lib/bridge';
  import { call } from '../../lib/messages';
  import { fmt, t } from '../../ui/state/app.svelte';
  import IconButton from '../../ui/components/IconButton.svelte';

  /** The desktop app's queue, shown while the popup is open and the app is paired. */
  let jobs = $state<AppJobSummary[]>([]);

  const RUNNING = new Set(['resolving', 'queued', 'running', 'paused']);
  const shown = $derived(
    [...jobs]
      .sort(
        (a, b) =>
          Number(RUNNING.has(b.status)) - Number(RUNNING.has(a.status)) ||
          b.createdAt - a.createdAt,
      )
      .slice(0, 4),
  );

  async function refresh() {
    jobs = await call('bridge:jobs').catch(() => []);
  }

  async function act(id: string, action: AppJobAction) {
    await call('bridge:action', { jobId: id, action }).catch(() => undefined);
    await refresh();
  }

  /** One that ended without some of its files says so. */
  const statusOf = (job: AppJobSummary) =>
    job.status === 'done' && job.stats.failed > 0 ? 'partial' : job.status;

  function progress(job: AppJobSummary): number {
    const { total, done, skipped, failed, partial } = job.stats;
    return total > 0 ? Math.min(1, (done + skipped + failed + partial) / total) : 0;
  }

  onMount(async () => {
    const status = await call('bridge:status').catch(() => null);
    if (!status?.paired) return;
    await refresh();
    // (The popup is a page of its own: closing it ends this.)
    setInterval(() => void refresh(), 2000);
  });
</script>

{#if shown.length}
  <section class="app-jobs">
    <h2>{t('bridge.appQueue')}</h2>
    {#each shown as job (job.id)}
      <div class="row">
        <div class="info">
          <span class="title truncate" title={job.title}>{job.title}</span>
          <span class="sub muted mono-num">
            {`${t(`status.${statusOf(job)}`)}, ${job.stats.done}/${job.stats.total}`}{#if job.speed > 0}{`, ${fmt.bytes(job.speed)}/s`}{/if}
          </span>
          <span class="bar">
            <span style={`width: ${Math.round(progress(job) * 100)}%`}></span>
          </span>
        </div>
        {#if job.status === 'running' || job.status === 'queued'}
          <IconButton icon="pause" label={t('common.pause')} onclick={() => act(job.id, 'pause')} />
        {:else if job.status === 'paused'}
          <IconButton
            icon="play"
            label={t('common.resume')}
            onclick={() => act(job.id, 'resume')}
          />
        {:else if job.status === 'failed'}
          <IconButton icon="retry" label={t('common.retry')} onclick={() => act(job.id, 'retry')} />
        {/if}
      </div>
    {/each}
  </section>
{/if}

<style>
  .app-jobs {
    display: grid;
    gap: 10px;
    padding: 10px 8px 14px 18px;
  }
  h2 {
    font-size: 20px;
    font-weight: 800;
    letter-spacing: -0.02em;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .info {
    display: grid;
    gap: 3px;
    flex: 1;
    min-width: 0;
  }
  .title {
    font-size: 16px;
    font-weight: 700;
  }
  .sub {
    font-size: var(--fs-sm);
  }
  .bar {
    height: 6px;
    background: var(--bg-elev-3);
    overflow: hidden;
  }
  .bar > span {
    display: block;
    height: 100%;
    background: var(--second);
    transition: width 0.4s ease;
  }
</style>
