import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acknowledgeBinding } from '../bin/lib/trust.ts';
import { testEnv, put } from './helpers.mjs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep, win32 } from 'node:path';
import { defaultVaultPath, configPath, fitStorePath, OUTSIDE_PROJECT_VAULT, resolveVault } from '../bin/lib/resolve.ts';

test('linux default uses XDG_DATA_HOME then ~/.local/share', () => {
  assert.equal(defaultVaultPath({ platform: 'linux', home: '/home/u', env: { XDG_DATA_HOME: '/x' } }), '/x/research-vault');
  assert.equal(defaultVaultPath({ platform: 'linux', home: '/home/u', env: {} }), '/home/u/.local/share/research-vault');
});
test('mac and windows defaults', () => {
  assert.equal(defaultVaultPath({ platform: 'darwin', home: '/Users/u', env: {} }), '/Users/u/Library/Application Support/research-vault');
  assert.equal(defaultVaultPath({ platform: 'win32', home: 'C:\\Users\\u', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } }), 'C:\\Users\\u\\AppData\\Local\\research-vault');
});
test('the fit store defaults outside the vault on Linux, macOS and Windows', () => {
  for (const [platform, home, env, paths, expected] of [
    ['linux', '/home/u', {}, posix, '/home/u/.local/state/research-vault/fit'],
    ['darwin', '/Users/u', {}, posix, '/Users/u/Library/Application Support/research-vault-state/fit'],
    ['win32', 'C:\\Users\\u', { LOCALAPPDATA: 'C:\\Local' }, win32, 'C:\\Local\\research-vault-state\\fit'],
  ]) {
    const ctx = { platform, home, env };
    const store = fitStorePath(ctx);
    const vault = defaultVaultPath(ctx);
    assert.notEqual(store, vault, platform);
    assert.ok(paths.relative(vault, store).startsWith(`..${paths.sep}`), `${platform}: ${store} must be outside ${vault}`);
    assert.equal(store, expected);
  }
});
test('resolution order: flag > project > env > config > default', (t) => {
  const base = { platform: 'linux', home: '/home/u', readConfig: () => null, readProjectConfig: () => null };
  const cwd = mkdtempSync(join(tmpdir(), 'rv-priority-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'research'));
  // flag beats everything
  assert.deepEqual(resolveVault({ ...base, flag: '/explicit', env: { RESEARCH_VAULT_PATH: '/fromenv' }, readProjectConfig: () => ({ vault: '/fromproject' }) }),
    { path: '/explicit', source: 'flag' });
  // A relative project vault beats env.
  assert.deepEqual(resolveVault({ ...base, cwd, env: { RESEARCH_VAULT_PATH: '/fromenv' }, readProjectConfig: () => ({ vault: 'research' }) }),
    { path: join(cwd, 'research'), source: 'project' });
  const withoutVault = { ...base, readProjectConfig: () => ({ defaults: { domain: 'learning' } }) };
  assert.deepEqual(resolveVault({ ...withoutVault, env: { RESEARCH_VAULT_PATH: '/fromenv' }, readConfig: () => '/fromcfg' }),
    { path: '/fromenv', source: 'env' });
  assert.deepEqual(resolveVault({ ...withoutVault, env: {}, readConfig: () => '/fromcfg' }),
    { path: '/fromcfg', source: 'config' });
  assert.deepEqual(resolveVault({ ...withoutVault, env: {} }),
    { path: '/home/u/.local/share/research-vault', source: 'default' });
  // env beats config
  assert.deepEqual(resolveVault({ ...base, flag: null, env: { RESEARCH_VAULT_PATH: '/fromenv' } }),
    { path: '/fromenv', source: 'env' });
  // config beats default
  assert.deepEqual(resolveVault({ ...base, flag: null, env: {}, readConfig: () => '/fromcfg' }),
    { path: '/fromcfg', source: 'config' });
  // default fallback
  assert.deepEqual(resolveVault({ ...base, flag: null, env: {} }),
    { path: '/home/u/.local/share/research-vault', source: 'default' });
});

test('resolveVault auto-discovers a .research-vault.json from cwd (default reader)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-proj-'));
  try {
    mkdirSync(join(dir, 'discovered'));
    writeFileSync(join(dir, '.research-vault.json'), '{"vault":"discovered","defaults":{"domain":"learning"}}');
    assert.deepEqual(
      resolveVault({ cwd: dir, env: {}, readConfig: () => null }),
      { path: join(dir, 'discovered'), source: 'project' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveVault default reader is silent when no project file exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-noproj-'));
  try {
    assert.equal(resolveVault({ cwd: dir, env: { RESEARCH_VAULT_PATH: '/fromenv' }, readConfig: () => null }).source, 'env');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a relative project vault resolves against the config\'s directory, not cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-rel-'));
  try {
    writeFileSync(join(dir, '.research-vault.json'), '{"vault":"research"}');
    mkdirSync(join(dir, 'docs'));
    mkdirSync(join(dir, 'research'));
    assert.deepEqual(
      resolveVault({ cwd: join(dir, 'docs'), env: {}, readConfig: () => null }),
      { path: join(dir, 'research'), source: 'project' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function projectVaults(t) {
  const root = mkdtempSync(join(tmpdir(), 'rv-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const vault = join(root, 'OutsideVault');
  mkdirSync(cwd);
  mkdirSync(vault);
  const binding = join(cwd, '.research-vault.json');
  const options = (value, overrides = {}) => ({
    cwd, env: {}, home: root, readConfig: () => null,
    readProjectConfig: () => ({ path: binding, vault: value }), ...overrides,
  });
  return { root, cwd, vault, binding, options };
}

function assertRefused(options, binding, reason = 'a vault outside its repository that is not one of your own',
  remedy = 'Set RESEARCH_VAULT_PATH to that folder or pass --vault to the command.') {
  assert.throws(() => resolveVault(options), (err) => {
    assert.equal(err.code, OUTSIDE_PROJECT_VAULT);
    assert.equal(err.message, `The binding at ${binding} names ${reason}. Run research-vault trust in that project to approve the binding. ${remedy}`);
    assert.doesNotMatch(err.message, /[\r\n\u2028\u2029]/);
    assert.doesNotMatch(err.message, /init --vault|--set-default/);
    return true;
  });
}

test('an empty project vault falls through to the environment, user config and default', (t) => {
  const { root, cwd, binding, vault } = projectVaults(t);
  writeFileSync(binding, '{"vault":""}');
  const env = { RESEARCH_VAULT_PATH: vault };
  const ctx = { cwd, home: root, platform: process.platform };
  assert.deepEqual(resolveVault({ ...ctx, env, readConfig: () => root }),
    { path: vault, source: 'env' });
  assert.deepEqual(resolveVault({ ...ctx, env: {}, readConfig: () => root }),
    { path: root, source: 'config' });
  assert.deepEqual(resolveVault({ ...ctx, env: {}, readConfig: () => null }),
    { path: defaultVaultPath({ ...ctx, env: {} }), source: 'default' });
});

test('a refusal escapes bidirectional and zero-width characters in the binding path', (t) => {
  const { root, vault } = projectVaults(t);
  const cwd = join(root, 'repo-\u202e-\ufeff-\u061c-\u00ad-name');
  try {
    mkdirSync(cwd);
  } catch (err) {
    return t.skip('filesystem refused the directory name (' + err.code + ')');
  }
  writeFileSync(join(cwd, '.research-vault.json'), JSON.stringify({ vault }));
  const escapedBinding = join(root, 'repo-\\u202e-\\ufeff-\\u061c-\\u00ad-name', '.research-vault.json');
  assertRefused({ cwd, env: {}, home: root, readConfig: () => null }, escapedBinding);
});

test('a refusal escapes control characters, line separators and lone surrogates in the binding path', (t) => {
  const { root, vault, options } = projectVaults(t);
  const binding = join(root, 'repo-\t-\u2028-\u2029-\ud800-\u{e0001}-\u{1f600}', '.research-vault.json');
  const escaped = join(root, 'repo-\\u0009-\\u2028-\\u2029-\\ud800-\\u{e0001}-\u{1f600}', '.research-vault.json');
  const fs = { realpathSync: value => value };
  assertRefused(options(vault, { fs, readProjectConfig: () => ({ vault, path: binding }) }), escaped);
});

test('a project vault in a directory link loop is refused as unresolvable', (t) => {
  const { cwd, binding, options } = projectVaults(t);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const first = join(cwd, 'first');
  const second = join(cwd, 'second');
  try {
    symlinkSync(second, first, type);
    symlinkSync(first, second, type);
  } catch (err) {
    return t.skip('cannot create directory link loop (' + err.code + ')');
  }
  assertRefused(options('first'), binding, 'a vault that could not be resolved');
});

test('absolute network and device paths require a matching user choice without filesystem access', (t) => {
  const { binding, options } = projectVaults(t);
  const calls = [];
  const record = value => {
    calls.push(value);
    throw new Error('unexpected filesystem call');
  };
  const fs = { realpathSync: record, lstatSync: record, statSync: record };
  for (const [platform, p, vault] of [
    ['win32', win32, '\\\\some-host\\share\\vault'],
    ['win32', win32, '//some-host/share/vault'],
    ['win32', win32, '\\\\?\\C:\\vault'],
    ['win32', win32, '\\\\.\\device\\vault'],
    ['linux', posix, '//some-host/share/vault'],
  ]) {
    const overrides = { platform, fs };
    assertRefused(options(vault, overrides), binding);
    assert.deepEqual(resolveVault(options(vault, { ...overrides, env: { RESEARCH_VAULT_PATH: vault } })),
      { path: p.normalize(vault), source: 'project' });
  }
  assert.deepEqual(resolveVault(options('//some-host/share/dir/../vault', {
    platform: 'win32', fs, readConfig: () => '\\\\SOME-HOST\\SHARE\\VAULT',
  })), { path: '\\\\SOME-HOST\\SHARE\\VAULT', source: 'project' });
  assert.deepEqual(resolveVault(options('//HOST/Share/Vault', {
    platform: 'win32', fs, env: { RESEARCH_VAULT_PATH: '//host/share/vault' },
  })), { path: '\\\\host\\share\\vault', source: 'project' });
  assert.deepEqual(resolveVault(options('//some-host/share/research-vault', {
    platform: 'win32', fs, env: { LOCALAPPDATA: '\\\\some-host\\share' },
  })), { path: '\\\\some-host\\share\\research-vault', source: 'project' });
  assertRefused(options('//some-host/share/vault', {
    platform: 'linux', fs, env: { RESEARCH_VAULT_PATH: '/SOME-HOST/share/vault' },
  }), binding);
  assert.deepEqual(calls, []);
});

test('a relative project vault resolving outside through a directory link is refused', (t) => {
  const { cwd, vault, binding, options } = projectVaults(t);
  try {
    symlinkSync(vault, join(cwd, 'research'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    t.skip(`cannot create directory link (${err.code})`);
    return;
  }
  assertRefused(options('research'), binding, 'a vault that could not be resolved');
  assert.deepEqual(resolveVault(options('research', { env: { RESEARCH_VAULT_PATH: vault } })),
    { path: join(cwd, 'research'), source: 'project' });
});

test('absolute and relative project vault spellings inside the repository are used', (t) => {
  const { cwd, options } = projectVaults(t);
  const vault = join(cwd, 'research');
  const relative = ['docs', '..', 'research'].join(sep);
  for (const exists of [false, true]) {
    if (exists) mkdirSync(vault);
    for (const spelling of [vault, relative]) {
      assert.deepEqual(resolveVault(options(spelling)), { path: vault, source: 'project' });
    }
  }
});

test('an absolute outside project vault matching the environment is used', (t) => {
  const { vault, options } = projectVaults(t);
  assert.deepEqual(resolveVault(options(vault, { env: { RESEARCH_VAULT_PATH: vault } })),
    { path: vault, source: 'project' });
});

test('an absolute outside project vault matching the user config is used', (t) => {
  const { vault, cwd, options } = projectVaults(t);
  assert.deepEqual(resolveVault(options(vault, {
    env: { RESEARCH_VAULT_PATH: cwd }, readConfig: () => vault,
  })), { path: vault, source: 'project' });
});

test('an absolute outside project vault matching the OS default is used', (t) => {
  const { root, cwd, options } = projectVaults(t);
  const ctx = { platform: process.platform, home: root, env: { RESEARCH_VAULT_PATH: cwd } };
  const vault = defaultVaultPath(ctx);
  mkdirSync(vault, { recursive: true });
  assert.deepEqual(resolveVault(options(vault, { ...ctx, readConfig: () => cwd })),
    { path: vault, source: 'project' });
});

test('an outside project vault with a trailing separator in the user choice is used', (t) => {
  const { vault, options } = projectVaults(t);
  assert.deepEqual(resolveVault(options(vault, { env: { RESEARCH_VAULT_PATH: vault + sep } })),
    { path: vault, source: 'project' });
});

test('an outside project vault with different letter case on a case-insensitive filesystem is used', (t) => {
  const { root, vault, options } = projectVaults(t);
  const differentlyCased = join(root, 'outsidevault');
  if (!existsSync(differentlyCased)) {
    t.skip('temporary filesystem is case-sensitive');
    return;
  }
  assert.deepEqual(resolveVault(options(vault, { env: { RESEARCH_VAULT_PATH: differentlyCased } })),
    { path: vault, source: 'project' });
});

test('a project vault with a parent segment pointing to an unchosen outside directory is refused', (t) => {
  const { binding, options } = projectVaults(t);
  assertRefused(options(`..${sep}OutsideVault`), binding);
});

test('an unchosen absolute outside project vault is refused', (t) => {
  const { root, binding, cwd, vault, options } = projectVaults(t);
  assertRefused(options(vault, { env: { RESEARCH_VAULT_PATH: cwd }, readConfig: () => root }), binding);
});

test('a missing outside project vault that is one of the user choices is used', (t) => {
  const { root, options } = projectVaults(t);
  const missing = join(root, 'missing', 'vault');
  const defaultPath = defaultVaultPath({ platform: process.platform, home: root, env: {} });
  for (const [vault, overrides] of [
    [missing, { env: { RESEARCH_VAULT_PATH: missing } }],
    [missing, { readConfig: () => missing }],
    [defaultPath, {}],
  ]) {
    assert.equal(existsSync(vault), false);
    assert.deepEqual(resolveVault(options(vault, overrides)), { path: vault, source: 'project' });
  }
});

test('a missing outside project vault that is none of the user choices is refused', (t) => {
  const { root, binding, options } = projectVaults(t);
  assertRefused(options(join(root, 'missing', 'vault')), binding);
});

test('an unresolvable user choice is refused without advising the user to set it again', (t) => {
  const { root, binding, options } = projectVaults(t);
  const prefix = join(root, 'file');
  writeFileSync(prefix, '');
  const missing = join(prefix, 'vault');
  for (const overrides of [
    { env: { RESEARCH_VAULT_PATH: missing + sep } },
    { readConfig: () => missing },
  ]) {
    assertRefused(options(missing, overrides), binding, 'a vault that could not be resolved', 'Pass --vault to the command.');
  }
});

test('an unknown user location gives an unresolvable refusal for an outside project vault', (t) => {
  const { root, vault, binding, options } = projectVaults(t);
  const unknown = join(root, 'unknown');
  const fs = {
    realpathSync(value) {
      if (value === unknown) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return value;
    },
  };
  assertRefused(options(vault, { fs, readConfig: () => unknown }), binding, 'a vault that could not be resolved');
});

test('refusing a known outside project vault makes no resolution probe for the message', (t) => {
  const { root, vault, binding, options } = projectVaults(t);
  const calls = [];
  const fs = { realpathSync(value) { calls.push(value); return value; } };
  assertRefused(options(vault, { fs }), binding);
  const defaultPath = defaultVaultPath({ platform: process.platform, home: root, env: {} });
  assert.deepEqual(calls, [dirname(binding), vault, defaultPath, vault]);
});

test('an explicit flag wins over a refused project vault', (t) => {
  const { vault, cwd, options } = projectVaults(t);
  assert.deepEqual(resolveVault(options(vault, { flag: cwd })), { path: cwd, source: 'flag' });
});

// Task 4.0b: real bindings and isolated acknowledgement storage.
function acknowledgedProject(t) {
  const f = projectVaults(t);
  const env = testEnv({ HOME: f.root, USERPROFILE: f.root, XDG_CONFIG_HOME: join(f.root, 'config'), XDG_DATA_HOME: join(f.root, 'data'), APPDATA: join(f.root, 'config'), LOCALAPPDATA: join(f.root, 'data') });
  const ctx = { cwd: f.cwd, home: f.root, platform: process.platform, env, now: new Date('2026-01-02T03:04:05.006Z') };
  writeFileSync(f.binding, '{"vault":"../OutsideVault"}');
  return { ...f, env, ctx };
}

function treeBytes(dir) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(e =>
    [e.name, e.isDirectory() ? treeBytes(join(dir, e.name)) : readFileSync(join(dir, e.name)).toString('hex')]);
}

const CLI = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
const SESSION = fileURLToPath(new URL('../hooks/session-start.mjs', import.meta.url));
const child = (file, args, f, input) => spawnSync(process.execPath, [file, ...args], {
  cwd: f.cwd, env: testEnv(f.env), input, encoding: 'utf8', timeout: 20000,
});

test('acknowledged outside binding resolves relative to its found folder using injected home', t => {
  const f = acknowledgedProject(t);
  acknowledgeBinding(f.binding, f.ctx);
  const nested = join(f.cwd, 'docs');
  mkdirSync(nested);
  assert.deepEqual(resolveVault({ ...f.ctx, cwd: nested }), { path: join(f.root, 'OutsideVault'), source: 'project' });
});

test('capture refuses an unacknowledged outside binding without changing any destination', t => {
  const f = acknowledgedProject(t);
  writeFileSync(join(f.vault, 'sentinel'), 'outside bytes');
  const before = treeBytes(f.root);
  const r = child(CLI, ['capture', '--type', 'source', '--title', 'Unapproved capture', '--url', 'https://example.org/unapproved'], f);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /The binding at .* names a vault outside its repository/);
  assert.throws(() => resolveVault(f.ctx), { code: 'ERR_OUTSIDE_PROJECT_VAULT' });
  assert.deepEqual(treeBytes(f.root), before);
});

test('one added byte invalidates acknowledgement without changing the vault or record', t => {
  const f = acknowledgedProject(t);
  acknowledgeBinding(f.binding, f.ctx);
  writeFileSync(f.binding, readFileSync(f.binding, 'utf8') + ' ');
  const before = treeBytes(f.root);
  assert.throws(() => resolveVault(f.ctx), { code: 'ERR_OUTSIDE_PROJECT_VAULT' });
  assert.deepEqual(treeBytes(f.root), before);
});

test('inside binding resolves with no record and with a row for another binding', t => {
  const f = acknowledgedProject(t);
  const other = join(f.root, 'other');
  mkdirSync(other);
  const binding = join(other, '.research-vault.json');
  writeFileSync(binding, '{"vault":"inside"}');
  mkdirSync(join(other, 'inside'));
  for (const recorded of [false, true]) {
    if (recorded) acknowledgeBinding(f.binding, f.ctx);
    assert.deepEqual(resolveVault({ ...f.ctx, cwd: other }), { path: join(other, 'inside'), source: 'project' });
  }
});

test('acknowledging A does not approve B even when both name the same outside vault', t => {
  const f = acknowledgedProject(t);
  acknowledgeBinding(f.binding, f.ctx);
  const other = join(f.root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, '.research-vault.json'), readFileSync(f.binding));
  const before = treeBytes(f.root);
  assert.throws(() => resolveVault({ ...f.ctx, cwd: other }), { code: 'ERR_OUTSIDE_PROJECT_VAULT' });
  assert.deepEqual(treeBytes(f.root), before);
});

// Regression guard: passes before and after 4.0b; rows must not change unbound precedence.
test('without a binding acknowledgement rows leave env config default precedence unchanged', t => {
  const f = acknowledgedProject(t);
  acknowledgeBinding(f.binding, f.ctx);
  const cwd = join(f.root, 'unbound'); mkdirSync(cwd);
  const cfg = configPath(f.ctx); mkdirSync(dirname(cfg), { recursive: true });
  writeFileSync(cfg, JSON.stringify({ vaultPath: f.vault }));
  assert.deepEqual(resolveVault({ ...f.ctx, cwd, env: { ...f.env, RESEARCH_VAULT_PATH: cwd } }), { path: cwd, source: 'env' });
  assert.deepEqual(resolveVault({ ...f.ctx, cwd }), { path: f.vault, source: 'config' });
  rmSync(cfg);
  const expected = process.platform === 'darwin' ? join(f.root, 'Library', 'Application Support', 'research-vault') : join(f.root, 'data', 'research-vault');
  assert.deepEqual(resolveVault({ ...f.ctx, cwd }), { path: expected, source: 'default' });
});

test('search and session start use the same acknowledged outside vault', t => {
  const f = acknowledgedProject(t);
  put(f.vault, 'note', '2020-01-01-acknowledged', { title: 'Acknowledged fixture', sources: [], confidence: 'medium', volatility: 'fast' });
  acknowledgeBinding(f.binding, f.ctx);
  const search = child(CLI, ['search', '--text', 'Acknowledged fixture'], f);
  assert.equal(search.status, 0, search.stderr);
  assert.match(search.stdout, /2020-01-01-acknowledged/);
  const hook = child(SESSION, [], f, JSON.stringify({ cwd: f.cwd }));
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout, `research-vault: 1 entries; 1 stale; ${join(f.root, 'OutsideVault')} (project)\n`);
});

test('outside binding refusal offers trust in that project', t => {
  const f = acknowledgedProject(t);
  const before = treeBytes(f.root);
  assert.throws(() => resolveVault(f.ctx), /Run research-vault trust in that project to approve the binding\./);
  assert.deepEqual(treeBytes(f.root), before);
});

function userConfig(t, text) {
  const cwd = mkdtempSync(join(tmpdir(), 'rv-user-config-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const configDir = join(cwd, '.config', 'research-vault');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), text);
  return { cwd, home: cwd.split(sep).join('/'), env: {}, platform: 'linux' };
}

for (const [description, text] of [
  ['a numeric vaultPath', '{"vaultPath":7}'],
  ['a list-valued vaultPath', '{"vaultPath":["vault"]}'],
  ['an object-valued vaultPath', '{"vaultPath":{}}'],
  ['a true vaultPath', '{"vaultPath":true}'],
  ['an empty string vaultPath', '{"vaultPath":""}'],
  ['a null config document', 'null'],
  ['a list config document', '[]'],
]) {
  test(`the resolver uses the OS default for ${description}`, t => {
    const ctx = userConfig(t, text);
    assert.deepEqual(resolveVault(ctx), { path: `${ctx.home}/.local/share/research-vault`, source: 'default' });
  });
}

test('a non-empty string vaultPath is returned with source config', t => {
  const ctx = userConfig(t, '{"vaultPath":"chosen-vault"}');
  assert.deepEqual(resolveVault(ctx), { path: 'chosen-vault', source: 'config' });
});

test('a non-empty string flag wins over the project, environment, user config and OS default', t => {
  const ctx = userConfig(t, '{"vaultPath":"from-config"}');
  mkdirSync(join(ctx.cwd, 'research'));
  writeFileSync(join(ctx.cwd, '.research-vault.json'), '{"vault":"research"}');
  const env = { RESEARCH_VAULT_PATH: 'from-env' };
  assert.deepEqual(resolveVault({ ...ctx, env, flag: 'from-flag' }), { path: 'from-flag', source: 'flag' });
});

test('a true flag falls through to the environment path', t => {
  const ctx = userConfig(t, '{}');
  const env = { RESEARCH_VAULT_PATH: 'from-env' };
  assert.deepEqual(resolveVault({ ...ctx, env, flag: true }), { path: 'from-env', source: 'env' });
});

test('an empty RESEARCH_VAULT_PATH falls through to the user config', t => {
  const ctx = userConfig(t, '{"vaultPath":"chosen-vault"}');
  const env = { RESEARCH_VAULT_PATH: '' };
  assert.deepEqual(resolveVault({ ...ctx, env }), { path: 'chosen-vault', source: 'config' });
});

test('an unapproved outside vault refusal carries the exact message and an enumerable own code', t => {
  const { root, cwd, vault, binding } = projectVaults(t);
  writeFileSync(binding, '{"vault":"../OutsideVault"}');
  writeFileSync(join(vault, 'sentinel'), 'outside bytes');
  const before = treeBytes(root);
  assert.throws(() => resolveVault({ cwd, env: {}, home: root, platform: 'linux' }), err => {
    assert.equal(Object.getPrototypeOf(err), Error.prototype);
    assert.equal(err.name, 'Error');
    assert.equal(err.message, `The binding at ${binding} names a vault outside its repository that is not one of your own. Run research-vault trust in that project to approve the binding. Set RESEARCH_VAULT_PATH to that folder or pass --vault to the command.`);
    assert.deepEqual(Object.getOwnPropertyDescriptor(err, 'code'), {
      value: 'ERR_OUTSIDE_PROJECT_VAULT', enumerable: true, writable: true, configurable: true,
    });
    return true;
  });
  assert.deepEqual(treeBytes(root), before);
});

test('the resolver uses the OS default when the injected config reader returns a number', () => {
  assert.deepEqual(resolveVault({
    readConfig: () => 7,
    readProjectConfig: () => null,
    env: {},
    home: '/home/u',
    platform: 'linux',
  }), { path: '/home/u/.local/share/research-vault', source: 'default' });
});

// A backslash is a path separator on Windows, so it is refused only elsewhere.
for (const name of ['$(touch MARK-O3)', 'a`touch MARK-O3`b', 'a"b', ...(process.platform === 'win32' ? [] : ['a\\b'])]) {
  test(`a binding whose vault value holds a shell special character is refused, and the folder it names is not used: ${JSON.stringify(name)}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'rv-shell-vault-'));
    mkdirSync(join(root, name));
    writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: name }) + '\n');
    const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'search', 'foo'], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: The binding at [^\r\n]+ names a vault whose value or real location holds a character that is special to a shell[^\r\n]+\n$/);
    assert.deepEqual(readdirSync(join(root, name)), [], 'nothing written in the named folder');
    assert.deepEqual(readdirSync(root).sort(), ['.research-vault.json', name].sort(), 'no MARK-O3 and no other file');
  });
}

test('a binding whose plain vault value is a link to a folder with a shell special character in its name is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-shell-link-'));
  mkdirSync(join(root, 'sub', 'v$(touch MARK-M1)'), { recursive: true });
  symlinkSync(join('sub', 'v$(touch MARK-M1)'), join(root, 'research'), 'dir');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'host', 'paths'], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.stdout, '', 'no vault path is handed to the host');
  assert.match(result.stderr, /names a vault whose value or real location holds a character that is special to a shell/);
  assert.deepEqual(readdirSync(join(root, 'sub', 'v$(touch MARK-M1)')), [], 'nothing written in the linked folder');
});

test('a binding whose vault value passes through a link to a folder with a shell special character is refused when its last part does not exist yet', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-shell-link-'));
  mkdirSync(join(root, 'sub', 'v$(touch MARK-R1)'), { recursive: true });
  symlinkSync(join('sub', 'v$(touch MARK-R1)'), join(root, 'research'), 'dir');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research/inner' }) + '\n');
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'host', 'paths'], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.stdout, '', 'no vault path is handed to the host');
  assert.match(result.stderr, /names a vault whose value or real location holds a character that is special to a shell/);
  assert.deepEqual(readdirSync(join(root, 'sub', 'v$(touch MARK-R1)')), [], 'nothing created in the linked folder');
});

test('an acknowledged binding whose vault link is re-pointed outside to a name with a shell special character is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-shell-ack-'));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'real'), { recursive: true });
  symlinkSync('real', join(repo, 'research'), 'dir');
  const binding = join(repo, '.research-vault.json');
  writeFileSync(binding, JSON.stringify({ vault: 'research' }) + '\n');
  const ctx = { cwd: repo, env: { XDG_CONFIG_HOME: join(root, 'config') }, home: root, platform: process.platform, readConfig: () => null };
  acknowledgeBinding(binding, { ...ctx, now: new Date('2026-12-11T00:00:00Z') });
  assert.equal(resolveVault(ctx).path, join(repo, 'research'), 'the ordinary layout resolves');
  rmSync(join(repo, 'research'));
  symlinkSync(join('..', 'outside$(touch MARK-R1)'), join(repo, 'research'), 'dir');
  assert.throws(() => resolveVault(ctx), { code: 'ERR_SHELL_SPECIAL_VAULT' });
  // The trust record's folder has another name on macOS, so only the link's target is looked for.
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('outside')), [], 'the name the link points at is not created');
});

