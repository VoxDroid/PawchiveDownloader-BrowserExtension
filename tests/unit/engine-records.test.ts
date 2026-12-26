/**
 * What a download saves, what it counts as downloaded, and what it says of the
 * rest: posts read in full or not at all, thumbnails, archives, cancelled and
 * unreadable things.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_JOB_OPTIONS } from '../../src/lib/jobs/plan';
import type { Job, JobRequest } from '../../src/lib/jobs/types';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import { parseRelayLinks } from '../../src/lib/pawchive/relay';
import type { Site } from '../../src/lib/pawchive/sites';
import type { Post, RawFile, RawPost } from '../../src/lib/pawchive/types';
import { presenceFrom } from '../../src/lib/storage/db';
import { createHarness, settle, type HarnessOptions } from '../helpers/engine-harness';

const H = (c: string) => c.repeat(64);

const file = (c: string, name: string, extra: Partial<RawFile> = {}): RawFile => ({
  path: `/aa/bb/${H(c)}.${name.split('.').pop()}`,
  name,
  server: 'https://n1.pawchive.pw',
  ...extra,
});

const post = (
  id: string,
  files: RawFile[],
  extra: Partial<RawPost> = {},
  site: Site = 'pawchive',
): Post =>
  normalizePost(
    {
      id,
      user: '7',
      service: 'patreon',
      title: `P${id}`,
      content: '',
      file: files[0],
      attachments: files.slice(1),
      ...extra,
    },
    site,
  );

const BODY =
  '<p>Hello, this is the start of a long post text that goes on and on. </p>' +
  '<p><a href="https://mega.nz/folder/abc#key">mega</a> Password: cat123</p>' +
  `<p><img src="/data/bb/bb/${H('b')}.png"></p>`;

/** The same post as a Kemono list has it: the first 50 characters of the text. */
const listed = (id: string, files = [file('a', 'a.png', { server: undefined })]) =>
  post(id, files, { content: undefined, substring: BODY.slice(0, 50) }, 'kemono');
const whole = (id: string, files = [file('a', 'a.png', { server: undefined })]) =>
  post(id, files, { content: BODY }, 'kemono');

const quiet = { saveContent: 'none' as const, saveLinks: false };
const posts = (p: Post, options: object = {}): JobRequest => ({
  kind: 'posts',
  posts: [{ post: p }],
  options,
});
const creator: JobRequest = { kind: 'creator', service: 'patreon@kemono', creatorId: '7' };
const refs = (...ids: string[]) =>
  ids.map((postId) => ({ service: 'patreon', creatorId: '7', postId }));

async function start(options: HarnessOptions = {}) {
  const h = createHarness(options);
  await h.engine.init();
  const create = async (request: JobRequest): Promise<Job> => {
    const id = await h.engine.create(request);
    await settle();
    return h.engine.get(id)!;
  };
  /** A list that has its posts cut short; `getPost` still gives them whole. */
  const lists = (...list: Post[]) =>
    h.client.getAllCreatorPosts.mockImplementation(async () => list);
  const finish = async () => {
    h.downloads.finishAll();
    await settle();
  };
  return { ...h, create, lists, finish };
}

const labels = (job: Job) => job.items.map((i) => i.label);
const textOf = (job: Job, label: string) =>
  (job.items.find((i) => i.label === label) as { text?: string } | undefined)?.text;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('posts a list has cut short', () => {
  it('knows the cut text by its length, and takes a short one as all there is', () => {
    expect(listed('1').partial).toBe(true);
    expect(whole('1').partial).toBeUndefined();
    const short = post('1', [], { content: undefined, substring: '<p></p>' }, 'kemono');
    expect(short.partial).toBeUndefined();
  });

  it('reads them for the whole text, its links and the pictures in it', async () => {
    const h = await start({ posts: [whole('1')] });
    h.lists(listed('1'));
    const job = await h.create(creator);
    expect(h.client.getPost).toHaveBeenCalledTimes(1);
    expect(labels(job)).toEqual(['a.png', `${H('b')}.png`, 'content.txt', 'links.txt']);
    expect(textOf(job, 'content.txt')).toContain('Password: cat123');
    expect(job.status).toBe('running');
  });

  it('reads nothing when nothing asked for is missing', async () => {
    const h = await start({
      posts: [whole('1')],
      settings: { ...quiet, categories: { ...createHarness().settings.categories, image: false } },
    });
    h.lists(listed('1', [file('a', 'a.zip', { server: undefined })]));
    const job = await h.create(creator);
    await h.finish();
    expect(h.client.getPost).not.toHaveBeenCalled();
    // Saved, but not from the whole post: a later download reads it.
    expect(job.status).toBe('done');
    expect(h.postRecords[0]).toMatchObject({ key: 'patreon@kemono:7:1' });
    expect(h.postRecords[0]).not.toHaveProperty('whole');
  });

  it('reads the selected posts of a list before planning them', async () => {
    const h = await start({ posts: [whole('1')] });
    const job = await h.create(posts(listed('1')));
    expect(h.client.getPost).toHaveBeenCalledTimes(1);
    expect(textOf(job, 'content.txt')).toContain('Password: cat123');
    expect(job.request).toBeUndefined();
  });

  it('takes the files picked in a cut post as they are, which does not count as whole', async () => {
    const h = await start({ settings: quiet });
    await h.create({ kind: 'posts', posts: [{ post: listed('1'), fileIndexes: [1] }] });
    await h.finish();
    expect(h.client.getPost).not.toHaveBeenCalled();
    expect(h.postRecords[0]).not.toHaveProperty('whole');
  });

  it('says so when a post cannot be read, and Retry reads it', async () => {
    const h = await start({ settings: { saveMetadata: true } });
    h.lists(listed('1'));
    h.client.getPost.mockRejectedValueOnce(new Error('HTTP 503'));
    const job = await h.create(creator);
    // Not the start of its text from the list, as if that were all.
    expect(job).toMatchObject({ status: 'failed', error: 'HTTP 503' });
    expect(job.items).toEqual([expect.objectContaining({ kind: 'post', status: 'failed' })]);
    expect(h.downloads.all).toHaveLength(0);
    h.client.getPost.mockResolvedValue(whole('1'));
    await h.engine.act(job.id, 'retry');
    await settle();
    await h.finish();
    await h.finish();
    expect(job.status).toBe('done');
    expect(h.recorded).toEqual(expect.arrayContaining([H('a'), H('b')]));
  });

  it('takes a post that is gone as the list still has it, and counts it as not saved', async () => {
    const h = await start({ settings: { saveMetadata: true } });
    h.lists(listed('1'));
    h.client.getPost.mockRejectedValue(Object.assign(new Error('HTTP 404'), { notFound: true }));
    const job = await h.create(creator);
    expect(labels(job)).toContain('a.png');
    await h.finish();
    expect(job.status).toBe('done');
    expect(h.recorded).toContain(H('a'));
    expect(h.postRecords).toEqual([]);
  });

  it('writes no texts anew from the list for a post saved whole', async () => {
    const h = await start({
      known: [H('a')],
      whole: ['patreon@kemono:7:1'],
      settings: { conflictAction: 'overwrite' },
    });
    const video = file('a', 'v.mp4', { server: undefined });
    h.lists(listed('1', [video]));
    const job = await h.create({ ...creator, options: { thumbnailsOnly: true } } as JobRequest);
    expect(job.items.filter((i) => i.kind === 'text')).toEqual([]);
  });

  describe('many of them', () => {
    const ids = Array.from({ length: 60 }, (_, i) => String(i + 1));
    /** Answers one look-up after the other, when told to. */
    async function slowly(h: Awaited<ReturnType<typeof start>>) {
      const asked: string[] = [];
      const waits: Array<() => void> = [];
      h.client.getPost.mockImplementation(async (...args: unknown[]) => {
        const [, , id, signal] = args as [string, string, string, AbortSignal];
        asked.push(id);
        await new Promise<void>((done, failed) => {
          waits.push(done);
          signal.addEventListener('abort', () => failed(signal.reason as Error));
        });
        return whole(id, []);
      });
      const answer = async (times: number) => {
        for (let i = 0; i < times; i++) {
          waits.shift()?.();
          await settle();
        }
      };
      return { asked, answer };
    }

    it('says how far it is, and goes on where it was after a break', async () => {
      const h = await start({ settings: quiet });
      h.lists(...ids.map((id) => listed(id, [])));
      const { asked, answer } = await slowly(h);
      const job = await h.create({ ...creator, options: { saveContent: 'txt' } } as JobRequest);
      await answer(30);
      expect(h.engine.list()[0]!.scan).toMatchObject({ read: 30, toRead: 60 });
      await h.engine.act(job.id, 'pause');
      await settle();
      expect(job.refs).toHaveLength(30);
      asked.length = 0;
      await h.engine.act(job.id, 'resume');
      await settle();
      // (One more: the look-up that was broken off.)
      await answer(31);
      expect(asked).toEqual(ids.slice(30));
      expect(h.client.getAllCreatorPosts).toHaveBeenCalledTimes(1);
      expect(job.refs).toHaveLength(60);
      expect(job.status).not.toBe('resolving');
      expect(job).not.toHaveProperty('request');
    });

    it('goes on where it was after a restart', async () => {
      const before = await start({ settings: quiet });
      before.lists(...ids.map((id) => listed(id, [])));
      const first = await slowly(before);
      await before.create({ ...creator, options: { saveContent: 'txt' } } as JobRequest);
      await first.answer(30);
      await vi.advanceTimersByTimeAsync(5000);
      const saved = structuredClone(before.saved());

      // The browser closed here; a new worker reads what was saved.
      const after = createHarness({ settings: quiet, saved });
      const { asked, answer } = await slowly(after as Awaited<ReturnType<typeof start>>);
      await after.engine.init();
      await settle();
      await answer(36);
      // What was saved with the last 25 is not asked for again.
      expect(asked).toEqual(ids.slice(25));
      expect(after.client.getAllCreatorPosts).not.toHaveBeenCalled();
      expect(after.engine.list()[0]).toMatchObject({
        status: expect.not.stringMatching('resolving'),
      });
      expect(after.engine.get(saved[0]!.id)!.refs).toHaveLength(60);
    });

    it('goes on with posts named by their numbers, too', async () => {
      const h = await start({ settings: quiet });
      const { asked, answer } = await slowly(h);
      const job = await h.create({ kind: 'refs', refs: refs(...ids) });
      await answer(10);
      await h.engine.act(job.id, 'pause');
      await settle();
      expect(job.request).toMatchObject({ kind: 'refs', title: '60 posts' });
      asked.length = 0;
      await h.engine.act(job.id, 'resume');
      await settle();
      await answer(51);
      expect(asked).toEqual(ids.slice(10));
      expect(job).toMatchObject({ title: '60 posts', postCount: 60 });
    });

    it('is still without a title when paused before the first is there', async () => {
      const h = await start({ settings: quiet });
      const { answer } = await slowly(h);
      const job = await h.create({ kind: 'refs', refs: refs('1') });
      await h.engine.act(job.id, 'pause');
      await settle();
      await h.engine.act(job.id, 'resume');
      await settle();
      await answer(2);
      expect(job.title).toBe('P1');
    });

    it('keeps nothing of a look-up that is cancelled', async () => {
      const h = await start({ settings: quiet });
      const { answer } = await slowly(h);
      const job = await h.create({
        kind: 'refs',
        refs: refs(...ids),
        picks: { 'patreon:7:1': [1] },
      });
      await answer(3);
      await h.engine.act(job.id, 'cancel');
      await settle();
      expect(job).toMatchObject({ status: 'cancelled', items: [], refs: [] });
    });

    it('calls a download of one post without a title by its number', async () => {
      const h = await start({ settings: quiet, posts: [{ ...post('5', []), title: '' }] });
      expect((await h.create({ kind: 'refs', refs: refs('5') })).title).toBe('5');
    });

    it('does not ask one by one while the site is down', async () => {
      const h = await start({ settings: quiet });
      h.lists(...ids.map((id) => listed(id, [])));
      h.client.getPost.mockRejectedValue(new Error('HTTP 503'));
      const job = await h.create({ ...creator, options: { saveContent: 'txt' } } as JobRequest);
      expect(h.client.getPost).toHaveBeenCalledTimes(5);
      expect(job.items).toHaveLength(60);
      expect(job.items.every((i) => i.status === 'failed')).toBe(true);
    });
  });

  it('asks nothing more of a post that is saved whole already', async () => {
    const h = await start({
      posts: [whole('1')],
      known: [H('a')],
      whole: ['patreon@kemono:7:1'],
      settings: { saveMetadata: true },
    });
    h.lists(listed('1'));
    const job = await h.create(creator);
    expect(h.client.getPost).not.toHaveBeenCalled();
    // Nothing is written from the text the list has of it.
    expect(job.items).toEqual([
      expect.objectContaining({ label: 'a.png', status: 'skipped', skipReason: 'duplicate' }),
    ]);
    expect(h.postRecords).toEqual([
      expect.objectContaining({ whole: expect.objectContaining({ hashes: [H('a')] }) }),
    ]);
  });

  const cases: Array<[string, HarnessOptions & { again?: boolean }]> = [
    ['only a list saved before, as in 1.3.0', { known: [H('a')] }],
    ['a file is not there', { whole: ['patreon@kemono:7:1'] }],
    [
      'a picture in its text is not there',
      { known: [H('a')], whole: ['patreon@kemono:7:1'], took: { hashes: [H('a'), H('b')] } },
    ],
    [
      'only some kinds of files were taken before',
      { known: [H('a')], whole: ['patreon@kemono:7:1'], took: { took: ['video', 'text'] } },
    ],
    ['downloading again', { known: [H('a')], whole: ['patreon@kemono:7:1'], again: true }],
  ];
  it.each(cases)('reads it again when %s', async (_, { again, ...given }) => {
    const h = await start({
      posts: [whole('1')],
      ...given,
      settings: { skipDownloaded: !again },
    });
    h.lists(listed('1'));
    await h.create(creator);
    expect(h.client.getPost).toHaveBeenCalledTimes(1);
  });

  it('reads again a post whose list leaves files out, saved whole or not', async () => {
    const h = await start({
      posts: [whole('1')],
      known: [H('a')],
      whole: ['patreon@kemono:7:1'],
    });
    h.lists({ ...listed('1'), incomplete: true });
    await h.create(creator);
    expect(h.client.getPost).toHaveBeenCalledTimes(1);
  });

  it.each(['wholePosts', 'knownHashes'])(
    'reads them when the history cannot be asked: %s',
    async (broken) => {
      const h = createHarness({ posts: [whole('1')] });
      const closed = async (): Promise<never> => {
        throw new Error('closed');
      };
      const history = {
        knownHashes: async () => new Set<string>(),
        wholePosts: async (keys: string[]) =>
          new Map(
            keys.map((k) => [
              k,
              {
                hashes: [],
                took: ['image', 'video', 'audio', 'archive', 'document', 'other', 'text', 'links'],
              },
            ]),
          ),
        savedTexts: async () => new Map<string, string[]>(),
        record: async () => undefined,
        add: async () => undefined,
        [broken]: closed,
      };
      const second = createHarness({ deps: { client: h.client as never, history } });
      h.client.getAllCreatorPosts.mockImplementation(async () => [listed('1')]);
      await second.engine.init();
      await second.engine.create(creator);
      await settle();
      expect(h.client.getPost).toHaveBeenCalledTimes(1);
    },
  );

  it('stops reading them when paused, and goes on when resumed', async () => {
    const h = await start({ posts: [whole('1')] });
    h.lists(listed('1'));
    h.client.getPost.mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise<Post>((_, reject) => {
          const signal = args[3] as AbortSignal;
          signal.addEventListener('abort', () => reject(signal.reason as Error));
        }),
    );
    const job = await h.create(creator);
    await h.engine.act(job.id, 'pause');
    await settle();
    expect(job).toMatchObject({ status: 'paused', items: [] });
    await h.engine.act(job.id, 'resume');
    await settle();
    expect(labels(job)).toContain('links.txt');
  });
});

describe('posts that cannot be read', () => {
  const one = post('1', [file('a', 'a.png')], { content: '<p>hi</p>' });
  const two = post('2', [file('c', 'c.png')], { content: '<p>ho</p>' });

  it('are failed items, named with the reason, that Retry reads', async () => {
    const h = await start({ settings: { saveContent: 'txt', saveLinks: false }, posts: [one] });
    const job = await h.create({ kind: 'refs', refs: refs('1', '2', '2') });
    await h.finish();
    expect(job.status).toBe('done');
    expect(job.postCount).toBe(2);
    expect(h.history[0]).toMatchObject({
      files: { done: 2, failed: 1, skipped: 0 },
      errors: ['#2: HTTP 404 2'],
      refs: refs('1', '2'),
    });

    h.client.getPost.mockResolvedValueOnce(two);
    await h.engine.act(job.id, 'retry');
    await settle();
    await h.finish();
    expect(labels(job)).toEqual(['a.png', 'content.txt', 'c.png', 'content.txt']);
    expect(job).toMatchObject({ status: 'done', postCount: 2, refs: refs('1', '2') });
    expect(h.history[1]).toMatchObject({ files: { done: 4, failed: 0, skipped: 0 }, errors: [] });
  });

  it('name the job after the creator once one can be read', async () => {
    const h = await start({ settings: quiet });
    const job = await h.create({ kind: 'refs', refs: refs('1') });
    expect(job.status).toBe('failed');
    job.creator = null;
    h.client.getPost.mockResolvedValueOnce(one);
    await h.engine.act(job.id, 'retry');
    await settle();
    expect(job.creator).toMatchObject({ name: 'Histy' });
  });

  it('are tried again by themselves, unless the site does not have them', async () => {
    const h = await start({ settings: { ...quiet, maxRetries: 0 } });
    h.client.getPost.mockRejectedValueOnce(
      Object.assign(new Error('HTTP 404'), { notFound: true }),
    );
    const job = await h.create({ kind: 'refs', refs: refs('1', '2') });
    expect(job.items.map((i) => i.gone)).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(1000);
    h.client.getPost.mockClear();
    expect(h.engine.autoRetry(1000, 3)).toBe(1);
    await settle();
    expect(h.client.getPost.mock.calls.map((c) => c[2])).toEqual(['2']);
    expect(job.items.find((i) => i.post.postId === '2')).toMatchObject({ status: 'failed' });
  });

  it('are remembered as gone when a second read says so', async () => {
    const h = await start({ settings: quiet });
    const job = await h.create({ kind: 'refs', refs: refs('1') });
    h.client.getPost.mockRejectedValueOnce(
      Object.assign(new Error('HTTP 404'), { notFound: true }),
    );
    await h.engine.act(job.id, 'retry');
    await settle();
    expect(job.items[0]).toMatchObject({ status: 'failed', gone: true, error: 'HTTP 404' });
    expect(job.status).toBe('failed');
  });

  it('say what was thrown, whatever it was', async () => {
    const h = await start({ settings: quiet });
    h.client.getPost.mockRejectedValueOnce('the line went dead');
    const job = await h.create({ kind: 'refs', refs: refs('1') });
    expect(job.items[0]).toMatchObject({ error: 'the line went dead' });
  });

  it('keep the files picked in them', async () => {
    const h = await start({ settings: quiet });
    const both = post('1', [file('a', 'a.png'), file('c', 'c.png')]);
    const job = await h.create({
      kind: 'refs',
      refs: refs('1'),
      picks: { 'patreon:7:1': [2] },
    });
    h.client.getPost.mockResolvedValueOnce(both);
    await h.engine.act(job.id, 'retry');
    await settle();
    expect(labels(job)).toEqual(['c.png']);
  });
});

describe('what counts as downloaded', () => {
  const two = post('1', [file('a', 'a.png'), file('c', 'c.png')], { content: '<p>hi</p>' });

  it('leaves out a post of which a file failed', async () => {
    const h = await start({ settings: { thumbnailFallback: false, maxRetries: 0 } });
    await h.create(posts(two));
    for (const d of h.downloads.running) h.downloads.fail(d.id, 'SERVER_FORBIDDEN');
    await settle();
    await h.finish();
    expect(h.postRecords).toEqual([]);
  });

  it('takes it once all of it is saved, on a second try too', async () => {
    const h = await start({ settings: { ...quiet, thumbnailFallback: false, maxRetries: 0 } });
    const job = await h.create(posts(two));
    h.downloads.fail(1, 'SERVER_FORBIDDEN');
    await settle();
    await h.finish();
    expect(h.postRecords).toEqual([]);
    await h.engine.act(job.id, 'retry');
    await settle();
    await h.finish();
    expect(h.postRecords).toContainEqual(
      expect.objectContaining({ key: 'patreon:7:1', whole: expect.anything() }),
    );
  });

  it('waits for a duplicate of a file that so far only got its thumbnail', async () => {
    const h = await start({ settings: { ...quiet, concurrency: 1, maxRetries: 0 } });
    h.statusOf.mockResolvedValue(404);
    const job = await h.create({
      kind: 'posts',
      posts: [{ post: post('1', [file('a', 'a.png')]) }, { post: post('2', [file('a', 'a.png')]) }],
    });
    h.downloads.fail(1, 'SERVER_BAD_CONTENT');
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    await h.finish();
    expect(job.status).toBe('done');
    expect(job.items[0]).toMatchObject({ status: 'done', fallback: true });
    expect(h.postRecords.map((p) => p.key)).not.toContain('patreon:7:2');
  });

  it('waits for the file a duplicate stands for', async () => {
    const h = await start({
      settings: { ...quiet, thumbnailFallback: false, maxRetries: 0, concurrency: 1 },
    });
    const other = post('2', [file('a', 'a.png')]);
    const job = await h.create({ kind: 'posts', posts: [{ post: two }, { post: other }] });
    h.downloads.fail(1, 'SERVER_FORBIDDEN');
    await settle();
    await h.finish();
    expect(job.status).toBe('done');
    expect(h.postRecords).toEqual([]);
  });

  it('takes a post whose every file another download saved', async () => {
    const h = await start({ settings: quiet, known: [H('a'), H('c')] });
    const job = await h.create(posts(two));
    expect(job.status).toBe('done');
    expect(h.postRecords).toEqual([expect.objectContaining({ key: 'patreon:7:1' })]);
  });

  it('does not count a post of which a thumbnail stands in for a file', async () => {
    const h = await start({ settings: { ...quiet, maxRetries: 0 } });
    // Asked for thumbnails only.
    await h.create(posts(post('1', [file('a', 'a.png')]), { thumbnailsOnly: true }));
    await h.finish();
    // The server is in trouble: the file can still be had later.
    await h.create(posts(post('2', [file('b', 'b.png')])));
    h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_FORBIDDEN');
    await settle();
    await h.finish();
    expect(h.engine.list().map((j) => j.status)).toEqual(['done', 'done']);
    expect(h.postRecords).toEqual([]);
    // It is gone for good: the thumbnail is all there is.
    h.statusOf.mockResolvedValue(404);
    await h.create(posts(post('3', [file('c', 'c.png')])));
    h.downloads.fail(h.downloads.running[0]!.id, 'SERVER_BAD_CONTENT');
    await settle();
    await h.finish();
    expect(new Set(h.postRecords.map((p) => p.key))).toEqual(new Set(['patreon:7:3']));
  });

  it('remembers what was taken of a post, and nothing of some picked files', async () => {
    const settings = {
      saveContent: 'both' as const,
      saveLinks: true,
      saveMetadata: true,
      saveComments: true,
    };
    const h = await start({ settings, posts: [whole('1')] });
    await h.create(posts(whole('1')));
    await h.finish();
    await h.finish();
    expect(h.postRecords.at(-1)!.whole).toEqual({
      hashes: [H('a'), H('b')],
      took: expect.arrayContaining(['image', 'text', 'html', 'links', 'metadata', 'comments']),
    });
    await h.create({
      kind: 'refs',
      refs: [{ service: 'patreon@kemono', creatorId: '7', postId: '1' }],
      picks: { 'patreon@kemono:7:1': [1] },
      options: { skipDownloaded: false },
    });
    await h.finish();
    await h.finish();
    expect(h.postRecords.at(-1)).not.toHaveProperty('whole');
  });

  it('does not take the download of another file for its own after a restart', async () => {
    const saved = (id: string) => ({
      id,
      createdAt: 1,
      title: id,
      subtitle: '',
      creator: null,
      status: 'running' as const,
      options: { ...DEFAULT_JOB_OPTIONS, saveContent: 'none' as const },
      postCount: 1,
      refs: refs(id),
      items: [
        {
          id: `${id}:1`,
          kind: 'file' as const,
          post: refs(id)[0]!,
          label: 'a.png',
          path: 'Pawchive/a.png',
          status: 'active' as const,
          attempts: 0,
          bytes: 0,
          totalBytes: 0,
          downloadId: 1,
          hash: H('a'),
          category: 'image' as const,
          source: { url: 'https://n1.pawchive.pw/a.png', relay: false, path: '', name: 'a.png' },
          thumbnail: null,
        },
      ],
    });
    // (Firefox counts anew: number 1 is something else by now.)
    const h = createHarness({ saved: [saved('1') as never] });
    await h.downloads.port.start({ url: 'x', filename: 'x' });
    const get = h.downloads.port.get.bind(h.downloads.port);
    h.downloads.port.get = async (id: number) => {
      const found = await get(id);
      return found && id === 1
        ? { ...found, state: 'complete', filename: '/home/me/other.zip' }
        : found;
    };
    await h.engine.init();
    await settle();
    expect(h.recorded).toEqual([]);
    expect(h.downloads.all.length).toBe(2);
  });

  it('has nothing to try again in a job without failures, or one looking up', async () => {
    const h = await start({ settings: quiet, posts: [post('1', [file('a', 'a.png')])] });
    const job = await h.create(posts(post('1', [file('a', 'a.png')])));
    await h.finish();
    await h.engine.act(job.id, 'retry');
    expect(job.status).toBe('done');
    h.client.getPost.mockImplementation(() => new Promise<Post>(() => undefined));
    const looking = await h.create({ kind: 'refs', refs: refs('1') });
    await h.engine.act(looking.id, 'retry');
    expect(looking.status).toBe('resolving');
    expect(h.client.getPost).toHaveBeenCalledTimes(1);
  });

  it('does not count a thumbnail for the file, whichever way it was chosen', async () => {
    const preview = post('2', [file('c', 'c.png', { preview_only: true })]);
    const h = await start({ settings: { ...quiet, previewOnly: 'thumbnail' } });
    await h.create(posts(post('1', [file('a', 'a.png')]), { thumbnailsOnly: true }));
    await h.finish();
    await h.create(posts(preview));
    await h.finish();
    await h.create(posts(post('3', [file('a', 'a.png')]), { thumbnailsOnly: true, mode: 'zip' }));
    await h.finish();
    expect(h.downloads.all.length).toBeGreaterThan(2);
    expect(h.recorded).toEqual([]);
  });

  it('asks another site for a file one site lost', async () => {
    const h = await start({ settings: { ...quiet, thumbnailFallback: false } });
    h.statusOf.mockResolvedValue(404);
    await h.create(posts(post('1', [file('a', 'a.png')])));
    h.downloads.fail(1, 'SERVER_BAD_CONTENT');
    await vi.advanceTimersByTimeAsync(100);
    const job = await h.create(
      posts(post('5', [file('a', 'a.png', { server: undefined })], {}, 'kemono')),
    );
    expect(h.downloads.all).toHaveLength(2);
    expect(job.items[0]!.status).toBe('active');
  });
});

describe('archives', () => {
  const zipped = { ...quiet, downloadMode: 'zip' as const };
  const one = post('1', [file('a', 'a.png'), file('c', 'c.png')], { content: '<p>hi</p>' });

  it('are remembered by their download, so a deleted one counts as not there', async () => {
    const h = await start({ settings: zipped });
    h.zip.run.mockImplementation((async () => ({
      parts: [
        { url: 'blob:1', size: 1, names: ['01_a.png'], revoke: () => undefined },
        { url: 'blob:2', size: 1, names: ['02_c.png'], revoke: () => undefined },
      ],
      failed: [],
      deferred: [],
    })) as never);
    await h.create(posts(one));
    await h.finish();
    await h.finish();
    expect(h.records.map((r) => r.zipDownloadId)).toEqual([1, 2]);
    expect(h.records[0]).not.toHaveProperty('downloadId');
    // The user deletes the second part.
    const there = presenceFrom(
      h.records,
      new Map([
        [1, { there: true }],
        [2, { there: false }],
      ]),
    );
    expect([...there]).toEqual([H('a')]);
  });

  it('are not made of the texts alone when the files failed; Retry fills them', async () => {
    const h = await start({ settings: { saveContent: 'txt', downloadMode: 'zip', maxRetries: 0 } });
    const revoke = vi.fn();
    h.zip.run.mockResolvedValueOnce({
      parts: [{ url: 'blob:texts', size: 1, revoke }],
      failed: [
        { name: '01_a.png', error: 'Failed to fetch' },
        { name: '02_c.png', error: 'HTTP 404' },
      ],
      deferred: [],
    });
    const job = await h.create(posts(one));
    expect(job.items).toEqual([
      expect.objectContaining({ kind: 'zip', status: 'failed', error: 'Failed to fetch' }),
    ]);
    expect(h.downloads.all).toEqual([]);
    expect(revoke).toHaveBeenCalled();
    await h.engine.act(job.id, 'retry');
    await settle();
    await h.finish();
    expect(job.status).toBe('done');
    // The missing one is asked for again, now that the user wants it.
    const spec = (h.zip.run.mock.calls[1] as unknown as [{ entries: unknown[] }])[0];
    expect(spec.entries).toHaveLength(3);
  });

  it('keep a temporary link renewable for a file too large for them', async () => {
    const page =
      '<a href="https://t4.pawchive.pw/f/1/big.zip?e=9999999999&s=x" download="big.zip">b</a>';
    const h = await start({ settings: zipped, relay: parseRelayLinks(page) });
    h.zip.run.mockImplementation(async () => ({
      parts: [],
      failed: [],
      deferred: [{ name: '01_big.zip', url: 'https://t4.pawchive.pw/f/1/old', size: 4e8 }],
    }));
    const job = await h.create(posts(post('1', [file('a', 'big.zip', { preview_only: true })])));
    const extra = job.items.find((i) => i.kind === 'file');
    expect(extra).toMatchObject({ source: { relay: true } });
    expect(h.downloads.all[0]!.url).toContain('e=9999999999');
  });

  it('do not let the files beside them grow too long a path', async () => {
    const long = 'x'.repeat(150);
    const h = await start({ settings: zipped });
    h.zip.run.mockImplementation((async (spec: { entries: Array<{ name: string }> }) => ({
      parts: [],
      failed: [],
      deferred: [{ name: spec.entries[0]!.name, url: 'https://n1.pawchive.pw/data/x', size: 4e8 }],
    })) as never);
    const job = await h.create(
      posts(post('1', [file('a', `${long}.png`)], { title: long }), {
        folderTemplate: '{creator}/{title}',
        archiveTemplate: '{title}',
      }),
    );
    const extra = job.items.find((i) => i.kind === 'file')!;
    expect(extra.path.length).toBeLessThanOrEqual(240);
  });
});

describe('a job that is cancelled or lost', () => {
  const one = post('1', [file('a', 'a.png')]);

  it('takes a dialog cancelled in Firefox for a cancel', async () => {
    const h = await start({ settings: { ...quiet, conflictAction: 'prompt' } });
    h.downloads.failStart = 'Download canceled by the user';
    const job = await h.create(posts(one));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.downloads.port.start).toHaveBeenCalledTimes(1);
    expect(job.items[0]!.status).toBe('cancelled');
    expect(job.status).toBe('cancelled');
    expect(h.history[0]!.status).toBe('cancelled');
  });

  it('is cancelled when what did not get cancelled was only skipped', async () => {
    const h = await start({ settings: quiet, known: [H('c')] });
    const job = await h.create(posts(post('1', [file('a', 'a.png'), file('c', 'c.png')])));
    h.downloads.fail(1, 'USER_CANCELED');
    await settle();
    expect(job.status).toBe('cancelled');
  });

  it('is saved as soon as it is queued', async () => {
    const h = await start({ settings: quiet });
    await h.engine.create(posts(one));
    expect(h.saved()).toHaveLength(1);
  });

  it('keeps what was asked for and picked, for "Download again"', async () => {
    const h = await start({ settings: quiet });
    const both = post('1', [file('a', 'a.png'), file('c', 'c.png')]);
    await h.create({
      kind: 'posts',
      posts: [{ post: both, fileIndexes: [2] }, { post: post('2', [file('d', 'd.png')]) }],
      options: { saveContent: 'none', mode: 'individual' },
    });
    await h.finish();
    expect(h.history[0]).toMatchObject({
      asked: { saveContent: 'none', mode: 'individual' },
      picks: { 'patreon:7:1': [2] },
    });
    await h.create({ kind: 'refs', refs: refs('3') });
    expect(h.history[1]).not.toHaveProperty('asked');
    expect(h.history[1]).not.toHaveProperty('picks');
  });
});

describe('a queue written by 1.3.0', () => {
  it('goes on, and records what it saves', async () => {
    const item = {
      id: '1:1',
      kind: 'file' as const,
      post: { service: 'patreon', creatorId: '7', postId: '1' },
      label: 'a.png',
      path: 'Pawchive/a.png',
      status: 'active' as const,
      attempts: 0,
      bytes: 0,
      totalBytes: 0,
      downloadId: 90,
      source: {
        url: 'https://n1.pawchive.pw/data/a.png',
        relay: false,
        path: '/a.png',
        name: 'a.png',
      },
      hash: H('a'),
      category: 'image' as const,
    };
    // As 1.3.0 saved a job: none of the fields added since.
    const saved: Job = {
      id: 'old',
      createdAt: 1,
      title: 'Old',
      subtitle: '',
      creator: null,
      status: 'running',
      options: DEFAULT_JOB_OPTIONS,
      postCount: 1,
      items: [item],
      refs: refs('1'),
    };
    const h = await start({ saved: [saved] });
    await settle();
    await h.finish();
    expect(h.engine.get('old')!.status).toBe('done');
    expect(h.records).toEqual([expect.objectContaining({ hash: H('a'), downloadId: 1 })]);
    expect(h.postRecords).toContainEqual(
      expect.objectContaining({ key: 'patreon:7:1', whole: expect.anything() }),
    );
    expect(h.history[0]).not.toHaveProperty('asked');
  });
});

describe('the texts of a post whose files are there', () => {
  const text = post('1', [file('a', 'a.png')], {
    content: 'See https://mega.nz/folder/abc#key',
  });

  it('are saved when they were turned on only now, and then count as saved', async () => {
    const h = await start({ remembers: true });
    await h.create(posts(text, quiet));
    await h.finish();
    expect(h.postRecords[0]).toMatchObject({ key: 'patreon:7:1', texts: [] });
    const again = await h.create(posts(text));
    expect(labels(again)).toEqual(['a.png', 'content.txt', 'links.txt']);
    await h.finish();
    await h.finish();
    expect(h.postRecords.at(-1)!.texts).toEqual(['text', 'links']);
    expect(labels(await h.create(posts(text)))).toEqual(['a.png']);
  });

  it('are saved the next time when they failed', async () => {
    const h = await start({ remembers: true, settings: { maxRetries: 0 } });
    const plain = post('1', [file('a', 'a.png')], { content: 'Words' });
    await h.create(posts(plain));
    for (const d of [...h.downloads.running])
      if (d.filename.endsWith('.txt')) h.downloads.fail(d.id, 'FILE_FAILED');
      else h.downloads.finish(d.id);
    await settle();
    expect(h.postRecords).toEqual([]);
    h.engine.clearFinished();
    const again = await h.create(posts(plain));
    expect(again.items.map((i) => [i.label, i.status])).toEqual([
      ['a.png', 'skipped'],
      ['content.txt', 'active'],
    ]);
  });

  it('are written again when it cannot be told', async () => {
    const h = await start({
      known: [H('a')],
      deps: {
        history: {
          knownHashes: async () => new Set([H('a')]),
          wholePosts: async () => new Map(),
          savedTexts: () => Promise.reject(new Error('closed')),
          record: async () => undefined,
          add: async () => undefined,
        },
      },
    });
    const plain = post('1', [file('a', 'a.png')], { content: 'Words' });
    expect(labels(await h.create(posts(plain)))).toEqual(['a.png', 'content.txt']);
  });
});

describe('one post in two downloads at a time', () => {
  const one = post('1', [file('a', 'a.png'), file('c', 'c.png')], { content: 'Words' });
  const names = (h: Awaited<ReturnType<typeof start>>) =>
    h.downloads.all.map((d) => d.filename.split('/').at(-1));
  /** The post by itself, and then with its creator. */
  const twice = async (options: HarnessOptions = {}, extra: object = {}) => {
    const h = await start({ posts: [one], remembers: true, ...options });
    await h.create({ kind: 'refs', refs: refs('1') });
    const creators = await h.create({
      kind: 'creator',
      service: 'patreon',
      creatorId: '7',
      options: extra,
    });
    return { h, creators };
  };

  it('is saved once: the other waits, and finds it there', async () => {
    const { h, creators } = await twice({ settings: { concurrency: 5 } });
    expect(names(h).toSorted()).toEqual(['01_a.png', '02_c.png', 'content.txt']);
    expect(creators.items.map((i) => i.status)).toEqual(['pending', 'pending', 'pending']);
    await h.finish();
    await h.finish();
    expect(names(h)).toHaveLength(3);
    expect(creators.status).toBe('done');
    expect(creators.items.map((i) => i.skipReason)).toEqual([
      'duplicate',
      'duplicate',
      'duplicate',
    ]);
  });

  it('is one archive, too', async () => {
    const { h, creators } = await twice({ settings: { downloadMode: 'zip' } });
    await h.finish();
    await h.finish();
    expect(names(h)).toHaveLength(1);
    expect(creators.items[0]).toMatchObject({ kind: 'zip', skipReason: 'duplicate' });
    expect(h.postRecords.at(-1)!.key).toBe('patreon:7:1');
  });

  it('is known to be there when the browser stopped the worker in between', async () => {
    const { h, creators } = await twice({ settings: { downloadMode: 'zip' } });
    await h.engine.act(creators.id, 'pause');
    await h.finish();
    const jobs = h.engine.list().map((job) => structuredClone(h.engine.get(job.id)!));
    const next = await start({
      saved: jobs,
      known: [H('a'), H('c')],
      whole: ['patreon:7:1'],
    });
    await next.engine.act(creators.id, 'resume');
    await settle();
    expect(next.downloads.all).toEqual([]);
    expect(next.engine.get(creators.id)!.items[0]!.skipReason).toBe('duplicate');
  });

  it('is an archive of its own with a file nobody knows the content of', async () => {
    const odd = { ...file('b', 'b.png'), path: '/odd/b.png' };
    const h = await start({
      posts: [post('1', [file('a', 'a.png'), odd])],
      remembers: true,
      settings: { downloadMode: 'zip' },
    });
    const both = post('1', [file('a', 'a.png'), odd]);
    await h.create({ kind: 'posts', posts: [{ post: both, fileIndexes: [both.files[0]!.index] }] });
    await h.create({ kind: 'creator', service: 'patreon', creatorId: '7' });
    await h.finish();
    await h.finish();
    expect(names(h)).toHaveLength(2);
  });

  it('is taken by the other where the first had no text, or failed', async () => {
    const h = await start({ posts: [one], remembers: true, settings: { maxRetries: 0 } });
    await h.create({ kind: 'refs', refs: refs('1'), options: quiet });
    const full = await h.create({ kind: 'creator', service: 'patreon', creatorId: '7' });
    const [first, second] = h.downloads.running;
    h.downloads.finish(first!.id);
    h.downloads.fail(second!.id, 'FILE_FAILED');
    await settle();
    await h.finish();
    await h.finish();
    expect(names(h).toSorted()).toEqual(['01_a.png', '02_c.png', '02_c.png', 'content.txt']);
    expect(full.items.map((i) => i.skipReason ?? i.status)).toEqual(['duplicate', 'done', 'done']);
  });

  it('is saved by both where it was asked for on purpose', async () => {
    const { h } = await twice({}, { skipDownloaded: false });
    for (let i = 0; i < 3; i++) await h.finish();
    expect(names(h)).toHaveLength(6);
  });

  it('is saved again where it was deleted since, or the records cannot be read', async () => {
    const closed = () => Promise.reject(new Error('closed'));
    /** How many files come, when only these files and texts are found to be there. */
    const come = async (there: () => Promise<Set<string>>, texts: () => Promise<never>) => {
      let planned = false;
      const { h } = await twice({
        deps: {
          history: {
            knownHashes: () => (planned ? there() : Promise.resolve(new Set<string>())),
            wholePosts: async () => new Map(),
            savedTexts: texts,
            record: async () => undefined,
            add: async () => undefined,
          },
        },
      });
      planned = true;
      for (let i = 0; i < 4; i++) await h.finish();
      return names(h);
    };
    expect(await come(async () => new Set(), closed)).toHaveLength(6);
    expect(await come(closed, closed)).toHaveLength(6);
    // The files are there; of the text nobody knows.
    const text = await come(async () => new Set([H('a'), H('c')]), closed);
    expect(text.filter((name) => name === 'content.txt')).toHaveLength(2);
    expect(text).toHaveLength(4);
  });
});
