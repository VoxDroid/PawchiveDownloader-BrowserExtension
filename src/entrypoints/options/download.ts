import { MAX_TEXT_FILE_MB, decodeText } from '../../lib/textfile';
import { t } from '../../ui/state/app.svelte';
import { toast } from '../../ui/state/toasts.svelte';

/** Saves text as a file through a temporary link (extension pages only). */
export function saveTextFile(name: string, text: string, mime = 'text/plain'): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Opens a file picker and resolves with the chosen file's text, or null when
 * nothing usable was picked: a file too big or not text is refused with a
 * message.
 */
export function pickTextFile(accept: string, maxMb = MAX_TEXT_FILE_MB): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      if (file.size > maxMb * 1024 * 1024) {
        toast(t('import.tooLarge', { size: maxMb }), 'error');
        return resolve(null);
      }
      const text = decodeText(new Uint8Array(await file.arrayBuffer()));
      if (text === null) toast(t('import.notText'), 'error');
      resolve(text);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

export function stamp(): string {
  return new Date().toISOString().slice(0, 10);
}
