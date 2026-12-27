import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { runInit } from '../bin/commands/init.ts';
import fs, { realpathSync, lstatSync, readdirSync, readlinkSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import os, { hostname } from 'node:os';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const NOW = new Date('2026-02-03T04:05:06Z');
function fixture(t) {
  const vault = tmpVault('rv-writer-lock-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  return vault;
}

test('taking the writer lock records the owner of the exclusive directory', t => {
  const vault = fixture(t);
  const writer = takeWriterLock(vault, 'run-abcdef123456-sources', NOW);
  t.after(() => writer.release?.());
  const lock = join(vault, '.capture-operations', 'writer.lock');
  assert.equal(writer.lock, lock);
  assert.deepEqual(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')), {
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
const child = (...args) => spawnSync(process.execPath, args, { env: testEnv(), encoding: 'utf8', timeout: 10000 });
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
  let left;
  intercept(t, fs, 'rmdirSync', (_, path) => {
    left = path;
    throw Object.assign(new Error(), { code: 'EACCES' });
  });
  const message = removeWriterLock(vault, true);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(snapshot(left), []);
  assert.match(message, /EACCES.*without owner/);
  assert.ok(message.includes(left));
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
