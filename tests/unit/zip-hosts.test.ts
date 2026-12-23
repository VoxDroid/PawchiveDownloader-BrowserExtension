import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { SiteLimiter } from '../../src/lib/net/limiter';
import type { OffscreenMessage } from '../../src/lib/messages';
import type { ZipSpec } from '../../src/lib/zip/builder';
import { localZipPort, offscreenZipPort, textObjectUrl } from '../../src/lib/zip/hosts';

const limiter = () => new SiteLimiter({ minIntervalMs: 0 });

const spec = (entries: ZipSpec['entries']): ZipSpec => ({
  entries,
  maxPartBytes: 1e9,
  separateOverBytes: 1e9,
  maxRetries: 1,
});

/** jsdom has no object URLs: these stand in and record what was made and let go. */
function fakeObjectUrls() {
  const blobs: Blob[] = [];
  const revoked: string[] = [];
  Object.assign(URL, {
    createObjectURL: (blob: Blob) => `blob:test/${blobs.push(blob)}`,
    revokeObjectURL: (url: string) => void revoked.push(url),
  });
  return { blobs, revoked };
}

const noObjectUrls = () =>
  Object.assign(URL, { createObjectURL: undefined, revokeObjectURL: undefined });

const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };

beforeEach(() => vi.useRealTimers());
afterEach(() => {
  Object.assign(URL, { createObjectURL: original.create, revokeObjectURL: original.revoke });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('text as a URL', () => {
  it('is an object URL where there is one, let go a minute after use', async () => {
    const urls = fakeObjectUrls();
    vi.useFakeTimers();
    const made = await textObjectUrl('héllo', 'text/plain');
    expect(made.url).toBe('blob:test/1');
    expect(urls.blobs[0]!.type).toBe('text/plain;charset=utf-8');
    expect(await urls.blobs[0]!.text()).toBe('héllo');
    made.revoke();
    expect(urls.revoked).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(urls.revoked).toEqual(['blob:test/1']);
  });

  it('is a data URL in a service worker, with nothing to let go', async () => {
    noObjectUrls();
    const made = await textObjectUrl('hi', 'text/plain');
    expect(made.url).toBe(`data:text/plain;charset=utf-8;base64,${btoa('hi')}`);
    expect(made.revoke()).toBeUndefined();
  });
});

describe('building the archive here (Firefox)', () => {
  it('fetches through the limiter, retries, and hands back object URLs', async () => {
    const urls = fakeObjectUrls();
    const answers = [
      new Response('busy', { status: 500 }),
      new Response(new TextEncoder().encode('picture')),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answers.shift()!),
    );
    const shared = limiter();
    const pace = vi.spyOn(shared, 'pace');
    const note = vi.spyOn(shared, 'note');
    vi.spyOn(shared, 'backoff').mockReturnValue(1);
    const progress = vi.fn();

    const result = await localZipPort(shared).run(
      spec([{ name: 'a.png', url: 'https://file.pawchive.pw/a.png', category: 'image' }]),
      { progress },
      new AbortController().signal,
    );

    expect(pace).toHaveBeenCalledTimes(2);
    expect(note.mock.calls.map((c) => c[1])).toEqual([500, 200]);
    expect(progress).toHaveBeenLastCalledWith(7);
    expect(result.failed).toEqual([]);
    expect(result.parts).toHaveLength(1);
    const [part] = result.parts;
    expect(part!.url).toBe('blob:test/1');
    expect(part!.size).toBe(urls.blobs[0]!.size);
    const files = unzipSync(new Uint8Array(await urls.blobs[0]!.arrayBuffer()));
    expect(strFromU8(files['a.png']!)).toBe('picture');

    vi.useFakeTimers();
    part!.revoke();
    vi.advanceTimersByTime(60_000);
    expect(urls.revoked).toEqual(['blob:test/1']);
  });
});

/** Chrome's offscreen API, with or without a document already there. */
function stubOffscreen(options: { exists?: boolean; contexts?: boolean } = {}) {
  const { exists = false, contexts = true } = options;
  const createDocument = vi.fn(async () => undefined);
  const hasDocument = vi.fn(async () => exists);
  const getContexts = vi.fn(async () => (exists ? [{}] : []));
  vi.stubGlobal('chrome', {
    offscreen: { createDocument, hasDocument },
    runtime: contexts ? { getContexts } : {},
  });
  return { createDocument, hasDocument, getContexts };
}

/** Records what is sent to the offscreen document and answers as told. */
function offscreenDocument(run: (runId: string) => Promise<unknown>) {
  const sent: OffscreenMessage[] = [];
  vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockImplementation((async (
    message: OffscreenMessage,
  ) => {
    sent.push(message);
    if (message.type === 'zip:run') return run(message.runId);
    // Telling it to cancel or let go must not fail the job when it is gone.
    throw new Error('No receiving end');
  }) as never);
  return sent;
}

const built = async () => ({
  ok: true,
  result: { parts: [{ url: 'blob:x/1', size: 3 }], failed: [], deferred: [] },
});

const nothing = { progress: () => undefined };

describe('building the archive in the offscreen document (Chrome)', () => {
  it('needs a browser with offscreen documents', async () => {
    vi.stubGlobal('chrome', { runtime: {} });
    await expect(
      offscreenZipPort(limiter()).run(spec([]), nothing, new AbortController().signal),
    ).rejects.toThrow('Offscreen documents are not supported');
  });

  it('opens the document once, sends the archive there and releases its parts', async () => {
    const offscreen = stubOffscreen();
    const sent = offscreenDocument(built);
    const port = offscreenZipPort(limiter());
    const signal = new AbortController().signal;
    const [first] = await Promise.all([
      port.run(spec([]), nothing, signal),
      port.run(spec([]), nothing, signal),
    ]);
    expect(offscreen.createDocument).toHaveBeenCalledTimes(1);
    expect(offscreen.hasDocument).not.toHaveBeenCalled();
    expect(sent.map((m) => m.type)).toEqual(['zip:run', 'zip:run']);
    expect(first.parts).toEqual([{ url: 'blob:x/1', size: 3, revoke: expect.any(Function) }]);

    vi.useFakeTimers();
    first.parts[0]!.revoke();
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent[2]).toEqual({ target: 'offscreen', type: 'zip:release', urls: ['blob:x/1'] });
  });

  it.each([
    ['its list of contexts', true],
    ['the older check', false],
  ])('leaves a document that is already open, found by %s', async (_, contexts) => {
    const offscreen = stubOffscreen({ exists: true, contexts });
    offscreenDocument(built);
    await offscreenZipPort(limiter()).run(spec([]), nothing, new AbortController().signal);
    expect(offscreen.createDocument).not.toHaveBeenCalled();
    expect(contexts ? offscreen.getContexts : offscreen.hasDocument).toHaveBeenCalled();
  });

  it('opens one where the browser cannot say whether there is one', async () => {
    const createDocument = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', { offscreen: { createDocument }, runtime: {} });
    offscreenDocument(built);
    await offscreenZipPort(limiter()).run(spec([]), nothing, new AbortController().signal);
    expect(createDocument).toHaveBeenCalledTimes(1);
  });

  it('answers the document while it works, and only about its own runs', async () => {
    stubOffscreen();
    const shared = limiter();
    const port = offscreenZipPort(shared);
    const url = 'https://file.pawchive.pw/a.png';
    const progress = vi.fn();
    const abort = new AbortController();
    const answers: unknown[] = [];
    const sent = offscreenDocument(async (runId) => {
      answers.push(await port.handle({ type: 'zip:pace', runId, url }));
      answers.push(
        await port.handle({ type: 'zip:note', runId, url, status: 429, retryAfter: '2' }),
      );
      answers.push(await port.handle({ type: 'zip:progress', runId, bytes: 42 }));
      answers.push(port.handle({ type: 'zip:progress', runId: 'another', bytes: 1 }));
      // Cancelled while the site is cooling down: the wait ends with "no".
      const waiting = port.handle({ type: 'zip:pace', runId, url });
      abort.abort();
      answers.push(await waiting);
      return { ok: false, error: 'stopped' };
    });
    await expect(port.run(spec([]), { progress }, abort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(answers).toEqual([true, expect.closeTo(2000, 0), true, undefined, false]);
    expect(progress).toHaveBeenCalledWith(42);
    expect(sent.map((m) => m.type)).toEqual(['zip:run', 'zip:cancel']);
  });

  it('passes on what went wrong there, and a cancel it reports', async () => {
    stubOffscreen();
    const replies = [
      { ok: false, error: 'disk full' },
      { ok: false, error: 'x', aborted: true },
    ];
    offscreenDocument(async () => replies.shift());
    const port = offscreenZipPort(limiter());
    const signal = new AbortController().signal;
    await expect(port.run(spec([]), nothing, signal)).rejects.toThrow('disk full');
    await expect(port.run(spec([]), nothing, signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
