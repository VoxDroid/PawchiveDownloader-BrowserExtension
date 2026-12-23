import { defineContentScript } from 'wxt/utils/define-content-script';
import { SITE_PAGE_MATCHES } from '../lib/pawchive/sites';
import { PRESSES, shieldPress } from '../lib/shield';

// Runs before the page's own scripts, so it hears a press first (see
// lib/shield.ts). The interface itself comes later, with the content script.
export default defineContentScript({
  matches: [...SITE_PAGE_MATCHES],
  runAt: 'document_start',
  main(ctx) {
    for (const type of PRESSES)
      ctx.addEventListener(window, type, shieldPress, { capture: true, passive: false });
  },
});
