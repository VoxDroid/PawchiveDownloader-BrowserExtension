import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PATH_LENGTH,
  MAX_SEGMENT_BYTES,
  sanitizePath,
  sanitizeSegment,
} from '../../src/lib/download/sanitize';
import {
  buildArchivePath,
  buildFilePath,
  buildFolderPath,
  formatDate,
  renderTemplate,
  unknownTokens,
  validateTemplate,
  type NameContext,
} from '../../src/lib/download/template';

const ctx: NameContext = {
  service: 'patreon',
  creatorId: '2581747',
  creatorName: 'Histy',
  postId: '175580645',
  postTitle: '[RE4R] EARLY ACCESS: Neverness / Everness?',
  published: '2026-11-17T08:59:08',
  added: '2026-11-17T10:00:00',
  index: 3,
  count: 12,
  fileName: 'Screenshot (1790).png',
  ext: 'png',
  hash: '64bb473acd217b4e30e4c4a65a78b5dd1d0e649f32e8b9c704912165d3625336',
  role: 'attachment',
  now: new Date(2026, 0, 2, 3, 4, 5),
};

describe('sanitizeSegment', () => {
  it('replaces characters Windows forbids', () => {
    expect(sanitizeSegment('a<b>c:d"e|f?g*h')).toBe('a_b_c_d_e_f_g_h');
  });

  it('strips invisible and control characters', () => {
    expect(sanitizeSegment('evil‮gnp.exe')).toBe('evilgnp.exe');
    expect(sanitizeSegment('tab\tname\u0000')).toBe('tab name');
  });

  it('removes leading dots, tildes and trailing dots or spaces', () => {
    expect(sanitizeSegment('..~hidden. . ')).toBe('hidden');
    expect(sanitizeSegment('   ')).toBe('_');
    expect(sanitizeSegment('', 'x')).toBe('x');
  });

  it('defuses reserved device names and shell extensions', () => {
    expect(sanitizeSegment('CON')).toBe('_CON');
    expect(sanitizeSegment('com1.txt')).toBe('_com1.txt');
    expect(sanitizeSegment('shortcut.lnk')).toBe('shortcut.lnk_');
    expect(sanitizeSegment('a.library-ms')).toBe('a.library-ms_');
    expect(sanitizeSegment('NUL .jpg')).toBe('_NUL .jpg');
  });

  it('truncates long names but keeps the extension', () => {
    const long = sanitizeSegment(`${'a'.repeat(300)}.jpeg`);
    expect(long.length).toBe(120);
    expect(long.endsWith('.jpeg')).toBe(true);
  });
});

/**
 * Chromium's rule for one path component, as measured against the browser
 * itself (every code point tried in a download name): what passes here is
 * accepted by `downloads.download`, what fails is "Invalid filename".
 */
function chromeAccepts(component: string): boolean {
  if (!component || component === '.' || component === '..') return false;
  if (/["*:<>?|~/\\]|[\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/u.test(component)) return false;
  if (/^[\s.]|[\s.]$/u.test(component)) return false;
  const lower = component.toLowerCase();
  const device = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|clock\$)(\..*)?$/;
  if (device.test(lower) || lower === 'desktop.ini' || lower === 'thumbs.db') return false;
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  if (['lnk', 'local', 'scf', 'url'].includes(ext) || /^\{.*\}$/.test(ext)) return false;
  return true;
}

/** Every segment fits Chromium, the path cannot escape, and lengths hold. */
function expectSafe(path: string) {
  expect(path.length).toBeLessThanOrEqual(MAX_PATH_LENGTH + 12);
  expect(path.startsWith('/')).toBe(false);
  for (const segment of path.split('/')) {
    expect(chromeAccepts(segment), JSON.stringify(segment)).toBe(true);
    expect(new TextEncoder().encode(segment).length).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    // No half of an emoji left behind.
    expect(/\p{Cs}/u.test(segment), JSON.stringify(segment)).toBe(false);
  }
}

describe('names the browser accepts', () => {
  it('turns a tilde into the full-width one, which the browser takes', () => {
    expect(sanitizeSegment('Thank you~')).toBe('Thank you\uFF5E');
    expect(sanitizeSegment('2024~2025 set')).toBe('2024\uFF5E2025 set');
    expect(sanitizeSegment('~hidden~')).toBe('hidden\uFF5E');
  });

  it('drops format characters and noncharacters', () => {
    expect(sanitizeSegment('soft\u00adhyphen')).toBe('softhyphen');
    expect(
      sanitizeSegment('flag \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'),
    ).toBe('flag \u{1F3F4}');
    expect(sanitizeSegment('a\u061cb\u180ec\u206ad\ufff9e\ufdd0f\uffffg\u{1FFFE}h')).toBe(
      'abcdefgh',
    );
    expect(sanitizeSegment('half \ud800 pair')).toBe('half pair');
  });

  it('defuses every name Windows or the shell keeps', () => {
    expect(sanitizeSegment('clock$')).toBe('_clock$');
    expect(sanitizeSegment('Thumbs.db')).toBe('_Thumbs.db');
    expect(sanitizeSegment('desktop.ini')).toBe('_desktop.ini_');
    expect(sanitizeSegment('folder.{20D04FE0-3AEA-1069}')).toBe('folder.{20D04FE0-3AEA-1069}_');
  });

  it('keeps names within 200 bytes without cutting a character', () => {
    const cjk = sanitizeSegment(`${'\u6f22'.repeat(150)}.png`);
    expect(new TextEncoder().encode(cjk).length).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(cjk.endsWith('.png')).toBe(true);
    const emoji = sanitizeSegment(`a${'\u{1F600}'.repeat(100)}`);
    expect(/\p{Cs}/u.test(emoji)).toBe(false);
    expect(emoji.length).toBeLessThanOrEqual(120);
  });

  it('never leaves a dot or space at the end of a shortened folder', () => {
    const folder = `${'a'.repeat(60)}. . .${'b'.repeat(100)}`;
    const path = sanitizePath(`${folder}/${folder}/${'c'.repeat(100)}.png`);
    expectSafe(path);
    expect(path.endsWith('.png')).toBe(true);
  });

  it('cleans hostile names to ones the browser takes', () => {
    const inputs = [
      '..\\..\\Windows\\System32',
      '../../../etc/passwd',
      '....//....//x',
      '/absolute/path',
      'C:\\Users\\x',
      '\\\\server\\share\\x',
      'a\u0000b/c\u0007d',
      '\u202egpj.exe',
      'CON',
      'con.txt',
      'NUL.tar.gz',
      'COM1/LPT9/aux ',
      ' . / .. / ... ',
      'trailing. . .',
      '%2e%2e/%2e%2e/x',
      '~/~~/~.~',
      'Merry Christmas~/Thank you~.png',
      `a${'\u0301'.repeat(2000)}`,
      'x'.repeat(10_000),
      '\u{1F600}'.repeat(300),
      `x${'\u{1F600}'.repeat(300)}`,
      '\u6f22'.repeat(300),
      '',
      '/',
      '\ufeff\u200b',
      'name.lnk/name.url/name.{abc}',
      '\u3000lead/trail\u3000/\u00a0x\u00a0',
    ];
    for (const input of inputs) expectSafe(sanitizePath(input));
  });

  it('cleans random names to ones the browser takes', () => {
    // Characters the browser is fussy about, mixed with ordinary text.
    const alphabet = [
      ...'abc XYZ 019.-_~',
      ...'"*:<>?|/\\',
      '\t',
      '\n',
      '\u0000',
      '\u001f',
      '\u007f',
      '\u0085',
      '\u00a0',
      '\u00ad',
      '\u0600',
      '\u200b',
      '\u200d',
      '\u202e',
      '\u2066',
      '\u3000',
      '\ufeff',
      '\ufdd0',
      '\uffff',
      '\ud800',
      '\udc00',
      '\u6f22',
      '\uff5e',
      '\u{1F600}',
      '\u{E0067}',
      '\u{1FFFE}',
      '\u0301',
      'con',
      'clock$',
      '.lnk',
      '.{x}',
      'thumbs.db',
    ];
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let run = 0; run < 3000; run++) {
      const length = Math.floor(random() * 400);
      let input = '';
      for (let i = 0; i < length; i++) input += alphabet[Math.floor(random() * alphabet.length)];
      expectSafe(sanitizePath(input));
    }
  }, 30_000);
});

describe('sanitizePath', () => {
  it('drops traversal and empty segments', () => {
    expect(sanitizePath('../a/./b//c\\..\\d.txt')).toBe('a/b/c/d.txt');
    expect(sanitizePath('/')).toBe('_');
  });

  it('keeps the total path within the limit', () => {
    const path = sanitizePath(
      `${'x'.repeat(110)}/${'y'.repeat(110)}/${'z'.repeat(110)}/${'f'.repeat(100)}.png`,
    );
    expect(path.length).toBeLessThanOrEqual(MAX_PATH_LENGTH);
    expect(path.endsWith('.png')).toBe(true);
    expect(path.split('/')).toHaveLength(4);
  });

  it('puts all files of a post in one folder, however long their names are', () => {
    const long = { ...ctx, creatorName: 'c'.repeat(100), postTitle: 't'.repeat(200) };
    const [short, endless] = ['a.png', `${'f'.repeat(150)}.png`].map((fileName) =>
      buildFilePath('{creator}/{title}', '{name}', { ...long, fileName }),
    );
    const folder = (path: string) => path.slice(0, path.lastIndexOf('/'));
    expect(folder(short!)).toBe(folder(endless!));
    expect(endless!.length).toBeLessThanOrEqual(MAX_PATH_LENGTH);
    expect(endless!.endsWith('.png')).toBe(true);
  });

  it('shortens a lone file name too', () => {
    const path = sanitizePath(`${'d'.repeat(8)}/${'e'.repeat(8)}/${'f'.repeat(119)}.png`);
    expect(path.length).toBeLessThanOrEqual(MAX_PATH_LENGTH);
  });
});

describe('templates', () => {
  it('renders every token', () => {
    expect(
      renderTemplate(
        '{service}|{creator}|{creator_id}|{post_id}|{published}|{added:YYYY}|{date:YYYY-MM-DD HH.mm.ss}|{index}|{index:4}|{count}|{name}|{filename}|{ext}|{hash:8}|{role}',
        ctx,
      ),
    ).toBe(
      'patreon|Histy|2581747|175580645|2026-11-17|2026|2026-01-02 03.04.05|03|0003|12|Screenshot (1790)|Screenshot (1790).png|png|64bb473a|attachment',
    );
  });

  it('makes token values path safe', () => {
    expect(renderTemplate('{title}', ctx)).toBe('[RE4R] EARLY ACCESS_ Neverness _ Everness_');
  });

  it('leaves unknown tokens untouched and reports them', () => {
    expect(renderTemplate('{nope}-{name}', ctx)).toBe('{nope}-Screenshot (1790)');
    expect(unknownTokens('{nope} {name} {Bad}')).toEqual(['nope', 'Bad']);
  });

  it('falls back for missing values', () => {
    const bare = { ...ctx, postTitle: '', creatorName: '', published: null, hash: null };
    expect(renderTemplate('{title}/{creator}/{published}/{hash}', bare)).toBe(
      '175580645/2581747//',
    );
  });

  it('validates templates', () => {
    expect(validateTemplate('{name}.{ext}', 'file')).toBeNull();
    expect(validateTemplate('', 'file')).toBe('empty');
    expect(validateTemplate('', 'folder')).toBeNull();
    expect(validateTemplate('../{name}', 'folder')).toBe('parent');
    expect(validateTemplate('{oops}', 'file')).toBe('unknown');
    expect(validateTemplate('{name', 'file')).toBe('braces');
  });

  it('formats dates', () => {
    const date = new Date(Date.UTC(2026, 10, 7, 8, 9, 10));
    expect(formatDate(date, 'YY/MM/DD HH:mm:ss')).toBe('26/11/07 08:09:10');
    expect(formatDate(null)).toBe('');
  });
});

describe('path builders', () => {
  it('builds the default layout', () => {
    expect(
      buildFilePath(
        'Pawchive/{creator} ({service})/{published:YYYY-MM-DD} {title} [{post_id}]',
        '{index:2}_{filename}',
        ctx,
      ),
    ).toBe(
      'Pawchive/Histy (patreon)/2026-11-17 [RE4R] EARLY ACCESS_ Neverness _ Everness_ [175580645]/03_Screenshot (1790).png',
    );
  });

  it('adds the extension when the template forgets it', () => {
    expect(buildFilePath('', '{hash:6}', ctx)).toBe('64bb47.png');
  });

  it('falls back to the original name for empty results', () => {
    expect(buildFilePath('x', '{role:}', { ...ctx, role: '' })).toBe('x/Screenshot (1790).png');
  });

  it('builds folders and archives', () => {
    expect(buildFolderPath('Pawchive/{creator}', ctx)).toBe('Pawchive/Histy');
    expect(buildFolderPath('', ctx)).toBe('');
    expect(buildArchivePath('Pawchive/{creator}/{title}', '{post_id}', ctx)).toBe(
      'Pawchive/Histy/175580645.zip',
    );
    expect(buildArchivePath('Pawchive/{creator}', '{post_id}', ctx)).toBe(
      'Pawchive/Histy/175580645.zip',
    );
  });
});

describe('templates given little', () => {
  it('reads dates that name their zone, and leaves out ones that are not dates', () => {
    const at = { ...ctx, published: '2026-11-18T01:00:00+02:00', added: 'soon' };
    expect(renderTemplate('{published}|{added}', at)).toBe('2026-11-17|');
    expect(renderTemplate('{added}', ctx)).toBe('2026-11-17');
  });

  it('dates the download itself by the current day when none is given', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2027, 4, 6, 12));
      expect(renderTemplate('{date}', { ...ctx, now: undefined })).toBe('2027-05-06');
      expect(renderTemplate('{date:YYYY}', ctx)).toBe('2026');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the whole name when it does not end in the extension', () => {
    expect(renderTemplate('{name}.{ext}', { ...ctx, fileName: 'scan', ext: 'png' })).toBe(
      'scan.png',
    );
  });

  it('checks braces that come alone', () => {
    expect(validateTemplate('posts', 'folder')).toBeNull();
    expect(validateTemplate('posts}', 'folder')).toBe('braces');
    expect(validateTemplate('{title', 'file')).toBe('braces');
  });

  it('falls back to the defaults for empty file and archive templates', () => {
    expect(buildFilePath('', '', ctx)).toBe('03_Screenshot (1790).png');
    expect(buildArchivePath('x', '', ctx)).toBe(
      'x/Histy - 2026-11-17 [RE4R] EARLY ACCESS_ Neverness _ Everness_ [175580645].zip',
    );
  });

  it('names a file or archive after the post when nothing else is left', () => {
    expect(buildFilePath('', '{role}', { ...ctx, role: '', fileName: '' })).toBe('175580645_3.png');
    expect(buildArchivePath('', '{role}', { ...ctx, role: '' })).toBe('175580645.zip');
  });
});

describe('paths too deep to shorten by folders', () => {
  it('shortens the file name once the folders are as short as they get', () => {
    const folders = Array.from({ length: 20 }, () => 'abcdefgh').join('/');
    const path = sanitizePath(`${folders}/${'n'.repeat(80)}.png`);
    expect(path).toBe(`${folders}/${'n'.repeat(56)}.png`);
    expect(path).toHaveLength(MAX_PATH_LENGTH);
  });
});

describe('the folder an archive goes in', () => {
  it('is the same with either slash, and with one at the end', () => {
    for (const template of [
      'Pawchive/{creator}/{title}',
      'Pawchive/{creator}/{title}/',
      'Pawchive\\{creator}\\{title}',
    ])
      expect(buildArchivePath(template, '{post_id}', ctx)).toBe('Pawchive/Histy/175580645.zip');
  });

  it('keeps the creator where a post has nothing for the last level', () => {
    const undated = { ...ctx, published: null };
    expect(buildArchivePath('Pawchive/{creator}/{published}', '{post_id}', undated)).toBe(
      'Pawchive/Histy/175580645.zip',
    );
    expect(buildArchivePath('', '{post_id}', ctx)).toBe('175580645.zip');
  });
});
