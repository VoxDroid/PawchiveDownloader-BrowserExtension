/** `?tag=` links: only that tag's posts, everywhere a creator link is read. */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import full from '../fixtures/post-full.json';
import { coerceFavorites } from '../../src/lib/backup';
import {
  AppBridge,
  appReadsTags,
  EMPTY_BRIDGE,
  REFS_PER_JOB,
  toAppRequest,
  type BridgeDeps,
  type BridgeState,
} from '../../src/lib/bridge';
import { favoriteKey, favoritesText, parseFavorites } from '../../src/lib/favorites';
import { creatorPosts, type CreatorRequest } from '../../src/lib/jobs/creator';
import { signatureOf } from '../../src/lib/jobs/engine';
import { PawchiveClient } from '../../src/lib/pawchive/client';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import { apiUrls, extractPageLinks, pageUrls, parsePageUrl } from '../../src/lib/pawchive/urls';
import { createHarness, settle } from '../helpers/engine-harness';

const CREATOR = 'https://pawchive.pw/patreon/user/1';

describe('tag links', () => {
  const tagOf = (url: string) => {
    const ref = parsePageUrl(url);
    return ref.kind === 'creator' ? ref.tag : 'not a creator';
  };

  it('reads the tag of a creator address, with or without a search', () => {
    expect(parsePageUrl(`${CREATOR}?tag=wip`)).toMatchObject({ tag: 'wip', query: null });
    expect(parsePageUrl(`${CREATOR}?q=cat&tag=work+in%20progress&o=50`)).toMatchObject({
      tag: 'work in progress',
      query: 'cat',
      offset: 50,
    });
    expect(tagOf('https://kemono.cr/fanbox/user/9?tag=%E7%8C%AB')).toBe('猫');
    expect(tagOf(CREATOR)).toBeNull();
    expect(tagOf(`${CREATOR}?tag=`)).toBeNull();
    expect(tagOf(`${CREATOR}?tag=%20%20`)).toBeNull();
    // A post is that post, whatever else its address says.
    expect(parsePageUrl(`${CREATOR}/post/2?tag=wip`).kind).toBe('post');
  });

  it('writes links that read back as the same tag', () => {
    expect(pageUrls.creator('patreon', '1')).toBe(CREATOR);
    expect(pageUrls.creator('patreon', '1', null)).toBe(CREATOR);
    for (const tag of ['wip', "it's (new)!*", 'a b&c=d#e', '猫', 'end.)']) {
      const url = pageUrls.creator('patreon', '1', tag);
      expect(tagOf(url)).toBe(tag);
      expect(extractPageLinks(`(see ${url}).`).map((l) => (l.ref as { tag: string }).tag)).toEqual([
        tag,
      ]);
    }
    expect(apiUrls.creatorPosts('patreon', '1', 50, 'x', 'a b')).toBe(
      'https://pawchive.pw/api/v1/patreon/user/1/posts?o=50&q=x&tag=a+b',
    );
    expect(apiUrls.creatorPosts('patreon', '1')).toBe(
      'https://pawchive.pw/api/v1/patreon/user/1/posts?o=0',
    );
  });

  it('keeps a bracket the link opened, not the sentence around it', () => {
    const links = (text: string) => extractPageLinks(text).map((l) => l.link);
    expect(links(`${CREATOR}?tag=art+(wip)`)).toEqual([`${CREATOR}?tag=art+(wip)`]);
    expect(links(`(${CREATOR}?tag=art+(wip)).`)).toEqual([`${CREATOR}?tag=art+(wip)`]);
    expect(links(`[${CREATOR}).]`)).toEqual([CREATOR]);
  });

  it('tells links apart by their tag', () => {
    const found = extractPageLinks(
      `${CREATOR} ${CREATOR}?tag=a ${CREATOR}?tag=b ${CREATOR}?tag=a ${CREATOR}?q=a`,
    );
    expect(found).toHaveLength(4);
  });

  it('keeps the tag of a favorite, in the list, its export and a backup', () => {
    const text = `${CREATOR}?tag=a\n${CREATOR}\n${CREATOR}?tag=b\tNamed\n`;
    const list = parseFavorites(text, 1);
    expect(list.map((f) => [f.key, f.tag, f.title])).toEqual([
      ['c:patreon:1?a', 'a', '1 #a'],
      ['c:patreon:1', undefined, '1'],
      ['c:patreon:1?b', 'b', 'Named'],
    ]);
    expect(favoriteKey('creator', 'patreon', '1', null, 'a')).toBe('c:patreon:1?a');
    expect(favoritesText(list)).toBe(
      `${CREATOR}?tag=a\t1 #a\n${CREATOR}\t1\n${CREATOR}?tag=b\tNamed\n`,
    );
    expect(coerceFavorites(list)).toEqual(list);
    // Not a text, or on a post: no tag.
    const [creator, post] = coerceFavorites([
      { kind: 'creator', service: 'patreon', creatorId: '1', tag: 7 },
      { kind: 'post', service: 'patreon', creatorId: '1', postId: '2', tag: 'a' },
    ]);
    expect(creator).not.toHaveProperty('tag');
    expect(post).not.toHaveProperty('tag');
  });
});

/** A client answering each list request with the next of `pages`. */
function siteWith(...pages: unknown[]) {
  const urls: string[] = [];
  const client = new PawchiveClient({
    fetch: (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify(pages.shift() ?? []));
    }) as typeof fetch,
    minIntervalMs: 0,
  });
  return { client, urls };
}

const raw = (id: string, over: object = {}) => ({ ...full, id, ...over });

describe('listing the posts of a tag', () => {
  it('asks the site and checks what it answers', async () => {
    const { client, urls } = siteWith([
      raw('1', { tags: '{Re4,mod}' }),
      raw('2', { tags: '{other}' }),
      // Without any there is nothing to check: the site chose it for the tag.
      raw('3', { tags: null }),
      raw('4', { tags: '{}' }),
      raw('5', { tags: [null, 'MOD'] }),
    ]);
    const posts = await client.getAllCreatorPosts('patreon', '1', { tag: 'mod' });
    expect(posts.map((p) => p.id)).toEqual(['1', '3', '4', '5']);
    expect(urls).toEqual(['https://pawchive.pw/api/v1/patreon/user/1/posts?o=0&tag=mod']);
  });

  it('finds a tag of several words in the list', async () => {
    const { client } = siteWith([raw('1', { tags: '{promo,"New Patch"}' })]);
    const posts = await client.getAllCreatorPosts('patreon', '1', { tag: 'new patch' });
    expect(posts.map((p) => p.tags)).toEqual([['promo', 'New Patch']]);
  });

  it('takes the site at its word when its lists name no tags', async () => {
    const { tags: _tags, ...bare } = full;
    const { client } = siteWith([bare]);
    expect(await client.getAllCreatorPosts('patreon', '1', { tag: 'mod' })).toHaveLength(1);
  });

  it('pages on by what the site sent, though a whole page is left out', async () => {
    const other = Array.from({ length: 50 }, (_, i) => raw(String(i), { tags: '{other}' }));
    const { client, urls } = siteWith(other, [raw('99', { tags: '{mod}' })]);
    const request: CreatorRequest = {
      kind: 'creator',
      service: 'patreon',
      creatorId: '1',
      tag: 'mod',
      // An empty page is not one that is older than this.
      since: '2000-01-01',
    };
    const posts = await creatorPosts(client, request);
    expect(posts.map((p) => p.id)).toEqual(['99']);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('o=50&tag=mod');
  });
});

describe('downloading a tag', () => {
  afterEach(() => vi.useRealTimers());

  const post = normalizePost(full);
  const request: CreatorRequest = {
    kind: 'creator',
    service: 'patreon',
    creatorId: '2581747',
    tag: 'mod',
  };

  it('asks for the tag only, and names it in the queue', async () => {
    vi.useFakeTimers();
    const h = createHarness({ posts: [post] });
    await h.engine.init();
    const id = await h.engine.create(request);
    await settle();
    expect(h.client.getAllCreatorPosts.mock.calls[0]![2]).toMatchObject({ tag: 'mod' });
    const job = h.engine.get(id)!;
    expect(job.title).toBe('Histy #mod');
    expect(job.creator?.name).toBe('Histy');
    expect(job.subtitle).toBe('Histy');
    // The folder is the creator's, tag or not.
    expect(job.items[0]!.path).toContain('Histy (patreon)/');
  });

  it('is another download than the same creator without it', () => {
    const { tag: _tag, ...all } = request;
    expect(signatureOf(request)).not.toBe(signatureOf(all));
    expect(signatureOf(request)).not.toBe(signatureOf({ ...all, tag: 'other' }));
  });
});

describe('handing a tag to the desktop app', () => {
  const request: CreatorRequest = {
    kind: 'creator',
    service: 'patreon',
    creatorId: '7',
    tag: 'mod',
    options: { mode: 'zip' },
  };
  const refs = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      service: 'patreon',
      creatorId: '7',
      postId: String(i),
    }));

  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const proofFor = (url: URL) =>
    sha256(`${url.searchParams.get('nonce')}:${url.port}:${sha256('t')}`);

  function app(version: string, list: BridgeDeps['list'], duplicate = false) {
    const sent: Array<Record<string, unknown>> = [];
    const running = { yes: true };
    let state: BridgeState = { ...EMPTY_BRIDGE, token: 't', port: 49517 };
    const listed = vi.fn(list);
    const bridge = new AppBridge({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!running.yes) throw new TypeError('closed');
        if (new URL(String(input)).pathname === '/v1/hello')
          return Response.json({
            app: 'Pawchive Downloader',
            version,
            paired: true,
            ...(appReadsTags(version) ? { proofs: [proofFor(new URL(String(input)))] } : {}),
          });
        sent.push(JSON.parse(String(init!.body)) as Record<string, unknown>);
        return Response.json({ jobId: `job-${sent.length}`, duplicate });
      }) as typeof fetch,
      load: async () => state,
      save: async (next) => {
        state = next;
      },
      list: listed,
    });
    return { bridge, sent, listed, running };
  }

  it('knows which versions of the app read a tag', () => {
    for (const version of ['2.5.0', '2.5.3', '2.10.0', '3.0.0'])
      expect(appReadsTags(version), version).toBe(true);
    for (const version of ['2.4.9', '2.0.0', '1.9.0', '2.5.0-beta.1', '2.5', '', null])
      expect(appReadsTags(version), String(version)).toBe(false);
  });

  it('writes the tag next to the search', () => {
    expect(toAppRequest({ ...request, query: 'cat' })).toMatchObject({ query: 'cat', tag: 'mod' });
    const { tag: _tag, ...all } = request;
    expect(toAppRequest(all)).not.toHaveProperty('tag');
  });

  it('sends the creator with its tag to an app that reads it', async () => {
    const { bridge, sent, listed } = app('2.5.0', async () => ({ name: 'A', refs: refs(1) }));
    expect(await bridge.send(request)).toEqual({ jobId: 'job-1', duplicate: false, large: true });
    expect(sent[0]).toMatchObject({ kind: 'creator', tag: 'mod' });
    expect(listed).not.toHaveBeenCalled();
  });

  it('names the posts one by one to an older app, in jobs it can read', async () => {
    const { bridge, sent } = app('2.4.0', async () => ({
      name: 'Aster',
      refs: refs(REFS_PER_JOB + 1),
    }));
    expect(await bridge.send(request)).toEqual({ jobId: 'job-1', duplicate: false, large: true });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      kind: 'refs',
      title: 'Aster #mod',
      creator: { service: 'patreon', id: '7', name: 'Aster' },
      options: { mode: 'zip' },
    });
    expect((sent[0]!.refs as unknown[]).length).toBe(REFS_PER_JOB);
    expect(sent[1]!.refs).toEqual([refs(REFS_PER_JOB + 1).at(-1)]);
  });

  it('says so when every one of those jobs was queued before', async () => {
    const { bridge } = app('2.0.0', async () => ({ name: 'A', refs: refs(2) }), true);
    expect(await bridge.send(request)).toEqual({ jobId: 'job-1', duplicate: true, large: true });
  });

  it('sends nothing it cannot list, and nothing to a closed app', async () => {
    for (const list of [
      async () => ({ name: 'A', refs: [] }),
      async () => {
        throw new Error('site down');
      },
    ]) {
      const { bridge, sent } = app('2.4.0', list);
      await expect(bridge.send(request)).rejects.toMatchObject({ code: 'tag-list' });
      expect(sent).toEqual([]);
    }
    // The version it had is not enough to go by: it has to answer now.
    const closed = app('2.5.0', async () => ({ name: 'A', refs: refs(1) }));
    closed.running.yes = false;
    await expect(closed.bridge.send(request)).rejects.toMatchObject({ code: 'not-running' });
    expect(closed.listed).not.toHaveBeenCalled();
  });
});
