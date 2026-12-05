import { describe, expect, it } from 'vitest';
import { editor } from '../../src/lib/storage/editor';

/** A stored list that takes a moment to read and write, like extension storage. */
function slowItem<T>(initial: T[]) {
  let value = initial;
  let writes = 0;
  const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
  return {
    get value() {
      return value;
    },
    get writes() {
      return writes;
    },
    async getValue() {
      await pause();
      return value;
    },
    async setValue(next: T[]) {
      await pause();
      value = next;
      writes += 1;
    },
  };
}

describe('editor', () => {
  it('keeps every change made at once', async () => {
    const item = slowItem<number>([]);
    const edit = editor(item);
    await Promise.all(Array.from({ length: 50 }, (_, i) => edit((list) => [...list, i])));
    expect([...item.value].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });

  it('goes on after a change that fails, and skips writing an unchanged list', async () => {
    const item = slowItem(['a']);
    const edit = editor(item);
    const failed = edit(() => {
      throw new Error('broken');
    });
    const kept = edit((list) => list);
    const added = edit((list) => [...list, 'b']);
    await expect(failed).rejects.toThrow('broken');
    expect(await kept).toEqual(['a']);
    expect(await added).toEqual(['a', 'b']);
    expect(item.writes).toBe(1);
  });
});
