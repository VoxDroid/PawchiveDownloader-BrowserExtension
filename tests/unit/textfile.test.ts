import { describe, expect, it } from 'vitest';
import { decodeText } from '../../src/lib/textfile';

const utf16 = (text: string, bigEndian: boolean) => {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[2 + i * 2 + (bigEndian ? 1 : 0)] = code & 0xff;
    bytes[2 + i * 2 + (bigEndian ? 0 : 1)] = code >> 8;
  }
  return bytes;
};

describe('picked text files', () => {
  const list = 'https://kemono.cr/fanbox/user/9\tネコ\n';

  it('reads UTF-8, with or without a byte order mark', () => {
    const bytes = new TextEncoder().encode(list);
    expect(decodeText(bytes)).toBe(list);
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]))).toBe(list);
  });

  it('reads UTF-16 saved by Windows Notepad', () => {
    expect(decodeText(utf16(list, false))).toBe(list);
    expect(decodeText(utf16(list, true))).toBe(list);
  });

  it('refuses images, archives and programs', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]);
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 0x03, 0, 0, 0]);
    for (const bytes of [png, zip, exe]) expect(decodeText(bytes)).toBeNull();
  });

  it('reads an empty file as empty text', () => {
    expect(decodeText(new Uint8Array())).toBe('');
  });
});
