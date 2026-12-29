import { fileLinks } from '../../../lib/filelinks';
import { call } from '../../../lib/messages';
import type { PostFile } from '../../../lib/pawchive/types';
import { siteFromUrl, siteName } from '../../../lib/pawchive/sites';
import { askMediaDown } from '../prompts.svelte';
import type { JobOptions, JobRequest } from '../../../lib/jobs/types';
import { app, t } from '../../../ui/state/app.svelte';
import { describeError, sayError } from '../../../ui/state/errors';
import { sayLeftOut } from '../../../ui/state/appnote';
import { toast } from '../../../ui/state/toasts.svelte';
import type { FooterChoice } from './DownloadFooter.svelte';

/** Job options for what the user picked in the panel footer. */
export function choiceOptions(choice: FooterChoice): Partial<JobOptions> {
  const content = app.settings.saveContent === 'none' ? 'txt' : app.settings.saveContent;
  return {
    mode: choice.mode,
    saveContent: choice.saveText ? content : 'none',
    skipDownloaded: choice.skipDownloaded,
    // Unticked for this download: that is downloading again on purpose.
    ...(app.settings.skipDownloaded && !choice.skipDownloaded ? { askAgain: true } : {}),
  };
}

/**
 * Before a Kemono or Coomer download, one tiny request checks the media server
 * behind `probeUrl` (any full file of the job). When it does not answer, the
 * user picks: cancel, thumbnails instead, or queue the full files anyway.
 * Returns the request to send, or null to cancel.
 */
async function checkMediaServer(
  request: JobRequest,
  probeUrl: string | null | undefined,
): Promise<JobRequest | null> {
  const site = probeUrl ? siteFromUrl(probeUrl) : null;
  if (!probeUrl || !site || site === 'pawchive') return request;
  const check = await call('media:check', { url: probeUrl }).catch(() => null);
  if (!check || check.reachable) return request;
  const choice = await askMediaDown(siteName(site), check.host);
  if (choice === 'cancel') return null;
  if (choice === 'continue') return request;
  return { ...request, options: { ...request.options, thumbnailsOnly: true } };
}

/** Sends a job to the background and confirms it with a toast. */
export async function queueJob(
  request: JobRequest,
  message: string,
  probeUrl?: string | null,
): Promise<boolean> {
  try {
    const checked = await checkMediaServer(request, probeUrl);
    if (!checked) return false;
    // With the desktop app paired and running, it downloads instead; when it
    // is closed, the extension does it itself.
    if (app.settings.sendToApp) {
      const sent = await call('bridge:send', { request: checked });
      if (sent.ok) {
        toast(sent.duplicate ? t('bridge.sentDuplicate') : t('bridge.sent'), 'success');
        sayLeftOut(sent);
        return true;
      }
      const { code } = sent;
      // It may have the download: it must not be in both.
      if (code === 'unsure') {
        toast(t('bridge.unsure'), 'warning');
        return false;
      }
      toast(
        code === 'not-paired'
          ? t('bridge.fallbackUnpaired')
          : code === 'tag-list'
            ? t('bridge.fallbackTag')
            : code === 'large-app'
              ? t('bridge.fallbackLarge')
              : t('bridge.fallback'),
        'info',
      );
    }
    const { duplicate } = await call('jobs:create', { request: checked });
    if (duplicate) {
      toast(t('toast.alreadyQueued'), 'info', {
        action: {
          label: t('common.view'),
          run: () => void call('app:open-dashboard', { tab: 'downloads' }),
        },
      });
      return false;
    }
    toast(message, 'success', {
      action: {
        label: t('common.view'),
        run: () => void call('app:open-dashboard', { tab: 'downloads' }),
      },
    });
    return true;
  } catch (error) {
    toast(t('toast.queueFailed', { error: describeError(error) }), 'error');
    return false;
  }
}

/**
 * Saves the addresses of these files as a text file, and says what was left
 * out. `unread` counts posts whose full file list could not be read.
 */
/** The list saved last, and when: a double press saves it once. */
let last = { text: '', at: 0 };

export async function saveFileLinks(
  name: string,
  files: readonly PostFile[],
  unread = 0,
): Promise<void> {
  const { text, count, previewOnly } = fileLinks(files);
  if (last.text === text && Date.now() - last.at < 700) return;
  last = { text, at: Date.now() };
  const notes = [
    ...(previewOnly ? [t('links.previewLeft', { count: previewOnly })] : []),
    ...(unread ? [t('links.unread', { count: unread })] : []),
  ];
  try {
    if (count) await call('links:save', { name, text });
    const said = count ? t('links.saved', { count }) : t('links.none');
    toast([said, ...notes].join(' '), count && !notes.length ? 'success' : 'warning');
  } catch (error) {
    sayError(error);
  }
}
