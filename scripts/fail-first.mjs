// fail-first: shows that a test fails without the change it tests, and passes with it.
//   node scripts/fail-first.mjs <test file>... [--name <pattern>] [--base <revision>]
// It checks out the base revision (HEAD by default) in a temporary worktree, copies the named test files of the
// working tree into it, runs them there and then in the working tree, and prints both results as the record
// AGENTS.md asks a commit message to hold. Exit 0 only when the base run fails and the working tree's passes;
// exit 2 when a run could not be judged (it was stopped, a test timed out, a test helper was missing at the base,
// or no test ran in the working tree) or no run was made (usage, revision, checkout). It compares two trees; why the base fails is the author's to read.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

// What Node prints when a test file cannot be loaded: a module that is not there, or an export it lacks.
const LOAD_FAILURE = /Error \[ERR_MODULE_NOT_FOUND\]|SyntaxError: The requested module \S+ does not provide an export named/;
const ASSERTION = /ERR_ASSERTION/;
// A module that is not there and lives under test/: a helper the base lacks, not the change under test.
const HELPER_MISSING = /Cannot find module '[^']*[\\/]test[\\/][^']*'|The requested module '[^']*helpers[^']*' does not provide/;
// A test the runner stopped for taking too long, which says nothing about the change.
const TIMED_OUT = /test timed out after|Run timed out/;
const GIT_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 1_200_000;
// Where the development tools are installed (not tracked, so not there in a new worktree).
const TOOLS = ['tooling', 'node_modules'];
const USAGE = 'usage: node scripts/fail-first.mjs <test file>... [--name <pattern>] [--base <revision>]\n';

// The words after "fail-first" on the command line: test files, an optional name pattern and base revision.
export function failFirstArgs(words) {
  const options = { files: [], name: null, base: 'HEAD' };
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--name' || word === '--base') {
      const value = words[++i];
      if (value === undefined || value.startsWith('--')) return null;
      options[word.slice(2)] = value;
    } else if (word.startsWith('--')) return null;
    else options.files.push(word);
  }
  return options.files.length ? options : null;
}

// Whether a test file's path stays inside the repository: relative, with no .. part.
export function insideRepository(file) {
  return !isAbsolute(file) && !file.split(/[\\/]/).includes('..') && file !== '';
}

// What a run without the change showed: the test failed on an assertion, could not be loaded (a file or an export
// the change adds), passed (so it does not test the change), or cannot be judged.
export function baseVerdict({ status, output, stopped }) {
  if (stopped || TIMED_OUT.test(output)) return 'not judged: the run was stopped or did not end in time';
  if (status === 0) return 'passed';
  if (ASSERTION.test(output)) return 'failed';
  if (HELPER_MISSING.test(output)) return 'not judged: a test helper is missing at the base';
  return LOAD_FAILURE.test(output) ? 'failed to load' : 'failed';
}

// The record, and what it shows: 0 the change is tested, 1 it is not, 2 a run could not be judged.
export function failFirstRecord({ files, name, base, revision, baseResult, candidate }) {
  // A file in which no test ran is reported by the runner as one passed line under the file's own name.
  const output = candidate.output ?? '';
  const ranNone = !candidate.stopped && files.every((file) => output.includes(`\u2714 ${file} (`));
  const timedOut = !candidate.stopped && TIMED_OUT.test(output);
  const judged = !baseResult.startsWith('not judged') && !candidate.stopped && !ranNone && !timedOut;
  const candidatePassed = candidate.status === 0;
  const lines = [
    `fail-first: ${files.join(' ')}${name ? ` --name ${JSON.stringify(name)}` : ''}`,
    `  without the change (${base} at ${revision}): ${baseResult}${baseResult === 'passed' ? ', so the test does not need the change' : ''}`,
    `  with the change (working tree): ${candidate.stopped || timedOut ? 'not judged: the run was stopped or did not end in time' : ranNone ? 'not judged: no test ran (does the name match one?)' : candidatePassed ? 'passed' : 'FAILED'}`,
  ];
  return { code: !judged ? 2 : baseResult !== 'passed' && candidatePassed ? 0 : 1, text: lines.join('\n') };
}

function run(cwd, files, name) {
  const args = [join(cwd, 'scripts', 'run-tests.mjs'), ...(name ? [`--test-name-pattern=${name}`] : []), ...files];
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: Infinity });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`, stopped: Boolean(result.error) || result.signal !== null || result.status === null };
}

function main(words) {
  const options = failFirstArgs(words);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  // Inside the repository by its real path too, so a linked folder on the way cannot lead out of it.
  const within = (folder, path) => realpathSync(path).startsWith(realpathSync(folder) + sep);
  const isTestFile = (file) => insideRepository(file) && lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() === true && within(root, join(root, file));
  if (!options || !options.files.every(isTestFile)) {
    process.stderr.write(`${USAGE}each test file is a path inside the repository, relative to its root, naming a regular file\n`);
    return 2;
  }
  const git = (args) => { try { return runGit(args, { cwd: root, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }); } catch { return null; } };
  const revision = (git(['rev-parse', '--short', '--verify', `${options.base}^{commit}`]) ?? '').trim();
  if (!revision) {
    process.stderr.write(`fail-first: ${options.base} is not a revision\n`);
    return 2;
  }
  // A signal that would end this process is noted instead, so that the worktree below is removed. An interrupt
  // from the keyboard also reaches the test run, which then counts as stopped.
  let interrupted = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { interrupted = true; });
  const tree = mkdtempSync(join(tmpdir(), 'rv-fail-first-'));
  try {
    if (git(['worktree', 'add', '--detach', '--quiet', tree, revision]) === null) {
      process.stderr.write('fail-first: could not check out the base revision\n');
      return 2;
    }
    for (const file of options.files) {
      mkdirSync(dirname(join(tree, file)), { recursive: true });
      if (!within(tree, dirname(join(tree, file)))) {
        process.stderr.write(`fail-first: ${file}: its folder at the base leads out of the worktree\n`);
        return 2;
      }
      cpSync(join(root, file), join(tree, file));
    }
    // The development tools are copied, not linked: a base run must not be able to change the working tree's.
    const tools = join(root, ...TOOLS);
    if (existsSync(tools) && !existsSync(join(tree, ...TOOLS))) {
      mkdirSync(dirname(join(tree, ...TOOLS)), { recursive: true });
      cpSync(tools, join(tree, ...TOOLS), { recursive: true, verbatimSymlinks: true });
    }
    const without = run(tree, options.files, options.name);
    const candidate = interrupted ? { status: null, output: '', stopped: true } : run(root, options.files, options.name);
    const record = failFirstRecord({ ...options, revision, baseResult: baseVerdict({ ...without, stopped: without.stopped || interrupted }), candidate: { ...candidate, stopped: candidate.stopped || interrupted } });
    process.stdout.write(`${record.text}\n`);
    return record.code;
  } finally {
    git(['worktree', 'remove', '--force', tree]);
    rmSync(tree, { recursive: true, force: true });
    git(['worktree', 'prune']);
    if ((git(['worktree', 'list', '--porcelain']) ?? '').includes(tree)) process.stderr.write(`fail-first: the worktree ${tree} is still registered; run git worktree prune\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
