// Puts together what the end-to-end tests recorded (`pnpm test:e2e:coverage`),
// lists the code that never ran, and fails when there is any. The few places
// that cannot run in a test browser are in tests/e2e/uncovered.json, each with
// the reason (`around` takes in that many lines before and after); an entry
// there that is not needed any more fails, too. So does a source file that is
// not in the report at all.
import { readFileSync } from 'node:fs';
import { CoverageReport } from 'monocart-coverage-reports';
import { coverage } from '../tests/e2e/coverage.ts';
import { E2E, sourceFiles } from './coverage-files.mjs';

const results = await new CoverageReport(coverage).generate();
if (!results) throw new Error('Nothing recorded. Run the tests with COVERAGE=1 first.');

const allowed = JSON.parse(readFileSync('tests/e2e/uncovered.json', 'utf8'));
const used = new Set();
const files = JSON.parse(readFileSync(`${coverage.outputDir}/coverage-final.json`, 'utf8'));
let missing = 0;

// The line figures also count a line of which only a part never ran, which
// the statements and branches do not always show.
const parts = new Map(
  results.files.map((file) => [
    file.sourcePath,
    Object.entries(file.data.lines)
      .filter(([, hits]) => hits === 0 || typeof hits === 'string')
      .map(([line]) => Number(line)),
  ]),
);

for (const [file, c] of Object.entries(files)) {
  const lines = readFileSync(file, 'utf8').split('\n');
  /** What never ran, by line: one entry a line is enough to find it. */
  const gaps = new Map();
  const note = (kind, line) => {
    const code = (lines[line - 1] ?? '').trim();
    const near = (n) => lines.slice(Math.max(0, line - 1 - n), line + n).join('\n');
    const known = allowed.find((a) => a.file === file && near(a.around ?? 0).includes(a.code));
    if (known) used.add(known);
    else if (!gaps.has(line)) gaps.set(line, `${kind}: ${code.slice(0, 100)}`);
  };
  for (const [id, n] of Object.entries(c.f)) if (!n) note('function', c.fnMap[id].loc.start.line);
  for (const [id, all] of Object.entries(c.b)) {
    const { locations, loc } = c.branchMap[id];
    all.forEach((n, i) => {
      if (!n) note('branch', locations[i].start.line ?? loc.start.line);
    });
  }
  for (const [id, n] of Object.entries(c.s)) if (!n) note('line', c.statementMap[id].start.line);
  for (const line of parts.get(file)) note('part of a line', line);
  if (!gaps.size) continue;
  missing += gaps.size;
  console.log(`\n${file} (${gaps.size})`);
  for (const [line, what] of [...gaps].sort((a, b) => a[0] - b[0]))
    console.log(`  ${line} ${what}`);
}

const absent = sourceFiles().filter((file) => E2E(file) && !files[file]);
for (const file of absent) console.log(`\nNot in the report at all: ${file}`);
const stale = allowed.filter((a) => !used.has(a));
for (const a of stale) console.log(`\nNot needed in uncovered.json: ${a.file}: ${a.code}`);
if (missing || stale.length || absent.length) {
  console.log(`\n${missing} lines of the extension are not covered completely.`);
  process.exit(1);
}
console.log(`\nEverything ran, except the ${allowed.length} places in tests/e2e/uncovered.json.`);
