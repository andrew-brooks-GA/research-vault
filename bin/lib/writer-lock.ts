import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, readdirSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertInsideVault, VAULT_PATH_OUTSIDE } from './containment.ts';
import { writeAtomic } from './fsutil.ts';
import { shellQuote } from './host-install.ts';
import { isProcessIdentity, presence, processIdentity, recordedProcess } from './process-identity.ts';
import { assertVaultFolder, hasVaultContent } from './resolve.ts';
import type { VaultRoot } from './resolve.ts';
import { screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { secretSafe } from './secrets.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { JSON_INDENT } from './units.ts';
import { EXIT_ERROR, EXIT_FAIL } from './exit-codes.ts';

const LOCK_MODE = 0o700;
const OWNER_MODE = 0o600;
export const captureOperationsFolder = (vault: string) => join(vault, '.capture-operations');

export type LockPlace = { root: string; lock: string };
type FolderLeft = { error: unknown };
// folderLeft holds the removal error after a failed owner write.
// recordLeft is set only when read-back throws. It is true when the snapshots
// around release match and false when one is missing or they differ.
export type LockFailure = { stage: 'directory' | 'path' | 'mkdir' | 'owner'; error: unknown; lock: string; recordLeft?: boolean; folderLeft?: FolderLeft };
export type HeldVault = VaultRoot & { readonly heldVaultBrand: never };
type LockTaken = { lock: string; release: () => void; stage?: undefined };

export const writerLockPlace = (vault: string): LockPlace => ({
  root: vault, lock: join(captureOperationsFolder(vault), 'writer.lock'),
});

const ownedRecords = new Map<string, Buffer>();

function removeEmptyFolder(root: string, folder: string): FolderLeft | undefined {
  try { assertInsideVault(root, folder); rmdirSync(folder); } catch (error) { return { error }; }
  return undefined;
}

// Returns whether this call made the folder.
function makeLockParent(root: string, parent: string): boolean {
  if (resolve(root) === resolve(parent)) return false;
  assertInsideVault(root, dirname(parent));
  return mkdirSync(parent, { recursive: true, mode: LOCK_MODE }) !== undefined;
}

function checkLockParent(root: string, parent: string): void {
  if (resolve(root) === resolve(parent)) return;
  assertInsideVault(root, parent);
  if (!lstatSync(parent).isDirectory()) {
    throw Object.assign(new Error('expected a real lock parent, no links'), { code: VAULT_PATH_OUTSIDE });
  }
}

function takeLock(place: LockPlace, operationId: string, clock: Date, beforeOwner?: () => void): LockFailure | LockTaken {
  const { root, lock } = place;
  const parent = dirname(lock);
  let madeParent: boolean;
  try { madeParent = makeLockParent(root, parent); }
  catch (error) { return { stage: 'directory', error, lock }; }
  const taken = takeLockFolder(place, operationId, clock, beforeOwner);
  // After a held lock another writer can be about to use the folder.
  if (madeParent && taken.stage !== undefined && !heldFailure(taken)) removeEmptyFolder(root, parent);
  return taken;
}

function takeLockFolder({ root, lock }: LockPlace, operationId: string, clock: Date, beforeOwner?: () => void): LockFailure | LockTaken {
  const owner = join(lock, 'owner.json');
  try { checkLockParent(root, dirname(lock)); }
  catch (error) { return { stage: 'directory', error, lock }; }
  try { assertInsideVault(root, lock); }
  catch {
    // A contender can create the directory between the realpath and lstat checks. Resolve it again before mkdir.
    try { assertInsideVault(root, lock); }
    catch (error) { return { stage: 'path', error, lock }; }
  }
  // Let mkdir decide whether a concurrent writer already owns this name.
  try { mkdirSync(lock, { mode: LOCK_MODE }); }
  catch (error) {
    let linked;
    try { linked = lstatSync(lock, { throwIfNoEntry: false })?.isSymbolicLink(); } catch {}
    if (linked) {
      try { assertInsideVault(root, lock); }
      catch (pathError) { return { stage: 'path', error: pathError, lock }; }
    }
    return { stage: 'mkdir', error, lock };
  }
  let record: string;
  try {
    beforeOwner?.();
    const data = { operationId, pid: process.pid, host: localHost(), vault: root, started: clock.toISOString(),
      token: randomUUID(), process: processIdentity() };
    record = JSON.stringify(data, null, JSON_INDENT) + '\n';
    writeAtomic(owner, record, { vaultPath: root, mode: OWNER_MODE });
  } catch (error) {
    try { assertInsideVault(root, owner); unlinkSync(owner); } catch {}
    const folderLeft = removeEmptyFolder(root, lock);
    return { stage: 'owner', error, lock, ...(folderLeft ? { folderLeft } : {}) };
  }
  const expected = Buffer.from(record);
  ownedRecords.set(lock, expected);
  const release = () => {
    if (ownedRecords.get(lock) === expected) ownedRecords.delete(lock);
    try {
      assertInsideVault(root, lock);
      if (!readOwner(root, owner, expected.length).bytes?.equals(expected)) return;
      unlinkSync(owner);
      removeEmptyFolder(root, lock);
    } catch {}
  };
  return { lock, release };
}

export function takeWriterLock(vault: VaultRoot, operationId: string, clock: Date, beforeOwner?: () => void): LockFailure | LockTaken {
  return takeLock(writerLockPlace(vault), operationId, clock, beforeOwner);
}

function heldFailure(failure: LockFailure): boolean {
  return failure.stage === 'mkdir' && errorCode(failure.error) === 'EEXIST';
}

export function tryLock(place: LockPlace, operationId: string, clock: Date, beforeOwner?: () => void): LockFailure | LockTaken {
  const first = takeLock(place, operationId, clock, beforeOwner);
  return first.stage !== undefined && heldFailure(first) && clearEndedHolder(place)
    ? takeLock(place, operationId, clock, beforeOwner) : first;
}

function holdsLock(path: VaultRoot): path is HeldVault {
  const { lock } = writerLockPlace(path);
  const expected = ownedRecords.get(lock);
  return expected !== undefined && readOwner(path, join(lock, 'owner.json'), expected.length).bytes?.equals(expected) === true;
}

export function tryWriterLock(vault: VaultRoot, operationId: string, clock: Date, beforeOwner?: () => void):
  LockFailure | (LockTaken & { held: HeldVault }) {
  const acquired = tryLock(writerLockPlace(vault), operationId, clock, beforeOwner);
  if (acquired.stage !== undefined) return acquired;
  const { lock, release } = acquired;
  try {
    if (holdsLock(vault)) return { ...acquired, held: vault };
  } catch (error) {
    const record = recordIdentity(lock);
    release();
    return { stage: 'owner', error, lock, recordLeft: record !== undefined && recordIdentity(lock) === record };
  }
  release();
  return { stage: 'owner', error: new Error('writer lock owner changed during acquisition'), lock };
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

const statIdentity = ({ dev, ino, birthtimeNs }: BigIntStats) => `${dev}/${ino}/${birthtimeNs}`;

function recordIdentity(lock: string): string | undefined {
  try { return statIdentity(lstatSync(join(lock, 'owner.json'), { bigint: true })); }
  catch { return undefined; }
}

function inspectLock({ root, lock }: LockPlace) {
  const owner = join(lock, 'owner.json');
  const dir = dirname(lock);
  if (resolve(root) !== resolve(dir) && !lstatSync(dir).isDirectory()) {
    return { problem: 'expected a real operations directory, no links' };
  }
  const folder = lstatSync(lock, { bigint: true });
  if (!folder.isDirectory()) return { problem: 'expected real directories, no links' };
  assertInsideVault(root, dir);
  assertInsideVault(root, lock);
  const names = readdirSync(lock);
  if (names.some(name => name !== 'owner.json')) {
    return {
      problem: 'unexpected files in the lock directory. Check that no writer runs on any machine that can reach the vault, inspect the folder contents, then delete it by hand.',
      acknowledgementRequired: true,
    };
  }
  const identity = statIdentity(folder);
  if (!names.length) return { identity };
  const result = readOwner(root, owner, MAX_OWNER_BYTES);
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

type OwnerDecision = { problem: string; running?: boolean; detail?: undefined; check?: undefined; ended?: undefined }
  | { detail: string; check: boolean; ended?: boolean; problem?: undefined; running?: undefined };

const NOT_AN_EXISTING_VAULT = 'target is not an existing vault';
const EMPTY_LOCK_BY_HAND = 'The vault folder has no vault content, and the recovery command refuses such a lock there. '
  + 'Check that no writer runs on any machine that can reach the vault, then delete only the empty lock folder by hand.';

function parseOwner(bytes: Buffer | undefined) {
  if (!bytes) return {};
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
  const identity = data.process;
  if (identity !== undefined && !isProcessIdentity(identity)) return { problem: 'invalid process, inspect owner.json' };
  return { owner: { host, operationId, pid, started, identity } };
}

function judgeOwner(parsed: ReturnType<typeof parseOwner>): OwnerDecision {
  if (parsed.problem !== undefined) return { problem: parsed.problem };
  if (!parsed.owner) return { detail: 'holds no owner.json and names no process', check: true };
  const { host, operationId, pid, started, identity } = parsed.owner;
  const here = localHost();
  const check = !host || host !== here;
  const where = host === undefined ? 'no host recorded' : `${here && check ? 'another host' : 'host'} ${host}`;
  const description = secretSafe(`operation ${screenText(operationId)}, started ${screenText(started)}, ${where}`);
  if (identity) {
    const finding = recordedProcess(pid, identity);
    if (finding === 'ended') return { detail: `${description}. The process that held it, PID ${pid}, has ended`, check: false, ended: true };
    if (finding === 'running') return { problem: `${description}. PID ${pid} runs on this machine. Wait and retry.`, running: true };
    if (finding === 'elsewhere') return {
      detail: `${description}. PID ${pid} was recorded in another boot or another process namespace, so it cannot be looked up here`,
      check: true,
    };
  }
  const runs = presence(pid);
  const state = runs === 'unknown' ? 'cannot be checked' : runs === 'present' ? 'runs' : 'does not run';
  const detail = `${description}. PID ${pid} ${state} on this machine`;
  if (!check && runs !== 'absent') return { problem: `${detail}. Wait and retry.`, running: runs === 'present' };
  return { detail, check };
}

type Inspection = ReturnType<typeof inspectLock>;

function unchanged(first: Inspection, next: Inspection) {
  return !next.problem && first.identity === next.identity
    && (first.bytes ? next.bytes && first.bytes.equals(next.bytes) : !next.bytes);
}

function removeChecked({ root, lock }: LockPlace, prefix: string, first: Inspection) {
  const changed = `${prefix}: lock changed during recovery`;
  const moved = `${lock}-${randomUUID()}`;
  const location = secretSafe(screenText(moved, WORKSPACE_TEXT_MAX));
  assertInsideVault(root, moved);
  if (!unchanged(first, inspectLock({ root, lock }))) return changed;
  renameSync(lock, moved);

  // A new writer can already own the original name. Only clean up the moved directory.
  let matches = false;
  try { matches = !!unchanged(first, inspectLock({ root, lock: moved })); } catch {}
  if (!matches) {
    try {
      assertInsideVault(root, moved);
      assertInsideVault(root, lock);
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

const CLAIM_KEY_LENGTH = 32;
type PassedClaim = { place: LockPlace; snapshot: Inspection };

function claimPrefix(place: LockPlace, first: Inspection): string {
  const key = first.bytes ? createHash('sha256').update(first.bytes).digest('hex').slice(0, CLAIM_KEY_LENGTH) : 'empty';
  return `${place.lock}-claim-${key}-`;
}

function removalStands(place: LockPlace, first: Inspection): boolean {
  const prefix = claimPrefix(place, first);
  for (let i = 0; ; i++) {
    const claim = { root: place.root, lock: prefix + i };
    if (!lstatSync(claim.lock, { throwIfNoEntry: false })) return false;
    try { if (!canPassClaim(inspectLock(claim), false)) return true; }
    catch (error) { if (errorCode(error) === 'ENOENT') return false; throw error; }
  }
}

function canPassClaim(snapshot: Inspection, acknowledged: boolean): boolean {
  if (snapshot.problem) return false;
  const verdict = judgeOwner(parseOwner(snapshot.bytes));
  return !!verdict.ended || (acknowledged && !verdict.problem);
}

function removePassedClaims(passed: PassedClaim[]): void {
  for (const { place, snapshot } of passed) {
    try {
      if (!unchanged(snapshot, inspectLock(place))) continue;
      if (snapshot.bytes) unlinkSync(join(place.lock, 'owner.json'));
      rmdirSync(place.lock);
    } catch {}
  }
}

const REMOVAL_STARTED = 'A removal of it was started and not finished';

function removeWithClaim(place: LockPlace, prefix: string, first: Inspection, acknowledged: boolean): string | undefined {
  const passed: PassedClaim[] = [];
  const claims = claimPrefix(place, first);
  for (let i = 0; ; i++) {
    const claim = { root: place.root, lock: claims + i };
    const acquired = takeLock(claim, 'remove-writer-lock', new Date());
    if (acquired.stage === undefined) {
      try {
        const problem = removeChecked(place, prefix, first);
        if (!problem) removePassedClaims(passed);
        return problem;
      } finally { acquired.release(); }
    }
    if (!heldFailure(acquired)) return `${prefix}: cannot claim removal (${errorCode(acquired.error) ?? 'I/O error'})`;
    const snapshot = inspectLock(claim);
    if (!canPassClaim(snapshot, acknowledged)) {
      return recoveryLine(place.root, prefix, REMOVAL_STARTED, true);
    }
    passed.push({ place: claim, snapshot });
  }
}

export function clearEndedHolder(place: LockPlace): boolean {
  try {
    const first = inspectLock(place);
    if (first.problem || !judgeOwner(parseOwner(first.bytes)).ended) return false;
    return removeWithClaim(place, 'writer lock', first, false) === undefined;
  } catch { return false; }
}

function recoveryLine(vault: string, prefix: string, detail: string, check: boolean): string {
  const advice = check ? 'Check every machine with vault access for writers. Only then run' : 'To remove the lock run';
  const command = `research-vault capture --remove-writer-lock --vault ${shellQuote(vault)}${check ? ' --ack-no-writers' : ''}`;
  const line = `${prefix}: ${detail}. Stop all writers and other removals. ${advice} ${command}`;
  if (secretSafe(screenText(line, WORKSPACE_TEXT_MAX)) !== line) return `${prefix}: ${detail}. Cannot safely print the command.`;
  return line;
}

type LockDiagnostic = { line: string; acknowledgementRequired?: boolean | undefined };
type LockState = { state: 'free' } | ({ state: 'running' | 'left' } & LockDiagnostic);

function checkLock(path: string, remove: boolean, acknowledged: boolean, requireInit = false): LockState | undefined {
  const vault = resolve(path);
  const place = writerLockPlace(vault);
  const prefix = `writer lock ${secretSafe(screenText(place.lock, WORKSPACE_TEXT_MAX))}`;
  const left = (line: string, acknowledgementRequired = false): LockState => ({ state: 'left', line, acknowledgementRequired });
  try {
    const first = inspectLock(place);
    if (first.problem) {
      return requireInit ? left(NOT_AN_EXISTING_VAULT) : left(`${prefix}: ${first.problem}`, first.acknowledgementRequired);
    }
    const parsed = parseOwner(first.bytes);
    if (requireInit && parsed.owner?.operationId !== 'init') return left(NOT_AN_EXISTING_VAULT);
    const decision = judgeOwner(parsed);
    if (decision.problem !== undefined) return { state: decision.running ? 'running' : 'left', line: `${prefix}: ${decision.problem}` };
    if (!remove && !parsed.owner && !hasVaultContent(vault)) return left(`${prefix}: ${decision.detail}. ${EMPTY_LOCK_BY_HAND}`, true);
    if (!remove || (decision.check && !acknowledged)) {
      const started = removalStands(place, first);
      const detail = started ? `${decision.detail}. ${REMOVAL_STARTED}` : decision.detail;
      const acknowledgementRequired = decision.check || started;
      return left(recoveryLine(vault, prefix, detail, acknowledgementRequired), acknowledgementRequired);
    }
    const problem = removeWithClaim(place, prefix, first, acknowledged);
    return problem === undefined ? undefined : left(problem);
  } catch (error) {
    if (requireInit && errorCode(error) === 'ENOENT') return left(NOT_AN_EXISTING_VAULT);
    if (!remove && errorCode(error) === 'ENOENT') {
      try { if (!lstatSync(place.lock, { throwIfNoEntry: false })) return { state: 'free' }; } catch {}
    }
    return left(`${prefix}: cannot ${remove ? 'remove' : 'inspect'} lock (${errorCode(error) ?? 'I/O error'})`);
  }
}

export function writerLockState(vault: string): LockState {
  return checkLock(vault, false, false) ?? { state: 'free' };
}

export type LockRefusal = { kind: 'held' | 'permission' | 'outside' | 'failed' } & LockDiagnostic;

function acquisitionRefusal(vault: string, failure: LockFailure): LockRefusal {
  const code = errorCode(failure.error) ?? 'I/O error';
  const prefix = `writer lock ${screenText(failure.lock, Infinity)}`;
  if (heldFailure(failure)) {
    const state = writerLockState(vault);
    if (state.state === 'free') return { kind: 'held', line: 'writer lock unavailable' };
    return { kind: 'held', line: state.line, acknowledgementRequired: state.acknowledgementRequired };
  }
  if (failure.recordLeft) {
    return { kind: 'failed', line: recoveryLine(vault, prefix, `failed at ${failure.stage} (${code}). The lock and its owner.json are still there`, false) };
  }
  if (failure.recordLeft === undefined && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) {
    const folder = screenText(captureOperationsFolder(vault), Infinity);
    return { kind: 'permission', line: `${prefix}: cannot be made (${code}). Every user who writes to this vault needs write access to ${folder}` };
  }
  if (code === VAULT_PATH_OUTSIDE) return { kind: 'outside', line: `${prefix}: path is outside the vault or cannot be resolved` };
  return { kind: 'failed', line: `${prefix}: failed at ${failure.stage} (${code})` };
}

export function lockRefusal(vault: string, failure: LockFailure): LockRefusal {
  const refusal = acquisitionRefusal(vault, failure);
  if (!failure.folderLeft) return refusal;
  const state = writerLockState(vault);
  if (state.state === 'free') return refusal;
  const code = errorCode(failure.folderLeft.error) ?? 'I/O error';
  return { ...refusal, acknowledgementRequired: state.acknowledgementRequired,
    line: `${refusal.line}. The lock folder could not be removed (${code}). ${state.line}` };
}

export function reportWriteRefusal(command: string, refused: LockRefusal): typeof EXIT_FAIL | typeof EXIT_ERROR {
  process.stderr.write(`${command}: nothing written: ${refused.line}\n`);
  return refused.kind === 'held' ? EXIT_FAIL : EXIT_ERROR;
}

export function removeWriterLock(vault: string, acknowledged: boolean, requireInit = false) {
  const state = checkLock(vault, true, acknowledged, requireInit);
  return state?.state === 'free' ? undefined : state?.line;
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

const COMMAND_WAIT_MS = 30_000;
const MAXIMUM_WAIT_MS = 600_000;

export function commandLockWait(): number {
  const text = process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
  if (text === undefined || !/^\d+$/.test(text)) return COMMAND_WAIT_MS;
  const wait = Number(text);
  return isIntegerInRange(wait, 0, MAXIMUM_WAIT_MS) ? wait : COMMAND_WAIT_MS;
}

export function hookLockWait(): number {
  return Math.min(commandLockWait(), LOCK_WAIT_MS);
}

export type LockWaitOptions = { lockWaitMs?: number; lockPollMs?: number };

export function boundedLockWait({ lockWaitMs, lockPollMs }: LockWaitOptions): { waitMs: number; pollMs: number } {
  return {
    waitMs: isIntegerInRange(lockWaitMs, 0, LOCK_WAIT_MS) ? lockWaitMs : LOCK_WAIT_MS,
    pollMs: isIntegerInRange(lockPollMs, 0, LOCK_POLL_MS) ? lockPollMs : LOCK_POLL_MS,
  };
}

export async function waitForWriterLock(vault: VaultRoot, operationId: string, wait: LockWait,
  beforeOwner?: () => void): Promise<ReturnType<typeof tryWriterLock>> {
  const monotonicNow = wait.monotonicNow ?? (() => performance.now());
  const until = monotonicNow() + (wait.waitMs ?? LOCK_WAIT_MS);
  for (;;) {
    const acquired = tryWriterLock(vault, operationId, wait.now ?? new Date(), beforeOwner);
    if (acquired.stage === undefined || !heldFailure(acquired)) return acquired;
    const left = until - monotonicNow();
    if (left <= 0) return acquired;
    wait.waiting?.();
    await delay(Math.min(left, wait.pollMs ?? LOCK_POLL_MS));
    if (monotonicNow() >= until) return acquired;
  }
}

async function underWriterLock<Result>(acquired: LockTaken & { held: HeldVault }, work: (held: HeldVault) => Result | Promise<Result>): Promise<Result> {
  try { return await work(acquired.held); }
  finally { acquired.release(); }
}

// The research commands keep their throwing contract and report a held lock through lockWarning.
export async function withWriterLock<Result>(vault: VaultRoot, operationId: string, wait: LockWait,
  work: (held: HeldVault) => Result | Promise<Result>, beforeOwner?: () => void): Promise<Result> {
  const acquired = await waitForWriterLock(vault, operationId, wait, beforeOwner);
  if (acquired.stage === undefined) return underWriterLock(acquired, work);
  if (!heldFailure(acquired)) throw acquired.error;
  wait.lockWarning?.(lockRefusal(vault, acquired).line);
  throw LOCK_BUSY;
}

export type VaultWrite<Result> = { refused: LockRefusal; result?: undefined } | { refused?: undefined; result: Result };

export async function writeToVault<Result>(vault: VaultRoot, operationId: string, work: (held: HeldVault) => Result | Promise<Result>,
  wait: LockWait = {}): Promise<VaultWrite<Result>> {
  assertVaultFolder(vault);
  const acquired = await waitForWriterLock(vault, operationId, { waitMs: commandLockWait(), ...wait });
  if (acquired.stage !== undefined) return { refused: lockRefusal(vault, acquired) };
  return { result: await underWriterLock(acquired, work) };
}
