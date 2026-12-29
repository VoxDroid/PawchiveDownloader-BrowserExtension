/** Reading a site's account favorites, and handing them to the app. */
import { describe, expect, it, vi } from 'vitest';
import { AppBridge, EMPTY_BRIDGE, FAVORITES_PER_CALL } from '../../src/lib/bridge';
import { accountFavoritesUrl, readFavorites } from '../../src/lib/pawchive/account';
import { PawchiveClient } from '../../src/lib/pawchive/client';

describe('the favorites of an account', () => {
  it("is asked on the page's own address", () => {
    expect(accountFavoritesUrl('https://kemono.su', 'artist')).toBe(
      'https://kemono.su/api/v1/account/favorites?type=artist',
    );
  });

  it('reads creators: only names and addresses, each once, Discord counted', () => {
    const answer = [
      { id: '12', name: ' Ann ', service: 'patreon', session: 'secret', public_id: 'x' },
      { id: '12', name: 'Ann', service: 'patreon' },
      { id: '34', service: 'fanbox' },
      { id: '56', name: 'Server', service: 'discord' },
      { id: '../x', name: 'Bad', service: 'patreon' },
      null,
      'junk',
    ];
    expect(readFavorites('artist', answer, 'kemono')).toEqual({
      discord: 1,
      items: [
        { kind: 'creator', service: 'patreon@kemono', creatorId: '12', postId: null, name: 'Ann' },
        { kind: 'creator', service: 'fanbox@kemono', creatorId: '34', postId: null, name: '34' },
      ],
    });
  });

  it('reads posts', () => {
    const answer = [
      { id: '7', user: '12', service: 'patreon', title: ' Spring ', content: '<p>x</p>' },
      { id: 8, user: 12, service: 'patreon' },
      { id: '9', service: 'patreon' },
    ];
    expect(readFavorites('post', answer, 'pawchive')!.items).toEqual([
      { kind: 'post', service: 'patreon', creatorId: '12', postId: '7', name: 'Spring' },
      { kind: 'post', service: 'patreon', creatorId: '12', postId: '8', name: '8' },
    ]);
  });

  it('knows an answer that is no list', () => {
    expect(readFavorites('artist', { error: 'no' }, 'kemono')).toBeNull();
  });

  it('is read like any answer of the site', async () => {
    const fetch = vi.fn(async () => new Response('[]'));
    const client = new PawchiveClient({ fetch: fetch as typeof globalThis.fetch });
    const url = accountFavoritesUrl('https://kemono.cr', 'post');
    expect(await client.getAccountFavorites(url)).toEqual([]);
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'include' }));
  });
});

describe('favorites handed to the app', () => {
  function app(
    features: string[],
    answer: () => Response = () => Response.json({ added: 2 }),
    /** How long the app takes to add them. */
    busy = 0,
  ) {
    const sent: unknown[] = [];
    const bridge = new AppBridge({
      timeoutMs: 20,
      queueTimeoutMs: 1000,
      list: async () => ({ name: '', refs: [] }),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.port !== '49517') throw new TypeError('refused');
        if (url.pathname === '/v1/hello') {
          const hello = { app: 'Pawchive Downloader', version: '2.0.0', paired: true };
          return Response.json({ ...hello, features });
        }
        sent.push(JSON.parse(String(init!.body)));
        if (busy) {
          await new Promise<void>((done, fail) => {
            const timer = setTimeout(done, busy);
            init!.signal!.addEventListener('abort', () => {
              clearTimeout(timer);
              fail(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        return answer();
      }) as typeof fetch,
      load: async () => ({ ...EMPTY_BRIDGE, token: 't', port: 49517 }),
      save: async () => undefined,
    });
    return { bridge, sent };
  }
  const favorite = { service: 'patreon', creatorId: '1', postId: null, title: 'A' };

  it('go in parts small enough to be read', async () => {
    const { bridge, sent } = app(['favorites']);
    const many = Array.from({ length: FAVORITES_PER_CALL + 1 }, () => favorite);
    expect(await bridge.addFavorites(many)).toEqual({ added: 4, skipped: 0 });
    expect(sent).toHaveLength(2);
  });

  it('are counted as left out where the app says it did not take them', async () => {
    const answer = () => Response.json({ added: 1, skipped: 3 });
    const { bridge } = app(['favorites'], answer);
    const many = Array.from({ length: FAVORITES_PER_CALL + 1 }, () => favorite);
    expect(await bridge.addFavorites(many)).toEqual({ added: 2, skipped: 6 });
  });

  // Given up and sent again, what the first call added would count as there before.
  it('get the time a download gets, and are not sent twice', async () => {
    const { bridge, sent } = app(['favorites'], undefined, 100);
    expect(await bridge.addFavorites([favorite])).toEqual({ added: 2, skipped: 0 });
    expect(sent).toHaveLength(1);
  });

  it('count as none where the app says no number', async () => {
    const { bridge } = app(['favorites'], () => new Response('ok'));
    expect(await bridge.addFavorites([favorite])).toEqual({ added: 0, skipped: 0 });
  });

  it('are not sent to an app that cannot take them', async () => {
    const { bridge, sent } = app([]);
    await expect(bridge.addFavorites([favorite])).rejects.toMatchObject({ code: 'favorites-app' });
    expect(sent).toEqual([]);
  });
});
