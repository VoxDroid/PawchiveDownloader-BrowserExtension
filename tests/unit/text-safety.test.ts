import { describe, expect, it } from 'vitest';
import { sanitizeSegment } from '../../src/lib/download/sanitize';
import { fileHostLinks, findPasswords } from '../../src/lib/pawchive/links';
import { normalizePost } from '../../src/lib/pawchive/normalize';
import { findRelay, parseRelayLinks } from '../../src/lib/pawchive/relay';
import { anchors, decodeEntities, htmlToText, stripTags, tags } from '../../src/lib/pawchive/text';
import { extractPageLinks } from '../../src/lib/pawchive/urls';

describe('decodeEntities', () => {
  it('decodes once, so an escaped entity stays an entity', () => {
    expect(decodeEntities('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
    expect(decodeEntities('&amp;amp;')).toBe('&amp;');
  });

  it('decodes named, decimal and hex entities', () => {
    expect(decodeEntities('&lt;a&gt; &quot;x&quot; &#39;y&#x27; &apos;z&apos; a&nbsp;b')).toBe(
      `<a> "x" 'y' 'z' a b`,
    );
    expect(decodeEntities('&#233;&#xE9;&#x1F43E;')).toBe('éé🐾');
  });

  it('leaves invalid and unknown entities as written instead of throwing', () => {
    expect(decodeEntities('&#99999999;')).toBe('&#99999999;');
    expect(decodeEntities('&#xFFFFFF;')).toBe('&#xFFFFFF;');
    expect(decodeEntities('&#0;')).toBe('&#0;');
    expect(decodeEntities('&#xD800;')).toBe('&#xD800;');
    expect(decodeEntities('&bogus; & &amp')).toBe('&bogus; & &amp');
  });
});

describe('stripTags', () => {
  it('cannot rebuild a tag from nested pieces', () => {
    expect(stripTags('<<b>script>alert(1)<</b>/script>')).not.toMatch(/<script/i);
    expect(stripTags('<scr<i>ipt>x')).not.toMatch(/<[a-z]/i);
    expect(stripTags('a <b>bold</b> c')).toBe('a bold c');
  });

  it('keeps brackets with nothing between them', () => {
    expect(stripTags('a <> b')).toBe('a <> b');
  });

  it('keeps a lone < that is not a tag', () => {
    expect(stripTags('1 < 2 and 3 > 2')).toBe('1 < 2 and 3 > 2');
  });
});

describe('htmlToText', () => {
  it('turns escaped markup into its text, not into tags', () => {
    expect(htmlToText('<p>&amp;lt;script&amp;gt;</p>')).toBe('&lt;script&gt;');
    expect(htmlToText('<p>&lt;3 you</p>')).toBe('<3 you');
  });

  it('strips nested tag tricks', () => {
    expect(htmlToText('<p><<b>script>x<</b>/script></p>')).not.toMatch(/<script/i);
  });
});

describe('parseRelayLinks with hostile pages', () => {
  const relay = 'https://t4.pawchive.pw/f/abc/';
  it('survives huge entities and broken percent-encoding', () => {
    const html =
      `<a href="${relay}file.png?e=1&amp;s=x" download="a&#99999999;b.png">x</a>` +
      `<a href="${relay}%E0%A4?e=1">y</a>`;
    const index = parseRelayLinks(html);
    expect(index.byName.has('a&#99999999;b.png')).toBe(true);
    expect(index.byName.size).toBe(1);
  });

  it('decodes attribute entities once', () => {
    const html = `<a href="${relay}f.png?e=1" download="a&amp;amp;b.png">x</a>`;
    expect([...parseRelayLinks(html).byName.keys()]).toEqual(['a&amp;b.png']);
  });
});

describe('tags and links, read once', () => {
  const found = (html: string) => [...tags(html, 'a')].map((t) => t.attrs.trim());

  it('keeps a > that stands inside a quoted value', () => {
    expect(found('<a title="a > b" data-x=\'>\' href="u">')).toEqual([
      'title="a > b" data-x=\'>\' href="u"',
    ]);
    // A quote that is no value of an attribute does not open one.
    expect(found("<a it's href=u>")).toEqual(["it's href=u"]);
  });

  it('takes a tag that is never closed for none, and finds the next', () => {
    expect(found('<a href="x" <a href="y">')).toEqual(['href="y"']);
    expect(found('<a href="x < <a href=y>')).toEqual(['href=y']);
    expect(found('<a <b> <ab> <a-b>')).toEqual(['-b']);
  });

  it('takes links one after the other, and none that is not closed', () => {
    const list = (html: string) => [...anchors(html)].map((a) => a.inner);
    expect(list('<a x>1</a><a y>2 <a z>3</a> 4</a><a w>5')).toEqual(['1', '2 <a z>3']);
    expect(
      [...anchors('<a x>1</a><a y>2</a>', (a) => a.includes('y'))].map((a) => a.inner),
    ).toEqual(['2']);
  });

  it('writes a link with its address, inside a sentence', () => {
    expect(htmlToText('See <a class="c" href="https://x.y/">this <b>page</b></a>.')).toBe(
      'See this page (https://x.y/).',
    );
    expect(htmlToText("<a href='https://x.y/'>https://x.y/</a> <a name=top>up</a>")).toBe(
      'https://x.y/ up',
    );
  });

  it('takes a picture without an address for none', () => {
    const post = normalizePost({ id: '1', user: '1', service: 'patreon', content: '<img alt=x>' });
    expect(post.files).toEqual([]);
  });

  it('gives no link to a name that two files have', () => {
    const link = (n: number, name: string) =>
      `<a href="https://t4.pawchive.pw/f/${n}/${name}?e=9999999999" download="${name}">x</a>`;
    const index = parseRelayLinks(
      link(1, 'video.mp4') + link(2, 'video.mp4') + link(3, 'one.zip') + link(3, 'one.zip'),
    );
    expect([...index.byName.keys()]).toEqual(['one.zip']);
    expect(findRelay(index, { path: '/x', name: 'video.mp4' })).toBeNull();
  });
});

describe('a text made to take long', () => {
  /** The old expressions needed minutes for each of these. */
  const many = (piece: string, bytes = 400_000) => piece.repeat(Math.ceil(bytes / piece.length));
  const texts = [
    '<a href="x">',
    '<a href=x ',
    '<a "',
    '<img src="x" ',
    '<li ',
    '<li',
    '<<b>',
    '<b',
    '< br ',
    'https://mega.nz/file/x key      ',
    'https://mega.nz/x#' + ')'.repeat(5),
    'password:          ',
    '.',
    ' ',
    'a',
    '\n',
  ];

  it.each(texts)('is read at once: %s', (piece) => {
    const html = many(piece);
    const started = performance.now();
    htmlToText(html);
    fileHostLinks(html);
    findPasswords(html);
    parseRelayLinks(html);
    normalizePost({ id: '1', user: '1', service: 'patreon', content: html });
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('includes long tails, addresses and names', () => {
    const started = performance.now();
    fileHostLinks(`https://mega.nz/file/abc${' '.repeat(200_000)}x`);
    fileHostLinks(`https://mega.nz/file/${'.'.repeat(200_000)}x`);
    const post = 'https://pawchive.pw/patreon/user/1/post/2';
    extractPageLinks(`${post}?q=${'('.repeat(100_000)}${')'.repeat(200_000)}`);
    extractPageLinks(`${post}${']'.repeat(200_000)}`);
    sanitizeSegment(`${'. '.repeat(100_000)}x`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
