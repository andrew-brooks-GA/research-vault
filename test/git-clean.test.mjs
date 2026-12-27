import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { cleanFiles } from '../bin/lib/git-clean.ts';
import { runGit } from '../bin/lib/git.ts';
import { testEnv, tmpVault } from './helpers.mjs';

const TIMEOUT = 20_000;

beforeEach((t) => {
  const env = testEnv();
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = env[key];
  }
});

function tempDirectory(t) {
  const root = realpathSync.native(tmpVault('rv-git-clean-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function enclosingGitMarker(folder) {
  for (let directory = folder; ; directory = dirname(directory)) {
    const path = join(directory, '.git');
    const marker = statSync(path, { throwIfNoEntry: false });
    if (marker?.isFile() || marker?.isDirectory()) return path;
    if (directory === dirname(directory)) return null;
  }
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { env: testEnv(), encoding: 'utf8', timeout: TIMEOUT });
}

function repository(root, names) {
  git(root, 'init', '-q', '--template=');
  git(root, 'config', 'status.renames', 'true');
  mkdirSync(join(root, '.git', 'info'), { recursive: true });
  const files = names.map(name => join(root, name));
  for (const file of files) writeFileSync(file, 'draft\n');
  git(root, 'add', '--', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
  return files;
}

function numberedFiles(count) {
  return Array.from({ length: count }, (_, index) => `draft-${index}.md`);
}

function observeGit() {
  const calls = [];
  const run = (args, options) => {
    const pathList = args.slice(args.indexOf('--') + 1);
    const call = { command: args[1], pathList, cwd: options.cwd };
    calls.push(call);
    call.output = runGit(args, options);
    return call.output;
  };
  return { calls, run };
}

function snapshot(folder) {
  return readdirSync(folder, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
    .map(entry => [entry.name, entry.isFile() ? readFileSync(join(folder, entry.name)) : null]);
}

function linkDirectory(target, link) {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('cleanFiles asks about many files of one worktree in one status call', (t) => {
  const files = repository(tempDirectory(t), numberedFiles(30));
  const { calls, run } = observeGit();
  cleanFiles(files, run);
  assert.deepEqual(calls.map(({ command, pathList }) => [command, pathList.length]), [['status', 30], ['ls-files', 30]]);
});

test('cleanFiles makes a second batch past 200 paths', (t) => {
  const files = repository(tempDirectory(t), numberedFiles(201));
  const { calls, run } = observeGit();
  cleanFiles(files, run);
  assert.deepEqual(calls.map(({ command, pathList }) => [command, pathList.length]),
    [['status', 200], ['ls-files', 200], ['status', 1], ['ls-files', 1]]);
});

test('a path that git gives no row for and does not track is not clean', (t) => {
  const root = tempDirectory(t);
  repository(root, ['draft.md']);
  const file = join(root, '.git', 'not-tracked');
  writeFileSync(file, 'outside the index\n');
  const before = readFileSync(file);
  const { calls, run } = observeGit();
  assert.deepEqual(cleanFiles([file], run), new Set());
  assert.deepEqual(calls.map(({ output }) => output), ['', '']);
  assert.deepEqual(readFileSync(file), before);
});

test('cleanFiles names only the tracked, unchanged files', (t) => {
  const root = tempDirectory(t);
  const [edited, oldName, plain, literal] = repository(root, ['edited.md', 'old.md', 'plain.md', 'draft [x].md']);
  const newName = join(root, 'new.md');
  const untracked = join(root, 'untracked.md');
  const ignored = join(root, 'ignored.md');
  git(root, 'mv', 'old.md', 'new.md');
  appendFileSync(edited, 'edit\n');
  writeFileSync(untracked, 'untracked\n');
  writeFileSync(ignored, 'ignored\n');
  appendFileSync(join(root, '.git', 'info', 'exclude'), '\nignored.md\n');
  const { calls, run } = observeGit();
  assert.deepEqual(cleanFiles([edited, oldName, newName, untracked, ignored, plain, literal], run), new Set([plain, literal]));
  // Both rename names were part of the grouped result, so no individual fallback was needed.
  assert.match(calls[0].output, /(?:^|\0)R  new\.md\0old\.md\0/);
  assert.deepEqual(calls.map(({ command }) => command), ['status', 'ls-files']);
});

test('a file in a nested worktree is judged by that worktree', (t) => {
  const root = tempDirectory(t);
  repository(root, ['outer.md']);
  const inner = join(root, 'inner');
  appendFileSync(join(root, '.git', 'info', 'exclude'), '\ninner/\n');
  const source = tempDirectory(t);
  repository(source, ['inside.md']);
  git(source, 'worktree', 'add', '--detach', inner);
  const file = join(inner, 'inside.md');
  const { calls, run } = observeGit();
  assert.deepEqual(cleanFiles([file], run), new Set([file]));
  assert.deepEqual(calls.map(({ cwd }) => cwd), [inner, inner]);
});

function inheritedGitResult(t, expression) {
  const root = tempDirectory(t);
  const other = tempDirectory(t);
  const names = ['clean.md', 'edited.md'];
  const files = repository(root, names);
  for (const file of repository(other, names)) appendFileSync(file, 'other edit\n');
  appendFileSync(files[1], 'edit\n');
  const module = new URL('../bin/lib/git-clean.ts', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { cleanFiles, cleanInGit } from ${JSON.stringify(module)};
    const [root, ...files] = process.argv.slice(1);
    console.log(JSON.stringify(${expression}));
  `, root, ...files], {
    cwd: root, env: testEnv({ GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other }),
    encoding: 'utf8', timeout: TIMEOUT,
  });
  return { files, answer: JSON.parse(output) };
}

test('an inherited GIT_DIR does not change which repository judges a file', (t) => {
  const { files, answer } = inheritedGitResult(t, '[...cleanFiles(files)]');
  assert.deepEqual(answer, [files[0]]);
});

test('an inherited GIT_DIR does not change what cleanInGit answers', (t) => {
  const { answer } = inheritedGitResult(t, 'files.map(file => cleanInGit(root, file))');
  assert.deepEqual(answer, [true, false]);
});

test('an edited file named through a linked folder is not clean', (t) => {
  const root = tempDirectory(t);
  const docs = join(root, 'docs');
  mkdirSync(docs);
  const [physical] = repository(root, ['docs/draft.md']);
  const link = join(root, 'link');
  linkDirectory(docs, link);
  appendFileSync(physical, 'edit\n');
  const before = snapshot(docs);
  const { calls, run } = observeGit();
  assert.deepEqual(cleanFiles([join(link, 'draft.md')], run), new Set());
  assert.deepEqual(calls[0].pathList, ['docs/draft.md']);
  assert.deepEqual(snapshot(docs), before);
});

test('a file behind a link that leads to a folder outside every repository is not clean and is not changed', (t) => {
  const outside = tempDirectory(t);
  const marker = enclosingGitMarker(outside);
  if (marker) return t.skip(`temporary fixture is under a Git marker at ${marker}`);
  const root = tempDirectory(t);
  repository(root, ['draft.md']);
  writeFileSync(join(outside, 'outside.md'), 'outside\n');
  const link = join(root, 'link');
  linkDirectory(outside, link);
  const before = snapshot(outside);
  const { calls, run } = observeGit();
  assert.deepEqual(cleanFiles([join(link, 'outside.md')], run), new Set());
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshot(outside), before);
});

test('one path that git refuses does not make the others count as changed', (t) => {
  const files = repository(tempDirectory(t), ['clean.md', 'refused.md']);
  const run = (args, options) => {
    const paths = args.slice(args.indexOf('--') + 1);
    if (paths.includes('refused.md')) throw new Error('fixture path refusal');
    return runGit(args, options);
  };
  assert.deepEqual(cleanFiles(files, run), new Set([files[0]]));
});

test('a timeout makes every file of the call count as changed and asks nothing again', (t) => {
  const root = tempDirectory(t);
  const files = repository(root, ['first.md', 'second.md']);
  const before = snapshot(root);
  let calls = 0;
  const run = (args, options) => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' });
    return runGit(args, options);
  };
  assert.deepEqual(cleanFiles(files, run), new Set());
  assert.equal(calls, 1);
  assert.deepEqual(snapshot(root), before);
});

test('a file outside any repository starts no process and is not clean', (t) => {
  const root = tempDirectory(t);
  const marker = enclosingGitMarker(root);
  if (marker) return t.skip(`temporary fixture is under a Git marker at ${marker}`);
  const file = join(root, 'draft.md');
  writeFileSync(file, 'draft\n');
  const before = snapshot(root);
  const { calls, run } = observeGit();
  assert.deepEqual(cleanFiles([file], run), new Set());
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshot(root), before);
});
