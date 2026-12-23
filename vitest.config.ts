import { defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { svelteTesting } from '@testing-library/svelte/vite';
import { UNIT_INCLUDE } from './scripts/coverage-files.mjs';

export default defineConfig({
  plugins: [WxtVitest(), svelte(), svelteTesting()],
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      // The rest of src is measured by the end-to-end run, see coverage-files.mjs.
      include: UNIT_INCLUDE,
      exclude: ['**/*.d.ts'],
      reporter: ['text', 'text-summary', 'lcov', 'html'],
      thresholds: { lines: 100, functions: 100, branches: 100, statements: 100 },
    },
  },
});
