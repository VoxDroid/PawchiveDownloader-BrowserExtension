import { describe, expect, it } from 'vitest';
import { NOT_A_FILE } from '../../src/lib/net/answer';
import { ApiError } from '../../src/lib/pawchive/client';
import { describeError, describeFailure, describeText } from '../../src/ui/state/errors';

describe('errors in words', () => {
  it('knows what the site and the browser say', () => {
    for (const [raw, words] of [
      ['HTTP 404', /Not on the server/],
      ['HTTP 403', /Access denied/],
      ['HTTP 429', /slow down/],
      ['HTTP 503', /had a problem/],
      ['HTTP 418', /answered HTTP 418/],
      ['nothing-found', /No posts matched/],
      ['NETWORK_TIMEOUT', /too long/],
      ['NETWORK_FAILED', /interrupted/],
      ['Failed to fetch', /Could not reach/],
      ['FILE_NO_SPACE', /disk is full/],
      ['FILE_ACCESS_DENIED', /does not take files/],
      ['something odd', /^something odd$/],
    ] as const)
      expect(describeText(raw)).toMatch(words);
  });

  it('has words for every way a browser ends a download', () => {
    for (const [words, ...codes] of [
      [/does not take files/, 'FILE_FAILED', 'FILE_TOO_LARGE', 'FILE_TRANSIENT_ERROR'],
      [/does not take files/, 'FILE_TOO_SHORT', 'FILE_HASH_MISMATCH', 'FILE_SAME_AS_SOURCE'],
      [
        /too long or not allowed/,
        'FILE_NAME_TOO_LONG',
        'filename must not contain invalid filename',
      ],
      [/blocked the file/, 'FILE_VIRUS_INFECTED', 'FILE_BLOCKED', 'FILE_SECURITY_CHECK_FAILED'],
      [/interrupted/, 'NETWORK_DISCONNECTED', 'NETWORK_SERVER_DOWN', 'NETWORK_INVALID_REQUEST'],
      [/interrupted/, 'SERVER_UNREACHABLE', 'CRASH', 'USER_SHUTDOWN', 'Download interrupted'],
      [/did not send the file/, 'SERVER_FAILED', 'SERVER_NO_RANGE', 'SERVER_BAD_CONTENT'],
      [/did not send the file/, 'SERVER_CERT_PROBLEM', 'SERVER_CROSS_ORIGIN_REDIRECT', NOT_A_FILE],
      [/^Access denied by the server \(HTTP 401\)$/, 'SERVER_UNAUTHORIZED'],
      [/^Access denied by the server \(HTTP 403\)$/, 'SERVER_FORBIDDEN'],
      [/no link to this file/, 'No download link'],
      [/^Cancelled in the browser$/, 'Cancelled in the browser'],
    ] as Array<[RegExp, ...string[]]>)
      for (const code of codes) expect(describeText(code)).toMatch(words);
  });

  it('says it of a file, whatever the file is called', () => {
    expect(describeFailure('Day 1: a.png: HTTP 404')).toMatch(/^Day 1: a\.png: Not on/);
    expect(describeFailure('a.png: odd')).toBe('a.png: odd');
    expect(describeFailure('no file')).toBe('no file');
  });

  it('says why a request of the panel failed', () => {
    const api = (status: number, timedOut = false) => new ApiError('x', status, 'u', timedOut);
    expect(describeError(api(0, true))).toMatch(/too long/);
    expect(describeError(api(0))).toMatch(/Could not reach/);
    expect(describeError(api(200))).toMatch(/could not be read/);
    expect(describeError(api(500))).toMatch(/had a problem/);
    expect(describeError(new Error('HTTP 404'))).toMatch(/Not on the server/);
    expect(describeError('odd')).toBe('odd');
  });
});
