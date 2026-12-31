import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { cpSync, mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, lstatSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { run as initRun, runInit, refreshDocs, profileHint } from '../bin/commands/init.ts';
import { run as captureRun } from '../bin/commands/capture.ts';
import { takeWriterLock, writerLockPlace } from '../bin/lib/writer-lock.ts';
import { configPath } from '../bin/lib/resolve.ts';

const CLI = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));

function relativeInit(t, { args = ['--vault', 'research'], env: envOverrides = {}, existingPointer = false, beforeInit = () => {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-relative-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'a');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const env = testEnv({
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    ...(typeof envOverrides === 'function' ? envOverrides({ root, cwd }) : envOverrides),
  });
  const pointer = configPath({ platform: process.platform, home, env });
  assert.equal(existsSync(pointer), false);
  if (existingPointer) {
    const other = join(root, 'other');
    mkdirSync(other);
    mkdirSync(dirname(pointer), { recursive: true });
    writeFileSync(pointer, JSON.stringify({ vaultPath: other }));
  }
  beforeInit({ root, cwd, env, pointer });
  const init = spawnSync(process.execPath, [CLI, 'init', ...(typeof args === 'function' ? args({ root, cwd }) : args)], {
    cwd, env: testEnv(env), encoding: 'utf8', timeout: 20000,
  });
  assert.equal(init.status, 0, init.stderr);
  return { root, env, pointer, init, vault: join(realpathSync(cwd), 'research') };
}

test('init with a relative vault stores and prints an absolute default pointer', (t) => {
  const { pointer, init, vault } = relativeInit(t);
  assert.deepEqual(JSON.parse(readFileSync(pointer, 'utf8')), { vaultPath: vault });
  assert.ok(existsSync(join(vault, 'AGENTS.md')));
  assert.ok(init.stdout.includes(`Initialized vault at ${vault} (resolved via flag); set as default.\n`));
  assert.doesNotMatch(init.stdout, /^.*"research".*$/m);
});

test('a default initialized with a relative vault resolves from another working directory', (t) => {
  const { root, env, vault } = relativeInit(t);
  const cwd = join(root, 'b');
  mkdirSync(cwd);
  const before = readdirSync(cwd);
  const paths = spawnSync(process.execPath, [CLI, 'host', 'paths'], {
    cwd, env: testEnv(env), encoding: 'utf8', timeout: 20000,
  });
  assert.equal(paths.status, 0, paths.stderr);
  assert.deepEqual(readdirSync(cwd), before);
  assert.equal(JSON.parse(paths.stdout).vault, vault);
});

test('init with a relative environment vault stores an absolute default pointer', (t) => {
  const { pointer, vault } = relativeInit(t, {
    args: [], env: { RESEARCH_VAULT_PATH: 'research' },
  });
  assert.deepEqual(JSON.parse(readFileSync(pointer, 'utf8')), { vaultPath: vault });
});

test('init with a relative vault and --set-default replaces an existing pointer with an absolute path', (t) => {
  const { pointer, vault } = relativeInit(t, {
    args: ['--vault', 'research', '--set-default'], existingPointer: true,
  });
  assert.deepEqual(JSON.parse(readFileSync(pointer, 'utf8')), { vaultPath: vault });
});

function initWithoutHome(t, { HOME, USERPROFILE } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-no-home-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'cwd');
  const home = join(root, 'os-home');
  const vault = join(root, 'vault');
  mkdirSync(cwd);
  mkdirSync(home);
  // With HOME absent, os.homedir() would read the OS account's real home.
  const preload = `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module';
os.homedir = () => ${JSON.stringify(home)}; syncBuiltinESMExports();`;
  const init = (xdgConfigHome) => spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`, CLI, 'init', '--vault', vault,
  ], {
    cwd, env: testEnv({ HOME, USERPROFILE, XDG_CONFIG_HOME: xdgConfigHome, XDG_DATA_HOME: join(root, 'data') }),
    encoding: 'utf8', timeout: 20000,
  });
  return { root, cwd, home, vault, init };
}

test('init skips the default pointer and explains why with no home or config override', { skip: process.platform !== 'linux' }, (t) => {
  const { root, vault, init } = initWithoutHome(t);
  const configs = () => readdirSync(root, { recursive: true })
    .filter((name) => name === 'config.json' || name.endsWith('/config.json')).sort();
  const before = configs();
  const result = init();
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.equal(result.stdout, `Initialized vault at ${vault} (resolved via flag).\n`
    + 'Default pointer not written: no home folder is set (HOME or USERPROFILE).\n'
    + `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`);
  assert.ok(lstatSync(join(vault, '.vault-manifest.json')).isFile());
  assert.deepEqual(configs(), before);
});

test('init writes the default pointer under XDG_CONFIG_HOME with no home', { skip: process.platform !== 'linux' }, (t) => {
  const { root, vault, init } = initWithoutHome(t);
  const config = join(root, 'config');
  const result = init(config);
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(config, 'research-vault', 'config.json'), 'utf8')), { vaultPath: vault });
});

test('init writes the default pointer under HOME without XDG_CONFIG_HOME', { skip: process.platform !== 'linux' }, (t) => {
  const envHome = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-home-')));
  t.after(() => rmSync(envHome, { recursive: true, force: true }));
  const { cwd, home, vault, init } = initWithoutHome(t, { HOME: envHome });
  const result = init();
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.equal(readFileSync(join(envHome, '.config', 'research-vault', 'config.json'), 'utf8'),
    `{\n  "vaultPath": ${JSON.stringify(vault)}\n}`);
  for (const dir of [cwd, home]) {
    assert.deepEqual(readdirSync(dir, { recursive: true })
      .filter((name) => name === 'config.json' || name.endsWith('/config.json')), [], dir);
  }
  assert.equal(result.stdout.split('\n', 1)[0], `Initialized vault at ${vault} (resolved via flag); set as default.`);
});

test('init skips the default pointer when HOME and USERPROFILE are empty', { skip: process.platform !== 'linux' }, (t) => {
  const { root, cwd, home, vault, init } = initWithoutHome(t, { HOME: '', USERPROFILE: '' });
  const result = init();
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.equal(existsSync(join(cwd, '.config', 'research-vault', 'config.json')), false, 'no pointer in the working directory');
  assert.equal(existsSync(join(home, '.config', 'research-vault', 'config.json')), false, 'no pointer in the fallback home');
  assert.equal(existsSync(join(root, '.config', 'research-vault', 'config.json')), false, 'no pointer in the vault parent');
  assert.equal(result.stdout, `Initialized vault at ${vault} (resolved via flag).\n`
    + 'Default pointer not written: no home folder is set (HOME or USERPROFILE).\n'
    + `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`);
});

test('init skips the default pointer when HOME is absent and USERPROFILE is empty', { skip: process.platform !== 'linux' }, (t) => {
  const { root, cwd, home, vault, init } = initWithoutHome(t, { USERPROFILE: '' });
  const result = init();
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.equal(existsSync(join(cwd, '.config', 'research-vault', 'config.json')), false, 'no pointer in the working directory');
  assert.equal(existsSync(join(home, '.config', 'research-vault', 'config.json')), false, 'no pointer in the fallback home');
  assert.equal(existsSync(join(root, '.config', 'research-vault', 'config.json')), false, 'no pointer in the vault parent');
  assert.equal(result.stdout, `Initialized vault at ${vault} (resolved via flag).\n`
    + 'Default pointer not written: no home folder is set (HOME or USERPROFILE).\n'
    + `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`);
});

test('init writes the default pointer under XDG_CONFIG_HOME when HOME and USERPROFILE are empty', { skip: process.platform !== 'linux' }, (t) => {
  const { root, vault, init } = initWithoutHome(t, { HOME: '', USERPROFILE: '' });
  const config = join(root, 'config');
  const result = init(config);
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.equal(readFileSync(join(config, 'research-vault', 'config.json'), 'utf8'),
    `{\n  "vaultPath": ${JSON.stringify(vault)}\n}`);
});

test('first init omits the environment hint when the new default finds the vault', (t) => {
  const { init, vault } = relativeInit(t);
  assert.ok(init.stdout.includes(`Initialized vault at ${vault} (resolved via flag); set as default.\n`));
  assert.doesNotMatch(init.stdout, /RESEARCH_VAULT_PATH/);
});

test('second init hints at the other vault', (t) => {
  const { root, env } = relativeInit(t);
  const vault = join(root, 'second');
  const init = spawnSync(process.execPath, [CLI, 'init', '--vault', vault], {
    cwd: root, env: testEnv(env), encoding: 'utf8', timeout: 20000,
  });
  assert.equal(init.status, 0, init.stderr);
  assert.ok(init.stdout.includes(`Initialized vault at ${vault} (resolved via flag). Default pointer unchanged (use --set-default to repoint).\n`));
  const hint = process.platform === 'win32'
    ? `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vault}","User")\n`
    : `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`;
  assert.ok(init.stdout.endsWith(hint));
});

test('init warns when an environment vault overrides the newly set default', (t) => {
  const { init, vault } = relativeInit(t, {
    args: ['--vault', 'research', '--set-default'],
    env: { RESEARCH_VAULT_PATH: 'third' }, existingPointer: true,
  });
  assert.ok(init.stdout.includes('RESEARCH_VAULT_PATH is set to "third" and takes precedence over the default pointer; commands will use that folder until the variable is changed or unset.\n'));
  const hint = process.platform === 'win32'
    ? `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vault}","User")\n`
    : `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`;
  assert.ok(init.stdout.endsWith(hint));
});

test('plain init omits the hint when the environment already names the vault', (t) => {
  const { init } = relativeInit(t, {
    args: [], existingPointer: true,
    env: ({ cwd }) => ({ RESEARCH_VAULT_PATH: join(cwd, 'research') }),
  });
  assert.doesNotMatch(init.stdout, /RESEARCH_VAULT_PATH/);
});

test('plain init warns and hints with an absolute path for a relative environment vault', (t) => {
  const { init, vault } = relativeInit(t, { args: [], env: { RESEARCH_VAULT_PATH: 'research' } });
  assert.ok(init.stdout.includes('RESEARCH_VAULT_PATH is set to "research" and takes precedence over the default pointer; commands will use that folder until the variable is changed or unset.\n'));
  const hint = process.platform === 'win32'
    ? `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vault}","User")\n`
    : `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`;
  assert.ok(init.stdout.endsWith(hint));
});

test('plain init hints with an absolute path for an existing relative default pointer', (t) => {
  const { init, vault } = relativeInit(t, {
    args: [], existingPointer: true,
    beforeInit: ({ pointer }) => writeFileSync(pointer, '{"vaultPath":"research"}'),
  });
  const hint = process.platform === 'win32'
    ? `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vault}","User")\n`
    : `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`;
  assert.ok(init.stdout.endsWith(hint));
});

test('init inside a bound repository hints when the global pointer names another vault', (t) => {
  const { init, vault } = relativeInit(t, {
    existingPointer: true,
    beforeInit: ({ cwd }) => writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"research"}'),
  });
  const hint = process.platform === 'win32'
    ? `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vault}","User")\n`
    : `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`;
  assert.ok(init.stdout.endsWith(hint));
});

test('init omits warning and hint when the environment links to the explicit vault', (t) => {
  const { init, root } = relativeInit(t, {
    args: ({ cwd }) => ['--vault', join(cwd, 'research')], existingPointer: true,
    env: ({ root }) => ({ RESEARCH_VAULT_PATH: join(root, 'link') }),
    beforeInit: ({ root, cwd }) => {
      mkdirSync(join(cwd, 'research'));
      symlinkSync(join(cwd, 'research'), join(root, 'link'), 'dir');
      writeFileSync(join(root, 'outside.txt'), 'keep');
    },
  });
  assert.equal(readFileSync(join(root, 'outside.txt'), 'utf8'), 'keep');
  assert.doesNotMatch(init.stdout, /RESEARCH_VAULT_PATH/);
});

test('init warns and hints when the environment and unchanged pointer name other folders', (t) => {
  let before;
  const { init, vault, env, pointer } = relativeInit(t, {
    existingPointer: true,
    env: ({ root }) => ({ RESEARCH_VAULT_PATH: join(root, 'third') }),
    beforeInit: ({ root, pointer }) => {
      mkdirSync(join(root, 'third'));
      before = readFileSync(pointer);
    },
  });
  assert.deepEqual(readFileSync(pointer), before);
  assert.ok(init.stdout.includes(`RESEARCH_VAULT_PATH is set to "${env.RESEARCH_VAULT_PATH}" and takes precedence over the default pointer; commands will use that folder until the variable is changed or unset.\n`));
  const hint = process.platform === 'win32'
    ? `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vault}","User")\n`
    : `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vault}"\n`;
  assert.ok(init.stdout.endsWith(hint));
});

test('plain init omits the hint at the OS default with an unreadable pointer', (t) => {
  const { init } = relativeInit(t, {
    args: [], existingPointer: true,
    beforeInit: ({ pointer }) => writeFileSync(pointer, '{'),
  });
  assert.doesNotMatch(init.stdout, /RESEARCH_VAULT_PATH/);
});

test('second init preserves the default pointer bytes', (t) => {
  const { root, env, pointer } = relativeInit(t);
  const before = readFileSync(pointer);
  const init = spawnSync(process.execPath, [CLI, 'init', '--vault', join(root, 'second')], {
    cwd: root, env: testEnv(env), encoding: 'utf8', timeout: 20000,
  });
  assert.equal(init.status, 0, init.stderr);
  assert.deepEqual(readFileSync(pointer), before);
});

test('init scaffolds vault, generates AGENTS.md, is idempotent', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'vault');
  const r1 = runInit({ vaultPath: dir, pluginRoot: REPO_ROOT });
  assert.equal(r1.created, true);
  assert.ok(existsSync(join(dir, 'AGENTS.md')));
  assert.ok(existsSync(join(dir, 'sources')), 'entry folders are created by init');
  assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /Research Vault/);
  // taxonomy is copied verbatim from the single source of truth (no hand-maintained duplicate)
  assert.equal(
    readFileSync(join(dir, 'taxonomy.json'), 'utf8'),
    readFileSync(join(REPO_ROOT, 'schema', 'taxonomy.json'), 'utf8'),
    'vault taxonomy.json must be a verbatim copy of schema/taxonomy.json');
  writeFileSync(join(dir, 'sources', '2026-01-01-x.md'), 'content');
  const r2 = runInit({ vaultPath: dir, pluginRoot: REPO_ROOT });
  assert.equal(r2.created, false);
  assert.match(r2.reason, /non-empty/);
});

test('init refuses to overwrite a vault with custom non-entry files (no entries)', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'vault');
  assert.equal(runInit({ vaultPath: dir, pluginRoot: REPO_ROOT }).created, true);
  const readme = join(dir, 'README.md');
  writeFileSync(readme, 'CUSTOM README keep this', 'utf8');
  const r2 = runInit({ vaultPath: dir, pluginRoot: REPO_ROOT });
  assert.equal(r2.created, false);
  assert.match(r2.reason, /non-empty/);
  assert.equal(readFileSync(readme, 'utf8'), 'CUSTOM README keep this', 'custom file untouched');
});

test('refreshDocs regenerates AGENTS.md but leaves entries untouched', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  runInit({ vaultPath: dir });                 // scaffold a real vault
  writeFileSync(join(dir, 'AGENTS.md'), 'STALE', 'utf8');
  const entryPath = join(dir, 'sources', '2026-01-01-keep.md');
  writeFileSync(entryPath, '---\ntitle: keep\n---\nbody\n', 'utf8');
  const r = refreshDocs({ vaultPath: dir });
  assert.equal(r.refreshed, true);
  assert.notEqual(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), 'STALE');   // regenerated
  assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /research vault/i);
  assert.equal(readFileSync(entryPath, 'utf8'), '---\ntitle: keep\n---\nbody\n'); // entry untouched
});

test('refreshDocs refuses a non-vault target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-empty-'));
  const r = refreshDocs({ vaultPath: dir });
  assert.equal(r.refreshed, false);
  assert.match(r.reason, /not an existing vault/);
});

// Spec 15 D7: an existing vault sees nothing from code links. An entry carrying a field the schema does
// not know survives refreshDocs and lint --check byte for byte, and lint stays clean.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { REPO_ROOT, put, testEnv, parseArgs, captureCommandOutput, lintAndReport } from './helpers.mjs';
import { ENTRY_FOLDERS } from '../bin/lib/fsutil.ts';

test('refreshDocs and lint --check leave every entry of an existing vault unchanged, unknown field included', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  runInit({ vaultPath: dir });
  const id = put(dir, 'source', '2026-01-01-keep', { source_type: 'article', source_url: 'https://e.com/keep' });
  const entry = join(dir, 'sources', `${id}.md`);
  writeFileSync(entry, readFileSync(entry, 'utf8').replace('\n---\n', '\nrecheck: version-change\n---\n'));
  assert.match(readFileSync(entry, 'utf8'), /^recheck: version-change$/m);
  lintAndReport(dir); // rebuild the manifest after the write, as lint does
  const hashes = () => Object.fromEntries(ENTRY_FOLDERS.flatMap((f) => readdirSync(join(dir, f), { recursive: true })
    .filter((n) => n.endsWith('.md')).map((n) => [`${f}/${n}`, createHash('sha256').update(readFileSync(join(dir, f, n))).digest('hex')])));
  const before = hashes();
  assert.ok(Object.keys(before).includes(`sources/${id}.md`));
  assert.equal(refreshDocs({ vaultPath: dir }).refreshed, true);
  const { violations } = lintAndReport(dir, { check: true });
  assert.deepEqual(violations, []);
  assert.deepEqual(hashes(), before);
  assert.match(readFileSync(entry, 'utf8'), /^recheck: version-change$/m);
});

test('profileHint prints the Windows user environment command', () => {
  assert.equal(profileHint('win32', 'C:\\vault'),
    'Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","C:\\vault","User")');
});

test('init through a relative folder link writes the manifest in the target folder', (t) => {
  const vaultPaths = ['research', 'linked'].map((name) => join('a', name) + sep);
  const outsideVault = (root) => readdirSync(root, { recursive: true })
    .filter((name) => !vaultPaths.some((prefix) => name.startsWith(prefix))).sort();
  let before;
  const { root, vault } = relativeInit(t, {
    args: ['--vault', './linked'],
    existingPointer: true,
    beforeInit: ({ root, cwd }) => {
      const target = join(cwd, 'research');
      mkdirSync(target);
      symlinkSync(target, join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      before = outsideVault(root);
    },
  });
  const manifest = join(vault, '.vault-manifest.json');
  assert.ok(lstatSync(manifest).isFile());
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).entries.length, 0);
  assert.ok(lstatSync(join(root, 'a', 'linked')).isSymbolicLink());
  assert.deepEqual(outsideVault(root), before);
});

test('runInit uses the supplied Date for the manifest and compiles the same entries', (t) => {
  const vault = mkdtempSync(join(tmpdir(), 'rv-init-date-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', '2020-01-01-saved', { source_type: 'article', source_url: 'https://example.org/saved' });
  assert.deepEqual(runInit({ vaultPath: vault, force: true, now: new Date('2020-04-05T13:00:00Z') }),
    { created: true, vaultPath: vault });
  const manifest = JSON.parse(readFileSync(join(vault, '.vault-manifest.json'), 'utf8'));
  assert.equal(manifest.generated, '2020-04-05');
  assert.deepEqual(manifest.entries.map(({ id }) => id), ['2020-01-01-saved']);
  const index = readFileSync(join(vault, '_index', 'INDEX.md'), 'utf8');
  assert.match(index, /^## sources \(1\)$/m);
  assert.match(index, /^- 2020-01-01-saved — /m);
});

test('runInit succeeds and writes the manifest when the index file is a directory', (t) => {
  const vaultPath = mkdtempSync(join(tmpdir(), 'rv-init-index-'));
  t.after(() => rmSync(vaultPath, { recursive: true, force: true }));
  mkdirSync(join(vaultPath, '_index', 'INDEX.md'), { recursive: true });
  put(vaultPath, 'source', '2020-01-01-saved', { source_type: 'article', source_url: 'https://example.org/saved' });

  assert.deepEqual(runInit({ vaultPath, force: true }), { created: true, vaultPath });
  const manifest = join(vaultPath, '.vault-manifest.json');
  assert.ok(lstatSync(manifest).isFile());
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).entries.length, 1);
});

test('runInit rethrows the index containment error and leaves the link target untouched', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv-init-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  const outside = join(root, 'outside');
  mkdirSync(vault);
  mkdirSync(outside);
  const index = join(vault, '_index');
  symlinkSync(outside, index, process.platform === 'win32' ? 'junction' : 'dir');
  const sentinel = join(outside, 'INDEX.md');
  writeFileSync(sentinel, 'keep');
  const names = readdirSync(outside);
  assert.throws(() => runInit({ vaultPath: vault }), { code: 'VAULT_PATH_OUTSIDE' });
  assert.ok(lstatSync(index).isSymbolicLink());
  assert.deepEqual(readdirSync(outside), names);
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
});

function snapshotVault(vault) {
  return readdirSync(vault, { recursive: true }).sort().map(name => {
    const path = join(vault, name);
    const stat = lstatSync(path);
    return [name, stat.isSymbolicLink() ? readlinkSync(path) : stat.isDirectory() ? null : readFileSync(path)];
  });
}

const META_ABSENT = 'meta/probe-manifests/README.md';
const META_CUSTOM = 'meta/prompt-templates/verify-entry.md';
const META_BLOCKLIST = 'meta/source-blocklist.json';

function metaRefreshFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-refresh-meta-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const vault = join(project, 'vault');
  const home = join(root, 'home');
  const env = testEnv({
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
  });
  const trust = join(dirname(configPath({ platform: process.platform, home, env })), 'trusted-bindings.json');
  mkdirSync(dirname(trust), { recursive: true });
  writeFileSync(trust, '{}\n');
  assert.equal(runInit({ vaultPath: vault }).created, true);
  writeFileSync(join(vault, 'AGENTS.md'), 'old vault instructions\n');
  writeFileSync(join(project, 'AGENTS.md'), 'keep project instructions\n');
  writeFileSync(join(vault, META_CUSTOM), 'local prompt\n');
  rmSync(join(vault, 'meta', 'probe-manifests'), { recursive: true });
  const run = (...args) => {
    const result = spawnSync(process.execPath, [CLI, 'init', '--vault', vault, ...args], {
      cwd: project, env: testEnv(env), encoding: 'utf8', timeout: 20000,
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, project, vault, home, run };
}

test('init refresh reports every template state without writing meta files', t => {
  const { vault, run } = metaRefreshFixture(t);
  const before = snapshotVault(join(vault, 'meta'));
  const result = run('--refresh-docs');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split('\n'), [
    `Refreshed AGENTS.md + taxonomy.json at ${vault} (entries and .gitignore untouched).`,
    'meta: meta/entry-skeletons/experiment.md same',
    'meta: meta/entry-skeletons/note.md same',
    'meta: meta/entry-skeletons/question.md same',
    'meta: meta/entry-skeletons/snippet.md same',
    'meta: meta/entry-skeletons/source.md same',
    'meta: meta/entry-skeletons/synthesis.md same',
    'meta: meta/freshness-policy.md same',
    `meta: ${META_ABSENT} absent`,
    'meta: meta/prompt-templates/probe-tool.md same',
    `meta: ${META_CUSTOM} differs`,
    `meta: ${META_BLOCKLIST} same`,
    `Compare with ${join(REPO_ROOT, 'vault-template')}. --meta-add writes the absent files, --meta-overwrite <path>[,<path>] replaces the named ones.`,
  ]);
  assert.deepEqual(snapshotVault(join(vault, 'meta')), before);
});

test('init refresh with meta-add restores absent templates and keeps custom templates', t => {
  const { vault, run } = metaRefreshFixture(t);
  const result = run('--refresh-docs', '--meta-add');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`meta: ${META_ABSENT} added\n`));
  assert.ok(result.stdout.includes(`meta: ${META_CUSTOM} differs\n`));
  assert.deepEqual(readFileSync(join(vault, META_ABSENT)), readFileSync(join(REPO_ROOT, 'vault-template', META_ABSENT)));
  assert.equal(readFileSync(join(vault, META_CUSTOM), 'utf8'), 'local prompt\n');
});

test('init refresh with meta-overwrite replaces only named differing templates', t => {
  const { vault, run } = metaRefreshFixture(t);
  const other = 'meta/prompt-templates/probe-tool.md';
  writeFileSync(join(vault, other), 'another local prompt\n');
  writeFileSync(join(vault, META_BLOCKLIST), '[{"domain":"example.org"}]\n');
  const result = run('--refresh-docs', '--meta-overwrite', `${META_CUSTOM},${META_BLOCKLIST}`);
  assert.equal(result.status, 0, result.stderr);
  for (const path of [META_CUSTOM, META_BLOCKLIST]) {
    assert.ok(result.stdout.includes(`meta: ${path} replaced\n`));
    assert.deepEqual(readFileSync(join(vault, path)), readFileSync(join(REPO_ROOT, 'vault-template', path)));
  }
  assert.equal(readFileSync(join(vault, other), 'utf8'), 'another local prompt\n');
  assert.equal(existsSync(join(vault, META_ABSENT)), false);
});

test('init refresh with meta-overwrite adds a named absent template', t => {
  const { vault, run } = metaRefreshFixture(t);
  const result = run('--refresh-docs', '--meta-overwrite', META_ABSENT);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`meta: ${META_ABSENT} added\n`));
  assert.deepEqual(readFileSync(join(vault, META_ABSENT)), readFileSync(join(REPO_ROOT, 'vault-template', META_ABSENT)));
  assert.equal(readFileSync(join(vault, META_CUSTOM), 'utf8'), 'local prompt\n');
});

test('init refresh with meta-overwrite follows a folder link inside the vault', t => {
  const { vault, run } = metaRefreshFixture(t);
  const folder = join(vault, 'meta', 'prompt-templates');
  const destination = join(vault, 'notes', 'prompts');
  fs.renameSync(folder, destination);
  symlinkSync(destination, folder, process.platform === 'win32' ? 'junction' : 'dir');
  const result = run('--refresh-docs', '--meta-overwrite', META_CUSTOM);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(folder).isSymbolicLink());
  assert.deepEqual(readFileSync(join(destination, 'verify-entry.md')), readFileSync(join(REPO_ROOT, 'vault-template', META_CUSTOM)));
});

const metaModeError = /^init: --meta-add and --meta-overwrite go with --refresh-docs only\n$/;
for (const [name, args, message, arrange = () => {}] of [
  ['meta-add without refresh-docs', ['--meta-add', '--force'], metaModeError],
  ['meta-overwrite without refresh-docs', ['--meta-overwrite', META_CUSTOM, '--force'], metaModeError],
  ['meta-add with project', ['--meta-add', '--refresh-docs', '--project'], metaModeError],
  ['meta-overwrite with project', ['--meta-overwrite', META_CUSTOM, '--refresh-docs', '--project'], metaModeError],
  ['an empty overwrite list', ['--refresh-docs', '--meta-overwrite='], /^init: --meta-overwrite needs a path such as meta\/freshness-policy\.md\n$/],
  ['an unknown template', ['--refresh-docs', '--meta-overwrite', `${META_CUSTOM},meta/unknown.md`],
    /^init: --meta-overwrite: meta\/unknown\.md is no template file\. The template has /],
  ['a file link outside the vault', ['--refresh-docs', '--meta-overwrite', META_CUSTOM],
    /^error: meta[\\/]prompt-templates[\\/]verify-entry\.md: path is outside the vault or cannot be resolved\n$/,
    ({ vault, outside }) => {
      const path = join(vault, META_CUSTOM);
      rmSync(path);
      symlinkSync(join(outside, 'verify-entry.md'), path, 'file');
    }],
  ['a folder link outside the vault', ['--refresh-docs', '--meta-add'],
    /^error: meta[\\/]probe-manifests[\\/]README\.md: path is outside the vault or cannot be resolved\n$/,
    ({ vault, outside }) => symlinkSync(outside, join(vault, 'meta', 'probe-manifests'), process.platform === 'win32' ? 'junction' : 'dir')],
  ['an unreadable template destination', ['--refresh-docs', '--meta-add'],
    /^error: meta\/prompt-templates\/verify-entry\.md cannot be read \(EISDIR\); nothing was written\n$/,
    ({ vault }) => {
      rmSync(join(vault, META_CUSTOM));
      mkdirSync(join(vault, META_CUSTOM));
    }],
]) {
  test(`init refresh refuses ${name} before any write`, t => {
    const { root, project, vault, home, run } = metaRefreshFixture(t);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'verify-entry.md'), 'outside bytes\n');
    arrange({ vault, outside });
    const folders = [project, home, outside];
    const before = folders.map(snapshotVault);
    const result = run(...args);
    assert.deepEqual(folders.map(snapshotVault), before);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  });
}

test('init help lists the two meta refresh options', t => {
  const { run } = metaRefreshFixture(t);
  const result = run('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('--meta-add'));
  assert.ok(result.stdout.includes('--meta-overwrite <path>[,<path>]'));
});

function refreshDocsCli(vault) {
  const result = spawnSync(process.execPath, [CLI, 'init', '--refresh-docs', '--vault', vault], {
    cwd: vault, env: testEnv(), encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(result.error);
  return result;
}

for (const withManifest of [false, true]) {
  test(`init --refresh-docs leaves a project ${withManifest ? 'with' : 'without'} a rebuilt manifest untouched`, t => {
    const project = mkdtempSync(join(tmpdir(), 'rv-refresh-project-'));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    writeFileSync(join(project, 'AGENTS.md'), 'Project instructions');
    writeFileSync(join(project, 'README.md'), 'Project readme');
    if (withManifest) {
      const rebuild = spawnSync(process.execPath, [CLI, 'manifest', '--rebuild', '--vault', project], {
        cwd: project, env: testEnv(), encoding: 'utf8', timeout: 20000,
      });
      assert.equal(rebuild.status, 0, rebuild.error ?? rebuild.stderr);
      assert.ok(existsSync(join(project, '.vault-manifest.json')));
    } else {
      mkdirSync(join(project, 'sources'));
      mkdirSync(join(project, 'notes'));
      writeFileSync(join(project, 'taxonomy.json'), '{"artifact_type":["reference"]}');
    }
    const before = snapshotVault(project);

    const result = refreshDocsCli(project);

    assert.ok(readFileSync(join(project, 'AGENTS.md'), 'utf8') === 'Project instructions', 'AGENTS.md changed');
    assert.deepEqual(snapshotVault(project), before);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `target is not an existing vault: ${project}. Name the vault's folder with --vault\n`);
  });
}

test('init --refresh-docs screens the path of a folder that is not a vault', t => {
  const root = mkdtempSync(join(tmpdir(), 'rv-refresh-screen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 're\u202esearch');
  mkdirSync(folder);
  const result = refreshDocsCli(folder);
  assert.equal(result.status, 1);
  assert.ok(!result.stderr.includes('\u202e'), JSON.stringify(result.stderr));
  assert.ok(result.stderr.includes('[name screened]'), result.stderr);
  assert.deepEqual(readdirSync(folder), []);
});

for (const [missing, other] of [
  ['.vault-manifest.json', join('meta', 'freshness-policy.md')],
  ['taxonomy.json', 'notes'],
]) {
  test(`init --refresh-docs refreshes a vault without ${missing}`, t => {
    const vault = mkdtempSync(join(tmpdir(), 'rv-refresh-vault-'));
    t.after(() => rmSync(vault, { recursive: true, force: true }));
    assert.equal(runInit({ vaultPath: vault }).created, true);
    rmSync(join(vault, missing));
    rmSync(join(vault, other), { recursive: true });
    writeFileSync(join(vault, 'AGENTS.md'), 'STALE');

    const result = refreshDocsCli(vault);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(join(vault, 'AGENTS.md')), readFileSync(join(REPO_ROOT, 'schema', 'AGENTS.golden.md')));
    assert.deepEqual(readFileSync(join(vault, 'taxonomy.json')), readFileSync(join(REPO_ROOT, 'schema', 'taxonomy.json')));
    if (missing === '.vault-manifest.json') assert.equal(existsSync(join(vault, missing)), false);
  });
}

test('refreshDocs checks taxonomy containment before writing AGENTS.md', t => {
  const root = mkdtempSync(join(tmpdir(), 'rv-refresh-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  const outside = join(root, 'outside');
  assert.equal(runInit({ vaultPath: vault }).created, true);
  mkdirSync(outside);
  const target = join(outside, 'taxonomy.json');
  writeFileSync(target, 'keep outside');
  const taxonomy = join(vault, 'taxonomy.json');
  rmSync(taxonomy);
  symlinkSync(target, taxonomy, 'file');
  writeFileSync(join(vault, 'AGENTS.md'), 'keep inside');
  const before = snapshotVault(vault);
  const outsideBefore = snapshotVault(outside);

  assert.throws(() => refreshDocs({ vaultPath: vault }), { code: 'VAULT_PATH_OUTSIDE' });

  assert.ok(readFileSync(join(vault, 'AGENTS.md'), 'utf8') === 'keep inside', 'AGENTS.md changed');
  assert.deepEqual(snapshotVault(vault), before);
  assert.ok(lstatSync(taxonomy).isSymbolicLink());
  assert.deepEqual(snapshotVault(outside), outsideBefore);
});

test('init --force writes nothing while another writer holds the lock', { timeout: 15000 }, async t => {
  const vault = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-busy-')));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  assert.equal(runInit({ vaultPath: vault }).created, true);
  writeFileSync(join(vault, 'README.md'), 'keep this README');
  const lock = takeWriterLock(vault, 'other', new Date());
  assert.equal(lock.stage, undefined);
  const before = snapshotVault(vault);
  try {
    const isolated = testEnv();
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME']) {
      const saved = process.env[key];
      t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
      process.env[key] = isolated[key];
    }
    const output = captureCommandOutput(t);
    assert.equal(await initRun(parseArgs(['init', '--force', '--vault', vault])), 2, output.stderr);
    assert.match(output.stderr, /^writer lock /);
    assert.deepEqual(snapshotVault(vault), before);
  } finally {
    lock.release();
  }
});

test('an init that finds the vault made by another init leaves it alone', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-race-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const existing = join(root, 'existing');
  const vault = join(root, 'vault');
  assert.equal(runInit({ vaultPath: existing }).created, true);
  mkdirSync(join(existing, '.capture-operations'), { recursive: true });
  writeFileSync(join(existing, 'README.md'), 'another initializer made this README');
  const before = snapshotVault(existing);
  const originalMkdir = fs.mkdirSync;
  const replacement = t.mock.method(fs, 'mkdirSync', (path, options) => {
    const result = originalMkdir(path, options);
    if (path === vault) cpSync(existing, vault, { recursive: true });
    return result;
  });
  syncBuiltinESMExports();
  try {
    const result = runInit({ vaultPath: vault });
    assert.equal(result.created, false);
    assert.match(result.reason, /target vault is non-empty/);
    assert.deepEqual(snapshotVault(vault), before);
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
});

test('the recovery command accepts the folder of an init that was killed', { timeout: 15000 }, async t => {
  const vault = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-recovery-')));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const ended = spawn(process.execPath, ['-e', ''], { env: testEnv(), stdio: 'ignore', timeout: 10000 });
  t.after(() => { if (ended.exitCode === null && ended.signalCode === null) ended.kill(); });
  assert.equal((await once(ended, 'exit'))[0], 0);
  const { lock } = writerLockPlace(vault);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({
    operationId: 'init', pid: ended.pid, host: hostname(), vault, started: '2026-12-27T00:00:00.000Z',
  }));
  const output = captureCommandOutput(t);
  assert.equal(await captureRun(parseArgs(['capture', '--remove-writer-lock', '--vault', vault])), 0, output.stderr);
  assert.deepEqual(snapshotVault(vault), [['.capture-operations', null]]);
  assert.equal(runInit({ vaultPath: vault }).created, true);
});

const LEFT_LOCK = [['.capture-operations', null], [join('.capture-operations', 'writer.lock'), null]];
const emptyLockLine = lock => `writer lock ${lock}: holds no owner.json and names no process. `
  + 'The vault folder has no vault content, and the recovery command refuses such a lock there. '
  + 'Check that no writer runs on any machine that can reach the vault, then delete only the empty lock folder by hand.';

test('an init that leaves its lock folder in a new vault says to delete that folder by hand', t => {
  const vault = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-left-')));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const { lock } = writerLockPlace(vault);
  const { openSync, rmdirSync } = fs;
  const refuse = code => { throw Object.assign(new Error('injected failure'), { code }); };
  const open = t.mock.method(fs, 'openSync', (path, ...args) => dirname(String(path)) === lock ? refuse('EIO') : openSync(path, ...args));
  const remove = t.mock.method(fs, 'rmdirSync', (path, ...args) => path === lock ? refuse('EROFS') : rmdirSync(path, ...args));
  syncBuiltinESMExports();
  let result;
  try { result = runInit({ vaultPath: vault }); }
  finally { open.mock.restore(); remove.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(snapshotVault(vault), LEFT_LOCK);
  assert.deepEqual(result, { created: false, vaultPath: vault, exitCode: 2,
    reason: `writer lock ${lock}: failed at owner (EIO). The lock folder could not be removed (EROFS). ${emptyLockLine(lock)}` });
});

test('an init that meets an empty lock in a new vault says to delete that folder by hand', t => {
  const vault = realpathSync(mkdtempSync(join(tmpdir(), 'rv-init-empty-')));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const { lock } = writerLockPlace(vault);
  mkdirSync(lock, { recursive: true });
  const result = runInit({ vaultPath: vault });
  assert.deepEqual(snapshotVault(vault), LEFT_LOCK);
  assert.deepEqual(result, { created: false, vaultPath: vault, exitCode: 2, reason: emptyLockLine(lock) });
});
