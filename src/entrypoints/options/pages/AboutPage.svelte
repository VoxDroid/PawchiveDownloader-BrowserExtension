<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import { call } from '../../../lib/messages';
  import { app, t, updateSettings } from '../../../ui/state/app.svelte';
  import Switch from '../../../ui/components/Switch.svelte';
  import SettingRow from '../SettingRow.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Logo from '../../../ui/components/Logo.svelte';
  import SupportCard from '../../../ui/components/SupportCard.svelte';
  import { LINKS } from '../../../lib/links';

  const version = browser.runtime.getManifest().version;

  /** A newer published version, where one is known. */
  let newer = $state<string | null>(null);
  /** What the last press of "Check now" came to. */
  let said = $state<'current' | 'failed' | null>(null);
  let checking = $state(false);

  async function checkNow() {
    checking = true;
    said = null;
    const result = await call('update:check').catch(() => null);
    checking = false;
    newer = result?.version ?? null;
    if (!result?.ok) said = 'failed';
    else if (!result.version) said = 'current';
  }

  onMount(async () => {
    newer = (await call('update:status')).version;
  });

  const FEATURES = [
    'about.featurePanel',
    'about.featureCreators',
    'about.featureZip',
    'about.featureRelay',
    'about.featureTemplates',
    'about.featureWatch',
    'about.featureHistory',
    'about.featureLanguages',
  ];

  const STEPS = ['about.step1', 'about.step2', 'about.step3', 'about.step4'];
</script>

<div class="hero">
  <Logo size={96} />
  <div>
    <h1>{t('app.name')}</h1>
    <p class="tagline">{t('about.tagline')}</p>
    <p class="meta mono-num">
      {`v${version}, ${import.meta.env.BROWSER === 'firefox' ? 'Firefox' : 'Chromium'}, MIT`}
    </p>
  </div>
</div>

<section class="updates">
  <SettingRow label={t('update.check')} description={t('update.checkHint')}>
    <Switch
      label={t('update.check')}
      checked={app.settings.checkUpdates}
      onchange={(v) => void updateSettings({ checkUpdates: v })}
    />
    <Button icon="sync" loading={checking} onclick={checkNow}>{t('update.now')}</Button>
  </SettingRow>
  <div aria-live="polite">
    {#if newer}
      <p class="newer">
        <span>{t('update.available', { version: newer })}</span>
        <Button
          variant="primary"
          icon="external"
          onclick={() => browser.tabs.create({ url: LINKS.kofi })}
        >
          {t('update.get')}
        </Button>
      </p>
    {:else if said}
      <p class="muted">{t(said === 'current' ? 'update.current' : 'update.failed')}</p>
    {/if}
  </div>
</section>

<section>
  <h2>{t('about.start')}</h2>
  <ol class="steps">
    {#each STEPS as step (step)}
      <li>{t(step)}</li>
    {/each}
  </ol>
</section>

<section>
  <h2>{t('about.features')}</h2>
  <div class="features">
    {#each FEATURES as key (key)}
      <div class="feature">{t(key)}</div>
    {/each}
  </div>
</section>

<section class="notes">
  <div class="note">
    <h3>{t('about.politeTitle')}</h3>
    <p>{t('about.politeBody')}</p>
  </div>
  <div class="note">
    <h3>{t('about.ethicsTitle')}</h3>
    <p>{t('about.ethicsBody')}</p>
  </div>
  <div class="note">
    <h3>{t('about.privacyTitle')}</h3>
    <p>{t('about.privacyBody')}</p>
  </div>
</section>

<div class="support"><SupportCard /></div>

<section class="links">
  <Button icon="github" onclick={() => browser.tabs.create({ url: LINKS.repo })}>
    {t('about.source')}
  </Button>
  <Button icon="bug" onclick={() => browser.tabs.create({ url: LINKS.issues })}>
    {t('about.report')}
  </Button>
  <Button
    variant="ghost"
    icon="external"
    onclick={() => browser.tabs.create({ url: LINKS.kemonoDownloader })}
  >
    KemonoDownloader
  </Button>
</section>

<p class="credits faint">{t('about.credits')}</p>

<style>
  .hero {
    --look-line: var(--hello-text);
    display: flex;
    align-items: center;
    gap: 32px;
    margin: -24px calc(-1 * var(--pad, 0px)) 48px;
    padding: 34px var(--pad, 0px) 30px;
    background: var(--hello);
    color: var(--hello-text);
  }
  h1 {
    font-size: var(--fs-2xl);
    font-weight: 800;
    letter-spacing: -0.04em;
    line-height: 1.05;
  }
  .tagline {
    max-width: 640px;
    margin: 12px 0;
    font-size: var(--fs-lg);
  }
  .support {
    margin-bottom: 48px;
  }
  section {
    margin-bottom: 48px;
  }
  h2 {
    margin: 0 0 18px;
    font-size: 28px;
    font-weight: 800;
    letter-spacing: -0.03em;
  }
  .steps {
    display: grid;
    gap: 12px;
    margin: 0;
    padding-left: 1.6em;
  }
  .steps li::marker {
    color: var(--second);
    font-weight: 800;
  }
  .features {
    columns: 340px;
    column-gap: 48px;
  }
  .feature {
    break-inside: avoid;
    padding: 9px 0;
  }
  .notes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 24px 48px;
  }
  h3 {
    margin-bottom: 8px;
    font-size: var(--fs-lg);
    font-weight: 800;
  }
  .note p {
    color: var(--text-dim);
  }
  .links {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .credits {
    font-size: var(--fs-sm);
  }
  .updates {
    max-width: 860px;
  }
  .newer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 20px;
    font-size: var(--fs-lg);
    font-weight: 800;
  }
  @media (max-width: 760px) {
    .hero {
      flex-direction: column;
      align-items: flex-start;
    }
  }
</style>
