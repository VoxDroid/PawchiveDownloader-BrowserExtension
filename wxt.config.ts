import { defineConfig } from 'wxt';
import { SITE_MATCHES, SITE_PAGE_MATCHES } from './src/lib/pawchive/sites';

/** Pawchive, Kemono and Coomer, current and old domains, with their media servers. */
const HOSTS = [...SITE_MATCHES];

// https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-svelte'],
  imports: false,
  manifestVersion: 3,
  // For `pnpm test:e2e:coverage` only (`wxt build --mode coverage`, which goes
  // to .output/chrome-mv3-coverage): readable code with its source maps, so
  // what ran can be traced back to the sources. The shipped build stays as is.
  vite: ({ mode }) => {
    if (mode !== 'coverage') return {};
    // The code is compiled as for release: a development build has checks of
    // its own, whose branches would be counted as ours.
    process.env.NODE_ENV = 'production';
    return {
      build: {
        sourcemap: 'inline' as const,
        minify: false,
        // The test browser starts the service worker before the profiler is on
        // it. The first file the worker runs waits a moment, so that what it
        // runs is counted.
        rollupOptions: {
          output: {
            banner:
              'if (globalThis.ServiceWorkerGlobalScope && !globalThis.pdlWaited) {' +
              ' globalThis.pdlWaited = true;' +
              ' for (const until = Date.now() + 1000; Date.now() < until; ); }',
          },
        },
      },
    };
  },
  targetBrowsers: ['chrome', 'firefox', 'edge'],
  zip: {
    artifactTemplate: 'pawchive-downloader-{{version}}-{{browser}}.zip',
    sourcesTemplate: 'pawchive-downloader-{{version}}-sources.zip',
    excludeSources: ['tests/**', 'coverage/**', 'playwright-report/**', 'test-results/**'],
  },
  manifest: ({ browser }) => ({
    name: '__MSG_extName__',
    short_name: 'PawchiveDL',
    description: '__MSG_extDescription__',
    default_locale: 'en',
    author: 'VoxDroid',
    homepage_url: 'https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension',
    permissions: [
      'downloads',
      'storage',
      'unlimitedStorage',
      'contextMenus',
      'notifications',
      'alarms',
      ...(browser === 'firefox' ? [] : ['offscreen']),
    ],
    host_permissions: HOSTS,
    // The desktop app's bridge, asked for when pairing (see lib/bridge.ts).
    optional_host_permissions: ['http://127.0.0.1/*'],
    web_accessible_resources: [
      {
        resources: ['fonts/*.woff2', 'icon/*.png'],
        matches: [...SITE_PAGE_MATCHES],
      },
    ],
    action: {
      default_title: '__MSG_extName__',
    },
    commands: {
      'toggle-panel': {
        suggested_key: { default: 'Alt+Shift+O' },
        description: '__MSG_cmdTogglePanel__',
      },
      'download-page': {
        // (Alt+Shift+S opens the History menu of Firefox on Linux.)
        suggested_key: { default: browser === 'firefox' ? 'Alt+Shift+A' : 'Alt+Shift+S' },
        description: '__MSG_cmdDownloadPage__',
      },
    },
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko_android: { strict_min_version: '142.0' },
            gecko: {
              id: 'pawchive-downloader@voxdroid.github.io',
              strict_min_version: '140.0',
              data_collection_permissions: { required: ['none'] },
            },
          },
        }
      : { minimum_chrome_version: '116' }),
  }),
});
