import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitInvocation } from '../bin/lib/git.ts';
import { testEnv, tmpVault } from './helpers.mjs';

const codeDir = 'bin', testDir = 'test';
const imports = (cwd, names) => names.map((name) => `import ${JSON.stringify(pathToFileURL(join(cwd, codeDir, name)).href)};\n`).join('');
const fixtureTest = join(testDir, 'fixture.test.mjs');
const unusedFunction = 'export function unused() { return 1; }\n';

function git(cwd, ...args) {
  const invocation = gitInvocation(args, { cwd });
  return execFileSync('git', invocation.args, { ...invocation.options, env: testEnv(), timeout: 20000 });
}

function fixture(t, extraCode = {}) {
  const cwd = tmpVault('rv-coverage-fixture-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, codeDir));
  mkdirSync(join(cwd, testDir));
  mkdirSync(join(cwd, 'schema'));
  for (const name of ['taxonomy.json', 'frontmatter.schema.json', 'AGENTS.golden.md']) {
    cpSync(new URL(`../schema/${name}`, import.meta.url), join(cwd, 'schema', name));
  }
  git(cwd, 'init', '-q');
  writeFileSync(join(cwd, codeDir, 'a.mjs'), 'export const a = 1;\n');
  writeFileSync(join(cwd, codeDir, 'b.mjs'), 'export const b = 2;\n');
  for (const [name, source] of Object.entries(extraCode)) writeFileSync(join(cwd, codeDir, name), source);
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs']));
  git(cwd, 'add', '--', codeDir, testDir);
  return cwd;
}
function run(cwd, script, args = []) {
  return spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), ...args], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 20000,
  });
}

test('coverage fails for an absent code file', { timeout: 30000 }, (t) => {
  const cwd = fixture(t);
  const missing = run(cwd, 'coverage.mjs');
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /^Loaded by no test:\nbin\/b.mjs\n$/m);
  assert.doesNotMatch(missing.stderr, /coverage floor/i);
  assert.match(missing.stdout, /bin\/a.mjs \| 100.00%/);
  assert.equal(readFileSync(join(cwd, codeDir, 'b.mjs'), 'utf8'), 'export const b = 2;\n');
});

test('coverage fails a full run below the lines floor', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, {
    'a.mjs': "if (false) {\n  const message = 'unreachable';\n  throw new Error(message);\n}\nexport const value = 1;\n",
  });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^Lines coverage 50\.00% is below the coverage floor of \d+(?:\.\d+)?%\.$/m);
});

test('coverage fails a full run below the branches floor', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, {
    'a.mjs': 'export const a = Boolean(1) ? 1 : 2;\n',
    'b.mjs': 'export const b = Boolean(1) ? 1 : 2;\n',
  });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^Branches coverage 50\.00% is below the coverage floor of \d+(?:\.\d+)?%\.$/m);
});

test('coverage fails a full run below the functions floor', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'a.mjs': unusedFunction });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^Functions coverage 0\.00% is below the coverage floor of \d+(?:\.\d+)?%\.$/m);
});

test('coverage passes a full run that meets all floors', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, {
    'a.mjs': 'export function called(value) { return value ? 1 : 2; }\ncalled(true);\ncalled(false);\n',
  });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^TOTAL \(loaded code files\) \| 100\.00% \| 100\.00% \| 100\.00%$/m);
  assert.doesNotMatch(result.stderr, /coverage floor/i);
});

test('coverage skips floors for a partial run below a floor', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'a.mjs': unusedFunction });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs', [fixtureTest]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^Coverage floors skipped: partial run\.$/m);
  assert.doesNotMatch(result.stderr, /coverage floor/i);
});

test('coverage reports an unloaded file and a floor failure together', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'a.mjs': unusedFunction });
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^Loaded by no test:\nbin\/b.mjs$/m);
  assert.match(result.stderr, /^Functions coverage 0\.00% is below the coverage floor of \d+(?:\.\d+)?%\.$/m);
});

test('coverage requires a tracked TypeScript module to be loaded', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'value.ts': 'export const value: number = 1;\n' });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^Loaded by no test:\nbin\/value.ts\n$/m);
});

test('coverage reports a directly imported TypeScript module under its source path', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'value.ts': 'export const value: number = 1;\n' });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs', 'value.ts']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^bin\/value.ts \| 100\.00%/m);
});

test('coverage omits .d.ts declarations from the code file list', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'types.d.ts': 'export declare const x: number;\n' });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs', 'b.mjs']));
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const files = result.stdout.split('\n').filter((line) => line.startsWith('bin/')).map((line) => line.split(' | ')[0]);
  assert.deepEqual(files, [`${codeDir}/a.mjs`, `${codeDir}/b.mjs`]);
});

test('coverage preserves the runner status when no coverage data was written', { timeout: 30000 }, (t) => {
  const result = run(fixture(t), 'coverage.mjs', ['--bogus-flag']);
  assert.equal(result.status, 9, result.stdout + result.stderr);
  assert.equal(result.stderr.split('\n').filter((line) => line === 'No coverage data was written.').length, 1);
  assert.doesNotMatch(result.stderr, /ENOENT|\n\s+at /);
  assert.doesNotMatch(result.stdout, /File \| Lines \| Branches \| Functions|TOTAL \(loaded code files\)/);
});

test('coverage skips the missing-file gate for a partial run', { timeout: 30000 }, (t) => {
  const result = run(fixture(t), 'coverage.mjs', [fixtureTest]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Not-loaded check skipped: partial run/);
  assert.doesNotMatch(result.stderr, /Loaded by no test/);
});

test('coverage distinguishes a failing suite from an unloaded file', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'a.mjs': unusedFunction });
  writeFileSync(join(cwd, fixtureTest), imports(cwd, ['a.mjs']) + "throw new Error('fixture failure');\n");
  const result = run(cwd, 'coverage.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Coverage suite failed \(1\)/);
  assert.doesNotMatch(result.stderr, /Loaded by no test|coverage floor/i);
});

test('drift command rejects a changed golden without rewriting it', { timeout: 30000 }, (t) => {
  const cwd = fixture(t);
  const clean = run(cwd, 'check-agentsmd-drift.mjs');
  assert.equal(clean.status, 0, clean.stderr);
  const golden = join(cwd, 'schema/AGENTS.golden.md');
  writeFileSync(golden, 'changed golden\n');
  const result = run(cwd, 'check-agentsmd-drift.mjs');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AGENTS.md drift: generator output differs/);
  assert.equal(readFileSync(golden, 'utf8'), 'changed golden\n');
});

test('encoding command rejects a tracked BOM without rewriting it', { timeout: 30000 }, (t) => {
  const cwd = fixture(t);
  const file = join(cwd, codeDir, 'a.mjs');
  const bytes = Buffer.from('\uFEFFexport const a = 1;\n');
  writeFileSync(file, bytes);
  const result = run(cwd, 'check-encoding.mjs');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^BOM: bin\/a.mjs$/m);
  assert.deepEqual(readFileSync(file), bytes);
});

test('encoding command reports the filename of a tracked TypeScript BOM', { timeout: 30000 }, (t) => {
  const bytes = Buffer.from('\uFEFFexport const value: number = 1;\n');
  const cwd = fixture(t, { 'value.ts': bytes });
  const result = run(cwd, 'check-encoding.mjs');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^BOM: bin\/value.ts$/m);
  assert.deepEqual(readFileSync(join(cwd, codeDir, 'value.ts')), bytes);
});

test('repository attributes apply text auto and LF to a TypeScript file', { timeout: 30000 }, (t) => {
  const cwd = fixture(t, { 'value.ts': 'export const value: number = 1;\n' });
  cpSync(new URL('../.gitattributes', import.meta.url), join(cwd, '.gitattributes'));
  assert.equal(git(cwd, 'check-attr', 'text', 'eol', '--', `${codeDir}/value.ts`),
    'bin/value.ts: text: auto\nbin/value.ts: eol: lf\n');
});
