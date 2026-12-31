/**
 * What the desktop app still has to hear about watched creators. Every watch
 * and unwatch goes through here: it is sent at once when the app runs, and
 * otherwise kept and sent later.
 *
 * The rules: one entry for each creator (or tag of one), the newest change
 * wins, so nothing is sent twice. No more than `PENDING_MAX` entries, and none
 * older than `PENDING_DAYS` days. What the running app cannot do yet (it is
 * too old) waits with the rest. Each goes with the time it was made, so that
 * the app can keep a choice made there since.
 */
import { BridgeError } from './bridge';
import { watchId } from './watch';

export interface PendingWatch {
  op: 'watch' | 'unwatch';
  service: string;
  creatorId: string;
  tag?: string;
  name: string;
  /** When the change was made (epoch ms). */
  at: number;
  /** How often the app answered it with an error of its own. */
  tries?: number;
  /**
   * Picked for the app by hand (a site's favorites): sent with "Watch in the
   * app too" off, too.
   */
  byHand?: boolean;
}

/** Far more than anyone watches, so nothing is pushed out; still an end. */
export const PENDING_MAX = 5000;
export const PENDING_DAYS = 90;
/** After so many errors of the app (about one a minute) an entry is given up. */
export const PENDING_TRIES = 30;

/** What became of a change. */
export type SyncOutcome =
  /** The app has it. */
  | 'sent'
  /** The app does not run: it gets it later. */
  | 'waiting'
  /** The app runs, but does not know this browser: it waits for a new pairing. */
  | 'unknown-browser'
  /** The app is too old for it: it waits for a newer one. */
  | 'old-app'
  /** The app does not accept it: it is given up. */
  | 'refused';

export const pendingId = (p: Pick<PendingWatch, 'service' | 'creatorId' | 'tag'>): string =>
  watchId(p.service, p.creatorId, p.tag);

/** The list without what is too old to still be meant. */
export function freshPending(list: readonly PendingWatch[], now = Date.now()): PendingWatch[] {
  return list.filter((p) => now - p.at < PENDING_DAYS * 24 * 60 * 60 * 1000);
}

/** The list with these changes, each in place of an older one of its creator. */
export function addPending(
  list: readonly PendingWatch[],
  changes: readonly PendingWatch[],
): PendingWatch[] {
  const next = new Map(list.map((p) => [pendingId(p), p]));
  for (const change of changes) {
    const id = pendingId(change);
    // Picked by hand stays so when the same creator is watched again.
    const byHand = change.op === 'watch' && next.get(id)?.byHand;
    next.delete(id);
    next.set(id, byHand ? { ...change, byHand } : change);
  }
  // Over the limit the oldest go.
  return [...next.values()].slice(-PENDING_MAX);
}

export interface AppWatchDeps {
  load(): Promise<PendingWatch[]>;
  /** Changes the saved list, one change after the other. */
  edit(change: (list: PendingWatch[]) => PendingWatch[]): Promise<unknown>;
  watch(
    service: string,
    creatorId: string,
    name: string,
    tag: string | undefined,
    at: number,
  ): Promise<unknown>;
  unwatch(
    service: string,
    creatorId: string,
    tag: string | undefined,
    at: number,
  ): Promise<unknown>;
  /** Told of an entry that is given up. */
  dropped(entry: PendingWatch, error: unknown): void;
  now?: () => number;
}

/** The app cannot be told now: no entry after this one would get through. */
const AWAY = new Set(['not-running', 'not-paired', 'forbidden', 'network']);

export class AppWatchQueue {
  private running: Promise<unknown> = Promise.resolve();
  /** What the run before said: it may have sent what the next one is asked of. */
  private last = new Map<string, SyncOutcome>();

  constructor(private readonly deps: AppWatchDeps) {}

  async add(changes: readonly PendingWatch[]): Promise<void> {
    let over: PendingWatch[] = [];
    await this.deps.edit((list) => {
      const next = addPending(list, changes);
      const kept = new Set(next.map(pendingId));
      over = [...list, ...changes].filter((p) => !kept.has(pendingId(p)));
      return next;
    });
    for (const entry of over) this.deps.dropped(entry, 'too many are waiting');
  }

  /** Sends what waits, oldest first; what became of each, by `pendingId`. */
  flush(): Promise<Map<string, SyncOutcome>> {
    // One run at a time: two would send the same entries.
    const run = this.running.then(async () => {
      const outcomes = await this.send();
      const both = new Map([...this.last, ...outcomes]);
      this.last = outcomes;
      return both;
    });
    this.running = run.catch(() => undefined);
    return run;
  }

  private async send(): Promise<Map<string, SyncOutcome>> {
    const now = this.deps.now?.() ?? Date.now();
    const outcomes = new Map<string, SyncOutcome>();
    const list = await this.deps.load();
    const fresh = freshPending(list, now);
    if (fresh.length < list.length) {
      for (const entry of list.filter((p) => !fresh.includes(p)))
        this.deps.dropped(entry, 'waited too long');
      await this.deps.edit((all) => freshPending(all, now));
    }
    let away: SyncOutcome | null = null;
    for (const entry of fresh) {
      const id = pendingId(entry);
      if (away) {
        outcomes.set(id, away);
        continue;
      }
      const { op, service, creatorId, name, tag, at } = entry;
      // A newer change of the same creator, made meanwhile, stays.
      const same = (p: PendingWatch) => pendingId(p) === id && p.at === entry.at && p.op === op;
      // Sending many takes a while: what changed meanwhile is not sent any
      // more, the newer choice goes with the next run.
      if (!(await this.deps.load()).some(same)) continue;
      try {
        if (op === 'watch') await this.deps.watch(service, creatorId, name, tag, at);
        else await this.deps.unwatch(service, creatorId, tag, at);
        await this.deps.edit((all) => all.filter((p) => !same(p)));
        outcomes.set(id, 'sent');
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : 'network';
        if (code === 'tag-app' || code === 'unwatch-app') outcomes.set(id, 'old-app');
        else if (AWAY.has(code)) {
          // (It runs: saying that it does not would be untrue.)
          away = code === 'not-paired' ? 'unknown-browser' : 'waiting';
          outcomes.set(id, away);
        } else {
          // The app answered with an error: it says so again, or it was a
          // passing one.
          const tries = (entry.tries ?? 0) + 1;
          const over = code === 'unknown-action' || tries >= PENDING_TRIES;
          if (over) this.deps.dropped(entry, error);
          outcomes.set(id, over ? 'refused' : 'waiting');
          await this.deps.edit((all) =>
            over ? all.filter((p) => !same(p)) : all.map((p) => (same(p) ? { ...p, tries } : p)),
          );
        }
      }
    }
    return outcomes;
  }
}
