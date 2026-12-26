import { mount, unmount } from 'svelte';
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { createShadowRootUi } from 'wxt/utils/content-script-ui/shadow-root';
import type { TabMessage } from '../../lib/messages';
import { byHand, HOST } from '../../lib/shield';
import { installFonts } from '../../ui/styles/fonts';
import { startApp } from '../../ui/state/app.svelte';
import { page, setUrl } from './page.svelte';
import { panel } from './panel';
import App from './App.svelte';
import '../../ui/styles/theme.css';
import '../../ui/styles/base.css';
import '../../ui/styles/sharp.css';
import '../../ui/styles/looks.css';

export default defineContentScript({
  // Every page domain of Pawchive, Kemono and Coomer (kept in step with
  // SITE_PAGE_MATCHES in lib/pawchive/sites.ts; a test checks they agree).
  matches: [
    'https://pawchive.pw/*',
    'https://www.pawchive.pw/*',
    'https://kemono.cr/*',
    'https://www.kemono.cr/*',
    'https://kemono.su/*',
    'https://www.kemono.su/*',
    'https://kemono.party/*',
    'https://www.kemono.party/*',
    'https://coomer.st/*',
    'https://www.coomer.st/*',
    'https://coomer.su/*',
    'https://www.coomer.su/*',
    'https://coomer.party/*',
    'https://www.coomer.party/*',
  ],
  runAt: 'document_idle',
  cssInjectionMode: 'ui',
  async main(ctx) {
    installFonts(document, (path) => browser.runtime.getURL(path as '/'));
    await startApp();

    const ui = await createShadowRootUi(ctx, {
      name: HOST,
      position: 'inline',
      anchor: 'body',
      append: 'last',
      isolateEvents: ['keydown', 'keyup', 'keypress', 'wheel'],
      onMount(container) {
        container.classList.add('pdl-root');
        return mount(App, { target: container });
      },
      onRemove(app) {
        void unmount(app!);
      },
    });
    ui.mount();
    // The panel is for the person at the screen: the site's own scripts can
    // reach into it, but not press or type anything there.
    for (const type of ['click', 'keydown', 'input', 'change'])
      ui.shadow.addEventListener(
        type,
        (event) => {
          if (byHand(event)) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        { capture: true },
      );

    // The site is mostly server rendered, but follow history changes too.
    // The event also tells of links that only download a file, and comes before
    // the address changes: look at the address once it has.
    ctx.addEventListener(window, 'wxt:locationchange', () => {
      ctx.setTimeout(() => setUrl(location.href));
    });
    // It may have changed while the content script was still starting.
    setUrl(location.href);

    browser.runtime.onMessage.addListener((message: unknown) => {
      const msg = message as TabMessage;
      if (msg.type === 'panel:toggle') page.panelOpen = !page.panelOpen;
      else if (msg.type === 'panel:open') page.panelOpen = true;
      else if (msg.type === 'panel:quick-download') {
        page.panelOpen = true;
        if (panel.quickDownload) panel.quickDownload();
        // The panel was closed: the view does it once it is there.
        else panel.wanted = page.url;
      }
      return undefined;
    });
  },
});
