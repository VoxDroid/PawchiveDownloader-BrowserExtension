/**
 * Files the site's own server answered 404 or 410 for. Downloads do not ask for
 * them again for a while; a retry, or downloading again on purpose, does.
 */
import { siteOfService } from './pawchive/sites';
import { editor } from './storage/editor';

export interface GoneFile {
  key: string;
  at: number;
}

export const GONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GONE_LIMIT = 2000;

/** A thumbnail stands in for a file: it has the file's name, not its content. */
export function isThumbnail(url: string): boolean {
  return url.split('?', 1)[0]!.includes('/thumbnail/');
}

/**
 * By site and content where that is known: what one site lost another may
 * still have. A thumbnail is not the file, so it goes by address.
 */
export function goneKey(service: string, hash: string | null, url: string): string {
  return hash && !isThumbnail(url) ? `${siteOfService(service)}:${hash}` : url.split('?', 1)[0]!;
}

export class GoneFiles {
  private readonly edit: (change: (list: GoneFile[]) => GoneFile[]) => Promise<GoneFile[]>;
  /** As stored; only this writes it, so a download need not read it each time. */
  private list: GoneFile[] = [];

  constructor(
    private readonly item: {
      getValue(): Promise<GoneFile[]>;
      setValue(list: GoneFile[]): Promise<void>;
    },
    private readonly now: () => number = Date.now,
  ) {
    this.edit = editor(item);
  }

  private readonly fresh = (file: GoneFile) => this.now() - file.at < GONE_TTL_MS;

  async load(): Promise<void> {
    this.list = await this.item.getValue();
  }

  has(key: string): boolean {
    return this.list.some((f) => f.key === key && this.fresh(f));
  }

  /** Newest last: over the limit the oldest go, and expired ones go at once. */
  async add(key: string): Promise<void> {
    this.list = await this.edit((list) =>
      [...list.filter((f) => f.key !== key && this.fresh(f)), { key, at: this.now() }].slice(
        -GONE_LIMIT,
      ),
    );
  }

  async delete(key: string): Promise<void> {
    this.list = await this.edit((list) =>
      list.some((f) => f.key === key) ? list.filter((f) => f.key !== key && this.fresh(f)) : list,
    );
  }
}
