import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const git = (...args) => ok(run('git', [
    '-c', 'user.name=Gate test', '-c', 'user.email=gate@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ]));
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
    const evidence = ok(gate('evidence', file, ...args));
    const hash = /^review hash: ([0-9a-f]{64})$/m.exec(evidence)?.[1];
    assert.ok(hash, 'gate evidence printed a review hash');
    ok(gate('record', file, 'PASS', '--expect', hash));
  };
  return { root, git, cli, check, write, stage, review };
}

function repository(t, { nested = false, otherKey = false, trackVersions = true, commit = true, versionsFile = 'deps.txt', ignoredBinding = false } = {}) {
  const root = tmpVault('rv-staged-versions-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = checkout(root);
  const { git, write, review } = main;
  git('init', '-q');
  if (ignoredBinding) write('.gitignore', '/.research-vault.json\n/wt/\n');
  fixtureVault(join(root, 'research'));
  write('.research-vault.json', JSON.stringify({
    vault: 'research', gates: { globs: ['*.md'] },
    code: { globs: ['**/*.lua'], versions: { dep: versionFile('dep', versionsFile), ...(otherKey && { other: versionFile('other', 'other.txt') }) } },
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

test("gate status on a code file in a separate repository below the bound root resolves code globs at the binding's folder", TIME_LIMIT, (t) => {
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

  const [status, stdout, stderr] = main.cli('gate', 'status', 'vendor/lib/src/show.lua');
  assert.equal(status, 0, stderr);
  assert.match(stdout, / \(changed units: sym:show\)\n$/);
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
  assert.equal(stdout.split('\n').find(line => line.startsWith('unit sym:show ')), 'unit sym:show wt/src/show.lua:1-4 ok');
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
    1, 'src/show.lua: none (content PASS (by unit); verification required: 2026-01-01-fx-doc@dep=2.0.0 in sym:show)\n', '',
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
  assert.deepEqual(check(), [1, 'src/show.lua: none (content PASS (by unit); dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test('gate staged reads a versions file with a space in its name from the index', TIME_LIMIT, (t) => {
  const versionsFile = 'my deps.txt';
  const { stage, write, check } = repository(t, { versionsFile });
  stage(versionsFile, 'dep 2.0.0\n');
  stage('src/show.lua', code('dep', '1.2.3') + '\n');
  write(versionsFile, 'dep 3.0.0\n');
  assert.deepEqual(check(), [1, 'src/show.lua: none (content PASS (by unit); dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
});

test('gate staged judges a pin against an untracked working-tree versions file', TIME_LIMIT, (t) => {
  const { git, stage, write, check } = repository(t, { trackVersions: false });
  stage('src/show.lua', code('dep', '1.2.3') + '\n');
  assert.equal(git('status', '--short', '--untracked-files=all', '--', 'deps.txt'), '?? deps.txt\n');
  assert.deepEqual(check(), [0, 'src/show.lua: PASS (by unit)\n', '']);
  write('deps.txt', 'dep 2.0.0\n');
  assert.deepEqual(check(), [1, 'src/show.lua: none (content PASS (by unit); dep 1.2.3 -> 2.0.0 in sym:show)\n', '']);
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
  assert.ok(stderr.startsWith(`error: ${join(root, 'sub', '.research-vault.json')}: invalid .research-vault.json:`), stderr);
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
