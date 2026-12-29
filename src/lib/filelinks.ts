/**
 * The addresses of files as a text for another download manager: one a line,
 * nothing else in it.
 */
import { sanitizeSegment } from './download/sanitize';
import type { PostFile } from './pawchive/types';

export interface FileLinks {
  text: string;
  count: number;
  /** Files only kept as a preview, which have no lasting address. */
  previewOnly: number;
}

export function fileLinks(files: readonly PostFile[]): FileLinks {
  const urls = new Set<string>();
  const previews = new Set<string>();
  for (const file of files) {
    // (The URL form has no spaces or line breaks to split a line.)
    if (file.url && !file.previewOnly) urls.add(new URL(file.url).href);
    // (Large files that are there for some weeks have neither: each its link.)
    else previews.add(file.hash ?? (file.path || `${file.name}|${file.tempUrl}`));
  }
  return {
    text: [...urls].map((url) => `${url}\n`).join(''),
    count: urls.size,
    previewOnly: previews.size,
  };
}

/** `Creator - Post title.txt`, or the creator alone for several posts. */
export function linksFileName(creator: string, title?: string): string {
  return sanitizeSegment(`${title ? `${creator} - ${title}` : creator}.txt`);
}
