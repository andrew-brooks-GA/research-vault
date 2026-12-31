import { gateReplyText } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fixtureVault, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import { reviewRequest } from '../bin/lib/codex-review.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const TIME_LIMIT = { timeout: 60_000 };
const NO_FILES = 'staged gated files: none\n';
const STALE = 'src/show.lua: none (content PASS; dep 1.2.3 -> 2.0.0 in sym:show)\n';
const UNREADABLE = 'error: versions.dep: cannot read deps.txt\n';
const code = (key, version) => `-- 2026-01-01-fx-doc@${key}=${version}\nlocal function show()\n  return 1\nend\n`;
const versionFile = (key, file) => ({ file, pattern: `^${key} (\\S+)` });

function checkout(root) {
  const run = (command, args) => {
    const reply = spawnSync(command, args, { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 15_000 });
    assert.ifError(reply.error);
    return [reply.status, reply.stdout, reply.stderr];
  };
  const ok = ([status, stdout, stderr]) => {
    assert.equal(status, 0, stderr);
    return stdout;
  };
  const gitResult = (...args) => run('git', [
    '-c', 'user.name=Gate test', '-c', 'user.email=gate@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ]);
  const git = (...args) => ok(gitResult(...args));
  const cli = (...args) => run(process.execPath, [CLI, ...args]);
  const gate = (...args) => cli('gate', ...args);
  const check = () => gate('staged', '--check');
  const write = (file, content) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const stage = (file, content) => {
    write(file, content);
    git('add', '--', file);
  };
  const review = (file, ...args) => {
    const list = JSON.parse(ok(gate('evidence', file, ...args, '--json')));
    write('reply.json', gateReplyText(list));
    ok(gate('record', file, '--reply', 'reply.json', '--expect', list.reviewHash));
  };
  return { root, git, gitResult, cli, check, write, stage, review };
}

function repository(t, { nested = false, otherKey = false, trackVersions = true, commit = true, versionsFile = 'deps.txt', ignoredBinding = false, codeGlobs = ['**/*.lua'] } = {}) {
  const root = tmpVault('rv-staged-versions-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = checkout(root);
  const { git, write, review } = main;
  git('init', '-q');
  if (ignoredBinding) write('.gitignore', '/.research-vault.json\n/wt/\n');
  fixtureVault(join(root, 'research'));
  write('.research-vault.json', JSON.stringify({
    vault: 'research', gates: { globs: ['*.md'] },
    code: { globs: codeGlobs, versions: { dep: versionFile('dep', versionsFile), ...(otherKey && { other: versionFile('other', 'other.txt') }) } },
  }));
  write(versionsFile, 'dep 1.2.3\n');
  if (nested) {
    fixtureVault(join(root, 'nested/research'));
    write('nested/.research-vault.json', JSON.stringify({
      vault: 'research', code: { globs: ['src/*.lua'], versions: { dep: versionFile('dep', 'nested-deps.txt') } },
    }));
    write('nested/nested-deps.txt', 'dep 1.2.3\n');
  }
  if (otherKey) {
    write('other.txt', 'other 1.2.3\n');
    write('src/other.lua', code('other', '1.2.3'));
    review('src/other.lua');
  }
  const file = nested ? 'nested/src/show.lua' : 'src/show.lua';
  write(file, code('dep', '1.2.3'));
  review(file);
  if (commit) {
    git('add', '-f', '.', ...(trackVersions ? [] : [`:(exclude)${versionsFile}`]),
      ...(ignoredBinding ? [':(exclude).research-vault.json'] : []));
    git('commit', '-qm', 'Reviewed pinned declaration');
  }
  return main;
}

function repositoryWithWorktree(t) {
  const main = repository(t, { ignoredBinding: true });
  const worktree = checkout(join(main.root, 'wt'));
  main.git('worktree', 'add', '--detach', '--quiet', worktree.root);
  return { main, worktree };
}

function worktreeWithUpdatedVersion(t) {
  const { main, worktree } = repositoryWithWorktree(t);
  const file = 'src/show.lua';
  main.write('deps.txt', 'dep 1.0.0\n');
  main.write(file, code('dep', '2.0.0'));
  worktree.write('deps.txt', 'dep 2.0.0\n');
  worktree.write(file, code('dep', '2.0.0'));
  return { main, worktree, file };
}

test("gate status in a worktree that inherits the binding compares a pin with the worktree's versions file", TIME_LIMIT, (t) => {
  const { main, worktree, file } = worktreeWithUpdatedVersion(t);
  const versionsFile = join(main.root, 'deps.txt');
  const before = readFileSync(versionsFile);
  const [status, stdout, stderr] = worktree.cli('gate', 'status', file);
  assert.deepEqual(readFileSync(versionsFile), before);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^wt\/src\/show\.lua: none /);
  assert.doesNotMatch(stdout, / -> /);
});

function repositoryWithVendor(t) {
  const main = repository(t);
  const bindingFile = '.research-vault.json';
  const binding = JSON.parse(readFileSync(join(main.root, bindingFile), 'utf8'));
  binding.code.globs = ['vendor/lib/src/*.lua'];
  main.write(bindingFile, JSON.stringify(binding));
  const vendor = checkout(join(main.root, 'vendor/lib'));
  const file = 'src/show.lua';
  vendor.write(file, code('dep', '1.2.3'));
  vendor.write('deps.txt', 'dep 1.2.3\n');
  vendor.git('init', '-q');
  vendor.git('add', '--', file, 'deps.txt');
  vendor.git('commit', '-qm', 'Add vendored code');
  return { main, vendor, file: 'vendor/lib/src/show.lua' };
}

test("gate status on a code file in a separate repository below the bound root resolves code globs at the binding's folder", TIME_LIMIT, (t) => {
  const { main, file } = repositoryWithVendor(t);
  const [status, stdout, stderr] = main.cli('gate', 'status', file);
  assert.equal(status, 0, stderr);
  assert.match(stdout, / \(changed units: sym:show\)\n$/);
});

function temporaryFolder(t, prefix) {
  const folder = tmpVault(prefix);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

test('check and gate status run from a pre-commit hook of a linked worktree still refuse a stale pin', TIME_LIMIT, (t) => {
  const main = repository(t, { codeGlobs: ['src/*.lua'] });
  const folder = temporaryFolder(t, 'rv-worktree-hook-');
  const worktree = checkout(join(folder, 'wt'));
  main.git('worktree', 'add', '--detach', '--quiet', worktree.root);
  worktree.stage('deps.txt', 'dep 9.9.9\n');
  const hooks = join(folder, 'hooks');
  mkdirSync(hooks);
  const statuses = join(folder, 'statuses');
  const node = `${shellQuote(process.execPath)} ${shellQuote(CLI)}`;
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh
${node} check --check src/show.lua
check_status=$?
${node} gate status --check src/show.lua
gate_status=$?
printf '%s\\n' "$check_status" "$gate_status" > ${shellQuote(statuses)}
if [ "$check_status" -ne 0 ] || [ "$gate_status" -ne 0 ]; then exit 1; fi
`, { mode: 0o755 });
  const before = snapshot(worktree.root);
  const index = worktree.git('ls-files', '--stage');
  const head = worktree.git('rev-parse', 'HEAD');
  const [status] = worktree.gitResult('-c', `core.hooksPath=${hooks}`, 'commit', '-qm', 'Bump dependency');
  assert.equal(readFileSync(statuses, 'utf8'), '1\n1\n');
  assert.equal(status, 1);
  assert.equal(worktree.git('rev-parse', 'HEAD'), head);
  assert.equal(worktree.git('ls-files', '--stage'), index);
  assert.deepEqual(snapshot(worktree.root), before);
});

function linkedPath(t, root) {
  const link = join(temporaryFolder(t, 'rv-bound-link-'), 'link');
  symlinkSync(root, link, 'junction');
  return link;
}

function linkedWorktreeWithStalePin(t) {
  const { main, worktree } = repositoryWithWorktree(t);
  const file = 'src/show.lua';
  worktree.review(file);
  main.write('deps.txt', 'dep 9.9.9\n');
  worktree.write('deps.txt', 'dep 9.9.9\n');
  return { main, worktree, file, linkedWorktree: join(linkedPath(t, main.root), 'wt') };
}

function assertStalePin([status, stdout, stderr]) {
  assert.equal(status, 1, stderr || stdout);
  assert.match(stdout, /dep 1\.2\.3 -> 9\.9\.9/);
}

function boundFolderWithWorktrees(t) {
  const source = checkout(temporaryFolder(t, 'rv-worktree-source-'));
  source.git('init', '-q', '-b', 'main');
  source.stage('src/show.lua', code('dep', '1.2.3'));
  source.stage('deps.txt', 'dep 1.2.3\n');
  source.git('commit', '-qm', 'Add pinned declaration');

  const bound = checkout(temporaryFolder(t, 'rv-bound-worktrees-'));
  bound.git('clone', '--bare', '--quiet', source.root, 'repo.git');
  bound.git('--git-dir=repo.git', 'worktree', 'add', '--quiet', 'main', 'main');
  bound.git('--git-dir=repo.git', 'worktree', 'add', '--quiet', '-b', 'feat', 'feat', 'main');
  fixtureVault(join(bound.root, 'research'));
  bound.write('.research-vault.json', JSON.stringify({
    vault: 'research',
    code: { globs: ['*/src/*.lua'], versions: { dep: versionFile('dep', 'main/deps.txt') } },
  }));
  bound.review('main/src/show.lua');
  bound.review('feat/src/show.lua');
  bound.write('main/deps.txt', 'dep 9.9.9\n');
  return bound;
}

function boundFolderWithBothCodeGlobRoots(t) {
  const bound = boundFolderWithWorktrees(t);
  const worktree = checkout(join(bound.root, 'main'));
  worktree.write('main/deps.txt', 'dep 1.2.3\n');
  worktree.write('pkg/src/a.lua', code('dep', '1.2.3'));
  return { bound, worktree };
}

test("check with no path inside a worktree lists the worktree file that the binding's glob names from the binding's folder", TIME_LIMIT, (t) => {
  const { bound, worktree } = boundFolderWithBothCodeGlobRoots(t);
  const before = snapshot(bound.root);
  const [status, stdout, stderr] = worktree.cli('check', '--check');
  assert.deepEqual(snapshot(bound.root), before);
  assert.equal(status, 1, stderr || stdout);
  assert.ok(stdout.split('\n').includes('STALE     src/show.lua:1 show  2026-01-01-fx-doc  (dep 1.2.3 -> 9.9.9)'), stdout);
});

test('check with no path inside a worktree leaves out the files of other checkouts', TIME_LIMIT, (t) => {
  const { worktree } = boundFolderWithBothCodeGlobRoots(t);
  const [, stdout] = worktree.cli('check', '--check');
  assert.doesNotMatch(stdout, /^\S+\s+\.\.\/feat\/src\/show\.lua:1 /m);
});

test("gate status on a worktree file that the binding's glob names from the binding's folder compares its pin with the binding's versions file", TIME_LIMIT, (t) => {
  const bound = boundFolderWithWorktrees(t);
  const before = snapshot(bound.root);
  const result = bound.cli('gate', 'status', '--check', 'main/src/show.lua');
  assert.deepEqual(snapshot(bound.root), before);
  assertStalePin(result);
});

test("check with no path finds the worktree files that the binding's glob names from the binding's folder", TIME_LIMIT, (t) => {
  const bound = boundFolderWithWorktrees(t);
  const before = snapshot(bound.root);
  const [status, stdout, stderr] = bound.cli('check', '--check');
  assert.deepEqual(snapshot(bound.root), before);
  assert.equal(status, 1, stderr || stdout);
  assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('STALE ')), [
    'STALE     feat/src/show.lua:1 show  2026-01-01-fx-doc  (dep 1.2.3 -> 9.9.9)',
    'STALE     main/src/show.lua:1 show  2026-01-01-fx-doc  (dep 1.2.3 -> 9.9.9)',
  ]);
});

test("gate status on a file reached through a link into a worktree's folder keeps the binding's folder", TIME_LIMIT, (t) => {
  const { main, worktree } = repositoryWithWorktree(t);
  const link = join(main.root, 'sub');
  symlinkSync(join(worktree.root, 'src'), link, 'junction');
  main.write('.research-vault.json', JSON.stringify({
    vault: 'research',
    code: { globs: ['sub/*.lua'], versions: { dep: versionFile('dep', 'deps.txt') } },
  }));
  main.review('sub/show.lua');
  main.write('deps.txt', 'dep 9.9.9\n');
  const before = snapshot(main.root);
  const target = readlinkSync(link);
  const result = main.cli('gate', 'status', '--check', 'sub/show.lua');
  assert.deepEqual(snapshot(main.root), before);
  assert.equal(readlinkSync(link), target);
  assertStalePin(result);
});

test('gate status on a worktree file reached through a symbolic link gives the verdict of its physical path', TIME_LIMIT, (t) => {
  const { main, worktree, file, linkedWorktree } = linkedWorktreeWithStalePin(t);
  const before = snapshot(main.root);
  assertStalePin(main.cli('gate', 'status', '--check', join(worktree.root, file)));
  assertStalePin(main.cli('gate', 'status', '--check', join(linkedWorktree, file)));
  assert.deepEqual(snapshot(main.root), before);
});

test("gate status on a file of a separate repository reached through a symbolic link keeps the binding's folder", TIME_LIMIT, (t) => {
  const { main, vendor, file } = repositoryWithVendor(t);
  main.review(file);
  main.write('deps.txt', 'dep 9.9.9\n');
  vendor.write('deps.txt', 'dep 9.9.9\n');
  const before = snapshot(main.root);
  assertStalePin(main.cli('gate', 'status', '--check', join(linkedPath(t, main.root), file)));
  assert.deepEqual(snapshot(main.root), before);
});

test('check with a worktree cwd reached through a symbolic link refuses a stale pin', TIME_LIMIT, (t) => {
  const { main, file, linkedWorktree } = linkedWorktreeWithStalePin(t);
  const before = snapshot(main.root);
  assertStalePin(main.cli('check', '--check', '--cwd', linkedWorktree, file));
  assert.deepEqual(snapshot(main.root), before);
});

test('check from the physical folder with an absolute path through a symbolic link refuses a stale pin', TIME_LIMIT, (t) => {
  const { main, file, linkedWorktree } = linkedWorktreeWithStalePin(t);
  const before = snapshot(main.root);
  assertStalePin(main.cli('check', '--check', join(linkedWorktree, file)));
  assert.deepEqual(snapshot(main.root), before);
});

test("check in a worktree that inherits the binding compares a pin with the worktree's versions file", TIME_LIMIT, (t) => {
  const { worktree, file } = worktreeWithUpdatedVersion(t);
  const [status, stdout, stderr] = worktree.cli('check', '--check', file);
  assert.equal(status, 0, stderr || stdout);
  assert.equal(stdout.split('\n').find(line => line.startsWith('versions: ')), 'versions: dep=2.0.0');
});

test('gate evidence in a worktree that inherits the binding reports a matching pin as ok', TIME_LIMIT, (t) => {
  const { worktree, file } = worktreeWithUpdatedVersion(t);
  const [status, stdout, stderr] = worktree.cli('gate', 'evidence', '--changed', file);
  assert.equal(status, 0, stderr);
  assert.equal(stdout.split('\n').find(line => line.startsWith('unit sym:show ')), 'unit sym:show wt/src/show.lua:1-4 ok u1 evidence:whole-draft');
});

test('host review codex in a worktree that inherits the binding accepts a matching pin for review', TIME_LIMIT, (t) => {
  const { main, worktree, file } = worktreeWithUpdatedVersion(t);
  const request = reviewRequest(teachGate, { draft: join(worktree.root, file), vault: join(main.root, 'research') });
  assert.deepEqual(request.units, ['sym:show']);
});

function snapshot(root) {
  return readdirSync(root, { withFileTypes: true, recursive: true })
    .map(entry => [entry, join(entry.parentPath, entry.name)])
    .filter(([entry, path]) => entry.isFile() && !path.startsWith(join(root, '.git') + sep))
    .map(([, path]) => [path, readFileSync(path)])
    .sort(([first], [second]) => first.localeCompare(second));
}

function refusesMissingVersions({ root, git, check }) {
  const before = snapshot(root);
  const index = git('ls-files', '--stage');
  assert.deepEqual(check(), [2, '', UNREADABLE]);
  assert.deepEqual(snapshot(root), before);
  assert.equal(git('ls-files', '--stage'), index);
}

function repositoryWithUnreadableBinding(t) {
  const context = repository(t);
  const { git, write } = context;
  write('sub/.research-vault.json', '{');
  write('sub/package.json', '{"version":"1.2.3"}\n');
  write('sub/show.lua', code('dep', '1.2.3'));
  git('add', '-f', '--', 'sub');
  git('commit', '-qm', 'Nested package');
  return context;
}

test('gate staged reports no files with a clean index', TIME_LIMIT, (t) => {
  const { check } = repository(t);
  assert.deepEqual(check(), [0, NO_FILES, '']);
});

test('gate staged selects an unstaged code file by its staged versions file', TIME_LIMIT, (t) => {
  const { git, stage, check } = repository(t);
  stage('deps.txt', 'dep 2.0.0\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'deps.txt\n');
  assert.deepEqual(check(), [1, STALE, '']);
});

const CRLF_CODE_FILE = 'src/show.js';

function repositoryWithStagedCrlf(t) {
  const root = temporaryFolder(t, 'rv-staged-crlf-');
  const context = checkout(root);
  const { git, write, review, stage } = context;
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  fixtureVault(join(root, 'research'));
  write('.research-vault.json', JSON.stringify({
    vault: 'research',
    code: { globs: [CRLF_CODE_FILE], versions: { dep: versionFile('dep', 'deps.txt') } },
  }));
  write('deps.txt', 'dep 1.2.3\n');
  const source = '// 2026-01-01-fx-doc@dep=1.2.3\nfunction show() {\n  return 1;\n}\n';
  write(CRLF_CODE_FILE, source);
  review(CRLF_CODE_FILE);
  git('add', '-f', '.');
  git('commit', '-qm', 'Review LF code');
  const crlf = source.replaceAll('\n', '\r\n');
  stage(CRLF_CODE_FILE, crlf);
  assert.equal(git('show', `:${CRLF_CODE_FILE}`), crlf);
  return context;
}

test('gate staged lists a staged CRLF code file with its LF approval', TIME_LIMIT, (t) => {
  const { git, check } = repositoryWithStagedCrlf(t);
  assert.equal(git('diff', '--cached', '--name-only'), `${CRLF_CODE_FILE}\n`);
  assert.deepEqual(check(), [0, 'src/show.js: PASS\n', '']);
});

test('gate staged selects a CRLF code file when only its versions file is staged', TIME_LIMIT, (t) => {
  const { root, git, stage, check } = repositoryWithStagedCrlf(t);
  git('commit', '-qm', 'Use CRLF code');
  stage('deps.txt', 'dep 2.0.0\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'deps.txt\n');
  const before = snapshot(root);
  const index = git('ls-files', '--stage');
  const result = check();
  assert.deepEqual(snapshot(root), before);
  assert.equal(git('ls-files', '--stage'), index);
  assert.deepEqual(result, [1, 'src/show.js: none (content PASS; dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test("in a worktree below a bound root, gate staged judges a staged linked code file with the worktree's versions file", TIME_LIMIT, (t) => {
  const { main, worktree } = repositoryWithWorktree(t);
  const file = 'src/show.lua';
  const changedCode = code('dep', '1.2.3').replace('return 1', 'return 2');
  main.stage(file, changedCode);
  worktree.stage(file, changedCode);
  main.write('deps.txt', 'dep 2.0.0\n');
  worktree.write('deps.txt', 'dep 3.0.0\n');
  const verdict = 'none (verification required: 2026-01-01-fx-doc@dep=1.2.3 in sym:show)';
  assert.deepEqual(main.check(), [1, `src/show.lua: ${verdict}\n`, '']);
  assert.deepEqual(worktree.check(), [1, `wt/src/show.lua: ${verdict}\n`, '']);
});

test("in a worktree below a bound root, a staged versions file selects the worktree's pinned code", TIME_LIMIT, (t) => {
  const { worktree } = repositoryWithWorktree(t);
  worktree.review('src/show.lua');
  worktree.stage('deps.txt', 'dep 2.0.0\n');
  assert.equal(worktree.git('diff', '--cached', '--name-only'), 'deps.txt\n');
  assert.deepEqual(worktree.check(), [1, `wt/${STALE}`, '']);
});

test('gate staged requires a claims round for a moved pin before accepting it', TIME_LIMIT, (t) => {
  const { stage, write, check, review } = repository(t);
  stage('deps.txt', 'dep 2.0.0\n');
  stage('src/show.lua', code('dep', '2.0.0'));
  write('deps.txt', 'dep 1.2.3\n');
  assert.deepEqual(check(), [
    1, 'src/show.lua: none (content PASS; verification required: 2026-01-01-fx-doc@dep=2.0.0 in sym:show)\n', '',
  ]);
  write('deps.txt', 'dep 2.0.0\n');
  review('src/show.lua', '--changed');
  assert.deepEqual(check(), [0, 'src/show.lua: PASS\n', '']);
});

test('gate staged uses the indexed version despite further working-tree edits', TIME_LIMIT, (t) => {
  const { stage, write, check } = repository(t);
  stage('deps.txt', 'dep 2.0.0\n');
  stage('src/show.lua', code('dep', '1.2.3') + '\n');
  write('deps.txt', 'dep 3.0.0\n');
  assert.deepEqual(check(), [1, 'src/show.lua: none (content PASS; dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test('gate staged reads a versions file with a space in its name from the index', TIME_LIMIT, (t) => {
  const versionsFile = 'my deps.txt';
  const { stage, write, check } = repository(t, { versionsFile });
  stage(versionsFile, 'dep 2.0.0\n');
  stage('src/show.lua', code('dep', '1.2.3') + '\n');
  write(versionsFile, 'dep 3.0.0\n');
  assert.deepEqual(check(), [1, 'src/show.lua: none (content PASS; dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test('gate staged judges a pin against an untracked working-tree versions file', TIME_LIMIT, (t) => {
  const { git, stage, write, check } = repository(t, { trackVersions: false });
  stage('src/show.lua', code('dep', '1.2.3') + '\n');
  assert.equal(git('status', '--short', '--untracked-files=all', '--', 'deps.txt'), '?? deps.txt\n');
  assert.deepEqual(check(), [0, 'src/show.lua: PASS\n', '']);
  write('deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [1, 'src/show.lua: none (content PASS; dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test('gate staged uses an untracked versions file before the first commit', TIME_LIMIT, (t) => {
  const { git, write, check } = repository(t, { commit: false });
  git('add', '--', 'src/show.lua');
  assert.deepEqual(check(), [0, 'src/show.lua: PASS\n', '']);
  write('deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [1, STALE, '']);
});

test('gate staged refuses a deleted versions file', TIME_LIMIT, (t) => {
  const context = repository(t);
  context.git('rm', 'deps.txt');
  refusesMissingVersions(context);
});

test('gate staged reports an unreadable nested binding when a staged versions file lies under it', TIME_LIMIT, (t) => {
  const { root, git, check } = repositoryWithUnreadableBinding(t);
  git('rm', '--', 'sub/package.json');
  assert.equal(git('diff', '--cached', '--name-status'), 'D\tsub/package.json\n');
  const before = snapshot(root);
  const index = git('ls-files', '--stage');
  const [status, stdout, stderr] = check();
  assert.deepEqual(snapshot(root), before);
  assert.equal(git('ls-files', '--stage'), index);
  assert.deepEqual([status, stdout], [2, '']);
  assert.ok(stderr.startsWith(`error: ${join(realpathSync(root), 'sub', '.research-vault.json')}: invalid .research-vault.json:`), stderr);
});

test('gate staged passes over an unreadable binding that no staged path lies under', TIME_LIMIT, (t) => {
  const { stage, check } = repositoryWithUnreadableBinding(t);
  stage('outside.txt', 'An unrelated change.\n');
  assert.deepEqual(check(), [0, NO_FILES, '']);
});

test('gate staged cannot use an untracked replacement for a deleted versions file', TIME_LIMIT, (t) => {
  const context = repository(t);
  context.git('rm', 'deps.txt');
  context.write('deps.txt', 'dep 1.2.3\n');
  assert.equal(context.git('status', '--short', '--untracked-files=all', '--', 'deps.txt'), 'D  deps.txt\n?? deps.txt\n');
  refusesMissingVersions(context);
});

test('gate staged treats the old name of a renamed versions file as deleted', TIME_LIMIT, (t) => {
  const context = repository(t);
  context.git('mv', 'deps.txt', 'deps2.txt');
  assert.equal(context.git('diff', '--cached', '--name-status', '--find-renames'), 'R100\tdeps.txt\tdeps2.txt\n');
  refusesMissingVersions(context);
});

test('gate staged recognizes tracked code missing from the working tree', TIME_LIMIT, (t) => {
  const { root, stage, check } = repository(t);
  rmSync(join(root, 'src/show.lua'));
  stage('deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [1, STALE, '']);
});

test('gate staged selects nested code only by its own binding’s versions file', TIME_LIMIT, (t) => {
  const { git, stage, check } = repository(t, { nested: true });
  stage('deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [0, NO_FILES, '']);
  git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'deps.txt');
  stage('nested/nested-deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [1, 'nested/src/show.lua: none (content PASS; dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test('gate staged selects only code pinned to a key of the staged versions file', TIME_LIMIT, (t) => {
  const { stage, check } = repository(t, { otherKey: true });
  stage('deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [1, STALE, '']);
});

test('gate staged prints the existing verdict line for a Markdown-only change', TIME_LIMIT, (t) => {
  const { stage, check } = repository(t);
  stage('draft.md', 'Claims awaiting review.\n');
  assert.deepEqual(check(), [1, 'draft.md: none\n', '']);
});
