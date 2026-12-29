import { storage } from 'wxt/utils/storage';

/** Small per-device interface state that does not belong in synced settings. */
export const supportCardDismissed = storage.defineItem<boolean>('local:supportCardDismissed', {
  fallback: false,
});

/**
 * The one question whether to look for new versions: `opened` once the popup
 * was opened (it does not ask the first time), `answered` once there is nothing
 * to ask any more.
 */
export const updateAsk = storage.defineItem<'opened' | 'answered'>('local:updateAsk');
