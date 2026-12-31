<script lang="ts">
  import { call } from '../../../lib/messages';
  import { SITE_MATCHES } from '../../../lib/pawchive/sites';
  import { onMount } from 'svelte';
  import { fade } from 'svelte/transition';
  import { browser } from 'wxt/browser';
  import {
    buildArchivePath,
    buildFilePath,
    FILE_TEMPLATE_PRESETS,
    FOLDER_TEMPLATE_PRESETS,
    type NameContext,
  } from '../../../lib/download/template';
  import { LANGUAGE_NAMES } from '../../../lib/i18n';
  import { FILE_CATEGORIES } from '../../../lib/pawchive/normalize';
  import {
    ACCENTS,
    DEFAULT_SETTINGS,
    LOCALES,
    LOOKS,
    THEMES,
    AUTO_RETRY_MINUTES,
    WATCH_INTERVALS,
    type Settings,
  } from '../../../lib/settings';
  import {
    exportSettings,
    parseSettingsFile,
    resetSettings,
    saveSettings,
  } from '../../../lib/storage/settings-store';
  import { app, t, themeAccent, updateSettings } from '../../../ui/state/app.svelte';
  import { toast } from '../../../ui/state/toasts.svelte';
  import Button from '../../../ui/components/Button.svelte';
  import Chip from '../../../ui/components/Chip.svelte';
  import Dialog from '../../../ui/components/Dialog.svelte';
  import Icon from '../../../ui/components/Icon.svelte';
  import Mascot from '../../../ui/components/Mascot.svelte';
  import { isHandLook, LOOK_INFO } from '../../../ui/looks/looks';
  import ScrollRow from '../../../ui/components/ScrollRow.svelte';
  import Segmented from '../../../ui/components/Segmented.svelte';
  import Select from '../../../ui/components/Select.svelte';
  import Switch from '../../../ui/components/Switch.svelte';
  import PageHeader from '../PageHeader.svelte';
  import SettingRow from '../SettingRow.svelte';
  import SettingSection from '../SettingSection.svelte';
  import DesktopAppSection from '../DesktopAppSection.svelte';
  import TemplateField from '../TemplateField.svelte';
  import { pickTextFile, saveTextFile, stamp } from '../download';
  import { MAX_BACKUP_FILE_MB } from '../../../lib/textfile';

  const s = $derived(app.settings);
  let resetOpen = $state(false);
  let commands = $state<Array<{ name?: string; shortcut?: string; description?: string }>>([]);
  let hasAccess = $state(true);

  const SAMPLE: NameContext = {
    service: 'patreon',
    creatorId: '2581747',
    creatorName: 'Histy',
    postId: '175580645',
    postTitle: 'Early access: new outfit pack',
    published: '2026-11-17T08:59:08',
    added: '2026-11-17T10:00:00',
    index: 3,
    count: 12,
    fileName: 'Screenshot (1790).png',
    ext: 'png',
    hash: '64bb473acd217b4e30e4c4a65a78b5dd1d0e649f32e8b9c704912165d3625336',
    role: 'attachment',
  };
  const example = $derived(buildFilePath(s.folderTemplate, s.fileTemplate, SAMPLE));
  const archiveExample = $derived(buildArchivePath(s.folderTemplate, s.archiveTemplate, SAMPLE));

  const MB = (n: number) => (n >= 1024 ? `${(n / 1024).toLocaleString()} GB` : `${n} MB`);
  const HOSTS = [...SITE_MATCHES];

  /** Read again on coming back: they are changed on a page of the browser. */
  async function readCommands() {
    commands = (await browser.commands.getAll().catch(() => [])) as typeof commands;
  }

  onMount(async () => {
    await readCommands();
    hasAccess = await browser.permissions.contains({ origins: HOSTS }).catch(() => true);
  });

  function set<K extends keyof Settings>(key: K, value: Settings[K]) {
    void updateSettings({ [key]: value } as Partial<Settings>).then(() =>
      toast(t('settings.saved'), 'success', { duration: 1400 }),
    );
  }

  async function grant() {
    hasAccess = await browser.permissions.request({ origins: HOSTS }).catch(() => false);
  }

  async function importFile() {
    const text = await pickTextFile('.json,application/json');
    if (text === null) return;
    try {
      await saveSettings(parseSettingsFile(text, $state.snapshot(app.settings)));
      toast(t('settings.imported'), 'success');
    } catch {
      toast(t('settings.importFailed'), 'error');
    }
  }

  async function reset() {
    await resetSettings();
    resetOpen = false;
    toast(t('settings.resetDone'), 'success');
  }

  function openShortcuts() {
    const url =
      import.meta.env.BROWSER === 'firefox' ? 'about:addons' : 'chrome://extensions/shortcuts';
    void browser.tabs.create({ url }).catch(() => toast(t('settings.shortcutsManual'), 'info'));
  }

  async function saveBackup() {
    const backup = await call('backup:create');
    saveTextFile(
      `pawchive-downloader-backup-${stamp()}.json`,
      `${JSON.stringify(backup, null, 2)}
`,
      'application/json',
    );
    toast(t('settings.backupSaved'), 'success');
  }

  async function restoreBackup() {
    const text = await pickTextFile('.json,application/json', MAX_BACKUP_FILE_MB);
    if (text === null) return;
    const result = await call('backup:restore', { text });
    if (!result.ok) toast(t('settings.backupInvalid'), 'error');
    else
      toast(
        t('settings.backupRestored', {
          watch: result.watch,
          favorites: result.favorites,
          history: result.history,
        }),
        'success',
      );
  }

  const SECTIONS = [
    'appearance',
    'downloads',
    'naming',
    'zip',
    'page',
    'background',
    'app',
    'shortcuts',
    'data',
  ] as const;

  // The list on the left marks the part being read.
  let here = $state<(typeof SECTIONS)[number]>('appearance');
  function mark() {
    const end = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
    const above = SECTIONS.filter(
      (id) => document.getElementById(`s-${id}`)!.getBoundingClientRect().top <= 120,
    );
    here = (end ? SECTIONS.at(-1) : above.at(-1)) ?? 'appearance';
  }
</script>

<svelte:window onfocus={readCommands} onscroll={mark} />
<PageHeader title={t('nav.settings')} />

<div class="settings">
  <nav class="jump" aria-label={t('nav.settings')}>
    <ScrollRow current={here}>
      {#each SECTIONS as id (id)}
        <a
          class:here={here === id}
          aria-current={here === id ? 'true' : undefined}
          href="#settings"
          onclick={(e) => {
            e.preventDefault();
            document.getElementById(`s-${id}`)?.scrollIntoView({ behavior: 'smooth' });
          }}
        >
          {t(`settings.${id}`)}
        </a>
      {/each}
    </ScrollRow>
  </nav>

  {#if !hasAccess}
    <div class="access" in:fade>
      <span>{t('settings.accessMissing')}</span>
      <Button variant="primary" size="sm" onclick={grant}>{t('settings.grant')}</Button>
    </div>
  {/if}

  <SettingSection id="s-appearance" title={t('settings.appearance')}>
    <SettingRow label={t('settings.language')} description={t('settings.languageHint')}>
      <Select
        label={t('settings.language')}
        value={s.language}
        options={[
          { value: 'auto', label: t('settings.languageAuto') },
          ...LOCALES.map((l) => ({ value: l, label: LANGUAGE_NAMES[l] })),
        ]}
        onchange={(v) => set('language', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.look')} description={t('settings.lookHint')} stacked>
      <div class="themes looks">
        {#each LOOKS as look (look)}
          <button
            type="button"
            class="theme-swatch"
            class:active={s.look === look}
            aria-pressed={s.look === look}
            onclick={() => set('look', look)}
          >
            <span
              class="look-preview"
              data-look={look}
              style:--accent={isHandLook(look) ? LOOK_INFO[look].accent : ACCENTS[0]}
            >
              <Mascot look={isHandLook(look) ? look : 'ink'} size={62} />
            </span>
            <span>{t(`look.${look}`)}</span>
          </button>
        {/each}
      </div>
    </SettingRow>
    <SettingRow
      label={t('settings.theme')}
      description={isHandLook(s.look)
        ? t('settings.lookOwnsColors', { look: t(`look.${s.look}`) })
        : undefined}
      stacked
    >
      <div class="themes" class:overridden={isHandLook(s.look)}>
        {#each [...THEMES, 'system'] as theme (theme)}
          <button
            type="button"
            class="theme-swatch"
            data-preview={theme}
            class:active={s.theme === theme}
            aria-pressed={s.theme === theme}
            onclick={() => set('theme', theme as Settings['theme'])}
          >
            <span class="preview">
              {#each theme === 'system' ? ['midnight', 'light'] : [theme] as own (own)}
                <span
                  class="mini"
                  data-look="standard"
                  data-theme={own}
                  style:--accent={themeAccent(own, s.accent)}
                >
                  <span class="m-frame"></span><span class="m-title"></span>
                  <span class="m-row"></span><span class="m-act"></span>
                </span>
              {/each}
            </span>
            <span>{t(`theme.${theme}`)}</span>
          </button>
        {/each}
      </div>
    </SettingRow>
    <SettingRow label={t('settings.accent')}>
      <div class="accents" class:overridden={isHandLook(s.look)}>
        {#each ACCENTS as color (color)}
          <button
            type="button"
            class="accent"
            class:active={s.accent === color}
            aria-pressed={s.accent === color}
            style={`--c:${color}`}
            aria-label={color}
            onclick={() => set('accent', color)}
          ></button>
        {/each}
        <label class="accent custom" style={`--c:${s.accent}`} data-tip={t('settings.customColor')}>
          <input
            type="color"
            aria-label={t('settings.customColor')}
            value={s.accent}
            onchange={(e) => set('accent', (e.currentTarget as HTMLInputElement).value)}
          />
          <Icon name="plus" />
        </label>
      </div>
    </SettingRow>
    <SettingRow label={t('settings.motion')} description={t('settings.motionHint')}>
      <Segmented
        label={t('settings.motion')}
        size="sm"
        value={s.reduceMotion}
        onchange={(v) => set('reduceMotion', v)}
        options={[
          { value: 'auto', label: t('motion.auto') },
          { value: 'off', label: t('motion.off') },
          { value: 'on', label: t('motion.on') },
        ]}
      />
    </SettingRow>
  </SettingSection>

  <SettingSection
    id="s-downloads"
    title={t('settings.downloads')}
    description={t('settings.downloadsHint')}
  >
    <SettingRow label={t('settings.mode')} description={t('settings.modeHint')}>
      <Segmented
        label={t('settings.mode')}
        size="sm"
        value={s.downloadMode}
        onchange={(v) => set('downloadMode', v)}
        options={[
          { value: 'individual', label: t('options.individual'), icon: 'layers' },
          { value: 'zip', label: t('options.zip'), icon: 'folderZip' },
        ]}
      />
    </SettingRow>
    <SettingRow label={t('settings.concurrency')} description={t('settings.concurrencyHint')}>
      <Segmented
        label={t('settings.concurrency')}
        size="sm"
        value={String(s.concurrency)}
        onchange={(v) => set('concurrency', Number(v))}
        options={['1', '2', '3', '4', '5'].map((n) => ({ value: n, label: n }))}
      />
    </SettingRow>
    <SettingRow label={t('settings.interval')} description={t('settings.intervalHint')}>
      <Select
        label={t('settings.interval')}
        value={s.requestIntervalMs}
        onchange={(v) => set('requestIntervalMs', v)}
        options={[1000, 1500, 2000, 3000, 5000].map((ms) => ({
          value: ms,
          label: t('settings.seconds', { count: ms / 1000 }),
        }))}
      />
    </SettingRow>
    <SettingRow label={t('settings.retries')} description={t('settings.retriesHint')}>
      <Select
        label={t('settings.retries')}
        value={s.maxRetries}
        onchange={(v) => set('maxRetries', v)}
        options={[0, 1, 2, 3, 5, 8, 10, 15, 20].map((n) => ({ value: n, label: String(n) }))}
      />
    </SettingRow>
    <SettingRow label={t('settings.conflict')}>
      <Select
        label={t('settings.conflict')}
        value={s.conflictAction}
        onchange={(v) => set('conflictAction', v)}
        options={[
          { value: 'uniquify', label: t('conflict.uniquify') },
          { value: 'overwrite', label: t('conflict.overwrite') },
          { value: 'prompt', label: t('conflict.prompt') },
        ]}
      />
    </SettingRow>
    <SettingRow label={t('settings.skipDownloaded')} description={t('settings.skipDownloadedHint')}>
      <Switch
        label={t('settings.skipDownloaded')}
        checked={s.skipDownloaded}
        onchange={(v) => set('skipDownloaded', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.previewOnly')} description={t('settings.previewOnlyHint')}>
      <Select
        label={t('settings.previewOnly')}
        value={s.previewOnly}
        onchange={(v) => set('previewOnly', v)}
        options={[
          { value: 'relay', label: t('preview.relay') },
          { value: 'thumbnail', label: t('preview.thumbnail') },
          { value: 'skip', label: t('preview.skip') },
        ]}
      />
    </SettingRow>
    <SettingRow label={t('settings.content')} description={t('settings.contentHint')}>
      <Select
        label={t('settings.content')}
        value={s.saveContent}
        onchange={(v) => set('saveContent', v)}
        options={[
          { value: 'none', label: t('content.none') },
          { value: 'txt', label: t('content.txt') },
          { value: 'html', label: t('content.html') },
          { value: 'both', label: t('content.both') },
        ]}
      />
    </SettingRow>
    <SettingRow label={t('settings.metadata')} description={t('settings.metadataHint')}>
      <Switch
        label={t('settings.metadata')}
        checked={s.saveMetadata}
        onchange={(v) => set('saveMetadata', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.links')} description={t('settings.linksHint')}>
      <Switch
        label={t('settings.links')}
        checked={s.saveLinks}
        onchange={(v) => set('saveLinks', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.comments')} description={t('settings.commentsHint')}>
      <Switch
        label={t('settings.comments')}
        checked={s.saveComments}
        onchange={(v) => set('saveComments', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.announcements')} description={t('settings.announcementsHint')}>
      <Switch
        label={t('settings.announcements')}
        checked={s.saveAnnouncements}
        onchange={(v) => set('saveAnnouncements', v)}
      />
    </SettingRow>
    <SettingRow
      label={t('settings.thumbnailFallback')}
      description={t('settings.thumbnailFallbackHint')}
    >
      <Switch
        label={t('settings.thumbnailFallback')}
        checked={s.thumbnailFallback}
        onchange={(v) => set('thumbnailFallback', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.autoRetry')} description={t('settings.autoRetryHint')}>
      <Select
        label={t('settings.autoRetry')}
        value={s.autoRetryMinutes}
        onchange={(v) => set('autoRetryMinutes', v)}
        options={AUTO_RETRY_MINUTES.map((n) => ({ value: n, label: t(`retry.${n}`) }))}
      />
    </SettingRow>
    <SettingRow label={t('settings.categories')} description={t('settings.categoriesHint')} stacked>
      <div class="chips">
        {#each FILE_CATEGORIES as category (category)}
          <Chip
            label={t(`category.${category}`)}
            active={s.categories[category]}
            onclick={() =>
              set('categories', { ...s.categories, [category]: !s.categories[category] })}
          />
        {/each}
      </div>
    </SettingRow>
  </SettingSection>

  <SettingSection id="s-naming" title={t('settings.naming')} description={t('settings.namingHint')}>
    <SettingRow label={t('settings.folderTemplate')} stacked>
      <TemplateField
        kind="folder"
        label={t('settings.folderTemplate')}
        value={s.folderTemplate}
        presets={FOLDER_TEMPLATE_PRESETS}
        onsave={(v) => set('folderTemplate', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.fileTemplate')} stacked>
      <TemplateField
        kind="file"
        label={t('settings.fileTemplate')}
        value={s.fileTemplate}
        presets={FILE_TEMPLATE_PRESETS}
        onsave={(v) => set('fileTemplate', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.archiveTemplate')} stacked>
      <TemplateField
        kind="file"
        label={t('settings.archiveTemplate')}
        value={s.archiveTemplate}
        presets={{ default: DEFAULT_SETTINGS.archiveTemplate, short: '{post_id}' }}
        onsave={(v) => set('archiveTemplate', v)}
      />
    </SettingRow>
    <div class="example">
      <span class="faint">{t('settings.example')}</span>
      <code>{example}</code>
      <code>{archiveExample}</code>
    </div>
  </SettingSection>

  <SettingSection id="s-zip" title={t('settings.zip')} description={t('settings.zipHint')}>
    <SettingRow label={t('settings.zipMax')} description={t('settings.zipMaxHint')}>
      <Select
        label={t('settings.zipMax')}
        value={s.zipMaxSizeMb}
        onchange={(v) => set('zipMaxSizeMb', v)}
        options={[500, 1024, 2048, 3900].map((n) => ({ value: n, label: MB(n) }))}
      />
    </SettingRow>
    <SettingRow label={t('settings.zipVideos')} description={t('settings.zipVideosHint')}>
      <Switch
        label={t('settings.zipVideos')}
        checked={s.zipVideosSeparately}
        onchange={(v) => set('zipVideosSeparately', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.zipSeparate')} description={t('settings.zipSeparateHint')}>
      <Select
        label={t('settings.zipSeparate')}
        value={s.zipSeparateOverMb}
        onchange={(v) => set('zipSeparateOverMb', v)}
        options={[100, 300, 500, 1024, 2048].map((n) => ({ value: n, label: MB(n) }))}
      />
    </SettingRow>
  </SettingSection>

  <SettingSection id="s-page" title={t('settings.page')}>
    <SettingRow label={t('settings.floatingButton')} description={t('settings.floatingButtonHint')}>
      <Switch
        label={t('settings.floatingButton')}
        checked={s.showFloatingButton}
        onchange={(v) => set('showFloatingButton', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.corner')}>
      <Select
        label={t('settings.corner')}
        value={s.buttonCorner}
        onchange={(v) => set('buttonCorner', v)}
        options={(['bottom-right', 'bottom-left', 'top-right', 'top-left'] as const).map((c) => ({
          value: c,
          label: t(`corner.${c}`),
        }))}
      />
    </SettingRow>
    <SettingRow label={t('settings.panelSide')}>
      <Segmented
        label={t('settings.panelSide')}
        size="sm"
        value={s.panelSide}
        onchange={(v) => set('panelSide', v)}
        options={[
          { value: 'left', label: t('side.left') },
          { value: 'right', label: t('side.right') },
        ]}
      />
    </SettingRow>
    <SettingRow label={t('settings.cardSelectors')} description={t('settings.cardSelectorsHint')}>
      <Switch
        label={t('settings.cardSelectors')}
        checked={s.cardSelectors}
        onchange={(v) => set('cardSelectors', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.markDownloaded')} description={t('settings.markDownloadedHint')}>
      <Switch
        label={t('settings.markDownloaded')}
        checked={s.markDownloaded}
        onchange={(v) => set('markDownloaded', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.readMarkers')} description={t('settings.readMarkersHint')}>
      <Switch
        label={t('settings.readMarkers')}
        checked={s.readMarkers}
        onchange={(v) => set('readMarkers', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.blurPreviews')} description={t('settings.blurPreviewsHint')}>
      <Switch
        label={t('settings.blurPreviews')}
        checked={s.blurPreviews}
        onchange={(v) => set('blurPreviews', v)}
      />
    </SettingRow>
  </SettingSection>

  <SettingSection id="s-background" title={t('settings.background')}>
    <SettingRow label={t('settings.notifications')}>
      <Select
        label={t('settings.notifications')}
        value={s.notifications}
        onchange={(v) => set('notifications', v)}
        options={[
          { value: 'all', label: t('notify.all') },
          { value: 'errors', label: t('notify.errors') },
          { value: 'none', label: t('notify.none') },
        ]}
      />
    </SettingRow>
    <SettingRow
      label={t('settings.privateNotifications')}
      description={t('settings.privateNotificationsHint')}
    >
      <Switch
        label={t('settings.privateNotifications')}
        checked={s.privateNotifications}
        onchange={(v) => set('privateNotifications', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.watchInterval')} description={t('settings.watchIntervalHint')}>
      <Select
        label={t('settings.watchInterval')}
        value={s.watchIntervalMinutes}
        onchange={(v) => set('watchIntervalMinutes', v)}
        options={WATCH_INTERVALS.map((n) => ({ value: n, label: t(`interval.${n}`) }))}
      />
    </SettingRow>
    <SettingRow label={t('update.check')} description={t('update.checkHint')}>
      <Switch
        label={t('update.check')}
        checked={s.checkUpdates}
        onchange={(v) => set('checkUpdates', v)}
      />
    </SettingRow>
    <SettingRow label={t('settings.recordHistory')} description={t('settings.recordHistoryHint')}>
      <Switch
        label={t('settings.recordHistory')}
        checked={s.recordHistory}
        onchange={(v) => set('recordHistory', v)}
      />
    </SettingRow>
  </SettingSection>

  <DesktopAppSection />

  <SettingSection
    id="s-shortcuts"
    title={t('settings.shortcuts')}
    description={t('settings.shortcutsHint')}
  >
    {#each commands.filter((c) => c.name && !c.name.startsWith('_')) as command (command.name)}
      <SettingRow label={t(`shortcut.${command.name}`)}>
        {#if command.shortcut}
          <span class="keys">
            {#each command.shortcut.split('+') as key, i (i)}<kbd>{key}</kbd>{/each}
          </span>
        {:else}
          <span class="faint">{t('settings.noShortcut')}</span>
        {/if}
      </SettingRow>
    {/each}
    <SettingRow label={t('settings.changeShortcuts')}>
      <Button icon="external" onclick={openShortcuts}>{t('settings.openShortcuts')}</Button>
    </SettingRow>
  </SettingSection>

  <SettingSection id="s-data" title={t('settings.data')}>
    <SettingRow label={t('settings.exportSettings')} description={t('settings.exportHint')}>
      <Button
        icon="export"
        onclick={() =>
          saveTextFile(
            `pawchive-downloader-settings-${stamp()}.json`,
            exportSettings(s),
            'application/json',
          )}
      >
        {t('common.export')}
      </Button>
      <Button icon="import" onclick={importFile}>{t('common.import')}</Button>
    </SettingRow>
    <SettingRow label={t('settings.backup')} description={t('settings.backupHint')}>
      <Button icon="export" onclick={saveBackup}>{t('settings.backupSave')}</Button>
      <Button icon="import" onclick={restoreBackup}>{t('settings.backupRestore')}</Button>
    </SettingRow>
    <SettingRow label={t('settings.reset')} description={t('settings.resetHint')}>
      <Button variant="danger" icon="restore" onclick={() => (resetOpen = true)}>
        {t('settings.reset')}
      </Button>
    </SettingRow>
  </SettingSection>
</div>

<Dialog
  open={resetOpen}
  title={t('settings.resetTitle')}
  confirmLabel={t('settings.reset')}
  onconfirm={reset}
  oncancel={() => (resetOpen = false)}
>
  <p>{t('settings.resetBody')}</p>
</Dialog>

<style>
  /* The parts to jump to on the left, staying there; the settings beside. */
  .settings {
    display: grid;
    grid-template-columns: 210px minmax(0, 860px);
    column-gap: 48px;
    align-items: start;
  }
  .settings > :global(*) {
    grid-column: 2;
    min-width: 0;
  }
  .settings > .jump {
    position: sticky;
    top: 0;
    grid-column: 1;
    grid-row: 1 / span 40;
    --row: grid;
    --row-width: auto;
    margin-left: calc(-1 * var(--pad, 0px));
  }
  .jump a {
    padding: 9px 12px 9px var(--pad, 0px);
    color: var(--text);
    font-size: 16px;
    font-weight: 600;
    text-decoration: none;
  }
  .jump a {
    color: var(--text-dim);
  }
  .jump a:hover,
  .jump a.here {
    color: var(--text);
  }
  .jump a.here {
    box-shadow: inset 6px 0 var(--second);
    font-weight: 800;
  }
  /* No room beside: one row that scrolls sideways, on top. */
  @media (max-width: 1100px) {
    .settings {
      grid-template-columns: minmax(0, 1fr);
    }
    .settings > :global(*),
    .settings > .jump {
      grid-column: 1;
      grid-row: auto;
    }
    .settings > .jump {
      z-index: 5;
      --row: flex;
      --row-width: max-content;
      --row-pad: 0 calc(var(--pad, 0px) - 10px);
      margin: -36px calc(-1 * var(--pad, 0px)) 28px;
      background: var(--bg);
    }
    .jump a {
      flex: none;
      padding: 14px 10px;
      white-space: nowrap;
    }
    .jump a.here {
      box-shadow: inset 0 -4px var(--second);
    }
  }
  .access {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 20px;
    margin-bottom: 28px;
    padding: 14px 18px;
    background: var(--warning);
    color: #1b0a02;
    font-weight: 700;
  }
  .access span {
    flex: 1 1 260px;
  }
  .themes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 3px;
  }
  /* Phones: a set number of columns. With auto-fill the row was sized for
     one column, and the cards sat in the middle of a large empty space. */
  @media (max-width: 760px) {
    .themes {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  .overridden {
    opacity: 0.55;
  }
  /* What a look or a theme makes of a page: the menu, the title, the button. */
  .look-preview {
    --look-line: var(--hello-text);
    position: relative;
    display: grid;
    place-items: center;
    height: 104px;
    padding-left: 18%;
    background: linear-gradient(90deg, var(--frame) 18%, var(--hello) 18%);
    overflow: hidden;
  }
  .look-preview::after {
    content: '';
    position: absolute;
    left: 18%;
    right: 0;
    bottom: 0;
    height: 8px;
    background: var(--act);
  }
  .look-preview[data-look='riso'] {
    --look-2: #ffc9bf;
    --act: #1a1160;
  }
  .theme-swatch {
    display: grid;
    padding: 0;
    border: 0;
    background: var(--bg-elev);
    color: var(--text);
    font-weight: 700;
    text-align: left;
  }
  .theme-swatch > :global(span:last-child) {
    padding: 10px 12px;
  }
  .theme-swatch:hover {
    background: var(--bg-elev-3);
  }
  .theme-swatch.active {
    background: var(--text);
    color: var(--bg);
  }
  .preview {
    display: grid;
  }
  .mini {
    grid-area: 1 / 1;
    display: grid;
    grid-template: 26px 1fr 8px / 18% 1fr;
    height: 88px;
    background: var(--bg);
  }
  .mini + .mini {
    clip-path: polygon(100% 0, 100% 100%, 0 100%);
  }
  .m-frame {
    grid-row: 1 / -1;
    background: var(--frame);
  }
  .m-title {
    background: var(--hello);
  }
  .m-row {
    margin: 14px 30% 14px 12px;
    background: linear-gradient(var(--text) 7px, transparent 7px 16px, var(--text-faint) 16px 21px);
  }
  .m-act {
    background: var(--act);
  }
  .accents {
    display: flex;
    gap: 3px;
    align-items: center;
  }
  .accent {
    position: relative;
    width: 44px;
    height: 44px;
    border: 0;
    background: var(--c);
    padding: 0;
    transition:
      transform var(--dur) var(--ease-spring),
      box-shadow var(--dur-fast) var(--ease);
  }
  .accent:hover {
    transform: scale(1.12);
  }
  .accent.active {
    box-shadow:
      inset 0 0 0 4px var(--c),
      inset 0 0 0 8px var(--bg);
  }
  .custom {
    display: grid;
    place-items: center;
    background: var(--bg-elev-3);
    color: var(--text-dim);
    cursor: pointer;
  }
  .custom input {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .example {
    display: grid;
    gap: 6px;
    padding: 8px 0 14px;
  }
  code {
    font-family: var(--font);
    color: var(--second);
    word-break: break-all;
  }
  .keys {
    display: inline-flex;
    gap: 4px;
  }
  kbd {
    font-family: var(--font);
    font-size: var(--fs-sm);
    font-weight: 700;
    padding: 5px 11px;
    background: var(--bg-elev-3);
  }
</style>
