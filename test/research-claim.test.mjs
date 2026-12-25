// Spec 58 part one, plan step 3: the run's claim as a module of its own, the lease a recovery will take, the
// shared wait for the vault's writer lock, and `research cancel` under that lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, testEnv } from './helpers.mjs';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';

// Loaded inside each test that needs them, so the tests of cancel run on a revision without the new module.
const claim = () => import('../bin/lib/research-claim.ts');
const lock = () => import('../bin/lib/writer-lock.ts');

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const MINUTE = 60_000;
const CLAIM_LENGTH = 10 * MINUTE; // A claim expires after 10 minutes.
const RUN_EXPIRES = NOW + 6 * 60 * MINUTE;
const LATEST_STEP_EXPIRY = RUN_EXPIRES + CLAIM_LENGTH;
const CHOICES = { question: 'Why?', slots: 1, storeText: false, liveCheck: false };
const SLOT_ONE = { file: 'step-lease-1.json', release: 'step-release-1.json', successor: 'step-lease-2.json' };
const SLOT_ZERO = { file: 'step-lease-0.json', release: 'step-release-0.json', successor: 'step-lease-1.json' };

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-claim-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  const { runKey } = createRun(vault, CHOICES, new Date(NOW));
  const run = join(vault, '.research-tasks', runKey);
  return { root, vault, run, runKey, marker: join(run, 'cancelled'), lock: join(vault, '.capture-operations', 'writer.lock') };
}
const put = (fx, name, value) => writeFileSync(join(fx.run, name), JSON.stringify(value) + '\n');
// A writer lock another process left: the directory, with no owner record.
function holdLock(fx) {
  mkdirSync(fx.lock, { recursive: true });
  return () => rmdirSync(fx.lock);
}

test('an unexpired recovery lease blocks the next claim', async t => {
  const fx = fixture(t);
  put(fx, 'step-lease-0.json', { issued: NOW, expires: NOW + CLAIM_LENGTH });
  assert.equal((await claim()).nextClaim(fx.run, NOW + MINUTE, LATEST_STEP_EXPIRY), undefined);
});

test('an expired recovery lease leaves the next claim free', async t => {
  const fx = fixture(t);
  put(fx, 'step-lease-0.json', { issued: NOW, expires: NOW + CLAIM_LENGTH });
  assert.deepEqual((await claim()).nextClaim(fx.run, NOW + CLAIM_LENGTH, LATEST_STEP_EXPIRY), SLOT_ONE);
});

test('a released recovery lease leaves the next claim free', async t => {
  const fx = fixture(t);
  put(fx, 'step-lease-0.json', { issued: NOW, expires: NOW + CLAIM_LENGTH });
  put(fx, 'step-release-0.json', true);
  assert.deepEqual((await claim()).nextClaim(fx.run, NOW + MINUTE, LATEST_STEP_EXPIRY), SLOT_ONE);
});

test('a recovery lease is valid long after the run expired, where a step lease is not', async t => {
  const fx = fixture(t);
  const { nextClaim } = await claim();
  const later = RUN_EXPIRES + 24 * 60 * MINUTE;
  put(fx, 'step-lease-0.json', { issued: later, expires: later + CLAIM_LENGTH });
  assert.equal(nextClaim(fx.run, later + MINUTE, LATEST_STEP_EXPIRY), undefined);
  put(fx, 'step-lease-0.json', later + CLAIM_LENGTH);
  assert.throws(() => nextClaim(fx.run, later + MINUTE, LATEST_STEP_EXPIRY), /invalid research step lease/);
});

test('a recovery lease issued by a clock thirty seconds ahead of the reader is valid', async t => {
  const fx = fixture(t);
  const ahead = NOW + 30_000;
  put(fx, 'step-lease-0.json', { issued: ahead, expires: ahead + CLAIM_LENGTH });
  assert.equal((await claim()).nextClaim(fx.run, NOW, LATEST_STEP_EXPIRY), undefined);
});

test('a recovery lease issued more than one claim length ahead of the reader is invalid', async t => {
  const fx = fixture(t);
  const ahead = NOW + CLAIM_LENGTH + 1;
  put(fx, 'step-lease-0.json', { issued: ahead, expires: ahead + CLAIM_LENGTH });
  const { nextClaim } = await claim();
  assert.throws(() => nextClaim(fx.run, NOW, LATEST_STEP_EXPIRY), /invalid research step lease/);
});

test('a released recovery lease is checked for its shape only, whatever the reader\'s clock', async t => {
  const fx = fixture(t);
  const ahead = NOW + 24 * 60 * MINUTE;
  put(fx, 'step-lease-0.json', { issued: ahead, expires: ahead + CLAIM_LENGTH });
  put(fx, 'step-release-0.json', true);
  assert.deepEqual((await claim()).nextClaim(fx.run, NOW, LATEST_STEP_EXPIRY), SLOT_ONE);
});

for (const [name, lease] of [
  ['longer than one claim length', { issued: NOW, expires: NOW + CLAIM_LENGTH + 1 }],
  ['that expires before it was issued', { issued: NOW, expires: NOW - 1 }],
  ['with no start', { expires: NOW + CLAIM_LENGTH }],
  ['with a field it does not have', { issued: NOW, expires: NOW + CLAIM_LENGTH, owner: 'someone' }],
]) {
  test(`a recovery lease ${name} is invalid`, async t => {
    const fx = fixture(t);
    put(fx, 'step-lease-0.json', lease);
    const { nextClaim } = await claim();
    assert.throws(() => nextClaim(fx.run, NOW, LATEST_STEP_EXPIRY), /invalid research step lease/);
  });
}

test('a recovery still holds its lease after the lease is read again from disk, until a successor exists', async t => {
  const fx = fixture(t);
  const { createLease, holdsLease, nextClaim } = await claim();
  const lease = { issued: NOW, expires: NOW + CLAIM_LENGTH };
  assert.deepEqual(nextClaim(fx.run, NOW, LATEST_STEP_EXPIRY), SLOT_ZERO);
  assert.equal(createLease(fx.run, SLOT_ZERO, lease), true);
  assert.equal(holdsLease(fx.run, SLOT_ZERO, { ...lease }, NOW + MINUTE), true);
  assert.equal(holdsLease(fx.run, SLOT_ZERO, { ...lease }, NOW + CLAIM_LENGTH), false, 'not past its expiry');
  assert.equal(holdsLease(fx.run, SLOT_ZERO, { issued: NOW, expires: NOW + MINUTE }, NOW), false, 'not another lease in its place');
  put(fx, 'step-lease-1.json', { issued: NOW + MINUTE, expires: NOW + MINUTE + CLAIM_LENGTH });
  assert.equal(holdsLease(fx.run, SLOT_ZERO, { ...lease }, NOW + MINUTE), false, 'not once a successor exists');
});

test('a step lease is still held by the value of its expiry', async t => {
  const fx = fixture(t);
  const { createLease, holdsLease, releaseLease } = await claim();
  const expires = NOW + CLAIM_LENGTH;
  createLease(fx.run, SLOT_ZERO, expires);
  assert.equal(holdsLease(fx.run, SLOT_ZERO, expires, NOW), true);
  releaseLease(fx.run, SLOT_ZERO);
  assert.equal(holdsLease(fx.run, SLOT_ZERO, expires, NOW), false);
});

test('withWriterLock waits while the lock is held and runs the work once it is free', async t => {
  const fx = fixture(t);
  const { withWriterLock } = await lock();
  const release = holdLock(fx);
  let waits = 0;
  const done = await withWriterLock(fx.vault, 'test-operation', { waitMs: 5_000, pollMs: 1, waiting: () => { if (++waits === 2) release(); } },
    () => existsSync(join(fx.lock, 'owner.json')));
  assert.equal(done, true, 'the work ran with this caller as the owner');
  assert.ok(waits >= 2);
  assert.equal(existsSync(fx.lock), false, 'and the lock was released');
});

test('withWriterLock throws LOCK_BUSY past the wait, hands over the refusal line and does not run the work', async t => {
  const fx = fixture(t);
  const { withWriterLock, LOCK_BUSY } = await lock();
  holdLock(fx);
  const lines = [];
  let ran = false;
  await assert.rejects(withWriterLock(fx.vault, 'test-operation', { waitMs: 20, pollMs: 5, lockWarning: line => lines.push(line) }, () => { ran = true; }),
    error => error === LOCK_BUSY);
  assert.equal(ran, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^writer lock /);
  assert.deepEqual(readdirSync(fx.lock), [], 'the other owner\'s lock is as it was');
});

test('a cancel waits for the writer lock and makes its marker only after the lock is released', async t => {
  const fx = fixture(t);
  const release = holdLock(fx);
  const seen = [];
  await cancelRun(fx.vault, fx.runKey, { waitMs: 5_000, pollMs: 1, waiting: () => {
    seen.push(existsSync(fx.marker));
    if (seen.length === 2) release();
  } });
  assert.deepEqual(seen, [false, false], 'no marker while the cancel waited');
  assert.equal(existsSync(fx.marker), true);
});

test('a cancel behind a lock that stays held makes no marker', async t => {
  const fx = fixture(t);
  holdLock(fx);
  await assert.rejects(cancelRun(fx.vault, fx.runKey, { waitMs: 20, pollMs: 5 }), /lock-busy/);
  assert.equal(existsSync(fx.marker), false);
});

test('research cancel behind a lock that stays held prints refused: lock-busy and makes no marker', t => {
  const fx = fixture(t);
  holdLock(fx);
  const result = spawnSync(process.execPath, [CLI, 'research', 'cancel', fx.runKey, '--vault', fx.vault],
    { env: testEnv(), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  assert.ifError(result.error);
  assert.deepEqual({ status: result.status, stdout: result.stdout, stderr: result.stderr }, { status: 2, stdout: 'refused: lock-busy\n', stderr: '' });
  assert.equal(existsSync(fx.marker), false);
});

test('research cancel with the lock free makes the marker and leaves no lock behind', t => {
  const fx = fixture(t);
  const result = spawnSync(process.execPath, [CLI, 'research', 'cancel', fx.runKey, '--vault', fx.vault],
    { env: testEnv(), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  assert.ifError(result.error);
  assert.deepEqual({ status: result.status, stdout: result.stdout, stderr: result.stderr }, { status: 0, stdout: '', stderr: '' });
  assert.equal(existsSync(fx.marker), true);
  assert.equal(existsSync(fx.lock), false);
});
