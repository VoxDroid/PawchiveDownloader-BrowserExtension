import type { Post } from '../../lib/pawchive/types';

/** What the panel keeps while it is closed, and the hooks of its open view. */
export const panel: {
  quickDownload?: () => void;
  /** The page a download was asked for before its view was there. */
  wanted?: string;
  /** The tag page where all of the creator's posts were asked for instead. */
  everything?: string;
  /** The files picked in the last post looked at. */
  files?: { key: string; selected: Set<number> };
  /** The posts loaded of the last creator, with the filters and picks. */
  posts?: {
    key: string;
    posts: Post[];
    selected: Set<string>;
    known: Set<string>;
    query: string;
    from: string;
    to: string;
    onlyFiles: boolean;
    hideDownloaded: boolean;
  };
} = {};
