import { describe, expect, it } from 'vitest';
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
