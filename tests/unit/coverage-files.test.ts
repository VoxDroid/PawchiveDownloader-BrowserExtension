// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { E2E, sourceFiles, UNIT } from '../../scripts/coverage-files.mjs';

describe('coverage reports', () => {
  it('measure every source file, each in exactly one of them', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => UNIT(file) === E2E(file))).toEqual([]);
  });

  it('divide the files by whether they need a browser', () => {
    expect(UNIT('src/lib/jobs/engine.ts')).toBe(true);
    expect(UNIT('src/ui/looks/sketch.ts')).toBe(true);
    expect(E2E('src/entrypoints/background.ts')).toBe(true);
    expect(E2E('src/ui/components/Select.svelte')).toBe(true);
    for (const file of ['src/lib/types.d.ts', 'src/other/thing.ts', 'src/lib/View.svelte'])
      expect(UNIT(file) || E2E(file), file).toBe(false);
  });
});
