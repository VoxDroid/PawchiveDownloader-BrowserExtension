<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { JobSummary } from '../../lib/jobs/types';
  import type { JobAction } from '../../lib/jobs/engine';
  import { call } from '../../lib/messages';
  import { fmt, t } from '../state/app.svelte';
  import { describeText, sayError } from '../state/errors';
  import IconButton from './IconButton.svelte';
  import Progress from './Progress.svelte';

  interface Props {
    job: JobSummary;
    /** One of a few in a small space: the popup, the panel. */
    compact?: boolean;
    /** What can be done with it, at the end of its last line. */
    tools?: Snippet;
    details?: Snippet;
    onopen?: () => void;
  }

  let { job, compact = false, tools, details, onopen }: Props = $props();

  const s = $derived(job.stats);
  const finished = $derived(
    job.status === 'done' || job.status === 'failed' || job.status === 'cancelled',
  );
  const settled = $derived(s.done + s.failed + s.skipped + s.cancelled);
  // Finished items plus how far the running ones are, so the bar moves
  // during big files instead of jumping when each one completes.
  const progress = $derived(s.total ? Math.min(1, (settled + (s.partial ?? 0)) / s.total) : 0);
  // Some files saved, some not: a warning rather than a plain failure.
  const partial = $derived(job.status === 'done' && s.failed > 0);
  const tone = $derived(
    job.status === 'failed'
      ? 'danger'
      : partial || job.status === 'paused'
        ? 'warning'
        : job.status === 'done'
          ? 'success'
          : job.status === 'cancelled'
            ? 'muted'
            : 'accent',
  );
  const statusLabel = $derived(partial ? t('status.partial') : t(`status.${job.status}`));
  const eta = $derived(
    // Sizes of files that have not started are unknown, so only estimate
    // once everything left is already downloading.
    job.speed > 0 &&
      s.totalBytes > s.bytes &&
      job.status === 'running' &&
      settled + s.active === s.total
      ? ((s.totalBytes - s.bytes) / job.speed) * 1000
      : 0,
  );

  async function act(action: JobAction) {
    try {
      await call('jobs:action', { jobId: job.id, action });
    } catch (error) {
      sayError(error);
    }
  }
</script>

<article class={`job ${tone}`} class:compact>
  <div class="head">
    <div class="titles" title={[job.title, job.subtitle].filter(Boolean).join('\n')}>
      {#if onopen}
        <button type="button" class="title truncate link" onclick={onopen}>
          {job.title || t('common.untitled')}
        </button>
      {:else}
        <span class="title truncate">{job.title || t('common.untitled')}</span>
      {/if}
      <span class="sub truncate">
        <span class="status">{statusLabel}</span>
        {#if job.subtitle}<span class="dot">/</span>{` ${job.subtitle}`}{/if}
        {#if job.mode === 'zip'}<span class="dot">/</span> ZIP{/if}
      </span>
    </div>
    {#if !finished && s.total > 0}
      <span class="percent mono-num">{`${Math.round(progress * 100)}%`}</span>
    {/if}
    <div class="actions">
      {#if job.status === 'running' || job.status === 'queued' || job.status === 'resolving'}
        <IconButton size="sm" icon="pause" label={t('common.pause')} onclick={() => act('pause')} />
      {/if}
      {#if job.status === 'paused'}
        <IconButton
          size="sm"
          icon="play"
          label={t('common.resume')}
          onclick={() => act('resume')}
        />
      {/if}
      {#if !finished}
        <IconButton
          size="sm"
          icon="stop"
          label={t('common.cancel')}
          onclick={() => act('cancel')}
        />
      {/if}
      <!-- (Cancelled before anything was found: a retry looks again.) -->
      {#if finished && (s.failed > 0 || s.gone > 0 || s.cancelled > 0 || job.status === 'failed' || (job.status === 'cancelled' && !s.total))}
        <IconButton size="sm" icon="retry" label={t('common.retry')} onclick={() => act('retry')} />
      {/if}
      {#if finished}
        <IconButton
          size="sm"
          icon="close"
          label={t('common.remove')}
          tipSide="left"
          onclick={() => act('remove')}
        />
      {/if}
    </div>
  </div>

  {#if !finished || !compact}
    <Progress
      value={progress}
      indeterminate={job.status === 'resolving'}
      {tone}
      height={compact ? 6 : 8}
      label={job.title}
    />
  {/if}

  <div class="under">
    <div class="meta mono-num">
      {#if job.status === 'resolving' && job.scan?.toRead}
        <span>{t('jobs.reading', { n: job.scan.read!, total: job.scan.toRead })}</span>
      {:else if job.status === 'resolving' && job.scan}
        <span>{t('jobs.scanning', { pages: job.scan.pages, posts: job.scan.posts })}</span>
      {:else}
        <span>{t('jobs.progress', { done: s.done, total: s.total })}</span>
        {#if s.failed}<span class="bad">{t('jobs.failed', { count: s.failed })}</span>{/if}
        {#if s.skipped}<span>{t('jobs.skipped', { count: s.skipped })}</span>{/if}
        {#if s.bytes > 0}<span>{fmt.bytes(s.bytes)}</span>{/if}
        {#if job.status === 'running' && job.speed > 0}<span class="speed">
            {`${fmt.bytes(job.speed)}/s`}
          </span>{/if}
        {#if eta > 0 && !compact}<span>{t('jobs.eta', { time: fmt.duration(eta) })}</span>{/if}
        {#if !compact && job.current.length && job.status === 'running'}
          <span class="current truncate" title={job.current.join('\n')}>{job.current[0]}</span>
          {#if job.current.length > 1}
            <span title={job.current.join('\n')}>+{job.current.length - 1}</span>
          {/if}
        {/if}
      {/if}
    </div>
    {@render tools?.()}
  </div>
  {#if job.error}
    <p class="error">
      {describeText(job.error)}
    </p>
  {/if}
  {@render details?.()}
</article>

<style>
  .job {
    --tone: var(--second, var(--accent));
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    padding: 20px 0 14px;
    animation: pdl-rise var(--dur-slow) var(--ease-out);
  }
  .success {
    --tone: var(--success);
  }
  .warning {
    --tone: var(--warning);
  }
  .danger {
    --tone: var(--danger);
  }
  .muted {
    --tone: var(--text-faint);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .titles {
    display: grid;
    min-width: 0;
    flex: 1;
  }
  .title {
    font-weight: 700;
    font-size: 20px;
    letter-spacing: -0.02em;
    color: var(--text);
    text-align: left;
  }
  .link {
    border: 0;
    background: transparent;
    padding: 0;
  }
  .link:hover {
    color: var(--second);
  }
  /* How far it is, readable from across the room. */
  .percent {
    font-size: 34px;
    font-weight: 800;
    letter-spacing: -0.04em;
    line-height: 1;
  }
  .sub {
    color: var(--text-dim);
  }
  .status {
    color: var(--tone);
    font-weight: 600;
  }
  .dot {
    color: var(--text-dim);
  }
  .actions {
    display: flex;
    gap: 2px;
    flex: none;
  }
  .meta {
    flex: 1 1 300px;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 4px 20px;
    font-size: var(--fs-sm);
    color: var(--text-dim);
  }
  .bad {
    color: var(--danger);
  }
  .speed {
    color: var(--text);
    font-weight: 700;
  }
  .error {
    color: var(--danger);
    word-break: break-word;
  }
  .current {
    max-width: min(320px, 100%);
  }
  .under {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 4px 24px;
    min-height: 38px;
  }
  .compact {
    gap: 6px;
    padding: 12px 0;
  }
  .compact .title {
    font-size: 16px;
  }
  .compact .sub {
    font-size: var(--fs-sm);
  }
  .compact .percent {
    font-size: 22px;
  }
  .compact .under {
    min-height: 0;
  }
  .compact .meta {
    gap: 2px 14px;
  }
  /* Phones: the status and creator wrap instead of losing their end. */
  @media (max-width: 760px) {
    .job:not(.compact) .title {
      white-space: normal;
      line-height: 1.25;
    }
    .job:not(.compact) .sub {
      white-space: normal;
    }
  }
</style>
