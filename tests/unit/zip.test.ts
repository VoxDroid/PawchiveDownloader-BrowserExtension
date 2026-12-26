import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { buildZip, uniqueNames, type ZipCallbacks, type ZipSpec } from '../../src/lib/zip/builder';
import { textToDataUrl } from '../../src/lib/zip/hosts';

const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

function response(
  body: Uint8Array | null,
  status = 200,
  headers: Record<string, string> = {},
  chunk = 1000,
): Response {
  if (!body) return new Response(null, { status, headers });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < body.length; i += chunk) controller.enqueue(body.slice(i, i + chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Length': String(body.length), ...headers },
  });
}

function callbacks(
  routes: Record<string, Array<() => Response | Error>>,
): ZipCallbacks & { notes: number[] } {
  const notes: number[] = [];
  return {
    notes,
    fetch: vi.fn(async (input: RequestInfo | URL) => {
      const queue = routes[String(input)];
      const next = queue?.shift();
      if (!next) throw new TypeError(`no route for ${String(input)}`);
      const result = next();
      if (result instanceof Error) throw result;
      return result;
    }) as unknown as typeof fetch,
    pace: async () => undefined,
    note: (_url, status) => {
      notes.push(status);
      return status === 429 ? 1 : null;
    },
    backoff: () => 0,
    sleep: async () => undefined,
    progress: () => undefined,
  };
}

async function unzip(blob: Blob): Promise<Record<string, Uint8Array>> {
  return unzipSync(new Uint8Array(await blob.arrayBuffer()));
}

const spec = (entries: ZipSpec['entries'], extra: Partial<ZipSpec> = {}): ZipSpec => ({
  entries,
  maxPartBytes: 10_000_000,
  separateOverBytes: 5_000_000,
  maxRetries: 2,
  ...extra,
});

describe('buildZip', () => {
  it('takes no web page for a file, unless the file is one', async () => {
    const html = { 'Content-Type': 'text/html; charset=utf-8' };
    const cb = callbacks({
      'u:wall': Array.from({ length: 3 }, () => () => response(bytes(40), 200, html)),
      'u:once': [
        () => response(bytes(40), 200, html),
        () => response(bytes(50), 200, { 'Content-Type': 'image/png' }),
      ],
      'u:page': [() => response(bytes(60), 200, html)],
    });
    const result = await buildZip(
      spec([
        { name: 'wall.png', url: 'u:wall', category: 'image' },
        { name: 'once.png', url: 'u:once', category: 'image' },
        { name: 'page.HTML', url: 'u:page', category: 'document' },
      ]),
      cb,
      new AbortController().signal,
    );
    expect(result.failed).toEqual([
      { name: 'wall.png', error: 'The server sent a web page instead of the file' },
    ]);
    const files = await unzip(result.parts[0]!.blob);
    expect(Object.entries(files).map(([name, data]) => [name, data.length])).toEqual([
      ['once.png', 50],
      ['page.HTML', 60],
    ]);
  });

  it('stores files and text in one archive', async () => {
    const cb = callbacks({ 'https://n1.pawchive.pw/a': [() => response(bytes(2500, 1))] });
    const progress = vi.fn();
    const result = await buildZip(
      spec([
        { name: 'a.png', url: 'https://n1.pawchive.pw/a', category: 'image' },
        { name: 'content.txt', text: 'Hello Pawchive', category: 'text' },
      ]),
      { ...cb, progress },
      new AbortController().signal,
    );
    expect(result.parts).toHaveLength(1);
    expect(result.failed).toEqual([]);
    const files = await unzip(result.parts[0]!.blob);
    expect(Object.keys(files)).toEqual(['a.png', 'content.txt']);
    expect(files['a.png']).toEqual(bytes(2500, 1));
    expect(strFromU8(files['content.txt']!)).toBe('Hello Pawchive');
    expect(result.parts[0]!.size).toBe(result.parts[0]!.blob.size);
    expect(progress).toHaveBeenCalled();
  });

  it('splits into parts below the size limit', async () => {
    const cb = callbacks({
      'u:1': [() => response(bytes(3000, 1))],
      'u:2': [() => response(bytes(3000, 2))],
      'u:3': [() => response(bytes(3000, 3))],
    });
    const result = await buildZip(
      spec(
        [1, 2, 3].map((n) => ({ name: `${n}.bin`, url: `u:${n}`, category: 'image' as const })),
        { maxPartBytes: 7000 },
      ),
      cb,
      new AbortController().signal,
    );
    expect(result.parts.map((p) => p.names)).toEqual([['1.bin', '2.bin'], ['3.bin']]);
    for (const part of result.parts) expect(part.size).toBeLessThanOrEqual(7000);
    expect((await unzip(result.parts[1]!.blob))['3.bin']).toEqual(bytes(3000, 3));
  });

  it('hands back files too large for an archive', async () => {
    const cb = callbacks({
      'u:big': [() => response(bytes(6000))],
      'u:small': [() => response(bytes(10))],
    });
    const result = await buildZip(
      spec(
        [
          { name: 'big.mp4', url: 'u:big', category: 'video' },
          { name: 'small.png', url: 'u:small', category: 'image' },
        ],
        { separateOverBytes: 5000 },
      ),
      cb,
      new AbortController().signal,
    );
    expect(result.deferred).toEqual([{ name: 'big.mp4', url: 'u:big', size: 6000 }]);
    expect(result.parts[0]!.names).toEqual(['small.png']);
  });

  it('defers a file that turns out too large while streaming', async () => {
    const big = bytes(6000);
    const noLength = () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < big.length; i += 1000) controller.enqueue(big.slice(i, i + 1000));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };
    const cb = callbacks({
      'u:a': [() => response(bytes(100, 1)), () => response(bytes(100, 1))],
      'u:big': [noLength],
      'u:b': [() => response(bytes(100, 2))],
    });
    const result = await buildZip(
      spec(
        [
          { name: 'a.png', url: 'u:a', category: 'image' },
          { name: 'big.bin', url: 'u:big', category: 'other' },
          { name: 'b.png', url: 'u:b', category: 'image' },
        ],
        { separateOverBytes: 5000 },
      ),
      cb,
      new AbortController().signal,
    );
    expect(result.deferred.map((d) => d.name)).toEqual(['big.bin']);
    const names = result.parts.flatMap((p) => p.names);
    expect(names.sort()).toEqual(['a.png', 'b.png']);
    const files = Object.assign({}, ...(await Promise.all(result.parts.map((p) => unzip(p.blob)))));
    expect(files['a.png']).toEqual(bytes(100, 1));
  });

  it('retries server errors, waits out rate limits and reports what failed', async () => {
    const cb = callbacks({
      'u:flaky': [
        () => response(null, 502),
        () => response(null, 429, { 'Retry-After': '1' }),
        () => response(bytes(10, 9)),
      ],
      'u:gone': [() => response(null, 404)],
      'u:down': [
        () => new TypeError('offline'),
        () => new TypeError('offline'),
        () => new TypeError('offline'),
      ],
    });
    const result = await buildZip(
      spec([
        { name: 'flaky.png', url: 'u:flaky', category: 'image' },
        { name: 'gone.png', url: 'u:gone', category: 'image' },
        { name: 'down.png', url: 'u:down', category: 'image' },
        { name: 'nolink.png', category: 'image' },
      ]),
      cb,
      new AbortController().signal,
    );
    expect(result.parts[0]!.names).toEqual(['flaky.png']);
    expect(result.failed).toEqual([
      { name: 'gone.png', error: 'HTTP 404' },
      { name: 'down.png', error: 'offline' },
      { name: 'nolink.png', error: 'No download link' },
    ]);
    expect(cb.notes).toEqual([502, 429, 200, 404]);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      buildZip(
        spec([{ name: 'a', text: 'x', category: 'text' }]),
        callbacks({}),
        controller.signal,
      ),
    ).rejects.toThrow();
  });

  it('writes no archive when nothing could be fetched', async () => {
    const result = await buildZip(
      spec([{ name: 'a.png', category: 'image' }]),
      callbacks({}),
      new AbortController().signal,
    );
    expect(result.parts).toEqual([]);
  });
});

describe('zip helpers', () => {
  it('makes entry names unique without regard to case', () => {
    expect(uniqueNames(['a.png', 'A.png', 'a.png', 'b', 'b'])).toEqual([
      'a.png',
      'A (2).png',
      'a (3).png',
      'b',
      'b (2)',
    ]);
  });

  it('encodes text as a UTF-8 data URL', () => {
    const url = textToDataUrl('héllo', 'text/plain');
    expect(url.startsWith('data:text/plain;charset=utf-8;base64,')).toBe(true);
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(url.split(',')[1]!), (c) => c.charCodeAt(0)),
    );
    expect(decoded).toBe('héllo');
  });
});

describe('buildZip when a transfer goes wrong', () => {
  const url = 'https://n1.pawchive.pw/a';
  const image = { name: 'a.png', url, category: 'image' as const };
  const note = { name: 'note.txt', text: 'kept', category: 'text' as const };
  const run = (entries: ZipSpec['entries'], cb: ZipCallbacks, extra: Partial<ZipSpec> = {}) =>
    buildZip(spec(entries, extra), cb, new AbortController().signal);

  /** A download that sends a little and then breaks off with `reason`. */
  function broken(reason: unknown, headers: Record<string, string> = {}): Response {
    let sent = false;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.error(reason);
          sent = true;
          controller.enqueue(bytes(10));
        },
      }),
      { headers },
    );
  }

  it('fetches nothing twice that was settled before a file broke off', async () => {
    const big = 'https://n1.pawchive.pw/big';
    const gone = 'https://n1.pawchive.pw/gone';
    const first = 'https://n1.pawchive.pw/first';
    const cb = callbacks({
      [first]: [() => response(bytes(900))],
      [big]: [() => response(bytes(5000))],
      [gone]: [() => response(null, 404)],
      [url]: [
        () => broken(new Error('cut'), { 'Content-Length': '900' }),
        () => response(bytes(900)),
      ],
    });
    const entry = (name: string, from: string) => ({ ...image, name, url: from });
    const result = await run(
      [
        entry('first.png', first),
        entry('big.png', big),
        entry('gone.png', gone),
        // Does not fit beside the first: that part is finished before it starts.
        entry('a.png', url),
      ],
      cb,
      { maxPartBytes: 1600, separateOverBytes: 2000 },
    );
    expect(result.parts.map((p) => p.names)).toEqual([['first.png'], ['a.png']]);
    expect(result.deferred.map((d) => d.name)).toEqual(['big.png']);
    expect(result.failed).toEqual([{ name: 'gone.png', error: 'HTTP 404' }]);
    expect(vi.mocked(cb.fetch).mock.calls.map((c) => c[0])).toEqual([first, big, gone, url, url]);
  });

  it('goes on when a refused or oversized answer cannot be closed', async () => {
    const stuck = (status: number, headers: Record<string, string> = {}) => {
      const answer = response(bytes(10), status, headers);
      vi.spyOn(answer.body!, 'cancel').mockRejectedValue(new Error('locked'));
      return answer;
    };
    const big = 'https://n1.pawchive.pw/big';
    const cb = callbacks({
      [url]: [() => stuck(404)],
      [big]: [() => stuck(200, { 'Content-Length': '9000000' })],
    });
    const result = await run([image, { ...image, name: 'big.png', url: big }], cb);
    expect(result.failed).toEqual([{ name: 'a.png', error: 'HTTP 404' }]);
    expect(result.deferred).toEqual([{ name: 'big.png', url: big, size: 9_000_000 }]);
  });

  it('gives up on a file that keeps breaking off and keeps the others', async () => {
    const cb = callbacks({
      [url]: [() => broken(new Error('connection reset')), () => broken(new Error('reset again'))],
    });
    const result = await run([note, image], cb, { maxRetries: 1 });
    expect(result.failed).toEqual([{ name: 'a.png', error: 'reset again' }]);
    expect(result.parts).toHaveLength(1);
    expect(Object.keys(await unzip(result.parts[0]!.blob))).toEqual(['note.txt']);
  });

  it('says a download was interrupted when the browser gives no reason', async () => {
    const cb = callbacks({ [url]: [() => broken('gone')] });
    const result = await run([image], cb, { maxRetries: 0 });
    expect(result.failed).toEqual([{ name: 'a.png', error: 'Download interrupted' }]);
    expect(result.parts).toEqual([]);
  });

  it('keeps a failure that comes without an Error', async () => {
    const cb = callbacks({});
    cb.fetch = () => Promise.reject('offline');
    const result = await run([image], cb, { maxRetries: 0 });
    expect(result.failed).toEqual([{ name: 'a.png', error: 'offline' }]);
  });

  it('stops, rather than reporting a failure, when a request is aborted', async () => {
    const cb = callbacks({
      [url]: [() => Object.assign(new Error('aborted'), { name: 'AbortError' })],
    });
    await expect(run([image], cb)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stops when aborted in the middle of a file', async () => {
    const controller = new AbortController();
    const cb = callbacks({});
    cb.fetch = async () => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(stream) {
            if (sent) {
              controller.abort();
              return stream.error(new Error('cut'));
            }
            sent = true;
            stream.enqueue(bytes(10));
          },
        }),
      );
    };
    await expect(buildZip(spec([image]), cb, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('starts a new part when the next text would not fit', async () => {
    const text = 'x'.repeat(300);
    const result = await run(
      [
        { name: 'one.txt', text, category: 'text' },
        { name: 'two.txt', text, category: 'text' },
      ],
      callbacks({}),
      { maxPartBytes: 1100 },
    );
    expect(result.parts.map((p) => p.names)).toEqual([['one.txt'], ['two.txt']]);
  });

  it('fails instead of writing an archive the zip format cannot hold', async () => {
    const name = `${'n'.repeat(70_000)}.txt`;
    await expect(run([{ name, text: 'x', category: 'text' }], callbacks({}))).rejects.toThrow(
      'filename too long',
    );
  });

  it('says so when an archive cannot hold an entry', async () => {
    // The format has two bytes for the length of a name.
    const name = `${'n'.repeat(70_000)}.png`;
    const image = { name, url: 'https://n1.pawchive.pw/a', category: 'image' as const };
    const cb = callbacks({ 'https://n1.pawchive.pw/a': [() => response(bytes(10))] });
    const result = await buildZip(
      spec([image], { maxRetries: 0 }),
      cb,
      new AbortController().signal,
    );
    expect(result.parts).toHaveLength(0);
    expect(result.failed).toEqual([{ name, error: expect.stringMatching(/filename too long/i) }]);
  });
});

describe('files whose size the server does not say', () => {
  const unsized = (size: number) => () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes(size));
          controller.close();
        },
      }),
    );
  const build = (extra: Partial<ZipSpec>) =>
    buildZip(
      spec(
        [1, 2, 3, 4].map((n) => ({ name: `${n}.png`, url: `u:${n}`, category: 'image' as const })),
        extra,
      ),
      callbacks(Object.fromEntries([1, 2, 3, 4].map((n) => [`u:${n}`, [unsized(900)]]))),
      new AbortController().signal,
    );

  it('begin a new part once one is full', async () => {
    const result = await build({ maxPartBytes: 1500, separateOverBytes: 1000 });
    expect(result.parts.map((p) => p.names)).toEqual([
      ['1.png', '2.png'],
      ['3.png', '4.png'],
    ]);
  });

  it('go alone where they could be more than an archive can hold', async () => {
    const result = await build({ maxPartBytes: 0xffffffff, separateOverBytes: 0xffffffff });
    expect(result.parts).toHaveLength(4);
  });
});
