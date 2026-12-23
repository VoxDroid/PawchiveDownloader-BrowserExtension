import type { CoverageReportOptions } from 'monocart-coverage-reports';
import { E2E } from '../../scripts/coverage-files.mjs';

/** Which code the end-to-end tests have to run, and the report. */
export const coverage: CoverageReportOptions = {
  name: 'Extension pages and scripts',
  // Another folder lets two runs go side by side.
  outputDir: process.env.COVERAGE_DIR ?? 'coverage/e2e',
  reports: [
    'console-summary',
    'lcovonly',
    'json-summary',
    ['json', { file: 'coverage-final.json' }],
  ],
  // The built extension's own scripts.
  entryFilter: (entry) => entry.url.startsWith('chrome-extension://'),
  // The source maps name a file from where its bundle lies.
  sourcePath: (path) => /(?:^|\/)(src\/.+)$/.exec(path)?.[1] ?? path,
  // The pages and scripts. What `pnpm test:coverage` covers is not here.
  sourceFilter: (path) => E2E(path),
  // Scripts without a source map (the bundler's own helpers) are not ours.
  outputFilter: (entry: { sourcePath: string }) => E2E(entry.sourcePath),
  cleanCache: false,
};
