import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

// Three full runs on Node 26.15.0 on Linux on 2026-12-25 each measured
// 98.07% lines, 93.73% branches and 98.81% functions. CI Linux on the same tree,
// including Docker tests skipped locally, measured 98.07%, 93.69% and 98.81%.
// Each floor is the lowest observation minus 0.5 points, rounded down to one decimal.
const COVERAGE_FLOORS = { Lines: 97.5, Branches: 93.1, Functions: 98.3 };
const COVERAGE_METRICS = [
  { name: 'Lines', hit: 'LH', found: 'LF' },
  { name: 'Branches', hit: 'BRH', found: 'BRF' },
  { name: 'Functions', hit: 'FNH', found: 'FNF' },
];
const LCOV_COUNTS = COVERAGE_METRICS.flatMap(({ hit, found }) => [hit, found]);

function parseLcov(lcov) {
  const rows = new Map();
  let row;
  for (const line of lcov.split('\n')) {
    if (line.startsWith('SF:')) {
      const source = relative(process.cwd(), resolve(line.slice(3))).replaceAll('\\', '/');
      row = {};
      rows.set(source, row);
    } else {
      const count = /^(LF|LH|BRF|BRH|FNF|FNH):(\d+)$/.exec(line);
      if (count && row) row[count[1]] = Number(count[2]);
    }
  }
  return rows;
}

function coveragePercentage(row, { hit, found }) {
  return row[found] ? 100 * row[hit] / row[found] : undefined;
}

function printCoverageRow(file, row) {
  const percentages = row ? COVERAGE_METRICS.map((metric) => {
    const percentage = coveragePercentage(row, metric);
    return percentage === undefined ? 'n/a' : `${percentage.toFixed(2)}%`;
  }).join(' | ') : 'not loaded';
  console.log(`${file} | ${percentages}`);
}

function printCoverageTable(files, rows) {
  const totals = Object.fromEntries(LCOV_COUNTS.map((count) => [count, 0]));
  const missing = [];
  console.log('\nFile | Lines | Branches | Functions');
  for (const file of files) {
    const row = rows.get(file);
    printCoverageRow(file, row);
    if (!row) missing.push(file);
    else for (const count of LCOV_COUNTS) totals[count] += row[count] ?? 0;
  }
  printCoverageRow('TOTAL (loaded code files)', totals);
  return { totals, missing };
}

function checkCoverage({ totals, missing }) {
  if (missing.length) {
    console.error(`Loaded by no test:\n${missing.join('\n')}`);
    process.exitCode = 1;
  }
  for (const metric of COVERAGE_METRICS) {
    const percentage = coveragePercentage(totals, metric);
    const floor = COVERAGE_FLOORS[metric.name];
    if (percentage !== undefined && percentage < floor) {
      console.error(`${metric.name} coverage ${percentage.toFixed(2)}% is below the coverage floor of ${floor}%.`);
      process.exitCode = 1;
    }
  }
}

// Node's default coverage exclusions drop test-like names (*.test.mjs,
// test-*.mjs and files under test/). Empty files also have no lcov record.
// Such code files would be reported as loaded by no test; none are tracked today.
// Workflows run in the Workflow tool. Their top-level return prevents loading them as modules.
const files = runGit(['ls-files', '-z', '--', 'bin/', 'hooks/', 'mcp/', 'scripts/', 'skills/'])
  .split('\0').filter((file) => /\.(?:mjs|js|ts)$/.test(file) && !file.endsWith('.d.ts')).sort();
const input = process.argv.slice(2);
// Filters and other runner options can also narrow discovery; only a default run
// can establish that the complete suite loads every file.
const partial = input.length > 0;
const temp = mkdtempSync(join(tmpdir(), 'rv-coverage-'));
const lcov = join(temp, 'coverage.lcov');
try {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./run-tests.mjs', import.meta.url)),
    '--experimental-test-coverage', '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=lcov', `--test-reporter-destination=${lcov}`, ...input],
  { stdio: 'inherit', timeout: 1220000 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`Coverage suite failed (${result.signal ?? result.status}); not-loaded check was not evaluated.`);
    process.exitCode = result.status ?? 1;
  } else process.exitCode = 0;
  const report = printCoverageTable(files, parseLcov(readFileSync(lcov, 'utf8')));
  if (partial) {
    console.log('Not-loaded check skipped: partial run.');
    console.log('Coverage floors skipped: partial run.');
  } else if (result.status === 0) checkCoverage(report);
} catch (error) {
  if (error.code !== 'ENOENT' || error.path !== lcov) throw error;
  console.error('No coverage data was written.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
