import { describe, expect, it } from 'vitest';
import full from '../fixtures/post-full.json';
import previewOnly from '../fixtures/post-preview-only.json';
import {
  categoryOf,
  extensionOf,
  htmlToText,
  inlineImages,
  normalizeAnnouncement,
  normalizeComment,
  normalizeCreator,
  normalizeCreatorEntry,
  normalizePost,
  tagsOf,
} from '../../src/lib/pawchive/normalize';

describe('normalizePost', () => {
  const post = normalizePost(full);

  it('keeps post metadata', () => {
    expect(post.id).toBe('175580645');
    expect(post.creatorId).toBe('2581747');
    expect(post.tags).toEqual(['mod', 're4']);
    expect(post.nextId).toBe('175180194');
    expect(post.url).toBe('https://pawchive.pw/patreon/user/2581747/post/175580645');
  });

  it('removes the main file repeated among attachments', () => {
    expect(post.files.map((f) => f.name)).toEqual([
      'Screenshot (1790).png',
      'Screenshot (1793).png',
      'word.png',
      'Neverness to Everness - Elyms.rar',
      'trailer.mp4',
    ]);
    expect(post.files.map((f) => f.index)).toEqual([1, 2, 3, 4, 5]);
  });

  it('classifies files and builds urls', () => {
    const rar = post.files[3]!;
    expect(rar.category).toBe('archive');
    expect(rar.url).toMatch(/^https:\/\/n4\.pawchive\.pw\/data\/280\/57\//);
    expect(rar.thumbnailUrl).toBeNull();
    expect(post.files[0]!.thumbnailUrl).toMatch(
      /^https:\/\/img\.pawchive\.pw\/thumbnail\/data\/64\/bb\//,
    );
    expect(post.files[4]!.category).toBe('video');
    expect(post.files[0]!.role).toBe('file');
    expect(post.files[1]!.role).toBe('attachment');
  });

  it('reads a post whose fields have the wrong type instead of failing', () => {
    const p = normalizePost({
      ...full,
      title: { evil: true },
      content: 42,
      published: 7,
      tags: 5,
      file: 'nope',
      attachments: [
        null,
        7,
        'x',
        { name: null, path: null },
        { name: 5, path: 9 },
        full.attachments[0],
      ],
      next: {},
      prev: '../../x',
    } as never);
    expect(p.title).toBe('');
    expect(p.contentHtml).toBe('42');
    expect(p.published).toBe('7');
    expect(p.tags).toEqual([]);
    expect(p.files.map((f) => f.name)).toEqual([full.attachments[0]!.name]);
    expect(p.incomplete).toBe(true);
    expect([p.nextId, p.prevId]).toEqual([null, null]);
    for (const bad of [null, 7, 'x', [], {}, { ...full, id: '../1' }, { ...full, service: 7 }])
      expect(() => normalizePost(bad as never)).toThrow();
  });

  it('lists each tag once', () => {
    const p = normalizePost({ ...full, tags: ['mod', 'mod', 7, null, 're4', 'mod'] } as never);
    expect(p.tags).toEqual(['mod', 're4']);
  });

  it('marks preview-only files', () => {
    const p = normalizePost(previewOnly);
    expect(p.files).toHaveLength(3);
    expect(p.files.every((f) => f.previewOnly && f.url === null)).toBe(true);
    expect(p.tags).toEqual([]);
  });

  it('accepts a listing entry with only a substring', () => {
    const p = normalizePost({
      id: '1',
      user: '2',
      service: 'fanbox',
      substring: '<p>hi</p>',
      file: {},
      attachments: [],
    });
    expect(p.contentHtml).toBe('<p>hi</p>');
    expect(p.files).toEqual([]);
    expect(p.title).toBe('');
  });

  it('picks up images embedded in the body', () => {
    const hash = 'aa11c4c429fd032bc65773b1f19263ba72ed0bb39a8929a899aa800ba4b6f5ff';
    const p = normalizePost({
      id: '1',
      user: '2',
      service: 'patreon',
      content: `<p><img src="https://n3.pawchive.pw/data/2aa/11/${hash}.jpg?f=inline.jpg"><img src="/data/aa/11/${hash}.jpg"><img src="https://cdn.example/x.png"></p>`,
    });
    expect(p.files).toHaveLength(1);
    expect(p.files[0]).toMatchObject({ role: 'inline', name: 'inline.jpg', previewOnly: false });
  });
});

describe('inlineImages', () => {
  it('treats relative data paths as preview-only', () => {
    const hash = 'bb11c4c429fd032bc65773b1f19263ba72ed0bb39a8929a899aa800ba4b6f5ff';
    expect(inlineImages(`<img alt="x" src='/data/bb/11/${hash}.png'>`)).toEqual([
      { path: `/bb/11/${hash}.png`, name: `${hash}.png`, preview_only: true },
    ]);
    expect(inlineImages('<img src="">')).toEqual([]);
    expect(inlineImages('<img src="/static/x.png">')).toEqual([]);
  });
});

describe('helpers', () => {
  it('reads extensions', () => {
    expect(extensionOf('a.PNG')).toBe('png');
    expect(extensionOf('archive.tar.gz')).toBe('gz');
    expect(extensionOf('.hidden')).toBe('');
    expect(extensionOf('noext')).toBe('');
    expect(extensionOf('dir.x/file')).toBe('');
  });

  it('maps categories', () => {
    expect(categoryOf('JPG')).toBe('image');
    expect(categoryOf('psd')).toBe('image');
    expect(categoryOf('flac')).toBe('audio');
    expect(categoryOf('pdf')).toBe('document');
    expect(categoryOf('txt')).toBe('text');
    expect(categoryOf('exe')).toBe('other');
  });

  it('converts html to text', () => {
    expect(
      htmlToText(
        '<p>One<br>Two</p><p>Three &amp; four</p><ul><li>a</li></ul><a href="https://x.y">link</a>',
      ),
    ).toBe('One\nTwo\nThree & four\n- a\nlink (https://x.y)');
    expect(htmlToText('<a href="https://x.y">https://x.y</a>')).toBe('https://x.y');
    expect(htmlToText('<p></p>')).toBe('');
  });

  it('normalizes creators', () => {
    const c = normalizeCreator({
      id: '1',
      name: ' Histy ',
      service: 'patreon',
      public_id: 'Histy',
      updated: 1794834000,
    });
    expect(c.name).toBe('Histy');
    expect(c.iconUrl).toBe('https://pawchive.pw/icons/patreon/1');
    expect(c.updated).toBe(new Date(1794834000 * 1000).toISOString());
    expect(normalizeCreator({ id: '2', name: '', service: 'fanbox' }).name).toBe('2');
  });
});

describe('files with little to go by', () => {
  const hash = 'a'.repeat(64);
  const base = { id: '2', user: '1', service: 'patreon' };

  it('names a file after its path, or its position', () => {
    const post = normalizePost({
      ...base,
      attachments: [
        { path: '/aa/bb/scan', name: '' },
        { path: '/aa/dd/', server: 'https://n1.pawchive.pw' },
      ],
    });
    expect(post.files.map((f) => [f.name, f.ext, f.hash])).toEqual([
      ['scan', '', null],
      ['file-2', '', null],
    ]);
    expect(post.files[0]!.category).toBe('other');
  });

  it("takes an embedded image's name from its address", () => {
    const [named, unnamed] = inlineImages(
      `<img src="https://n1.pawchive.pw/data/aa/bb/${hash}.png?f=cat.png">
       <img src="https://n2.pawchive.pw/data/aa/bb/${hash}.jpg">
       <img src="https://n1.pawchive.pw/logo.png">`,
    );
    expect(named).toMatchObject({ name: 'cat.png', server: 'https://n1.pawchive.pw' });
    expect(unnamed).toMatchObject({ name: `${hash}.jpg`, path: `/aa/bb/${hash}.jpg` });
    expect(inlineImages('<img src="https://n1.pawchive.pw/logo.png"><img src="">')).toEqual([]);
  });
});

describe('creators, comments and announcements', () => {
  it('stands the ids asked for in for those a profile garbles', () => {
    const fallback = { service: 'patreon', id: '7' };
    for (const junk of [null, 'x', []]) {
      expect(normalizeCreator(junk as never, 'pawchive', fallback)).toMatchObject({
        id: '7',
        service: 'patreon',
        name: '7',
        updated: null,
      });
      expect(() => normalizeCreator(junk as never)).toThrow('Not a creator');
    }
    expect(() => normalizeCreator({ id: '7' } as never)).toThrow('Not a creator');
    const far = { id: '7', service: 'patreon', name: 'x', updated: 1e20 };
    expect(normalizeCreator(far).updated).toBeNull();
  });

  it('reads the creator list, whatever form its dates take', () => {
    const entry = { id: '1', service: 'fanbox', name: ' Cat ', favorited: 12, updated: 100 };
    expect(normalizeCreatorEntry(entry, 'coomer')).toEqual({
      id: '1',
      service: 'fanbox@coomer',
      name: 'Cat',
      favorited: 12,
      updated: 100,
    });
    const bare = { id: '1', service: 'fanbox', name: '', favorited: Number.NaN };
    const read = (extra: object) =>
      normalizeCreatorEntry({ ...bare, ...extra } as never, 'pawchive');
    expect(read({})).toMatchObject({ name: '1', favorited: 0, updated: 0 });
    expect(read({ indexed: '2026-01-01T00:00:00Z' })!.updated).toBe(Date.UTC(2026, 0, 1) / 1000);
    expect(read({ updated: Number.POSITIVE_INFINITY })!.updated).toBe(0);
    expect(read({ updated: 'soon' })!.updated).toBe(0);
    for (const bad of [null, {}, { id: '1' }, { service: 'fanbox' }])
      expect(normalizeCreatorEntry(bad as never, 'pawchive')).toBeNull();
  });

  it('reads comments and their replies', () => {
    expect(
      normalizeComment({
        id: 2,
        parent_id: 1,
        commenter_name: ' ',
        content: 'Yes',
        published: '2026-01-01T00:00:00',
      }),
    ).toEqual({
      id: '2',
      parentId: '1',
      author: 'Anonymous',
      content: 'Yes',
      published: '2026-01-01T00:00:00',
    });
    expect(normalizeComment(null as never)).toBeNull();
  });

  it('dates an announcement by when it was published, else added', () => {
    const added = '2026-01-01T00:00:00';
    const published = '2026-02-01T00:00:00';
    expect(normalizeAnnouncement({ content: 'a', added, published })!.published).toBe(published);
    expect(normalizeAnnouncement({ added })).toEqual({ content: '', published: added });
    expect(normalizeAnnouncement([] as never)).toBeNull();
  });
});

describe('the embedded video or page', () => {
  const links = (embed: unknown, content = '') => {
    const post = normalizePost({ ...full, content, embed: embed as never });
    return [post.links, post.linkNames];
  };
  const VIDEO = 'https://youtu.be/abc';

  it('is listed as a link, named by its subject', () => {
    expect(links({ url: VIDEO, subject: '  A  clip\n', description: 'x' })).toEqual([
      [VIDEO],
      { [VIDEO]: 'A clip' },
    ]);
    expect(links({ url: VIDEO })).toEqual([[VIDEO], {}]);
    expect(links({ url: VIDEO, subject: 7 })).toEqual([[VIDEO], {}]);
    expect(links({ url: VIDEO, subject: 'x'.repeat(500) })[1]).toEqual({
      [VIDEO]: 'x'.repeat(200),
    });
  });

  it('is kept for the desktop app, which cannot find it in the text', () => {
    const embedOf = (embed: unknown) => normalizePost({ ...full, embed: embed as never }).embed;
    expect(embedOf({ url: VIDEO, subject: 'A clip' })).toEqual({ url: VIDEO, title: 'A clip' });
    expect(embedOf({ url: VIDEO })).toEqual({ url: VIDEO, title: null });
    expect(embedOf({ url: 'javascript:alert(1)' })).toBeNull();
  });

  it('is listed once when the text has it too', () => {
    const mega = 'https://mega.nz/file/abc';
    expect(links({ url: `${mega}#key`, subject: 'Set' }, `<p>${mega}#key</p>`)).toEqual([
      [`${mega}#key`],
      { [`${mega}#key`]: 'Set' },
    ]);
    // A Mega link with its key stands for the same one without it.
    expect(links({ url: mega }, `<p>${mega}#key</p>`)[0]).toEqual([`${mega}#key`]);
    expect(links({ url: `${mega}#key` }, `<p>${mega}</p>`)[0]).toEqual([`${mega}#key`]);
    // The text's own links stay first.
    expect(links({ url: VIDEO }, '<p>https://dropbox.com/s/a</p>')[0]).toEqual([
      'https://dropbox.com/s/a',
      VIDEO,
    ]);
  });

  it('counts only as a web address', () => {
    for (const embed of [
      undefined,
      null,
      {},
      [],
      'https://youtu.be/abc',
      { url: 7 },
      { url: '' },
      { url: 'not a link' },
      { url: 'javascript:alert(1)' },
      { url: 'file:///etc/passwd' },
      { url: 'ftp://example.com/a' },
      { url: `https://example.com/${'a'.repeat(2000)}` },
      { subject: 'only a name' },
    ])
      expect(links(embed), JSON.stringify(embed)).toEqual([[], {}]);
    expect(links({ url: 'http://example.com/v' })[0]).toEqual(['http://example.com/v']);
    // An address in the home network is no link to download.
    expect(links({ url: 'http://192.168.1.1/reboot/now.zip' })[0]).toEqual([]);
  });
});

describe('tags', () => {
  it('reads the one string a post list writes them as', () => {
    expect(tagsOf('{promo,"New Patch","a, b","say \\"hi\\"","back\\\\slash",R-18}')).toEqual([
      'promo',
      'New Patch',
      'a, b',
      'say "hi"',
      'back\\slash',
      'R-18',
    ]);
    expect(tagsOf('{NULL,"NULL",""}')).toEqual(['NULL']);
    expect(tagsOf('{"cut off}')).toEqual(['cut off']);
    expect(tagsOf('{a\\}')).toEqual(['a']);
    expect(tagsOf('{}')).toEqual([]);
    expect(normalizePost({ ...full, tags: '{mod,"New Patch",mod}' }).tags).toEqual([
      'mod',
      'New Patch',
    ]);
  });

  it('reads an array, and any other text as one tag', () => {
    expect(tagsOf(['a', 7, null, '', 'b c'])).toEqual(['a', 'b c']);
    expect(tagsOf('just one')).toEqual(['just one']);
    expect(tagsOf('{')).toEqual(['{']);
    for (const none of ['', 5, null, undefined, {}]) expect(tagsOf(none)).toEqual([]);
  });
});
