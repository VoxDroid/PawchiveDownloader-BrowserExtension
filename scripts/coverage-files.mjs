// Which report each source file belongs to. Every source file under src has to
// be in exactly one (tests/unit/coverage-files.test.ts).
import { readdirSync } from 'node:fs';

/** Folders whose code needs no browser: the library and the hand-drawn looks. */
const UNIT_FOLDERS = ['src/lib/', 'src/ui/looks/'];

/** Measured by Vitest (`pnpm test:coverage`). */
export const UNIT_INCLUDE = UNIT_FOLDERS.map((folder) => `${folder}**/*.ts`);
export const UNIT = (file) =>
  file.endsWith('.ts') &&
  !file.endsWith('.d.ts') &&
  UNIT_FOLDERS.some((folder) => file.startsWith(folder));

/** Measured by the end-to-end run: the extension's pages and scripts. */
export const E2E = (file) =>
  /^src\/(entrypoints|ui)\/.+\.(svelte|ts)$/.test(file) && !file.endsWith('.d.ts') && !UNIT(file);

/** Every file with code in it, as `src/...` with forward slashes. */
export const sourceFiles = () =>
  readdirSync('src', { recursive: true })
    .map((file) => `src/${String(file).replaceAll('\\', '/')}`)
    .filter((file) => /\.(svelte|[cm]?[jt]sx?)$/.test(file) && !file.endsWith('.d.ts'));
