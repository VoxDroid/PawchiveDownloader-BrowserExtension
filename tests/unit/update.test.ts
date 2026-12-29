/** Looking for a new version. */
import { describe, expect, it, vi } from 'vitest';
import {
  CHECK_EVERY_MS,
  isDue,
  isNewer,
  LATEST_RELEASE_API,
  NO_UPDATE,
  readLatest,
} from '../../src/lib/update';

describe('a new version', () => {
  it('is a later one only', () => {
    expect(isNewer('1.5.0', '1.4.0')).toBe(true);
    expect(isNewer('v2.0.0', '1.9.9')).toBe(true);
    expect(isNewer('1.4.1', '1.4.0')).toBe(true);
    expect(isNewer('1.4.0', '1.4.0')).toBe(false);
    expect(isNewer('1.3.9', '1.4.0')).toBe(false);
    expect(isNewer('next', '1.4.0')).toBe(false);
    expect(isNewer('1.5.0', 'dev')).toBe(false);
    expect(isNewer(null, '1.4.0')).toBe(false);
  });

  it('is looked for once a day', () => {
    expect(isDue(NO_UPDATE, 5)).toBe(true);
    expect(isDue({ latest: null, checkedAt: CHECK_EVERY_MS }, CHECK_EVERY_MS + 1)).toBe(false);
    expect(isDue({ latest: null, checkedAt: 0 }, CHECK_EVERY_MS)).toBe(true);
    expect(isDue({ latest: null, checkedAt: Date.now() })).toBe(false);
  });

  it('reads the latest release, sending nothing about the person', async () => {
    const send = vi.fn(async () => Response.json({ tag_name: 'v1.5.0' }));
    expect(await readLatest(send as typeof fetch)).toBe('1.5.0');
    expect(send).toHaveBeenCalledWith(
      LATEST_RELEASE_API,
      expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer' }),
    );
    // The browser would add the person's languages.
    expect(send).toHaveBeenCalledWith(
      LATEST_RELEASE_API,
      expect.objectContaining({ headers: expect.objectContaining({ 'Accept-Language': '*' }) }),
    );
  });

  it('gives nothing when it cannot be read', async () => {
    const answers = [
      async () => new Response(null, { status: 403 }),
      async () => new Response('<html>'),
      async () => Response.json({ tag_name: 'soon' }),
      async () => Response.json({}),
      async () => {
        throw new TypeError('offline');
      },
    ];
    for (const answer of answers) expect(await readLatest(answer as typeof fetch)).toBeNull();
  });
});
