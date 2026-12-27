import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { runInit } from '../bin/commands/init.ts';
import fs, { realpathSync, lstatSync, readdirSync, readlinkSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as writerLock from '../bin/lib/writer-lock.ts';
import os, { hostname } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const { takeWriterLock, withWriterLock, removeWriterLock } = writerLock;
const NOW = new Date('2026-02-03T04:05:06Z');
function fixture(t) {
  const vault = realpathSync(tmpVault('rv-writer-lock-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  return vault;
}

test('taking the writer lock records the owner of the exclusive directory', t => {
  const vault = fixture(t);
  const writer = takeWriterLock(vault, 'run-abcdef123456-sources', NOW);
  t.after(() => writer.release?.());
  const lock = join(vault, '.capture-operations', 'writer.lock');
  assert.equal(writer.lock, lock);
  const { token, process: identity, ...record } = readRecord(lock);
  assert.match(token, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(identity, localIdentity());
  assert.deepEqual(record, {
    operationId: 'run-abcdef123456-sources', pid: process.pid, host: hostname(), vault, started: '2026-02-03T04:05:06.000Z',
  });
});

test('releasing the writer lock removes its owner file and directory', t => {
  const vault = fixture(t);
  const writer = takeWriterLock(vault, 'first', NOW);
  writer.release();
  assert.equal(existsSync(join(vault, '.capture-operations', 'writer.lock')), false);
});

test('a writer refused by an existing lock leaves its owner file unchanged', t => {
  const vault = fixture(t);
  const lock = join(vault, '.capture-operations', 'writer.lock');
  const owner = join(lock, 'owner.json');
  mkdirSync(lock, { recursive: true });
  writeFileSync(owner, 'owned by someone else');
  assert.equal(takeWriterLock(vault, 'other', NOW).stage, 'mkdir');
  assert.equal(readFileSync(owner, 'utf8'), 'owned by someone else');
});

test('a writer lock created during path resolution is treated as busy', t => {
  const vault = realpathSync(fixture(t));
  const lock = join(vault, '.capture-operations', 'writer.lock');
  const owner = join(lock, 'owner.json');
  const native = realpathSync.native;
  let created = false;
  const resolver = t.mock.method(realpathSync, 'native', (path, ...options) => {
    try { return native(path, ...options); }
    catch (error) {
      if (path === lock && error.code === 'ENOENT' && !created) {
        mkdirSync(lock);
        writeFileSync(owner, 'other writer');
        created = true;
      }
      throw error;
    }
  });
  let attempt;
  try { attempt = takeWriterLock(vault, 'contender', NOW); }
  finally { resolver.mock.restore(); }
  assert.equal(created, true);
  assert.equal(attempt.stage, 'mkdir');
  assert.equal(attempt.error.code, 'EEXIST');
  assert.deepEqual(readdirSync(lock), ['owner.json']);
  assert.equal(readFileSync(owner, 'utf8'), 'other writer');
});

test('a linked writer lock outside the vault leaves the outside target unchanged', t => {
  const vault = fixture(t);
  const outside = fixture(t);
  const owner = join(outside, 'owner.json');
  writeFileSync(owner, 'outside bytes');
  mkdirSync(join(vault, '.capture-operations'));
  symlinkSync(outside, join(vault, '.capture-operations', 'writer.lock'), 'junction');
  assert.equal(takeWriterLock(vault, 'other', NOW).stage, 'path');
  assert.equal(readFileSync(owner, 'utf8'), 'outside bytes');
});

const cli = { timeout: 30000 };
const child = (...args) => spawnSync(process.execPath, args, { env: testEnv({ RESEARCH_VAULT_LOCK_WAIT_MS: '0' }), encoding: 'utf8', timeout: 10000 });
function snapshot(folder) {
  return readdirSync(folder, { recursive: true }).sort().map(name => {
    const path = join(folder, name);
    const stat = lstatSync(path);
    return [name, stat.isSymbolicLink() ? readlinkSync(path) : stat.isFile() ? readFileSync(path) : null];
  });
}

function held(t, values = {}, initialize = true, name = "Jo's vault") {
  const root = realpathSync(fixture(t));
  const vault = join(root, name);
  if (initialize) assert.equal(runInit({ vaultPath: vault }).created, true);
  const plan = join(root, 'plan.json');
  writeFileSync(plan, '[{"type":"question","title":"First"}]');
  const lock = join(vault, '.capture-operations', 'writer.lock');
  mkdirSync(lock, { recursive: true });
  const owner = { operationId: 'old', pid: process.pid, host: hostname(), vault, started: NOW.toISOString(), ...values };
  if (values) writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
  const run = (...args) => child(join(REPO_ROOT, 'bin/research-vault.mjs'), 'capture', '--vault', vault, ...args);
  const write = () => run('--batch', plan, '--operation-id', 'next');
  const remove = (...flags) => run('--remove-writer-lock', ...flags);
  const refused = (reason, ...flags) => {
    const before = snapshot(vault);
    const result = remove(...flags);
    assert.deepEqual(snapshot(vault), before);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    return result.stderr;
  };
  return { vault, lock, write, remove, refused };
}

function gone() {
  const exited = child('-e', '');
  assert.equal(exited.status, 0);
  return exited.pid;
}

test('capture names the dead writer and quotes recovery without writing', cli, t => {
  const pid = gone();
  const { vault, lock, write } = held(t, { pid });
  const before = snapshot(vault);
  const result = write();
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(vault), before);
  const message = JSON.parse(result.stdout).errors[0].error;
  for (const part of ['Stop all writers and other removals', lock, 'old', String(pid), '2026-02-03T04:05:06.000Z', 'does not run on this machine',
    `research-vault capture --remove-writer-lock --vault '${vault.replaceAll("'", "'\\''")}'`]) assert.ok(message.includes(part), JSON.stringify({ part, message }));
  assert.doesNotMatch(message, /--ack-no-writers/);
});

test('removing a dead writer leaves receipts and admits the next writer', cli, t => {
  const { vault, lock, write, remove } = held(t, { pid: gone() });
  const receipt = join(vault, '.capture-operations', 'old.json');
  writeFileSync(receipt, 'saved');
  assert.equal(remove().status, 0);
  assert.equal(existsSync(lock), false);
  assert.equal(readFileSync(receipt, 'utf8'), 'saved');
  assert.equal(write().status, 0);
});

test('a dead writer lock is removed from a vault named with two spaces', cli, t => {
  const { lock, remove } = held(t, { pid: gone() }, true, 'two  spaces');
  const result = remove();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(lock), false);
});

test('a live local pid blocks even acknowledged removal', cli, t => {
  const { refused } = held(t);
  assert.doesNotMatch(refused(/runs on this machine/, '--ack-no-writers'), /--remove-writer-lock/);
});

for (const [kind, fields, reason] of [
  ['remote', { host: hostname() + '.other' }, /another host/],
  ['legacy', { host: undefined }, /no host/],
  ['ownerless', null, /holds no owner\.json/],
]) test(`${kind} lock requires acknowledgement`, cli, t => {
  const { lock, refused, remove } = held(t, fields);
  assert.match(refused(reason), /--remove-writer-lock.*--ack-no-writers/);
  assert.equal(remove('--ack-no-writers').status, 0);
  assert.equal(existsSync(lock), false);
});

test('a linked lock leaves the outside directory intact', cli, t => {
  const { lock, refused } = held(t, null);
  const outside = fixture(t);
  rmSync(lock, { recursive: true });
  symlinkSync(outside, lock, 'junction');
  const before = snapshot(outside);
  refused(/link/, '--ack-no-writers');
  assert.deepEqual(snapshot(outside), before);
});

test('extra files prevent even owner removal', cli, t => {
  const { lock, refused } = held(t, { pid: gone() });
  writeFileSync(join(lock, 'extra'), 'keep');
  refused(/unexpected.*no writer runs on any machine that can reach the vault.*inspect the folder.*delete it by hand/i);
});

test('screened owner text gives no command', cli, t => {
  const { vault, write } = held(t, { pid: gone(), operationId: 'old\u202eid\nINERT' });
  const before = snapshot(vault);
  const result = write();
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(vault), before);
  const message = JSON.parse(result.stdout).errors[0].error;
  assert.match(message, /invalid operationId/);
  assert.doesNotMatch(message, /oldid|INERT|\u202e|--remove-writer-lock/);
});

test('acknowledgement cannot bypass a malformed pid', cli, t => {
  held(t, { pid: -1 }).refused(/invalid pid/, '--ack-no-writers');
});

test('a linked owner leaves the outside file intact', cli, t => {
  const { lock, refused } = held(t, null);
  const outside = fixture(t);
  const file = join(outside, 'owner.json');
  writeFileSync(file, 'outside');
  symlinkSync(file, join(lock, 'owner.json'));
  const before = snapshot(outside);
  refused(/regular file/, '--ack-no-writers');
  assert.deepEqual(snapshot(outside), before);
});

test('owner bytes changed during the pid check survive recovery', async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t);
  const owner = join(lock, 'owner.json');
  const replacement = readFileSync(owner, 'utf8').replace('"old"', '"new"');
  t.mock.method(process, 'kill', () => {
    writeFileSync(owner, replacement);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  assert.match(removeWriterLock(vault, false), /lock changed/);
  assert.deepEqual(readdirSync(lock), ['owner.json']);
  assert.equal(readFileSync(owner, 'utf8'), replacement);
});

test('a plain folder with the lock layout stays untouched', cli, t => {
  held(t, { host: undefined }, false).refused(/existing vault/, '--ack-no-writers');
});

for (const field of ['host', 'started']) test(`invalid ${field} is named without printing its value`, cli, t => {
  const { refused } = held(t, { [field]: 'INERT;echo' });
  assert.doesNotMatch(refused(new RegExp('invalid ' + field), '--ack-no-writers'), /INERT|--remove-writer-lock/);
});

function intercept(t, api, name, handler) {
  const original = api[name];
  const mock = t.mock.method(api, name, (...args) => handler(original, ...args));
  syncBuiltinESMExports();
  const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

test('a lock that another writer takes during the path check is a held lock', t => {
  const vault = realpathSync(fixture(t));
  const operations = join(vault, '.capture-operations');
  const lock = join(operations, 'writer.lock');
  mkdirSync(operations);
  const makeDirectory = fs.mkdirSync;
  let before;
  const takeFirst = () => {
    makeDirectory(lock);
    writeFileSync(join(lock, 'owner.json'), 'owned by another writer');
    before = snapshot(vault);
  };
  intercept(t, realpathSync, 'native', (resolve, path, ...args) => {
    if (path === lock && !before) {
      takeFirst();
      throw Object.assign(new Error('lock was absent during resolution'), { code: 'ENOENT' });
    }
    return resolve(path, ...args);
  });
  intercept(t, fs, 'mkdirSync', (mkdir, path, ...args) => {
    if (path === lock && !before) takeFirst();
    return mkdir(path, ...args);
  });
  const result = takeWriterLock(vault, 'other', NOW);
  assert.ok(before);
  assert.deepEqual(snapshot(vault), before);
  assert.equal(result.stage, 'mkdir');
  assert.equal(result.error.code, 'EEXIST');
});

test('a lock folder whose parent is a link out of the vault makes nothing outside', t => {
  const vault = realpathSync(fixture(t));
  const outside = realpathSync(fixture(t));
  writeFileSync(join(outside, 'keep'), 'outside bytes');
  symlinkSync(outside, join(vault, '.capture-operations'), 'junction');
  const before = snapshot(vault);
  const outsideBefore = snapshot(outside);
  const result = takeWriterLock(vault, 'other', NOW);
  assert.deepEqual(snapshot(outside), outsideBefore);
  assert.deepEqual(snapshot(vault), before);
  assert.equal(result.error?.code, 'VAULT_PATH_OUTSIDE');
});

test('hostname lookup failure leaves a usable hostless owner', t => {
  const vault = fixture(t);
  intercept(t, os, 'hostname', () => { throw new Error('offline'); });
  const writer = takeWriterLock(vault, 'first', NOW);
  assert.equal(writer.stage, undefined);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(writer.lock, 'owner.json'))), 'host'), false);
  writer.release();
});

test('an invalid local hostname is omitted from the owner', t => {
  const vault = fixture(t);
  intercept(t, os, 'hostname', () => 'café');
  const writer = takeWriterLock(vault, 'first', NOW);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(writer.lock, 'owner.json'))), 'host'), false);
  writer.release();
});

test('oversized owner is refused without reading the whole file', async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t, { host: undefined });
  const owner = join(lock, 'owner.json');
  writeFileSync(owner, readFileSync(owner, 'utf8') + ' '.repeat(1000000));
  const before = snapshot(vault);
  let whole = false;
  let bytes = 0;
  const finish = intercept(t, fs, 'readFileSync', (read, path, ...args) => {
    if (path === owner || typeof path === 'number') whole = true;
    return read(path, ...args);
  });
  const stopCounting = intercept(t, fs, 'readSync', (read, ...args) => {
    const count = read(...args);
    bytes += count;
    return count;
  });
  const message = removeWriterLock(vault, true);
  stopCounting();
  finish();
  assert.equal(whole, false);
  assert.deepEqual(snapshot(vault), before);
  assert.ok(bytes <= 8192 + 1);
  assert.match(message, /too large/);
});

for (const occupied of [false, true]) test(occupied
  ? 'a retaken lock leaves the displaced writer at the reported path'
  : 'a writer replacing the judged lock at rename gets its lock back', async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t, { host: undefined });
  let moved;
  let replacement;
  intercept(t, fs, 'renameSync', (rename, from, to) => {
    if (from !== lock) return rename(from, to);
    rmSync(lock, { recursive: true });
    assert.equal(takeWriterLock(vault, 'live', NOW).stage, undefined);
    replacement = snapshot(lock);
    moved = to;
    rename(from, to);
    if (occupied) mkdirSync(lock);
  });
  const message = removeWriterLock(vault, true);
  assert.match(message, /lock changed/);
  assert.deepEqual(snapshot(occupied ? moved : lock), replacement);
  if (occupied) {
    assert.deepEqual(snapshot(lock), []);
    assert.ok(message.includes(moved));
  } else assert.equal(existsSync(moved), false);
});

test('a displaced writer releases without disturbing the second writer or admitting a third', async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t, { host: undefined });
  let first, second;
  intercept(t, fs, 'renameSync', (rename, from, to) => {
    if (from !== lock) return rename(from, to);
    rmSync(lock, { recursive: true });
    first = takeWriterLock(vault, 'first', NOW);
    rename(from, to);
    second = takeWriterLock(vault, 'second', NOW);
  });
  assert.match(removeWriterLock(vault, true), /displaced lock/);
  assert.equal(second.stage, undefined);
  const before = snapshot(lock);
  first.release();
  assert.deepEqual(snapshot(lock), before);
  assert.equal(takeWriterLock(vault, 'third', NOW).stage, 'mkdir');
  assert.deepEqual(snapshot(lock), before);
  second.release();
});

for (const method of ['renameSync', 'unlinkSync', 'rmdirSync']) test(`a writer arriving at ${method} during cleanup keeps its lock`, async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t, { host: undefined });
  let replacement;
  intercept(t, fs, method, (action, ...args) => {
    if (method === 'renameSync') action(...args);
    if (!replacement && !existsSync(lock)) {
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner.json'), 'new writer');
      replacement = snapshot(lock);
    }
    if (method !== 'renameSync') action(...args);
  });
  assert.equal(removeWriterLock(vault, true), undefined);
  assert.deepEqual(snapshot(lock), replacement);
});

test('failed directory cleanup reports the empty folder outside the lock name', async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t, { host: undefined });
  const left = [];
  intercept(t, fs, 'rmdirSync', (_, path) => {
    left.push(path);
    throw Object.assign(new Error(), { code: 'EACCES' });
  });
  const message = removeWriterLock(vault, true);
  assert.equal(existsSync(lock), false);
  const [moved, claim] = left;
  assert.deepEqual(snapshot(moved), []);
  assert.deepEqual(snapshot(claim), []);
  assert.match(claim, /writer\.lock-claim-/);
  assert.match(message, /EACCES.*without owner/);
  assert.ok(message.includes(moved));
});

for (const empty of [true, false]) test(`owner ${empty ? 'added' : 'rewritten'} at rename survives in the same directory`, async t => {
  const { removeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { vault, lock } = held(t, empty ? null : { host: undefined });
  intercept(t, fs, 'renameSync', (rename, from, to) => {
    if (from === lock) writeFileSync(join(lock, 'owner.json'), 'replacement');
    rename(from, to);
  });
  assert.match(removeWriterLock(vault, true), /lock changed/);
  assert.deepEqual(snapshot(lock), [['owner.json', Buffer.from('replacement')]]);
  assert.deepEqual(readdirSync(join(vault, '.capture-operations')), ['writer.lock']);
});

const bootFile = '/proc/sys/kernel/random/boot_id';
const statusFile = '/proc/self/status';
const lockSource = JSON.stringify(new URL('../bin/lib/writer-lock.ts', import.meta.url).href);
const identitySource = JSON.stringify(new URL('../bin/lib/process-identity.ts', import.meta.url).href);

function localIdentity() {
  try {
    const boot = readFileSync(bootFile, 'utf8').trim();
    const status = readFileSync(statusFile, 'utf8');
    if (!new RegExp(`^NSpid:[ \\t]+${process.pid}[ \\t]*$`, 'm').test(status)) return undefined;
    const namespace = name => {
      const { dev, ino } = fs.statSync('/proc/self/ns/' + name, { bigint: true });
      return `${name}:${dev}:${ino}`;
    };
    let namespaces = namespace('pid');
    try { namespaces += ' ' + namespace('time'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const startTicks = /^\d+ \(.*\) (?:\S+ ){19}(\d+) /.exec(stat)?.[1];
    return startTicks === undefined ? undefined : { boot, namespaces, startTicks };
  } catch { return undefined; }
}

const linuxIdentity = { ...cli, skip: localIdentity() ? false : 'local process identity is unavailable' };

function launch(t, code, ...args) {
  const scratch = realpathSync(tmpVault('rv-lock-child-'));
  const stdoutPath = join(scratch, 'stdout');
  const stderrPath = join(scratch, 'stderr');
  const stdout = fs.openSync(stdoutPath, 'w');
  const stderr = fs.openSync(stderrPath, 'w');
  let subprocess;
  try {
    subprocess = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
      env: testEnv(), stdio: ['ignore', stdout, stderr], timeout: 20000, killSignal: 'SIGKILL',
    });
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
  }
  t.after(() => {
    if (subprocess.exitCode === null && subprocess.signalCode === null) subprocess.kill('SIGKILL');
    rmSync(scratch, { recursive: true, force: true });
  });
  const done = new Promise((resolve, reject) => {
    subprocess.once('error', reject);
    subprocess.once('close', (status, signal) => resolve({
      status, signal, stdout: readFileSync(stdoutPath, 'utf8'), stderr: readFileSync(stderrPath, 'utf8'),
    }));
  });
  return { subprocess, done };
}

const lockIn = vault => join(vault, '.capture-operations', 'writer.lock');
const readRecord = lock => JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));

function writeRecord(lock, fields) {
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ ...readRecord(lock), ...fields }));
}

async function deadHolder(t, vault = fixture(t), place) {
  const lock = place?.lock ?? lockIn(vault);
  const take = place ? "tryLock({ root: vault, lock }, 'dead', new Date())" : "takeWriterLock(vault, 'dead', new Date())";
  const { done } = launch(t, `
    const { takeWriterLock, tryLock } = await import(${lockSource});
    const [, vault, lock] = process.argv;
    const taken = ${take};
    if (taken.stage) throw taken.error;
    process.kill(process.pid, 'SIGKILL');
  `, vault, lock);
  const child = await done;
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(child.stderr, '');
  return { vault, lock, original: readRecord(lock) };
}

async function blocked(vault) {
  let entered = false;
  let warning;
  const before = snapshot(vault);
  await assert.rejects(withWriterLock(vault, 'next', { waitMs: 0, lockWarning: line => { warning = line; } },
    () => { entered = true; }), { message: 'lock-busy' });
  assert.equal(entered, false);
  assert.deepEqual(snapshot(vault), before);
  return warning;
}

function manualRefusal(vault, acknowledged, reason) {
  const before = snapshot(vault);
  assert.match(removeWriterLock(vault, acknowledged), reason);
  assert.deepEqual(snapshot(vault), before);
}

const enter = vault => withWriterLock(vault, 'next', { waitMs: 0 }, () => readRecord(lockIn(vault)).operationId);

test('a waiting writer takes over the lock of a killed process', linuxIdentity, async t => {
  const { vault, lock, original } = await deadHolder(t);
  const warning = writerLock.lockRefusal(vault, { stage: 'mkdir', error: { code: 'EEXIST' }, lock }).line;
  assert.equal(await enter(vault), 'next');
  assert.match(warning, new RegExp(`The process that held it, PID ${original.pid}, has ended`));
  assert.equal(existsSync(lock), false);
});

test('a lock whose PID now belongs to a later process is cleared', linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const identity = localIdentity();
  writeRecord(lock, { pid: process.pid, process: { ...identity, startTicks: String(BigInt(identity.startTicks) - 1n) } });
  assert.equal(await enter(vault), 'next');
  assert.equal(existsSync(lock), false);
});

test('the lock of a running process is never cleared', linuxIdentity, async t => {
  const vault = fixture(t);
  const { lock, release } = takeWriterLock(vault, 'first', NOW);
  t.after(release);
  const inode = lstatSync(lock).ino;
  await blocked(vault);
  assert.equal(lstatSync(lock).ino, inode);
});

for (const [name, change] of [
  ['boot', identity => ({ ...identity, boot: '00000000-0000-0000-0000-000000000000' })],
  ['PID namespace', identity => ({ ...identity, namespaces: identity.namespaces.replace(/^pid:\d+:/, 'pid:0:') })],
  ['time namespace', identity => ({ ...identity, namespaces: identity.namespaces.split(' ')[0] + ' time:0:0' })],
]) test(`a lock from another ${name} is left alone`, linuxIdentity, async t => {
  const { vault, lock, original } = await deadHolder(t);
  writeRecord(lock, { process: change(original.process) });
  assert.match(await blocked(vault), /another boot or another process namespace.*--ack-no-writers/);
  manualRefusal(vault, false, /--ack-no-writers/);
});

test('a lock written by 0.24.2 is left alone', cli, async t => {
  const exited = launch(t, '');
  assert.equal((await exited.done).status, 0);
  const { vault, lock } = held(t, { pid: exited.subprocess.pid }, false);
  const warning = await blocked(vault);
  assert.match(warning, /--remove-writer-lock/);
  assert.doesNotMatch(warning, /--ack-no-writers/);
  assert.equal(removeWriterLock(vault, false), undefined);
  assert.equal(existsSync(lock), false);
});

test('an owner record with a malformed process field is not cleared', linuxIdentity, async t => {
  const { vault, lock, original } = await deadHolder(t);
  for (const invalid of [
    { boot: 'ABCDEF00-0000-0000-0000-000000000000' }, { startTicks: '01' }, { namespaces: 'namespace:1:2' },
  ]) {
    writeRecord(lock, { process: { ...original.process, ...invalid } });
    assert.match(await blocked(vault), /invalid process, inspect owner.json/);
    manualRefusal(vault, true, /invalid process, inspect owner.json/);
  }
});

test('a holder whose stat file cannot be read is not cleared', linuxIdentity, async t => {
  const vault = fixture(t);
  const holder = takeWriterLock(vault, 'first', NOW);
  t.after(holder.release);
  intercept(t, fs, 'readFileSync', (read, path, ...args) => {
    if (path === `/proc/${process.pid}/stat`) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(path, ...args);
  });
  await blocked(vault);
});

for (const [name, file, badRead] of [
  ['a process that cannot read its own identity clears nothing', bootFile, () => { throw new Error('unreadable'); }],
  ['a /proc of another PID namespace gives no identity', statusFile, () => `NSpid:\t1\t${process.pid}\n`],
]) test(name, linuxIdentity, async t => {
  const { vault } = await deadHolder(t);
  intercept(t, fs, 'readFileSync', (read, path, ...args) => path === file ? badRead() : read(path, ...args));
  await blocked(vault);
  const separateVault = fixture(t);
  const next = takeWriterLock(separateVault, 'next', NOW);
  t.after(next.release);
  assert.equal(Object.hasOwn(readRecord(next.lock), 'process'), false);
});

async function until(callback) {
  const deadline = performance.now() + 10000;
  while (!callback()) {
    assert.ok(performance.now() < deadline, 'waiting for child barrier');
    await delay(10);
  }
}

const barrierSetup = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { join } from 'node:path';
  const [, vault, lock, control] = process.argv;
  const mark = name => fs.writeFileSync(join(control, name), '');
  const wait = () => {
    const timer = new Int32Array(new SharedArrayBuffer(4));
    const deadline = performance.now() + 10000;
    while (!fs.existsSync(join(control, 'release'))) {
      if (performance.now() >= deadline) throw new Error('barrier timed out');
      Atomics.wait(timer, 0, 0, 10);
    }
  };
`;

async function pauseRemover(t, vault, lock, stage) {
  const control = fixture(t);
  const child = launch(t, barrierSetup + `
    const { mkdirSync, renameSync } = fs;
    fs.mkdirSync = (path, ...args) => {
      const claim = String(path).startsWith(lock + '-claim-');
      if (claim && ${JSON.stringify(stage)} === 'before-claim') { mark('paused'); wait(); }
      const made = mkdirSync(path, ...args);
      if (claim) mark('claimed');
      return made;
    };
    fs.renameSync = (from, to) => {
      if (from === lock) {
        if (${JSON.stringify(stage)} === 'after-claim') { mark('paused'); wait(); }
        mark('renamed');
      }
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    const { clearEndedHolder } = await import(${lockSource});
    console.log(clearEndedHolder({ root: vault, lock }));
  `, vault, lock, control);
  await until(() => existsSync(join(control, 'paused')));
  return {
    ...child,
    claimed: () => existsSync(join(control, 'claimed')),
    renamed: () => existsSync(join(control, 'renamed')),
    release: () => writeFileSync(join(control, 'release'), ''),
  };
}

async function waitInChild(t, vault, lock, { otherDevice = false } = {}) {
  const control = fixture(t);
  const { done } = launch(t, barrierSetup + `
    const { lstatSync, renameSync } = fs;
    fs.lstatSync = (path, ...args) => {
      const stat = lstatSync(path, ...args);
      if (stat && path === lock && ${otherDevice}) stat.dev += typeof stat.dev === 'bigint' ? 1n : 1;
      return stat;
    };
    fs.renameSync = (from, to) => {
      if (from === lock) mark('renamed');
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    const { withWriterLock, LOCK_BUSY } = await import(${lockSource});
    try { await withWriterLock(vault, 'next', { waitMs: 0 }, () => mark('entered')); }
    catch (error) { if (error !== LOCK_BUSY) throw error; console.log(error.message); }
  `, vault, lock, control);
  const before = snapshot(vault);
  const result = await done;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(vault), before);
  assert.deepEqual(readdirSync(control), []);
  assert.equal(result.stdout.trim(), 'lock-busy');
}

async function finishedRemover(remover) {
  remover.release();
  const result = await remover.done;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'true');
}

test("a remover that claims late leaves the new writer's lock alone", linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const late = await pauseRemover(t, vault, lock, 'before-claim');
  assert.equal(writerLock.clearEndedHolder({ root: vault, lock }), true);
  const writer = takeWriterLock(vault, 'live', NOW);
  t.after(writer.release);
  const inode = lstatSync(lock).ino;
  const before = snapshot(vault);
  late.release();
  const result = await late.done;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(late.claimed(), true);
  assert.equal(late.renamed(), false);
  assert.equal(result.stdout.trim(), 'false');
  assert.equal(lstatSync(lock).ino, inode);
  assert.deepEqual(snapshot(vault), before);
});

test('a remover whose claim stands keeps a waiting writer from removing the lock', linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const first = await pauseRemover(t, vault, lock, 'after-claim');
  await waitInChild(t, vault, lock);
  await finishedRemover(first);
});

test('an acknowledged removal does not overtake a paused remover', linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const first = await pauseRemover(t, vault, lock, 'after-claim');
  manualRefusal(vault, true, /A removal of it was started and not finished/);
  await finishedRemover(first);
});

test('the claim of a killed remover is passed over by the next writer', linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const first = await pauseRemover(t, vault, lock, 'after-claim');
  assert.equal(first.subprocess.kill('SIGKILL'), true);
  assert.equal((await first.done).signal, 'SIGKILL');
  assert.equal(await enter(vault), 'next');
  assert.deepEqual(readdirSync(join(vault, '.capture-operations')), []);
});

function unprovedClaim(lock) {
  const key = createHash('sha256').update(readFileSync(join(lock, 'owner.json'))).digest('hex').slice(0, 32);
  const claim = `${lock}-claim-${key}-0`;
  mkdirSync(claim);
  return claim;
}

test('a claim without a record asks for an acknowledged removal', linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const claim = unprovedClaim(lock);
  assert.match(await blocked(vault), /A removal of it was started and not finished.*--ack-no-writers/);
  manualRefusal(vault, false, /--ack-no-writers/);
  assert.equal(removeWriterLock(vault, true), undefined);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(claim), false);
});

test('two removers that see other device numbers make one claim', linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const first = await pauseRemover(t, vault, lock, 'after-claim');
  await waitInChild(t, vault, lock, { otherDevice: true });
  await finishedRemover(first);
});

test('an acknowledged removal passes over a claim whose maker cannot be judged', linuxIdentity, async t => {
  const { vault, lock, original } = await deadHolder(t);
  const claim = unprovedClaim(lock);
  const { process: identity, ...legacy } = original;
  writeFileSync(join(claim, 'owner.json'), JSON.stringify(legacy));
  manualRefusal(vault, false, /--ack-no-writers/);
  assert.equal(removeWriterLock(vault, true), undefined);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(claim), false);
});

test('a removal by hand refuses a running holder whose recorded host name is another', linuxIdentity, t => {
  const vault = fixture(t);
  const { lock, release } = takeWriterLock(vault, 'first', NOW);
  t.after(release);
  writeRecord(lock, { host: hostname() + '.other', process: localIdentity() });
  manualRefusal(vault, true, /PID \d+ runs on this machine/);
});

test("clearEndedHolder clears a lock at another place and leaves the vault's lock alone", linuxIdentity, async t => {
  const { vault, lock } = await deadHolder(t);
  const other = { root: vault, lock: join(vault, '.ledger.lock') };
  await deadHolder(t, vault, other);
  const original = snapshot(lock);
  const inode = lstatSync(lock).ino;
  const next = writerLock.tryLock(other, 'next', NOW);
  assert.equal(next.stage, undefined, next.error?.message);
  next.release();
  assert.equal(existsSync(other.lock), false);
  assert.equal(lstatSync(lock).ino, inode);
  assert.deepEqual(snapshot(lock), original);
});

test('the start ticks are read past a command name with spaces and parentheses', linuxIdentity, async t => {
  const { done } = launch(t, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const { processIdentity } = await import(${identitySource});
    writeFileSync('/proc/self/comm', 'a ) b (c');
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const expected = /^\\d+ \\(a \\) b \\(c\\) (?:\\S+ ){19}(\\d+) /.exec(stat)?.[1];
    if (!expected) throw new Error('unexpected /proc/self/stat: ' + stat);
    console.log(JSON.stringify({ expected, actual: processIdentity()?.startTicks }));
  `);
  const result = await done;
  assert.equal(result.status, 0, result.stderr);
  const { expected, actual } = JSON.parse(result.stdout);
  assert.equal(actual, expected);
});

test('RESEARCH_VAULT_LOCK_WAIT_MS outside its range is ignored', t => {
  const key = 'RESEARCH_VAULT_LOCK_WAIT_MS';
  const previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  for (const [value, expected] of [['', 30_000], ['-1', 30_000], ['1e3', 30_000], ['600001', 30_000], ['0', 0], ['600000', 600_000]]) {
    process.env[key] = value;
    assert.equal(writerLock.commandLockWait(), expected, JSON.stringify(value));
  }
});

test('a lock folder that cannot be written is named as a matter of permission', async t => {
  const vault = fixture(t);
  const folder = join(vault, '.capture-operations');
  const before = snapshot(vault);
  const original = fs.mkdirSync;
  const mkdir = t.mock.method(fs, 'mkdirSync', (path, options) => {
    if (path === folder) throw Object.assign(new Error('injected denial'), { code: 'EACCES' });
    return original(path, options);
  });
  syncBuiltinESMExports();
  let called = false;
  let answer;
  try { answer = await writerLock.writeToVault(vault, 'test', () => { called = true; }); }
  finally { mkdir.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(called, false);
  assert.deepEqual(snapshot(vault), before);
  assert.deepEqual(answer, { refused: { kind: 'permission',
    line: `writer lock ${join(folder, 'writer.lock')}: cannot be made (EACCES). Every user who writes to this vault needs write access to ${folder}` } });
});

async function readBackFails(t, code, { vault = fixture(t), method = 'openSync', times = Infinity } = {}) {
  const lock = lockIn(vault);
  const owner = join(lock, 'owner.json');
  let failures = 0;
  const restore = intercept(t, fs, method, (call, path, ...rest) => {
    if (path !== owner || failures === times || !existsSync(owner)) return call(path, ...rest);
    failures++;
    throw Object.assign(new Error('injected'), { code });
  });
  let called = false;
  let answer;
  try { answer = await writerLock.writeToVault(vault, 'test', () => { called = true; }, { waitMs: 0 }); }
  finally { restore(); }
  assert.equal(called, false);
  return { vault, lock, refused: answer.refused };
}

test('a lock record that may not be read back is not reported as a lock that cannot be made', async t => {
  const { vault, lock, refused } = await readBackFails(t, 'EACCES');
  assert.deepEqual(snapshot(lock).map(([name]) => name), ['owner.json']);
  assert.deepEqual(refused, { kind: 'failed',
    line: `writer lock ${lock}: failed at owner (EACCES). The lock and its owner.json are still there. Stop all writers and other removals. To remove the lock run research-vault capture --remove-writer-lock --vault '${vault}'` });
});

test('a lock that another writer takes after the release is not reported as still there', async t => {
  const vault = fixture(t);
  const lock = lockIn(vault);
  let other;
  let before;
  const restore = intercept(t, fs, 'rmdirSync', (remove, path) => {
    remove(path);
    if (path !== lock || other) return;
    other = takeWriterLock(vault, 'other', NOW);
    before = snapshot(lock);
  });
  const { refused } = await readBackFails(t, 'EIO', { vault, times: 1 });
  restore();
  assert.ok(other);
  assert.equal(other.stage, undefined);
  assert.deepEqual(snapshot(lock), before);
  assert.equal(readRecord(lock).operationId, 'other');
  assert.deepEqual(refused, { kind: 'failed', line: `writer lock ${lock}: failed at owner (EIO)` });
});

test('a lock record that cannot be looked at is reported as an owner failure alone', async t => {
  const { lock, refused } = await readBackFails(t, 'EACCES', { method: 'lstatSync' });
  assert.deepEqual(readdirSync(lock), ['owner.json']);
  assert.equal(readRecord(lock).operationId, 'test');
  assert.deepEqual(refused, { kind: 'failed', line: `writer lock ${lock}: failed at owner (EACCES)` });
});

async function refusedWrite(vault) {
  let called = false;
  const answer = await writerLock.writeToVault(vault, 'test', () => { called = true; }, { waitMs: 0 });
  assert.equal(called, false);
  return answer;
}
function failLockCreation(t, lock, code) {
  intercept(t, fs, 'mkdirSync', (mkdir, path, ...args) => {
    if (path === lock) throw Object.assign(new Error('injected failure'), { code });
    return mkdir(path, ...args);
  });
}

test('a writer that cannot make the lock removes the operations folder it made', async t => {
  const vault = fixture(t);
  const lock = lockIn(vault);
  writeFileSync(join(vault, 'keep.md'), 'kept bytes');
  const before = snapshot(vault);
  failLockCreation(t, lock, 'ENOSPC');
  const answer = await refusedWrite(vault);
  assert.deepEqual(snapshot(vault), before);
  assert.deepEqual(answer, { refused: { kind: 'failed', line: `writer lock ${lock}: failed at mkdir (ENOSPC)` } });
});

test('a writer that cannot write its owner record removes the operations folder it made', async t => {
  const vault = fixture(t);
  const lock = lockIn(vault);
  const before = snapshot(vault);
  failOwnerWrite(t, lock, 'EIO');
  const answer = await refusedWrite(vault);
  assert.deepEqual(snapshot(vault), before);
  assert.deepEqual(answer, { refused: { kind: 'failed', line: `writer lock ${lock}: failed at owner (EIO)` } });
});

test('a writer that cannot make the lock leaves an operations folder that was there', async t => {
  const vault = fixture(t);
  mkdirSync(join(vault, '.capture-operations'));
  const before = snapshot(vault);
  failLockCreation(t, lockIn(vault), 'ENOSPC');
  await refusedWrite(vault);
  assert.deepEqual(snapshot(vault), before);
});

test('a writer that meets a held lock leaves the operations folder it made', async t => {
  const vault = fixture(t);
  failLockCreation(t, lockIn(vault), 'EEXIST');
  const answer = await refusedWrite(vault);
  assert.equal(answer.refused.kind, 'held');
  assert.deepEqual(snapshot(vault), [['.capture-operations', null]]);
});

test('a writer that cannot check the operations folder it made removes that folder', async t => {
  const vault = fixture(t);
  const operations = join(vault, '.capture-operations');
  writeFileSync(join(vault, 'keep.md'), 'kept bytes');
  const before = snapshot(vault);
  let failed = false;
  intercept(t, fs, 'lstatSync', (look, path, ...args) => {
    if (path === operations && !failed) {
      failed = true;
      throw Object.assign(new Error('injected failure'), { code: 'EIO' });
    }
    return look(path, ...args);
  });
  const answer = await refusedWrite(vault);
  assert.equal(failed, true);
  assert.deepEqual(snapshot(vault), before);
  assert.deepEqual(answer, { refused: { kind: 'failed', line: `writer lock ${lockIn(vault)}: failed at directory (EIO)` } });
});

function failOwnerWrite(t, lock, code) {
  intercept(t, fs, 'openSync', (open, path, ...args) => {
    if (dirname(String(path)) === lock) throw Object.assign(new Error('injected owner write'), { code });
    return open(path, ...args);
  });
}

test('a lock folder that its own writer cannot remove is reported with the recovery command', async t => {
  const vault = fixture(t);
  const lock = lockIn(vault);
  writeFileSync(join(vault, 'README.md'), 'kept bytes');
  const before = snapshot(vault);
  failOwnerWrite(t, lock, 'EIO');
  intercept(t, fs, 'rmdirSync', (remove, path, ...args) => {
    if (path === lock) throw Object.assign(new Error('injected folder removal'), { code: 'EROFS' });
    return remove(path, ...args);
  });
  const { refused } = await refusedWrite(vault);
  assert.deepEqual(snapshot(vault), [['.capture-operations', null], [join('.capture-operations', 'writer.lock'), null], ...before]);
  assert.deepEqual(refused, { kind: 'failed', acknowledgementRequired: true, line: `writer lock ${lock}: failed at owner (EIO). `
    + `The lock folder could not be removed (EROFS). writer lock ${lock}: holds no owner.json and names no process. `
    + 'Stop all writers and other removals. Check every machine with vault access for writers. '
    + `Only then run research-vault capture --remove-writer-lock --vault '${vault}' --ack-no-writers` });
});

test('a lock folder that another writer made after the removal is not reported as left', async t => {
  const vault = fixture(t);
  const lock = lockIn(vault);
  failOwnerWrite(t, lock, 'EIO');
  let made = false;
  intercept(t, fs, 'rmdirSync', (remove, path, ...args) => {
    remove(path, ...args);
    if (path === lock && !made) { mkdirSync(lock); made = true; }
  });
  const { refused } = await refusedWrite(vault);
  assert.equal(made, true);
  assert.deepEqual(readdirSync(lock), []);
  assert.deepEqual(refused, { kind: 'failed', line: `writer lock ${lock}: failed at owner (EIO)` });
});
