import { t } from './app.svelte';
import { toast } from './toasts.svelte';

/** Says when the app took a download but is too old for its large files. */
export function sayLeftOut(sent: { large?: boolean } | null | undefined): void {
  if (sent?.large) toast(t('bridge.largeLeftOut'), 'warning', { duration: 12_000 });
}
