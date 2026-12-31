import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, closeSync, mkdtempSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { writeFolderManifest, buildManifest } from '../bin/lib/manifest.ts';
import { REPO_ROOT, put, testEnv, tmpVault } from './helpers.mjs';

const cli = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const timeout = 20_000;
const bindingName = '.research-vault.json';
const ledgerName = '.research-vault-ledger.jsonl';
const manifestName = '.vault-manifest.json';
const lockFolder = '.capture-operations/writer.lock';
const brokenId = '2026-01-01-broken';
const brokenPath = join('notes', brokenId + '.md');
const temporaryName = '.rv-atomic-12345678-1234-1234-1234-123456789abc.tmp';
const operationTemp = 'example.md.12345678-1234-1234-1234-123456789abc.tmp';

function fixture(t) {
  const root = realpathSync(tmpVault('rv-doctor-'));
  assert.match(relative(realpathSync(tmpdir()), root), /^rv-doctor-[^/\\]+$/);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const vault = join(repo, 'vault');
  const home = join(root, 'home');
  mkdirSync(vault, { recursive: true });
  mkdirSync(home);
  writeFileSync(join(vault, 'README.md'), 'Vault fixture\n');
  writeFileSync(join(repo, bindingName), '{"vault":"vault"}');
  const envOverrides = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CACHE_HOME: home, NODE_DISABLE_COMPILE_CACHE: '1' };
  return { root, repo, vault, envOverrides };
}

async function node({ root, envOverrides }, args) {
  const output = mkdtempSync(join(realpathSync(tmpdir()), 'rv-doctor-output-'));
  const stdoutPath = join(output, 'stdout');
  const stderrPath = join(output, 'stderr');
  try {
    const stdout = openSync(stdoutPath, 'w');
    const stderr = openSync(stderrPath, 'w');
    try {
      const child = spawn(process.execPath, args, { cwd: root, env: testEnv(envOverrides), timeout, stdio: ['ignore', stdout, stderr] });
      const [status, signal] = await once(child, 'close');
      assert.equal(signal, null, `child terminated by ${signal}`);
      return { status, stdout: readFileSync(stdoutPath, 'utf8'), stderr: readFileSync(stderrPath, 'utf8') };
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
  } finally { rmSync(output, { recursive: true, force: true }); }
}

function run(sample, ...args) {
  return node(sample, [cli, 'doctor', '--cwd', sample.repo, ...args]);
}

async function results(sample, ...args) {
  const result = await run(sample, '--json', ...args);
  assert.equal(result.stderr, '');
  return { status: result.status, findings: Object.fromEntries(JSON.parse(result.stdout).map(item => [item.check, item])) };
}

function breakEntry(vault) {
  mkdirSync(join(vault, 'notes'), { recursive: true });
  writeFileSync(join(vault, brokenPath), '---\ntitle: Broken\n');
}

function putSources(vault, version = undefined) {
  const ids = ['2026-01-01-alpha', '2026-01-01-beta'];
  put(vault, 'source', ids[0], { source_url: 'https://EXAMPLE.org/page/?utm_source=mail', ...(version && { subject: { version } }) });
  put(vault, 'source', ids[1], { source_url: 'https://example.org/page', ...(version && { subject: { version } }) });
  put(vault, 'source', '2026-01-01-other-version', { source_url: 'https://example.org/page', subject: { version: 'separate' } });
  put(vault, 'source', '2026-01-01-old', { source_url: 'https://example.org/page', status: 'superseded', ...(version && { subject: { version } }) });
  return ids;
}

function leaveTemp(vault, folder, name, ageMinutes) {
  const target = join(vault, folder, name);
  mkdirSync(join(vault, folder), { recursive: true });
  writeFileSync(target, 'unfinished write\n');
  const then = new Date(Date.now() - ageMinutes * 60_000);
  utimesSync(target, then, then);
  return target;
}

function holdLock(vault, pid) {
  const folder = join(vault, lockFolder);
  mkdirSync(folder, { recursive: true });
  const owner = join(folder, 'owner.json');
  writeFileSync(owner, JSON.stringify({ host: hostname(), operationId: 'test_lock', pid, started: '2026-01-01T00:00:00.000Z', vault }));
  return owner;
}

function snapshot(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(root, path), entry.isDirectory() ? null : readFileSync(path).toString('base64')];
  }));
}

test('doctor on a healthy vault prints eight lines, none a problem, and exits 0', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  const result = await run(sample);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split('\n').map(line => line.split(':', 1)[0]), [
    'ok vault', 'ok binding', 'ok lock', 'ok entries', 'ok manifest', 'ok duplicate-sources', 'note ledger', 'ok leftover-files',
  ]);
});

test('doctor reports that the resolved path contains no vault', async t => {
  const sample = fixture(t);
  const path = join(sample.root, 'absent');
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample, '--vault', path);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.vault.level, 'problem');
  assert.ok(findings.vault.detail.includes(path));
  assert.equal(findings.entries.detail, 'not checked: no vault');
});

test('doctor reports an unreadable binding', async t => {
  const sample = fixture(t);
  rmSync(join(sample.repo, bindingName));
  mkdirSync(join(sample.repo, bindingName));
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample, '--vault', sample.vault);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.binding.level, 'problem');
  assert.match(findings.binding.detail, /must be a regular file/);
});

test('doctor reports malformed entries with their path and problem', async t => {
  const sample = fixture(t);
  breakEntry(sample.vault);
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.entries.level, 'problem');
  assert.deepEqual(findings.entries.items, [{ path: brokenPath, problem: 'missing or malformed frontmatter' }]);
});

test('doctor reports a missing manifest', async t => {
  const sample = fixture(t);
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.manifest.level, 'problem');
  assert.match(findings.manifest.detail, /missing; run lint/);
});

test('doctor reports a stale manifest', async t => {
  const sample = fixture(t);
  writeFileSync(join(sample.vault, manifestName), '{"entries":[]}');
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.manifest.level, 'problem');
  assert.match(findings.manifest.detail, /stale; run lint/);
});

test('doctor reports active sources grouped by normalised address and subject version', async t => {
  const sample = fixture(t);
  const ids = putSources(sample.vault, 'release');
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings['duplicate-sources'].level, 'problem');
  assert.deepEqual(findings['duplicate-sources'].items, [{ url: 'https://example.org/page', version: 'release', ids }]);
});

test('doctor reports a ledger that cannot be read', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  const path = join(sample.repo, ledgerName);
  mkdirSync(path);
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.ledger.level, 'problem');
  assert.deepEqual(findings.ledger.items, [{ root: 'binding', path, problem: `${path}: directory, replace it with a regular file` }]);
});

test('doctor reports older temporary files of both write kinds', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  leaveTemp(sample.vault, '.', temporaryName, 12);
  leaveTemp(sample.vault, 'notes', operationTemp, 12);
  leaveTemp(sample.vault, '_index', temporaryName, 12);
  leaveTemp(sample.vault, '.capture-operations', temporaryName, 12);
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings['leftover-files'].level, 'problem');
  assert.deepEqual(findings['leftover-files'].items.map(({ path, kind }) => [path, kind]), [
    [temporaryName, 'atomic'], [join('notes', operationTemp), 'operation'],
    [join('_index', temporaryName), 'atomic'], [join('.capture-operations', temporaryName), 'atomic'],
  ]);
  assert.ok(findings['leftover-files'].items.every(item => item.ageMinutes >= 12));
});

test('doctor changes no file of the vault, the repository or the home folder', async t => {
  const sample = fixture(t);
  breakEntry(sample.vault);
  putSources(sample.vault);
  mkdirSync(join(sample.vault, lockFolder), { recursive: true });
  writeFileSync(join(sample.repo, ledgerName), 'broken\n');
  mkdirSync(join(sample.vault, ledgerName));
  leaveTemp(sample.vault, '_index', temporaryName, 11);
  mkdirSync(join(sample.vault, '_index'), { recursive: true });
  writeFileSync(join(sample.vault, '_index', 'usage.jsonl'), '{}\n');
  const before = snapshot(sample.root);
  const { status } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
});

test("doctor names the refusal when the binding's vault is refused, and still reports the binding", async t => {
  const sample = fixture(t);
  const outside = join(sample.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'README.md'), 'Other vault');
  const binding = join(sample.repo, bindingName);
  writeFileSync(binding, '{"vault":"../outside"}');
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.vault.level, 'problem');
  assert.match(findings.vault.detail, /names a vault outside its repository/);
  assert.equal(findings.binding.level, 'ok');
  assert.equal(findings.binding.detail, `${binding} (unacknowledged)`);
});

test('doctor reports a lock whose process runs as a note and leaves it in place', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  holdLock(sample.vault, process.pid);
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 0);
  assert.equal(findings.lock.level, 'note');
  assert.ok(findings.lock.detail.includes(`PID ${process.pid} runs on this machine`));
});

test('doctor reports a lock whose process is gone as a problem and leaves it in place', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  const { stdout } = await node(sample, ['-p', 'process.pid']);
  const pid = Number(stdout);
  holdLock(sample.vault, pid);
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.lock.level, 'problem');
  assert.ok(findings.lock.detail.includes(`PID ${pid} does not run on this machine`));
});

test('a temporary file younger than ten minutes is not reported', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  leaveTemp(sample.vault, '.', temporaryName, 5);
  const { status, findings } = await results(sample);
  assert.equal(status, 0);
  assert.equal(findings['leftover-files'].level, 'ok');
});

test('doctor does not compare a stored manifest when an entry cannot be parsed', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  breakEntry(sample.vault);
  const before = snapshot(sample.root);
  const { findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(findings.manifest.level, 'note');
  assert.match(findings.manifest.detail, /not compared/);
});

test('doctor does not call the sources of a vault free of duplicates when an entry cannot be parsed', async t => {
  const sample = fixture(t);
  breakEntry(sample.vault);
  const before = snapshot(sample.root);
  const { findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(findings['duplicate-sources'].level, 'note');
  assert.match(findings['duplicate-sources'].detail, /1 left out/);
});

test('doctor still names a duplicate among the entries it could parse', async t => {
  const sample = fixture(t);
  const ids = putSources(sample.vault);
  breakEntry(sample.vault);
  const { findings } = await results(sample);
  assert.equal(findings['duplicate-sources'].level, 'problem');
  assert.deepEqual(findings['duplicate-sources'].items, [{ url: 'https://example.org/page', version: null, ids }]);
});

test('doctor gives the line numbers of damaged ledger lines as an editor counts them', async t => {
  const sample = fixture(t);
  writeFolderManifest(sample.vault, buildManifest(sample.vault));
  const path = join(sample.vault, ledgerName);
  writeFileSync(path, '{}\n  \ninvalid\n[]\n{"other":true}\n');
  const before = snapshot(sample.root);
  const { status, findings } = await results(sample);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(status, 1);
  assert.equal(findings.ledger.level, 'problem');
  assert.deepEqual(findings.ledger.items, [{ root: 'vault', path, rows: 2, damagedLines: [3, 4] }]);
});

test("doctor checks a ledger once when the vault is the binding's folder", { skip: process.platform === 'win32' }, async t => {
  const sample = fixture(t);
  const alias = join(sample.root, 'alias');
  symlinkSync(sample.repo, alias, 'dir');
  const path = join(sample.repo, ledgerName);
  writeFileSync(path, '{}\n');
  writeFileSync(join(sample.repo, 'README.md'), 'Vault marker');
  const { findings } = await results(sample, '--vault', alias);
  assert.deepEqual(findings.ledger.items, [{ root: 'binding', path, rows: 1, damagedLines: [] }]);
});

test('doctor tells an absent ledger from an empty one', async t => {
  const sample = fixture(t);
  const absent = (await results(sample)).findings.ledger;
  assert.equal(absent.level, 'note');
  assert.equal(absent.items, undefined);
  const path = join(sample.vault, ledgerName);
  writeFileSync(path, '');
  const empty = (await results(sample)).findings.ledger;
  assert.equal(empty.level, 'ok');
  assert.deepEqual(empty.items, [{ root: 'vault', path, rows: 0, damagedLines: [] }]);
});

test('doctor --json lists every item where the text stops at ten', async t => {
  const sample = fixture(t);
  breakEntry(sample.vault);
  for (let i = 0; i < 10; i++) writeFileSync(join(sample.vault, 'notes', `broken-${i}.md`), '---\n');
  const { findings } = await results(sample);
  const text = await run(sample);
  assert.equal(findings.entries.items.length, 11);
  assert.equal(text.stdout.split('\n').filter(line => line.startsWith('  notes')).length, 10);
  assert.match(text.stdout, /^  and 1 more$/m);
});

test('one check that throws does not stop the others', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const sample = fixture(t);
  const index = join(sample.vault, '_index');
  mkdirSync(index);
  writeFileSync(join(index, 'stored.json'), '{}');
  symlinkSync(join(index, 'stored.json'), join(sample.vault, manifestName));
  chmodSync(index, 0);
  try {
    const { status, findings } = await results(sample);
    assert.equal(status, 1);
    assert.equal(findings['leftover-files'].level, 'problem');
    assert.match(findings['leftover-files'].detail, /EACCES/);
    assert.equal(findings.manifest.level, 'problem');
    assert.equal(findings['duplicate-sources'].level, 'ok');
  } finally { chmodSync(index, 0o700); }
});

test('doctor marks malformed references.hosts as a binding problem', async t => {
  const sample = fixture(t);
  const path = join(sample.repo, bindingName);
  writeFileSync(path, JSON.stringify({ vault: 'vault', references: { hosts: ['kubernetes.io:8080'] } }));
  const { status, findings } = await results(sample);
  assert.equal(status, 1);
  assert.deepEqual(findings.binding, {
    check: 'binding', level: 'problem',
    detail: `references.hosts must be a list of host names, such as kubernetes.io, with no scheme, port, path or wildcard (${path})`,
  });
});
