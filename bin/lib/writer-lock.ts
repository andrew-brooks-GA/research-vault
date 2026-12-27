import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, readdirSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertInsideVault } from './containment.ts';
import { writeAtomic } from './fsutil.ts';
import { shellQuote } from './host-install.ts';
import { screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { secretSafe } from './secrets.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { JSON_INDENT } from './units.ts';

const LOCK_MODE = 0o700;
const OWNER_MODE = 0o600;
export const captureOperationsFolder = (vault: string) => join(vault, '.capture-operations');

type LockFailure = { stage: 'directory' | 'path' | 'mkdir' | 'owner'; error: unknown; lock: string };

export function takeWriterLock(vault: string, operationId: string, clock: Date, beforeOwner?: () => void):
  LockFailure | { lock: string; release: () => void; stage?: undefined } {
  const dir = captureOperationsFolder(vault);
  const lock = join(dir, 'writer.lock');
  const owner = join(lock, 'owner.json');
  try {
    assertInsideVault(vault, dir);
    mkdirSync(dir, { recursive: true, mode: LOCK_MODE });
  } catch (error) { return { stage: 'directory', error, lock }; }
  try { assertInsideVault(vault, lock); }
  catch (error) { return { stage: 'path', error, lock }; }
  try { mkdirSync(lock, { mode: LOCK_MODE }); }
  catch (error) {
    return { stage: 'mkdir', error, lock };
  }
  // A process killed while it holds the lock leaves it for explicit recovery.
  const removeDirectory = () => {
    try { assertInsideVault(vault, lock); rmdirSync(lock); } catch {}
  };
  let record: string;
  try {
    beforeOwner?.();
    const data = { operationId, pid: process.pid, host: localHost(), vault, started: clock.toISOString() };
    record = JSON.stringify(data, null, JSON_INDENT) + '\n';
    writeAtomic(owner, record, { vaultPath: vault, mode: OWNER_MODE });
  } catch (error) {
    try { assertInsideVault(vault, owner); unlinkSync(owner); } catch {}
    removeDirectory();
    return { stage: 'owner', error, lock };
  }
  const expected = Buffer.from(record);
  const release = () => {
    try {
      assertInsideVault(vault, lock);
      if (!readOwner(vault, owner, expected.length).bytes?.equals(expected)) return;
      unlinkSync(owner);
      removeDirectory();
    } catch {}
  };
  return { lock, release };
}

const MAX_PID = 0x7fffffff;

const MAX_OWNER_BYTES = 8192;

const HOST_PATTERN = /^[A-Za-z0-9._-]{1,255}$/;

function localHost() {
  try {
    const host = hostname();
    return HOST_PATTERN.test(host) ? host : undefined;
  } catch { return undefined; }
}

function localProcess(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (errorCode(error) === 'EPERM') return true;
    if (errorCode(error) === 'ESRCH') return false;
    return undefined;
  }
}

function inspectLock(vault: string, lock: string, allowMissing = false) {
  const owner = join(lock, 'owner.json');
  const dir = captureOperationsFolder(vault);
  const parent = lstatSync(dir, { throwIfNoEntry: !allowMissing });
  if (!parent) return { absent: true };
  if (!parent.isDirectory()) return { problem: 'expected a real operations directory, no links' };
  const folder = lstatSync(lock, { bigint: true, throwIfNoEntry: !allowMissing });
  if (!folder) return { absent: true };
  if (!folder.isDirectory()) return { problem: 'expected real directories, no links' };
  assertInsideVault(vault, dir);
  assertInsideVault(vault, lock);
  const names = readdirSync(lock);
  if (names.some(name => name !== 'owner.json')) {
    return { problem: 'unexpected files in the lock directory. Check that no writer runs on any machine that can reach the vault, inspect the folder contents, then delete it by hand.' };
  }
  const identity = `${folder.dev}/${folder.ino}/${folder.birthtimeNs}`;
  if (!names.length) return { identity };
  const result = readOwner(vault, owner, MAX_OWNER_BYTES);
  if (result.problem) return { problem: result.problem };
  return { identity: `${identity}/${result.identity}`, bytes: result.bytes };
}

function readOwner(vault: string, owner: string, limit: number) {
  const file = lstatSync(owner, { bigint: true });
  if (!file.isFile()) return { problem: 'owner.json must be a regular file, no links' };
  assertInsideVault(vault, owner);
  const fd = openSync(owner, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino) {
      return { problem: 'expected the same regular file for owner.json' };
    }
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) return { problem: 'owner.json too large' };
    return { identity: `${file.dev}/${file.ino}`, bytes: buffer.subarray(0, size) };
  } finally { closeSync(fd); }
}

function judgeOwner(bytes: Buffer | undefined) {
  if (!bytes) return { detail: 'holds no owner.json and names no process', check: true };
  let data: unknown;
  try { data = isUtf8(bytes) ? parseJson(bytes.toString('utf8')) : null; } catch { data = null; }
  if (!isRecord(data)) return { problem: 'invalid record, inspect owner.json' };
  const { host, operationId, pid, started } = data;
  if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
    return { problem: 'invalid operationId, inspect owner.json' };
  }
  if (!isIntegerInRange(pid, 1, MAX_PID)) return { problem: 'invalid pid, inspect owner.json' };
  if (typeof started !== 'string' || !Number.isFinite(Date.parse(started))
    || new Date(started).toISOString() !== started.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')) {
    return { problem: 'invalid started, inspect owner.json' };
  }
  if (host !== undefined && (typeof host !== 'string' || !HOST_PATTERN.test(host))) {
    return { problem: 'invalid host, inspect owner.json' };
  }
  if (typeof data.vault !== 'string' || !data.vault) return { problem: 'invalid vault, inspect owner.json' };
  if ([operationId, started, host ?? ''].some(value => secretSafe(screenText(value, WORKSPACE_TEXT_MAX)) !== value)) {
    return { problem: 'Owner text was screened, inspect owner.json' };
  }
  const here = localHost();
  const check = !host || host !== here;
  const where = host === undefined ? 'no host recorded' : `${here && check ? 'another host' : 'host'} ${host}`;
  const runs = localProcess(pid);
  const state = runs === undefined ? 'cannot be checked' : runs ? 'runs' : 'does not run';
  const detail = secretSafe(`operation ${screenText(operationId)}, started ${screenText(started)}, ${where}. PID ${pid} ${state} on this machine`);
  if (!check && runs !== false) return { problem: `${detail}. Wait and retry.`, running: runs === true };
  return { detail, check };
}

type Inspection = ReturnType<typeof inspectLock>;

function unchanged(first: Inspection, next: Inspection) {
  return !next.absent && !next.problem && first.identity === next.identity
    && (first.bytes ? next.bytes && first.bytes.equals(next.bytes) : !next.bytes);
}

function removeChecked(vault: string, lock: string, prefix: string, first: Inspection) {
  const changed = `${prefix}: lock changed during recovery`;
  const moved = join(captureOperationsFolder(vault), `writer.lock-${randomUUID()}`);
  const location = secretSafe(screenText(moved, WORKSPACE_TEXT_MAX));
  assertInsideVault(vault, moved);
  if (!unchanged(first, inspectLock(vault, lock))) return changed;
  renameSync(lock, moved);

  // A new writer can already own the original name. Only clean up the moved directory.
  let matches = false;
  try { matches = !!unchanged(first, inspectLock(vault, moved)); } catch {}
  if (!matches) {
    try {
      assertInsideVault(vault, moved);
      assertInsideVault(vault, lock);
      if (!lstatSync(lock, { throwIfNoEntry: false })) {
        renameSync(moved, lock);
        return changed;
      }
    } catch {}
    return `${changed}. Could not restore the lock. Left the displaced lock at ${location}`;
  }
  let ownerPresent = !!first.bytes;
  try {
    if (ownerPresent) {
      unlinkSync(join(moved, 'owner.json'));
      ownerPresent = false;
    }
    rmdirSync(moved);
    return undefined;
  } catch (error) {
    const left = ownerPresent ? 'directory with owner.json' : 'directory without owner.json';
    return `${prefix}: cleanup failed (${errorCode(error) ?? 'I/O error'}). Left ${left} at ${location}`;
  }
}

// Both a blocked writer and explicit removal judge the same snapshot. Only removal mutates it.
type PresentLock = { state: 'running' | 'left'; line: string };

function checkLock(path: string, remove: boolean, acknowledged: boolean, allowMissing = false): PresentLock | undefined {
  const vault = resolve(path);
  const lock = join(captureOperationsFolder(vault), 'writer.lock');
  const prefix = `writer lock ${secretSafe(screenText(lock, WORKSPACE_TEXT_MAX))}`;
  const left = (line: string): PresentLock => ({ state: 'left', line });
  try {
    const first = inspectLock(vault, lock, allowMissing);
    if (first.absent) return undefined;
    if (first.problem) return left(`${prefix}: ${first.problem}`);
    const decision = judgeOwner(first.bytes);
    if (decision.problem) return { state: decision.running ? 'running' : 'left', line: `${prefix}: ${decision.problem}` };
    if (!remove || (decision.check && !acknowledged)) {
      const advice = decision.check
        ? 'Check every machine with vault access for writers. Only then run'
        : 'To remove the lock run';
      const command = `research-vault capture --remove-writer-lock --vault ${shellQuote(vault)}${decision.check ? ' --ack-no-writers' : ''}`;
      const line = `${prefix}: ${decision.detail}. Stop all writers and other removals. ${advice} ${command}`;
      if (secretSafe(screenText(line, WORKSPACE_TEXT_MAX)) !== line) return left(`${prefix}: ${decision.detail}. Cannot safely print the command.`);
      return left(line);
    }
    const line = removeChecked(vault, lock, prefix, first);
    return line === undefined ? undefined : left(line);
  } catch (error) {
    return left(`${prefix}: cannot ${remove ? 'remove' : 'inspect'} lock (${errorCode(error) ?? 'I/O error'})`);
  }
}

export function writerLockRefusal(vault: string, failure: LockFailure): string {
  if (failure.stage === 'mkdir' && errorCode(failure.error) === 'EEXIST') {
    return checkLock(vault, false, false)?.line ?? 'writer lock unavailable';
  }
  return `writer lock ${screenText(failure.lock, Infinity)}: failed at ${failure.stage} (${errorCode(failure.error) ?? 'I/O error'})`;
}

export function removeWriterLock(vault: string, acknowledged: boolean) {
  return checkLock(vault, true, acknowledged)?.line;
}

export function writerLockState(vault: string): { state: 'free' } | PresentLock {
  return checkLock(vault, false, false, true) ?? { state: 'free' };
}

const MS_PER_SECOND = 1000;
const LOCK_WAIT_SECONDS = 5; // Wait up to 5 seconds each time.
export const LOCK_WAIT_MS = LOCK_WAIT_SECONDS * MS_PER_SECOND;
export const LOCK_POLL_MS = 100; // Poll every 100 milliseconds.
export const LOCK_BUSY = new Error('lock-busy');

export type LockWait = {
  now?: Date; waitMs?: number; pollMs?: number; monotonicNow?: () => number;
  waiting?: () => void; lockWarning?: (line: string) => void;
};

// Takes the vault's writer lock for `work`, waiting and polling while another writer holds it. Past the wait it
// hands the lock's refusal line to `lockWarning` and throws LOCK_BUSY. The step, and `research cancel`, share it.
export async function withWriterLock<Result>(vault: string, operationId: string, wait: LockWait,
  work: () => Result | Promise<Result>, beforeOwner?: () => void): Promise<Result> {
  const monotonicNow = wait.monotonicNow ?? (() => performance.now());
  const until = monotonicNow() + (wait.waitMs ?? LOCK_WAIT_MS);
  for (;;) {
    const acquired = takeWriterLock(vault, operationId, wait.now ?? new Date(), beforeOwner);
    if (acquired.stage === undefined) {
      try { return await work(); }
      finally { acquired.release(); }
    }
    if (acquired.stage !== 'mkdir' || errorCode(acquired.error) !== 'EEXIST') throw acquired.error;
    const left = until - monotonicNow();
    if (left > 0) {
      wait.waiting?.();
      await delay(Math.min(left, wait.pollMs ?? LOCK_POLL_MS));
      if (monotonicNow() < until) continue;
    }
    wait.lockWarning?.(writerLockRefusal(vault, acquired));
    throw LOCK_BUSY;
  }
}
