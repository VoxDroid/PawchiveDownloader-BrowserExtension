import { describe, expect, it } from 'vitest';
import { coerceWatchlist, planRestore, type Backup, type BackupState } from '../../src/lib/backup';
import { AppBridge, EMPTY_BRIDGE } from '../../src/lib/bridge';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { createWatchEntry, findWatch, watchKey, watchName } from '../../src/lib/watch';

const whole = createWatchEntry('patreon', '1', 'Histy', 5);
const tagged = createWatchEntry('patreon', '1', 'Histy', 5, 'Comic');

describe('a watch entry for one tag', () => {
  it('has a key of its own, and none of it without a tag', () => {
    expect(whole.key).toBe('patreon:1');
    expect('tag' in whole).toBe(false);
    expect(createWatchEntry('patreon', '1', 'Histy', 5, null)).toEqual(whole);
    expect(tagged).toMatchObject({ key: 'patreon:1?Comic', tag: 'Comic' });
    expect(watchKey('patreon', '1', 'a b')).toBe('patreon:1?a b');
  });

  it('is found by its tag in any case, apart from the whole creator', () => {
    const list = [whole, tagged];
    expect(findWatch(list, 'patreon', '1')).toBe(whole);
    expect(findWatch(list, 'patreon', '1', 'cOMIC')).toBe(tagged);
    expect(findWatch(list, 'patreon', '1', 'other')).toBeUndefined();
  });

  it('is named with its tag', () => {
    expect(watchName(whole)).toBe('Histy');
    expect(watchName(tagged)).toBe('Histy #Comic');
  });

  it('is kept by the backup, once for each spelling of a tag', () => {
    const list = coerceWatchlist([
      whole,
      tagged,
      { ...tagged, tag: 'COMIC' },
      { ...whole, creatorId: '2', tag: '   ' },
    ]);
    expect(list).toEqual([whole, tagged, expect.objectContaining({ key: 'patreon:2' })]);
    expect('tag' in list[2]!).toBe(false);
  });

  it('is not restored twice', () => {
    const state: BackupState = {
      settings: DEFAULT_SETTINGS,
      watchlist: [tagged],
      favorites: [],
      history: [],
      reads: [],
    };
    const backup = {
      ...state,
      watchlist: [createWatchEntry('patreon', '1', 'Histy', 5, 'comic'), whole],
    } as Backup;
    const plan = planRestore(backup, state);
    expect(plan.watchlist).toEqual([tagged, whole]);
    expect(plan.report.watch).toBe(1);
  });
});

describe('watching a tag in the desktop app', () => {
  function setup(version: string | null) {
    const calls: Array<{ path: string; body: unknown }> = [];
    const bridge = new AppBridge({
      list: async () => ({ name: '', refs: [] }),
      load: async () => ({ ...EMPTY_BRIDGE, token: 't', port: 49517 }),
      save: async () => undefined,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (version === null) throw new TypeError('closed');
        const path = new URL(String(input)).pathname;
        calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return Response.json(
          path === '/v1/hello'
            ? { app: 'Pawchive Downloader', version, paired: true }
            : { added: true },
        );
      }) as typeof fetch,
    });
    return { bridge, calls };
  }

  it('sends the tag to an app that reads it', async () => {
    const { bridge, calls } = setup('2.5.0');
    expect(await bridge.watch('patreon', '1', 'Histy', 'Comic')).toBe(true);
    expect(calls.at(-1)).toEqual({
      path: '/v1/watch',
      body: { service: 'patreon', creatorId: '1', name: 'Histy', tag: 'Comic' },
    });
  });

  it('tells an older app nothing', async () => {
    const { bridge, calls } = setup('2.4.9');
    await expect(bridge.watch('patreon', '1', 'Histy', 'Comic')).rejects.toMatchObject({
      code: 'tag-app',
    });
    expect(calls.map((c) => c.path)).not.toContain('/v1/watch');
  });

  it('says when the app is closed', async () => {
    await expect(setup(null).bridge.watch('patreon', '1', 'Histy', 'Comic')).rejects.toMatchObject({
      code: 'not-running',
    });
  });
});
