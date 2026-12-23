// Builds the extension with source maps (.output/chrome-mv3-coverage), runs the
// end-to-end tests on it while recording which code they reach, writes the
// report to coverage/e2e and fails when a test fails or something never ran.
// Extra arguments go to Playwright.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';

rmSync(process.env.COVERAGE_DIR ?? 'coverage/e2e', { recursive: true, force: true });
const run = (command, args) =>
  spawnSync(command, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, COVERAGE: '1' },
  }).status ?? 1;
const build = run('pnpm', ['exec', 'wxt', 'build', '--mode', 'coverage']);
if (build) process.exit(build);
const tests = run('pnpm', ['exec', 'playwright', 'test', ...process.argv.slice(2)]);
// The report also after a failed test: it says what else is missing.
const report = run('node', ['scripts/e2e-coverage.mjs']);
process.exit(tests || report);
