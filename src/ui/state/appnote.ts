import type { SyncOutcome } from '../../lib/appwatch';
import { t } from './app.svelte';
import { toast } from './toasts.svelte';

/** Says what the desktop app got of a creator watched or no longer watched. */
export function sayWatchNote(op: 'watch' | 'unwatch', app: SyncOutcome | undefined): void {
  if (!app) return;
  if (app === 'waiting') toast(t('bridge.watchLater'), 'info');
  else if (app === 'refused') toast(t('bridge.refused'), 'warning');
  else if (app === 'unknown-browser')
    toast(t(op === 'watch' ? 'bridge.forgotten' : 'bridge.unwatchForgotten'), 'warning');
  else if (app === 'old-app')
    toast(t(op === 'watch' ? 'bridge.watchTagOld' : 'bridge.unwatchOld'), 'warning');
  else toast(t(op === 'watch' ? 'bridge.watchedInApp' : 'bridge.unwatchedInApp'), 'success');
}

/** Says when the app took a download but is too old for its large files. */
export function sayLeftOut(sent: { large?: boolean } | null | undefined): void {
  if (sent?.large) toast(t('bridge.largeLeftOut'), 'warning', { duration: 12_000 });
}
