import { describe, expect, it } from 'vitest';
import { fileLinks, linksFileName } from '../../src/lib/filelinks';
import type { PostFile } from '../../src/lib/pawchive/types';

const file = (over: Partial<PostFile>): PostFile => ({
  index: 1,
  role: 'attachment',
  name: 'a.png',
  ext: 'png',
  hash: null,
  path: '/a.png',
  url: 'https://n1.pawchive.pw/data/a.png?f=a.png',
  thumbnailUrl: null,
  previewOnly: false,
  category: 'image',
  ...over,
});

describe('file links', () => {
  it('has one address a line, each once', () => {
    const links = fileLinks([
      file({}),
      file({}),
      file({ url: 'https://n2.pawchive.pw/data/b b.png' }),
    ]);
    expect(links).toEqual({
      text: 'https://n1.pawchive.pw/data/a.png?f=a.png\nhttps://n2.pawchive.pw/data/b%20b.png\n',
      count: 2,
      previewOnly: 0,
    });
  });

  it('leaves out preview-only files and says how many', () => {
    const preview = file({ url: null, previewOnly: true, hash: 'ff' });
    const links = fileLinks([preview, preview, file({ url: null, path: '/c.png' })]);
    expect(links).toEqual({ text: '', count: 0, previewOnly: 2 });
  });

  it('names the file after the creator and the post, made safe', () => {
    expect(linksFileName('Histy', 'What? "Now"')).toBe('Histy - What_ _Now_.txt');
    expect(linksFileName('Histy #wip')).toBe('Histy #wip.txt');
    expect(linksFileName('x'.repeat(300))).toMatch(/^x+\.txt$/);
  });
});
