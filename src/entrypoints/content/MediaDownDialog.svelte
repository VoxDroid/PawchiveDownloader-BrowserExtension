<script lang="ts">
  import { t } from '../../ui/state/app.svelte';
  import Dialog from '../../ui/components/Dialog.svelte';
  import { answerMediaDown, mediaPrompt } from './prompts.svelte';
</script>

<Dialog
  open={mediaPrompt.open}
  title={t('mediaDown.title', { site: mediaPrompt.site })}
  oncancel={() => answerMediaDown('cancel')}
>
  <p class="body">{t('mediaDown.body', { host: mediaPrompt.host })}</p>
  <div class="choices">
    <button type="button" class="choice" onclick={() => answerMediaDown('thumbnails')}>
      <strong>{t('mediaDown.thumbnails')}</strong>
      <span class="hint">{t('mediaDown.thumbnailsHint')}</span>
    </button>
    <button type="button" class="choice" onclick={() => answerMediaDown('continue')}>
      <strong>{t('mediaDown.continue')}</strong>
      <span class="hint">{t('mediaDown.continueHint')}</span>
    </button>
  </div>
</Dialog>

<style>
  .body {
    margin: 0 0 16px;
    color: var(--text-dim);
  }
  .choices {
    display: grid;
    gap: 3px;
  }
  .choice {
    display: grid;
    gap: 3px;
    width: 100%;
    padding: 14px 16px;
    border: 0;
    background: var(--bg);
    color: var(--text);
    text-align: left;
  }
  .choice strong {
    font-size: 16px;
  }
  .choice:hover,
  .choice:focus-visible {
    background: var(--text);
    color: var(--bg);
  }
  .hint {
    font-size: var(--fs-sm);
    opacity: 0.8;
  }
</style>
