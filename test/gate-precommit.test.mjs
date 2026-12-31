import { claimsFixture, reopenClaimsFixture } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { run as gate } from '../bin/commands/gate.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { put, testEnv, tmpVault } from './helpers.mjs';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '..');
const unbound = 'staged gated files: none (no .research-vault.json binding here, so nothing is gated)\n';
const posix = { skip: process.platform === 'win32' ? 'pre-commit requires a POSIX shell' : false };

function repo(t) {
  const root = realpathSync(tmpVault('rv-precommit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000 });
  const git = (...args) => {
    const r = run('git', args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git('init', '-q');
  git('config', 'user.name', 'Gate test');
  git('config', 'user.email', 'gate@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  // Git invokes the real hook in root; its own path resolves the plugin's bin directory.
  const hook = () => git('config', 'core.hooksPath', join(plugin, '.githooks'));
  const cli = (...args) => run(process.execPath, [join(plugin, 'bin/research-vault.mjs'), 'gate', 'staged', ...args]);
  writeFileSync(join(root, 'draft.md'), 'Draft without a verdict.\n');
  git('add', 'draft.md');
  return { root, run, git, hook, cli };
}

function snapshot(root) {
  return readdirSync(root, { recursive: true }).filter(p => p !== '.git' && !p.startsWith('.git/'))
    .sort().map(p => [p, lstatSync(join(root, p)).isSymbolicLink() ? readlinkSync(join(root, p)) : lstatSync(join(root, p)).isDirectory() ? 'folder' : readFileSync(join(root, p))]);
}

test('gate staged with no binding reports nothing gated, with or without --check', (t) => {
  const { cli } = repo(t);
  const results = [['--check'], []].map(args => cli(...args));
  for (const r of results) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, unbound);
    assert.equal(r.stderr, '');
  }
});

test('gate staged --check accepts staged bytes covered by the run reviewer', { timeout: 20000 }, t => {
  const { root, cli } = repo(t);
  mkdirSync(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['*.md'] } }));
  const digest = createHash('sha256').update(readFileSync(join(plugin, 'agents/run-reviewer.md'))).digest('hex');
  claimsFixture(teachGate, root, join(root, 'draft.md'), 'PASS', { run: 'run-abcdef012345', reviewer: digest });
  writeFileSync(join(root, 'draft.md'), 'Unreviewed working copy.\n');
  const reply = cli('--check');
  assert.ifError(reply.error);
  assert.deepEqual([reply.status, reply.stdout, reply.stderr], [0, 'draft.md: PASS\n', '']);
});

for (const workspace of [false, true]) {
  test(`gate staged checks configured files under .teach-fit ${workspace ? 'inside' : 'outside'} a teaching workspace`, async (t) => {
    const { root, git } = repo(t);
    const file = 'docs/.teach-fit/note.md';
    mkdirSync(join(root, 'research'));
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: [file] } }));
    if (workspace) writeFileSync(join(root, 'docs/MISSION.md'), '# Mission\n');
    writeFileSync(join(root, file), 'Unreviewed.\n');
    const before = snapshot(root);
    git('add', file);
    const index = git('ls-files', '-s', '-z');
    let out = '', err = '', pending;
    const writeOut = process.stdout.write, writeErr = process.stderr.write;
    process.stdout.write = (chunk) => { out += chunk; return true; };
    process.stderr.write = (chunk) => { err += chunk; return true; };
    try { pending = gate({ _: ['gate', 'staged'], check: true, cwd: root }); }
    finally { process.stdout.write = writeOut; process.stderr.write = writeErr; }
    const status = await pending;
    assert.equal(git('ls-files', '-s', '-z'), index);
    assert.equal(existsSync(join(root, '.research-vault-ledger.jsonl')), false);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual([status, out, err], [1, `${file}: none\n`, '']);
  });
}

test('gate staged refuses an unreviewed filename that could print a forged PASS line', { skip: process.platform === 'win32' ? 'requires a filename with a line feed and a colon' : false }, (t) => {
  const { root, git, cli } = repo(t);
  mkdirSync(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"research","gates":{"globs":["*.md"]}}');
  const file = 'a\nvictim.md: PASS\nz.md';
  writeFileSync(join(root, file), 'Unreviewed.\n');
  writeFileSync(join(root, 'victim.md'), 'Also unreviewed.\n');
  git('update-index', '--add', '--', file, 'victim.md');
  const index = git('ls-files', '-s', '-z');
  const result = cli('--check', '--vault', join(root, 'research'));
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.doesNotMatch(result.stdout, /^victim\.md: PASS$/m);
  assert.equal(result.stdout, '"a victim.md: PASS z.md" [name screened]: none\ndraft.md: none\nvictim.md: none\n');
  assert.equal(git('ls-files', '-s', '-z'), index);
  assert.equal(existsSync(join(root, '.research-vault-ledger.jsonl')), false);
});

test('gate staged screens a dependency name in the verdict label', (t) => {
  const { root, git, cli } = repo(t);
  mkdirSync(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"research"}');
  for (const dir of ['ws/short', 'ws/assets']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'ws/MISSION.md'), '# Mission\n');
  writeFileSync(join(root, 'ws/short/0001-a.html'), '<div data-block="note"><img src="../assets/sh\u200bot.png"></div>');
  writeFileSync(join(root, 'ws/assets/sh\u200bot.png'), 'Untracked image.\n');
  git('update-index', '--add', '--', 'ws/short/0001-a.html');
  const index = git('ls-files', '-s', '-z');
  const result = cli('--check', '--vault', join(root, 'research'));
  assert.equal(git('ls-files', '-s', '-z'), index);
  assert.equal(existsSync(join(root, '.research-vault-ledger.jsonl')), false);
  assert.deepEqual([result.status, result.stdout], [1, 'ws/short/0001-a.html: none ("ws/assets/shot.png" [name screened]: staged and working copies differ)\n'], result.error?.message ?? result.stderr);
});

test('gate staged refuses invalid JSON without changing files or the index', (t) => {
  const { root, cli, git } = repo(t);
  writeFileSync(join(root, '.research-vault.json'), '{');
  const before = snapshot(root), index = git('write-tree');
  const r = cli('--check');
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, "error: invalid .research-vault.json: Expected property name or '}' in JSON at position 1 (line 1 column 2)\n");
  assert.deepEqual(snapshot(root), before);
  assert.equal(git('write-tree'), index);
});

test('pre-commit permits a commit with no binding', posix, (t) => {
  const { git, hook } = repo(t);
  hook();
  git('commit', '-qm', 'Unbound draft');
  assert.equal(git('log', '-1', '--format=%s').trim(), 'Unbound draft');
  assert.equal(git('show', 'HEAD:draft.md'), 'Draft without a verdict.\n');
});

test('gate staged refuses a binding entry that cannot be followed without writing or committing', (t) => {
  const { root, cli, git } = repo(t);
  git('commit', '-qm', 'Baseline');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'draft.md'), 'Changed draft without a verdict.\n');
  git('add', 'draft.md');
  const outside = tmpVault('rv-broken-binding-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'sentinel'), 'Outside bytes.\n');
  const binding = join(root, '.research-vault.json');
  for (const target of [join(outside, 'missing.json'), binding]) {
    try { symlinkSync(target, binding); } catch (err) {
      if (process.platform !== 'win32') throw err;
      t.skip(`cannot create binding symlink on Windows: ${err.message}`);
      return;
    }
    const before = snapshot(root), outsideBefore = snapshot(outside), index = git('write-tree');
    const r = cli('--check');
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `gate: ${binding}: binding exists but cannot be read\n`);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(snapshot(outside), outsideBefore);
    assert.equal(git('write-tree'), index);
    assert.equal(git('rev-parse', 'HEAD'), head);
    unlinkSync(binding);
  }
});

test('pre-commit refuses invalid binding JSON without moving HEAD', posix, (t) => {
  const { root, run, git, hook } = repo(t);
  git('commit', '-qm', 'Baseline');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(root, '.research-vault.json'), '{');
  writeFileSync(join(root, 'draft.md'), 'Changed draft without a verdict.\n');
  git('add', 'draft.md');
  hook();
  const before = snapshot(root), index = git('write-tree');
  const r = run('git', ['commit', '-qm', 'Must be refused']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^error: invalid \.research-vault\.json:/m);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
  assert.deepEqual(snapshot(root), before);
});

test('pre-commit refuses an unreviewed gated file without creating a commit', posix, (t) => {
  const { root, run, git, hook } = repo(t);
  git('commit', '-qm', 'Baseline');
  const head = git('rev-parse', 'HEAD');
  mkdirSync(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['*.md'] } }));
  writeFileSync(join(root, 'draft.md'), 'Changed draft without a verdict.\n');
  git('add', 'draft.md');
  const index = git('write-tree');
  hook();
  const r = run('git', ['commit', '-qm', 'Must be refused']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout + r.stderr, /^draft\.md: none$/m);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
  assert.equal(readFileSync(join(root, 'draft.md'), 'utf8'), 'Changed draft without a verdict.\n');
  assert.equal(existsSync(join(root, '.research-vault-ledger.jsonl')), false);
});

test('gate staged refuses an unapproved outside vault without changing it', (t) => {
  const { root, cli } = repo(t);
  const outside = tmpVault('rv-refused-vault-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'sentinel'), 'Outside bytes.\n');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: outside }));
  const before = snapshot(outside);
  const r = cli('--check');
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `error: The binding at ${join(root, '.research-vault.json')} names a vault outside its repository that is not one of your own. Run research-vault trust in that project to approve the binding. Set RESEARCH_VAULT_PATH to that folder or pass --vault to the command.\n`);
  assert.deepEqual(snapshot(outside), before);
});

test('gate staged refuses an unreadable binding without changing files', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'requires POSIX file permissions and a non-root user' : false }, (t) => {
  const { root, cli } = repo(t);
  const binding = join(root, '.research-vault.json');
  writeFileSync(binding, '{}');
  const before = snapshot(root);
  chmodSync(binding, 0);
  try {
    const r = cli('--check');
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `error: EACCES: permission denied, open '${binding}'\n`);
  } finally {
    chmodSync(binding, 0o600);
  }
  assert.deepEqual(snapshot(root), before);
});

const CLI = join(plugin, 'bin/research-vault.mjs');

test('gate staged --check finds the verdict through a symlinked repository path', { timeout: 20_000, skip: process.platform === 'win32' ? 'requires a symbolic link' : false }, (t) => {
  const { root } = repo(t);
  mkdirSync(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"research","gates":{"globs":["*.md"]}}');
  claimsFixture(teachGate, root, join(root, 'draft.md'), 'PASS');
  const cwd = `${root}-link`;
  symlinkSync(root, cwd, 'dir');
  t.after(() => unlinkSync(cwd));
  // Node's process.cwd() resolves the link, so pass its spelling through --cwd too.
  const result = spawnSync(process.execPath, [CLI, 'gate', 'staged', '--check', '--cwd', cwd], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, 'draft.md: PASS\n', '']);
});

test('gate staged screens the path of a binding it cannot follow', { skip: process.platform === 'win32' ? 'requires a symbolic link' : false }, (t) => {
  const root = realpathSync(tmpVault('rv-broken-binding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'a\u200bb');
  mkdirSync(cwd);
  const binding = join(cwd, '.research-vault.json');
  symlinkSync('missing', binding);
  const result = spawnSync(process.execPath, [CLI, 'gate', 'staged', '--check'], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 20_000,
  });
  assert.deepEqual(readdirSync(cwd), ['.research-vault.json']);
  assert.equal(readlinkSync(binding), 'missing');
  assert.deepEqual([result.status, result.stdout, result.stderr],
    [2, '', `gate: "${join(root, 'ab', '.research-vault.json').replace(/[\\"]/g, '\\$&')}" [name screened]: binding exists but cannot be read\n`]);
});

// The baseline committed, then a binding to an empty vault inside the repository; `record` passes a file's working copy.
function bound(t, binding = { vault: 'research', gates: { globs: ['*.md'] } }) {
  const ctx = repo(t);
  ctx.git('commit', '-qm', 'Baseline');
  mkdirSync(join(ctx.root, 'research'));
  writeFileSync(join(ctx.root, '.research-vault.json'), JSON.stringify(binding));
  const record = file => claimsFixture(teachGate, ctx.root, file, 'PASS');
  return { ...ctx, record, draft: join(ctx.root, 'draft.md') };
}

test('S-15: refuses an unreviewed staged edit even with reviewed working bytes, and the hook leaves HEAD unchanged', posix, (t) => {
  const { draft, run, git, hook, cli, record } = bound(t);
  writeFileSync(draft, 'Reviewed draft.\n');
  record('draft.md');
  writeFileSync(draft, 'Unreviewed edit.\n');
  git('add', 'draft.md');
  writeFileSync(draft, 'Reviewed draft.\n');
  const head = git('rev-parse', 'HEAD'), index = git('write-tree');
  const r = cli('--check');
  hook();
  const c = run('git', ['commit', '-qm', 'Must be refused']);
  assert.deepEqual([r.status, r.stdout], [1, 'draft.md: none\n'], r.stderr);
  assert.equal(c.status, 1, c.stderr);
  assert.match(c.stdout + c.stderr, /^draft\.md: none$/m);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
  assert.equal(readFileSync(draft, 'utf8'), 'Reviewed draft.\n');
});

test('S-15: passes and commits reviewed staged bytes despite further working-copy edits', posix, (t) => {
  const { draft, run, git, hook, cli, record } = bound(t);
  writeFileSync(draft, 'Reviewed draft.\n');
  record('draft.md');
  git('add', 'draft.md');
  writeFileSync(draft, 'Reviewed draft, edited further.\n');
  const r = cli('--check');
  hook();
  const c = run('git', ['commit', '-qm', 'Reviewed']);
  assert.deepEqual([r.status, r.stdout], [0, 'draft.md: PASS\n'], r.stderr);
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout + c.stderr, /^draft\.md: PASS$/m);
  assert.equal(git('show', 'HEAD:draft.md'), 'Reviewed draft.\n');
  assert.equal(readFileSync(draft, 'utf8'), 'Reviewed draft, edited further.\n');
});

test('gate staged hashes the staged blob as bytes, not as decoded text', (t) => {
  const { draft, git, cli, record } = bound(t);
  writeFileSync(draft, Buffer.from([...Buffer.from('Reviewed '), 0xff, ...Buffer.from(' draft.\n')]));
  record('draft.md');
  git('add', 'draft.md');
  writeFileSync(draft, 'Edited.\n');
  const r = cli('--check');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'draft.md: PASS\n');
});

test('gate staged applies the per-unit rule to the staged bytes', (t) => {
  const { draft, git, cli, record } = bound(t);
  writeFileSync(draft, '# A\n\nOne.\n\n# B\n\nTwo.\n');
  record('draft.md');
  writeFileSync(draft, '# A\n\nOne, unreviewed.\n\n# B\n\nTwo.\n');
  git('add', 'draft.md');
  const r = cli('--check');
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, 'draft.md: none\n');
  // The index holds both passed sections in another order; the working copy keeps the unreviewed edit.
  writeFileSync(draft, '# B\n\nTwo.\n\n# A\n\nOne.\n');
  git('add', 'draft.md');
  writeFileSync(draft, '# A\n\nOne, unreviewed.\n\n# B\n\nTwo.\n');
  const ok = cli('--check');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'draft.md: PASS\n');
});

// The ceiling keeps git from discovering a repository above the fixture.
test('S-15: exits 2 without reporting none when a bound folder is outside any repository', (t) => {
  const plain = realpathSync(tmpVault('rv-norepo-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  mkdirSync(join(plain, 'research'));
  writeFileSync(join(plain, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['*.md'] } }));
  writeFileSync(join(plain, 'draft.md'), 'Draft.\n');
  const r = spawnSync(process.execPath, [CLI, 'gate', 'staged', '--check'], { cwd: plain, env: testEnv({ GIT_CEILING_DIRECTORIES: dirname(plain) }), encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^error: git rev-parse --show-toplevel failed in .+: fatal: not a git repository[^\n]*\n$/);
  assert.equal(existsSync(join(plain, '.git')), false);
});

test('S-15: exits 2 without reporting none when Git cannot read the index in a bound repository', (t) => {
  const { root, git, cli } = bound(t);
  const index = join(root, '.git', 'index');
  writeFileSync(index, 'not an index');
  const head = git('rev-parse', 'HEAD');
  const r = cli('--check');
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^error: git diff --cached --name-only --diff-filter=ACMRT --ignore-submodules=all -z failed in .+: fatal: [^\n]*\n$/);
  assert.deepEqual(readFileSync(index), Buffer.from('not an index'));
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('gate staged outside any repository with no binding reports nothing gated', (t) => {
  const plain = realpathSync(tmpVault('rv-norepo-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [CLI, 'gate', 'staged', '--check'], { cwd: plain, env: testEnv({ GIT_CEILING_DIRECTORIES: dirname(plain) }), encoding: 'utf8', timeout: 20_000 });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, unbound, '']);
});

// A smudge filter that fails: the staged blob cannot be read as a checkout would write it.
test('gate staged exits 2 when a staged blob cannot be read', (t) => {
  const { root, draft, git, cli } = bound(t);
  git('config', 'filter.broken.clean', 'cat');
  git('config', 'filter.broken.smudge', 'false');
  git('config', 'filter.broken.required', 'true');
  writeFileSync(join(root, '.gitattributes'), 'draft.md filter=broken\n');
  writeFileSync(draft, 'Changed draft.\n');
  git('add', 'draft.md');
  rmSync(draft);
  const index = git('ls-files', '-s'), head = git('rev-parse', 'HEAD');
  const r = cli('--check');
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^error: git cat-file --filters :0:draft\.md failed in .+: fatal: draft\.md: smudge filter broken failed\n$/);
  assert.deepEqual([git('ls-files', '-s'), git('rev-parse', 'HEAD')], [index, head]);
});

test('gate staged passes over an untracked page whose image is staged: nothing of the page is committed', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research' });
  for (const dir of ['short', 'assets']) mkdirSync(join(root, 'ws', dir), { recursive: true });
  writeFileSync(join(root, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(root, 'ws', 'short', '0001-x.html'), '<section data-block="fact"><p>one</p><figure><img src="../assets/shot.png" alt="a"><figcaption>c</figcaption></figure></section>\n');
  writeFileSync(join(root, 'ws', 'assets', 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
  git('add', 'ws/assets/shot.png');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'staged gated files: none\n', '']);
});

test('gate staged refuses a page while an image it reads from outside the repository exists', (t) => {
  // The page sits at the top of a repository nested in another folder, with no MISSION.md: its image resolves above the repository.
  const outer = realpathSync(tmpVault('rv-outer-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, 'repo');
  mkdirSync(join(root, 'research'), { recursive: true });
  mkdirSync(join(outer, 'assets'));
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000 });
  assert.equal(run('git', ['init', '-q']).status, 0);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['p.html'] } }));
  writeFileSync(join(root, 'p.html'), '<section data-block="fact"><p>one</p><figure><img src="../assets/s.png" alt="a"><figcaption>c</figcaption></figure></section>\n');
  writeFileSync(join(outer, 'assets', 's.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
  claimsFixture(teachGate, root, 'p.html', 'PASS');
  assert.equal(run('git', ['add', 'p.html']).status, 0);
  const r = run(process.execPath, [CLI, 'gate', 'staged', '--check']);
  assert.deepEqual([r.status, r.stdout], [1, 'p.html: none (../assets/s.png: staged and working copies differ)\n'], r.stderr);
});

// The commit is refused, HEAD and the index stay where they were.
function refusedCommit({ run, git, hook }) {
  const head = git('rev-parse', 'HEAD'), index = git('write-tree');
  hook();
  const c = run('git', ['commit', '-qm', 'Must be refused']);
  assert.equal(c.status, 1, c.stderr);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
}

test('gate staged judges a staged gates.globs file deleted from the working tree, and the hook commits nothing', posix, (t) => {
  const ctx = bound(t);
  writeFileSync(ctx.draft, 'Reviewed draft.\n');
  ctx.record('draft.md');
  writeFileSync(ctx.draft, 'Unreviewed edit.\n');
  ctx.git('add', 'draft.md');
  rmSync(ctx.draft);
  const r = ctx.cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'draft.md: none\n'], r.stderr);
  refusedCommit(ctx);
});

test('gate staged judges a staged workspace lesson deleted from the working tree, and the hook commits nothing', posix, (t) => {
  const ctx = bound(t, { vault: 'research' });
  const page = 'ws/short/0001-x.html';
  mkdirSync(join(ctx.root, 'ws', 'short'), { recursive: true });
  writeFileSync(join(ctx.root, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(ctx.root, page), '<section data-block="fact"><p>one</p></section>\n');
  ctx.record(page);
  writeFileSync(join(ctx.root, page), '<section data-block="fact"><p>one, unreviewed</p></section>\n');
  ctx.git('add', 'ws');
  rmSync(join(ctx.root, page));
  const r = ctx.cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, `${page}: none\n`], r.stderr);
  refusedCommit(ctx);
});

test('gate staged gates a code.globs file by the attached link in its staged content, not its working copy', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research', code: { globs: ['src/*.js'] } });
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.js'), '// 2026-01-01-fx-doc\nexport function f() {}\n');
  git('add', 'src/a.js');
  writeFileSync(join(root, 'src', 'a.js'), 'export function f() {}\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'src/a.js: none\n'], r.stderr);
});

const PNG = (n) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n]);
const FIGURE = '<section data-block="fact"><p>one</p><figure><img src="../assets/shot.png" alt="a"><figcaption>c</figcaption></figure></section>\n';

// A passed lesson with its image committed, then a new image staged.
function lessonWithImage(t) {
  const ctx = bound(t, { vault: 'research' });
  const page = 'ws/short/0001-x.html';
  for (const dir of ['short', 'assets']) mkdirSync(join(ctx.root, 'ws', dir), { recursive: true });
  writeFileSync(join(ctx.root, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(ctx.root, page), FIGURE);
  writeFileSync(join(ctx.root, 'ws', 'assets', 'shot.png'), PNG(1));
  ctx.record(page);
  ctx.git('add', 'ws');
  ctx.git('commit', '-qm', 'Reviewed lesson');
  writeFileSync(join(ctx.root, 'ws', 'assets', 'shot.png'), PNG(2));
  ctx.git('add', 'ws/assets/shot.png');
  return { ...ctx, page };
}

test('gate staged selects a page by the staged image its index version references when its working copy no longer does', (t) => {
  const { root, cli, page } = lessonWithImage(t);
  writeFileSync(join(root, page), '<section data-block="fact"><p>one</p></section>\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, `${page}: none\n`], r.stderr);
});

test('gate staged selects a page deleted from the working tree but not from the index by the staged image it references', (t) => {
  const { root, cli, page } = lessonWithImage(t);
  rmSync(join(root, page));
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, `${page}: none\n`], r.stderr);
});

test('gate staged does not gate a staged file under a folder the disk expansion skips', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research', gates: { globs: ['**/*.md'] } });
  for (const f of ['node_modules/x.md', 'docs/_index/y.md', 'docs/z.md']) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), 'Unreviewed.\n');
    git('add', '-f', f);
  }
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'docs/z.md: none\n'], r.stderr);
});

test('gate staged matches a gates glob written with a leading ./ or as an absolute path as the disk expansion does', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research' });
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['./docs/*.md', join(root, 'notes', '*.md')] } }));
  for (const f of ['docs/a.md', 'notes/b.md']) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), 'Unreviewed.\n');
    git('add', f);
    rmSync(join(root, f));
  }
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'docs/a.md: none\nnotes/b.md: none\n'], r.stderr);
});

test('gate staged does not gate a staged submodule whose path matches a gates glob', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research', gates: { globs: ['docs/*'] } });
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'a.md'), 'Unreviewed.\n');
  git('add', 'docs/a.md');
  git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').trim()},docs/sub`);
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'docs/a.md: none\n'], r.stderr);
});

// Under each rule the index blob as a checkout writes it differs from the bytes gate record hashed from disk.
test('gate staged passes a file recorded from disk and staged unchanged under a line-ending or ident rule, and the hook commits it', posix, (t) => {
  const cases = [
    ['core.autocrlf=true with an LF file', (ctx) => ctx.git('config', 'core.autocrlf', 'true'), 'Reviewed draft.\n'],
    ['* text=auto with a CRLF file', (ctx) => writeFileSync(join(ctx.root, '.gitattributes'), '* text=auto\n'), 'Reviewed draft.\r\n'],
    ['ident', (ctx) => writeFileSync(join(ctx.root, '.gitattributes'), 'draft.md ident\n'), '$Id$ Reviewed draft.\n'],
  ];
  for (const [name, rule, bytes] of cases) {
    const ctx = bound(t);
    rule(ctx);
    writeFileSync(ctx.draft, bytes);
    ctx.record('draft.md');
    ctx.git('add', 'draft.md');
    const r = ctx.cli('--check');
    assert.deepEqual([r.status, r.stdout], [0, 'draft.md: PASS\n'], `${name}: ${r.stderr}`);
    ctx.hook();
    const c = ctx.run('git', ['commit', '-qm', 'Reviewed']);
    assert.equal(c.status, 0, `${name}: ${c.stdout}${c.stderr}`);
  }
});

test('gate staged selects a page by a staged image deleted from the working tree', (t) => {
  const { root, cli, page } = lessonWithImage(t);
  rmSync(join(root, 'ws', 'assets', 'shot.png'));
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, `${page}: none (ws/assets/shot.png: staged and working copies differ)\n`], r.stderr);
});

test('gate staged judges a gated symbolic link replaced by a regular file and staged', { skip: process.platform === 'win32' ? 'needs a symbolic link' : false }, (t) => {
  const { root, git, cli } = bound(t);
  symlinkSync('draft.md', join(root, 'link.md'));
  git('add', 'link.md');
  git('commit', '-qm', 'Link');
  rmSync(join(root, 'link.md'));
  writeFileSync(join(root, 'link.md'), 'Unreviewed.\n');
  git('add', 'link.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'link.md: none\n'], r.stderr);
});

// The disk expansion gates regular files only, so a link to a folder is not gated.
test('gate staged passes over a staged symbolic link to a folder whose name a gates glob matches, and the hook commits it', posix, (t) => {
  const ctx = bound(t);
  mkdirSync(join(ctx.root, 'target'));
  symlinkSync('target', join(ctx.root, 'notes.md'));
  ctx.git('add', 'notes.md');
  const r = ctx.cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'staged gated files: none\n', '']);
  const head = ctx.git('rev-parse', 'HEAD');
  ctx.hook();
  const c = ctx.run('git', ['commit', '-qm', 'Link']);
  assert.equal(c.status, 0, `${c.stdout}${c.stderr}`);
  assert.notEqual(ctx.git('rev-parse', 'HEAD'), head);
});

test('gate staged gates a staged file by a gates glob that leaves the root and comes back, as the disk expansion does', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research' });
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: [`../${basename(root)}/docs/*.md`] } }));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'a.md'), 'Unreviewed.\n');
  git('add', 'docs/a.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'docs/a.md: none\n'], r.stderr);
});

test('gate staged does not judge a changed HTML file no gate covers, though it references a staged image', (t) => {
  const { root, git, cli } = bound(t, { vault: 'research' });
  // No MISSION.md: the page's image resolves under its grandparent, x/.
  for (const dir of ['short', 'assets']) mkdirSync(join(root, 'x', dir), { recursive: true });
  writeFileSync(join(root, 'x', 'short', 'p.html'), FIGURE);
  writeFileSync(join(root, 'x', 'assets', 'shot.png'), PNG(1));
  git('add', 'x');
  git('commit', '-qm', 'Ungated page');
  writeFileSync(join(root, 'x', 'short', 'p.html'), `${FIGURE}<p>changed</p>\n`);
  writeFileSync(join(root, 'x', 'assets', 'shot.png'), PNG(2));
  git('add', 'x/assets/shot.png');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'staged gated files: none\n', '']);
});

test('gate staged counts the cited ids this vault does not hold in the staged content, not the working copy', (t) => {
  const { draft, git, cli } = bound(t);
  writeFileSync(draft, '# A\n\n<!-- evidence: 2026-09-09-not-here -->\n\nA claim.\n');
  git('add', 'draft.md');
  writeFileSync(draft, '# A\n\nA claim.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, 'draft.md: none (1 cited id not in this vault)\n'], r.stderr);
});

test('gate staged takes the images of a staged page from its staged content, not its working copy', (t) => {
  const { root, git, cli, record } = bound(t, { vault: 'research' });
  const page = 'ws/short/0001-x.html';
  for (const dir of ['short', 'assets']) mkdirSync(join(root, 'ws', dir), { recursive: true });
  writeFileSync(join(root, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(root, page), FIGURE);
  writeFileSync(join(root, 'ws', 'assets', 'shot.png'), PNG(1));
  record(page);
  git('add', page);
  writeFileSync(join(root, page), '<section data-block="fact"><p>one</p></section>\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, `${page}: none (ws/assets/shot.png: staged and working copies differ)\n`], r.stderr);
});

const LESSON = 'ws/pages/0001-x.html';
const DEPS = {
  'ws/assets/shot.png': [PNG(1), PNG(2)],
  'ws/assets/a.js': ['one();\n', 'two();\n'],
};
const differ = (dep) => `${LESSON}: none (${dep}: staged and working copies differ)\n`;

// A passed lesson that reads an image and a script, all staged.
function lessonWithDeps(t) {
  const ctx = bound(t, { vault: 'research', gates: { globs: ['ws/pages/*.html'] } });
  for (const dir of ['pages', 'assets']) mkdirSync(join(ctx.root, 'ws', dir), { recursive: true });
  writeFileSync(join(ctx.root, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(ctx.root, LESSON), '<section data-block="mission"><p>m</p></section>\n<section data-block="fact"><p>one</p><figure><img src="../assets/shot.png" alt="a"><figcaption>c</figcaption></figure></section>\n<section data-block="step"><p>s</p></section>\n<script src="../assets/a.js"></script>\n');
  for (const [dep, [reviewed]] of Object.entries(DEPS)) writeFileSync(join(ctx.root, dep), reviewed);
  ctx.record(LESSON);
  ctx.git('add', 'ws');
  return ctx;
}

for (const [dep, kind] of [['ws/assets/shot.png', 'image'], ['ws/assets/a.js', 'script']]) {
  test(`gate staged refuses a lesson while an unreviewed copy of its ${kind} is staged and the working tree holds the reviewed one`, (t) => {
    const { root, git, cli } = lessonWithDeps(t);
    const [reviewed, edited] = DEPS[dep];
    writeFileSync(join(root, dep), edited);
    git('add', dep);
    writeFileSync(join(root, dep), reviewed);
    const r = cli('--check');
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, differ(dep), dep);
  });
}

test('gate staged refuses a lesson while the working copy of its reviewed staged image has moved on, and passes it once the change is staged and passed', (t) => {
  const { root, git, cli, record } = lessonWithDeps(t);
  const png = 'ws/assets/shot.png';
  writeFileSync(join(root, png), DEPS[png][1]);
  const moved = cli('--check');
  assert.deepEqual([moved.status, moved.stdout], [1, differ(png)]);
  git('add', png);
  record(LESSON);
  const ok = cli('--check');
  assert.deepEqual([ok.status, ok.stdout], [0, `${LESSON}: PASS\n`], ok.stderr);
});

test('gate staged refuses a lesson while its image is untracked: the index has none and the working tree has the passed one', (t) => {
  const { git, cli } = lessonWithDeps(t);
  git('rm', '-q', '--cached', 'ws/assets/shot.png');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [1, differ('ws/assets/shot.png')]);
});



// A bound repository with a second binding, to its own empty vault, in nested/. `pass` adds a PASS row to one of the two ledgers.
function nestedBinding(t, { outer = ['**/*.md'], inner = ['*.md'], vault = 'research' } = {}) {
  const ctx = bound(t, { vault: 'research', gates: { globs: outer } });
  mkdirSync(join(ctx.root, 'nested', 'research'), { recursive: true });
  writeFileSync(join(ctx.root, 'nested', '.research-vault.json'), JSON.stringify({ vault, gates: { globs: inner } }));
  const stage = (file, text) => {
    mkdirSync(dirname(join(ctx.root, file)), { recursive: true });
    writeFileSync(join(ctx.root, file), text);
    ctx.git('add', file);
  };
  const pass = (folder, file) => claimsFixture(teachGate, join(ctx.root, folder), join(ctx.root, file), 'PASS');
  return { ...ctx, stage, pass };
}
const LEDGER = '.research-vault-ledger.jsonl';

test('gate staged refuses a file under a nested binding that only the outer ledger passes', { timeout: 60_000 }, (t) => {
  const { root, git, cli, stage, pass } = nestedBinding(t);
  stage('nested/a.md', 'A claim.\n');
  pass('.', 'nested/a.md');
  const before = snapshot(root), index = git('write-tree');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'nested/a.md: none\n', '']);
  assert.deepEqual(snapshot(root), before);
  assert.equal(existsSync(join(root, 'nested', LEDGER)), false);
  assert.equal(git('write-tree'), index);
});

test('gate staged passes a file under a nested binding by the nested ledger, and names it from the outer folder', { timeout: 60_000 }, (t) => {
  const { root, cli, stage, pass } = nestedBinding(t);
  stage('nested/a.md', 'A claim.\n');
  pass('nested', 'nested/a.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'nested/a.md: PASS\n', '']);
  assert.equal(existsSync(join(root, LEDGER)), false);
});

test('gate staged matches the globs of a nested binding at its own folder, and not the outer globs', { timeout: 60_000 }, (t) => {
  const { cli, stage } = nestedBinding(t, { inner: ['docs/*.md'] });
  stage('nested/docs/gated.md', 'A claim.\n');
  stage('nested/other.md', 'Matched by the outer globs only.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'nested/docs/gated.md: none\n', '']);
});

test('gate staged run from the folder of a nested binding judges a file above it by the outer binding', { timeout: 60_000 }, (t) => {
  const { root, cli, stage, pass } = nestedBinding(t);
  stage('outer.md', 'An outer claim.\n');
  stage('nested/a.md', 'A claim.\n');
  pass('.', 'outer.md');
  pass('nested', 'nested/a.md');
  const r = cli('--check', '--cwd', join(root, 'nested'));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'a.md: PASS\n../outer.md: PASS\n', '']);
});

test('gate staged counts the cited ids that the vault of the nested binding does not hold', { timeout: 60_000 }, (t) => {
  const { root, cli, stage } = nestedBinding(t);
  put(join(root, 'research'), 'note', '2026-01-01-outer-only');
  stage('nested/a.md', '# A\n\n<!-- evidence: 2026-01-01-outer-only -->\n\nA claim.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'nested/a.md: none (1 cited id not in this vault)\n', '']);
});

test('gate staged judges a page under a nested binding by the nested ledger when only its image is staged', { timeout: 60_000 }, (t) => {
  const { cli, git, stage, pass } = nestedBinding(t);
  const page = 'nested/ws/short/0001-x.html';
  stage('nested/ws/MISSION.md', '# m\n');
  stage(page, FIGURE);
  stage('nested/ws/assets/shot.png', PNG(1));
  git('commit', '-qm', 'Lesson');
  stage('nested/ws/assets/shot.png', PNG(2));
  pass('nested', page);
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, `${page}: PASS\n`, '']);
});

test('gate staged exits 2 on an invalid nested binding and names it, though the outer ledger passes the file', { timeout: 60_000 }, (t) => {
  const { root, git, cli, stage, pass } = nestedBinding(t);
  stage('nested/a.md', 'A claim.\n');
  pass('.', 'nested/a.md');
  const binding = join(root, 'nested', '.research-vault.json');
  const refused = (why) => {
    const before = snapshot(root), index = git('write-tree');
    const r = cli('--check');
    assert.deepEqual([r.status, r.stdout], [2, '']);
    assert.ok(r.stderr.startsWith(`error: ${binding}: invalid .research-vault.json: ${why}`), r.stderr);
    assert.deepEqual(snapshot(root), before);
    assert.equal(git('write-tree'), index);
  };
  writeFileSync(binding, '{');
  refused('Expected property name');
  writeFileSync(binding, '{"vault":3}');
  refused('vault must be a string\n');
  unlinkSync(binding);
  mkdirSync(binding);
  refused('must be a regular file\n');
});

test('gate staged exits 2 on a nested binding to a refused vault, and leaves that vault alone', { timeout: 60_000 }, (t) => {
  const outside = realpathSync(tmpVault('rv-refused-vault-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'sentinel'), 'Outside bytes.\n');
  const { root, git, cli, stage, pass } = nestedBinding(t, { vault: outside });
  stage('nested/a.md', 'A claim.\n');
  pass('.', 'nested/a.md');
  const before = snapshot(root), outsideBefore = snapshot(outside), index = git('write-tree');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout], [2, '']);
  assert.ok(r.stderr.startsWith(`error: The binding at ${join(root, 'nested', '.research-vault.json')} names a vault outside its repository that is not one of your own.`), r.stderr);
  assert.deepEqual([snapshot(root), snapshot(outside)], [before, outsideBefore]);
  assert.equal(git('write-tree'), index);
});

test('gate staged --vault names the vault for a nested binding too', { timeout: 60_000 }, (t) => {
  const outside = realpathSync(tmpVault('rv-refused-vault-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const { root, cli, stage, pass } = nestedBinding(t, { vault: outside });
  stage('nested/a.md', 'A claim.\n');
  pass('nested', 'nested/a.md');
  const r = cli('--check', '--vault', join(root, 'research'));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'nested/a.md: PASS\n', '']);
});

test('gate staged is not stopped by an invalid binding over a page that references nothing staged, clean or changed', { timeout: 60_000 }, (t) => {
  const { root, git, cli, stage, pass } = nestedBinding(t);
  stage('nested/ws/MISSION.md', '# m\n');
  stage('nested/ws/short/0001-x.html', FIGURE);
  git('commit', '-qm', 'Lesson');
  writeFileSync(join(root, 'nested', '.research-vault.json'), '{');
  stage('outer.md', 'An outer claim.\n');
  pass('.', 'outer.md');
  const clean = cli('--check');
  assert.deepEqual([clean.status, clean.stdout, clean.stderr], [0, 'outer.md: PASS\n', '']);
  writeFileSync(join(root, 'nested/ws/short/0001-x.html'), '<p>Changed, not staged.</p>\n');
  const changed = cli('--check');
  assert.deepEqual([changed.status, changed.stdout, changed.stderr], [0, 'outer.md: PASS\n', '']);
});

test('gate staged selects a page by its staged image when a binding stands over the image alone', { timeout: 60_000 }, (t) => {
  const { root, git, cli } = lessonWithImage(t);
  git('reset', '-q');
  writeFileSync(join(root, 'ws/assets/.research-vault.json'), JSON.stringify({ vault: 'research' }));
  mkdirSync(join(root, 'ws/assets/research'));
  git('add', 'ws/assets/shot.png');
  const r = cli('--check', '--cwd', join(root, 'ws/assets'));
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, '../short/0001-x.html: none\n', '']);
});

test('gate staged selects a page that only its own nested binding gates by a staged image outside that binding', { timeout: 60_000 }, (t) => {
  const { git, cli, stage, pass } = nestedBinding(t, { outer: ['*.md'], inner: ['*.html'] });
  stage('nested/p.html', FIGURE);
  stage('assets/shot.png', PNG(1));
  pass('nested', 'nested/p.html');
  git('commit', '-qm', 'Page');
  stage('assets/shot.png', PNG(2));
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'nested/p.html: none\n', '']);
});

test('gate staged run from the folder of the only binding gates that folder and nothing outside it', { timeout: 60_000 }, (t) => {
  const { root, cli, stage } = nestedBinding(t, { inner: ['*.md', '../*.md'] });
  unlinkSync(join(root, '.research-vault.json'));
  stage('outer.md', 'Outside the binding.\n');
  stage('nested/a.md', 'A claim.\n');
  const r = cli('--check', '--cwd', join(root, 'nested'));
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'a.md: none\n', '']);
});

test('gate staged is not stopped by a changed page over 1 MiB that no gate covers', { timeout: 60_000 }, (t) => {
  const { root, git, cli, stage, record } = nestedBinding(t);
  stage('big.html', `<p>${'x'.repeat(1_100_000)}</p>\n`);
  git('commit', '-qm', 'Large page');
  writeFileSync(join(root, 'big.html'), '<p>Changed, not staged.</p>\n');
  stage('outer.md', 'An outer claim.\n');
  record('outer.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'outer.md: PASS\n', '']);
});

test('gate staged passes over a page that a sparse checkout leaves out', { timeout: 60_000 }, (t) => {
  const { root, git, cli, page } = lessonWithImage(t);
  git('update-index', '--skip-worktree', page);
  rmSync(join(root, page));
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'staged gated files: none\n', '']);
});

test('gate staged does not scan a tracked page that no gate covers', { timeout: 60_000 }, (t) => {
  const { git, cli, stage, record } = nestedBinding(t);
  // An unclosed <figure on every ninth byte: the search for their ends takes time by the square of the size.
  stage('big.html', `<section data-block="fact">${'<figure '.repeat(60_000)}\n`);
  git('commit', '-qm', 'Page');
  stage('outer.md', 'An outer claim.\n');
  record('outer.md');
  const started = Date.now();
  const r = cli('--check');
  assert.ok(Date.now() - started < 8000);
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'outer.md: PASS\n', '']);
});

test('gate staged does not read the target of a tracked link that no gate covers, a large file or a folder', { ...posix, timeout: 60_000 }, (t) => {
  const { root, git, cli, stage, record } = nestedBinding(t);
  const outside = realpathSync(tmpVault('rv-precommit-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  // A file with no data in it, longer than the longest string Node can make: a read of it as text throws.
  writeFileSync(join(outside, 'large'), '');
  truncateSync(join(outside, 'large'), 600_000_000);
  symlinkSync(join(outside, 'large'), join(root, 'large.html'));
  symlinkSync(outside, join(root, 'folder.html'));
  git('add', 'large.html', 'folder.html');
  git('commit', '-qm', 'Links');
  stage('outer.md', 'An outer claim.\n');
  record('outer.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'outer.md: PASS\n', '']);
});

test('gate staged passes over a tracked link that leads to itself', { ...posix, timeout: 60_000 }, (t) => {
  const { root, git, cli, stage, record } = nestedBinding(t);
  symlinkSync('loop.html', join(root, 'loop.html'));
  git('add', 'loop.html');
  git('commit', '-qm', 'Link');
  stage('outer.md', 'An outer claim.\n');
  record('outer.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'outer.md: PASS\n', '']);
});

test('gate staged passes over a tracked link into a folder that cannot be read, and the page there', { timeout: 60_000, skip: process.getuid === undefined || process.getuid() === 0 }, (t) => {
  const { root, git, cli, stage, record } = nestedBinding(t);
  stage('closed/p.html', '<p>A page.</p>\n');
  symlinkSync('closed/p.html', join(root, 'into.html'));
  git('add', 'into.html');
  git('commit', '-qm', 'Pages');
  stage('outer.md', 'An outer claim.\n');
  record('outer.md');
  chmodSync(join(root, 'closed'), 0);
  let r;
  try { r = cli('--check'); } finally { chmodSync(join(root, 'closed'), 0o700); }
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'outer.md: PASS\n', '']);
});

test('gate staged does not wait on a gated page that is a link to a FIFO', { ...posix, timeout: 60_000 }, (t) => {
  const { root, run, git, cli, stage, record } = nestedBinding(t, { outer: ['*.md', '*.html'] });
  assert.equal(run('mkfifo', ['pipe']).status, 0);
  symlinkSync('pipe', join(root, 'fifo.html'));
  git('add', 'fifo.html');
  git('commit', '-qm', 'Link');
  stage('outer.md', 'An outer claim.\n');
  record('outer.md');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'outer.md: PASS\n', '']);
});

// A bound repository that gates docs/ except docs/specs/: `stage` writes and stages a file.
function excluding(t, binding = {}) {
  const ctx = bound(t, { vault: 'research', gates: { globs: ['docs/**/*.md'], exclude: ['docs/specs/**'] }, ...binding });
  const stage = (file, text) => {
    mkdirSync(dirname(join(ctx.root, file)), { recursive: true });
    writeFileSync(join(ctx.root, file), text);
    ctx.git('add', file);
  };
  return { ...ctx, stage };
}

test('gate staged does not gate a file that gates.globs and gates.exclude both match', { timeout: 60_000 }, (t) => {
  const { cli, stage } = excluding(t);
  stage('docs/specs/deep/plan.md', 'A claim.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'staged gated files: none\n', '']);
});

test('gate staged still gates a sibling that no gates.exclude pattern matches', { timeout: 60_000 }, (t) => {
  const { cli, stage } = excluding(t);
  stage('docs/guide.md', 'A claim.\n');
  stage('docs/specs/plan.md', 'A claim.\n');
  stage('docs/specs-old/plan.md', 'A claim.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'docs/guide.md: none\ndocs/specs-old/plan.md: none\n', '']);
});

test('gate staged still gates a workspace lesson under a folder that gates.exclude names', { timeout: 60_000 }, (t) => {
  const { cli, stage } = excluding(t);
  stage('docs/specs/course/MISSION.md', '# Mission\n');
  stage('docs/specs/course/short/0001-a.html', '<p>A claim.</p>\n');
  stage('docs/specs/course/notes.md', 'A claim.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'docs/specs/course/short/0001-a.html: none\n', '']);
});

test('gate staged still gates a code file with a link under a folder that gates.exclude names', { timeout: 60_000 }, (t) => {
  const { cli, stage } = excluding(t, { code: { globs: ['docs/**/*.lua'] } });
  stage('docs/specs/a.lua', '-- 2026-01-01-fx-missing\nfunction f()\nend\n');
  stage('docs/specs/plan.md', 'A claim.\n');
  const r = cli('--check');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^docs\/specs\/a\.lua: none[^\n]*\n$/);
});

test('a verdict recorded before a file is excluded counts again when the exclusion is taken out', { timeout: 60_000 }, (t) => {
  const { root, cli, stage } = excluding(t);
  stage('docs/specs/plan.md', 'A claim.\n');
  claimsFixture(teachGate, root, join(root, 'docs/specs/plan.md'), 'PASS');
  const ledger = readFileSync(join(root, LEDGER));
  const excluded = cli('--check');
  assert.deepEqual([excluded.status, excluded.stdout, excluded.stderr], [0, 'staged gated files: none\n', '']);
  assert.deepEqual(readFileSync(join(root, LEDGER)), ledger);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['docs/**/*.md'] } }));
  const included = cli('--check');
  assert.deepEqual([included.status, included.stdout, included.stderr], [0, 'docs/specs/plan.md: PASS\n', '']);
});

test('gate staged matches the gates.exclude of a nested binding at its own folder, and not above it', { timeout: 60_000 }, (t) => {
  const { root, cli, stage } = nestedBinding(t);
  writeFileSync(join(root, 'nested', '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['**/*.md'], exclude: ['specs/**'] } }));
  stage('nested/guide.md', 'A claim.\n');
  stage('nested/specs/plan.md', 'A claim.\n');
  stage('specs/plan.md', 'A claim.\n');
  const r = cli('--check');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'nested/guide.md: none\nspecs/plan.md: none\n', '']);
});

test('gate staged --check fails for a unit a finding reopened', posix, t => {
  const ctx = bound(t);
  writeFileSync(ctx.draft, '# Claim\n\nAn assertion.\n');
  ctx.record(ctx.draft);
  ctx.git('add', 'draft.md');
  assert.equal(ctx.cli('gate', 'staged', '--check').status, 0);
  reopenClaimsFixture(teachGate, ctx.root, ctx.draft, 'sec:claim');
  const before = readFileSync(join(ctx.root, '.research-vault-ledger.jsonl'));
  const staged = ctx.cli('gate', 'staged', '--check');
  assert.equal(staged.status, 1, `status=${staged.status} signal=${staged.signal} stderr=${staged.stderr}`);
  assert.equal(staged.stdout, 'draft.md: none\n');
  assert.deepEqual(readFileSync(join(ctx.root, '.research-vault-ledger.jsonl')), before);
});

for (const configured of [false, true]) {
  test(`gate staged ${configured ? 'includes drafts and README.md selected by globs' : 'automatically adds only the numbered short page'}`, (t) => {
    const { root, git, cli } = repo(t);
    mkdirSync(join(root, 'research'));
    const gates = configured ? { globs: ['ws/drafts/*.html', 'ws/README.md'] } : {};
    writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates }));
    for (const file of ['MISSION.md', 'lessons/0001-old.html', 'reference/guide.html', 'drafts/0002-draft.html',
      'short/0003-short.html', 'short/index.html', 'README.md']) {
      const path = join(root, 'ws', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'Claim.\n');
    }
    git('add', 'ws');
    const before = snapshot(root);
    const index = git('ls-files', '-s', '-z');
    const result = cli('--check');
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, [
      ...(configured ? ['ws/README.md: none', 'ws/drafts/0002-draft.html: none'] : []),
      'ws/short/0003-short.html: none', '',
    ].join('\n'), '']);
    assert.deepEqual(snapshot(root), before);
    assert.equal(git('ls-files', '-s', '-z'), index);
  });
}

test('gate staged --check still refuses an unreviewed draft beside malformed references.hosts', t => {
  const { root, cli, git } = repo(t);
  mkdirSync(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'research', references: { hosts: ['https://kubernetes.io'] }, gates: { globs: ['draft.md'] },
  }));
  const before = snapshot(root);
  const staged = git('diff', '--cached');
  const result = cli('--check');
  assert.ifError(result.error);
  assert.deepEqual(snapshot(root), before);
  assert.equal(git('diff', '--cached'), staged);
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, 'draft.md: none\n', '']);
});
