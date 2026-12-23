/**
 * The posts a request for a whole creator means: the engine downloads them, and
 * the bridge lists them for a desktop app that cannot pick them out itself.
 */
import type { CreatorScanProgress, PawchiveClient } from '../pawchive/client';
import type { Post } from '../pawchive/types';
import type { JobRequest } from './types';

export type CreatorRequest = Extract<JobRequest, { kind: 'creator' }>;

export async function creatorPosts(
  client: Pick<PawchiveClient, 'getAllCreatorPosts'>,
  request: CreatorRequest,
  hooks: { signal?: AbortSignal; onProgress?: (progress: CreatorScanProgress) => void } = {},
): Promise<Post[]> {
  const wanted = request.postIds ? new Set(request.postIds) : null;
  const since = request.since ?? null;
  const all = await client.getAllCreatorPosts(request.service, request.creatorId, {
    query: request.query ?? null,
    tag: request.tag ?? null,
    signal: hooks.signal,
    onProgress: hooks.onProgress,
    // Posts come newest first: once a page is entirely older than
    // `since`, or every wanted post has been seen, stop paging.
    stopWhen: (page) => {
      if (since && page.length > 0 && page.every((p) => (p.published ?? '') <= since)) return true;
      if (wanted) {
        for (const p of page) wanted.delete(p.id);
        return wanted.size === 0;
      }
      return false;
    },
  });
  const keep = request.postIds ? new Set(request.postIds) : null;
  return all.filter((p) => (!keep || keep.has(p.id)) && (!since || (p.published ?? '') > since));
}
