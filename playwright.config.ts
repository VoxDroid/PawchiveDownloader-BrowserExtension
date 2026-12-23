import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  // Recording what runs (`pnpm test:e2e:coverage`) slows the pages and the
  // worker down, so what is waited for gets longer to come.
  expect: { timeout: process.env.COVERAGE ? 15_000 : 5_000 },
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    trace: 'retain-on-failure',
  },
});
