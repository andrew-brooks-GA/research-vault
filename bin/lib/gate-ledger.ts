// The ledger is append-only JSONL, with file keys relative to its root.
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideVault, compareContainment, isInside, VAULT_PATH_OUTSIDE } from './containment.ts';
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE, LEDGER_BUSY, ROW_FORMAT, isVerdict } from './gate-contract.ts';
import type { ChargeReplay } from './gate-work.ts';
import { screenName } from './screen.ts';
import { tryLock } from './writer-lock.ts';
import { contentHash } from './gate-format.ts';
import { findProjectConfig } from './projectconfig.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';

export type LedgerRow = Record<string, unknown>;
export type ConfigReadOptions = NonNullable<Parameters<typeof findProjectConfig>[1]>;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const LEDGER_FILENAME: '.research-vault-ledger.jsonl' = '.research-vault-ledger.jsonl';
const REVIEWER_FILE = join(PLUGIN_ROOT, 'agents', 'claims-reviewer.md');
const RUN_REVIEWER_FILE = join(PLUGIN_ROOT, 'agents', 'run-reviewer.md');

// The reviewer is the agent file: its frontmatter pins the model and effort, its body is the
// procedure. Its hash goes into every row (spec 18 D3); null when the file is not shipped.
const hashReviewer = (file: string) => existsSync(file) ? contentHash(readFileSync(file)) : null;
export function reviewerHash(): string | null { return hashReviewer(REVIEWER_FILE); }
export function runReviewerHash(): string | null { return hashReviewer(RUN_REVIEWER_FILE); }
export const installedReviewerHashes = () => [reviewerHash(), runReviewerHash()];

// The ledger root for a file: the repo bound above it, else the vault when the file is inside it, else null.
export function ledgerRoot(abs: string, vaultPath: string, opts?: ConfigReadOptions): string | null {
  if (compareContainment(vaultPath, abs, undefined, null)) assertInsideVault(vaultPath, abs);
  const cfg = findProjectConfig(dirname(abs), opts);
  return cfg ? dirname(cfg.path) : isInside(vaultPath, abs) ? resolve(vaultPath) : null;
}

export function relativeFile(repoRoot: string, filePath: string): string {
  return relative(resolve(repoRoot), resolve(repoRoot, filePath)).split(sep).join('/');
}

function checkLedgerFile(ledger: string, stat: Stats): void {
  if (stat.isFile()) return;
  const kind = stat.isSymbolicLink() ? 'symbolic link' : stat.isDirectory() ? 'directory' : stat.isFIFO() ? 'FIFO'
    : stat.isSocket() ? 'socket' : stat.isBlockDevice() ? 'block device' : stat.isCharacterDevice() ? 'character device' : 'special file';
  const ledgerRefusal = `${kind}, replace it with a regular file`;
  throw Object.assign(new Error(`${ledger}: ${ledgerRefusal}`), { ledgerRefusal });
}

const LEDGER_LOCK = '.research-vault-ledger.lock';
const LEDGER_WAIT_MS = 20_000;
const LOCK_POLL_MS = 50;
const lockWait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function openLedger(root: string, mode: number, lockedRoot?: string): number | null {
  const ledger = join(root, LEDGER_FILENAME);
  if (lockedRoot !== undefined && realpathSync(root) !== lockedRoot) {
    throw Object.assign(new Error(`${ledger}: ledger root changed while recording`), { code: VAULT_PATH_OUTSIDE });
  }
  const stat = lstatSync(ledger, { throwIfNoEntry: false });
  if (stat) checkLedgerFile(ledger, stat);
  assertInsideVault(root, ledger);
  if (!stat && !(mode & constants.O_CREAT)) return null;
  let fd: number;
  try {
    fd = openSync(ledger, mode | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (errorCode(err) === 'ELOOP') {
      const current = lstatSync(ledger, { throwIfNoEntry: false });
      if (current?.isSymbolicLink()) checkLedgerFile(ledger, current);
    }
    throw err;
  }
  try {
    checkLedgerFile(ledger, fstatSync(fd));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

type LocatedRow = { row: LedgerRow; line: number };
export type LedgerState = {
  rows: LocatedRow[];
  byFile: Map<string, LocatedRow[]>;
  damaged: { line: number; file: string | null }[];
};
export type ReadLedger = (root: string) => LedgerState;

const isText = (value: unknown) => typeof value === 'string';
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText);
const isTextMap = (value: unknown) => isRecord(value) && Object.values(value).every(isText);
const isNumberMap = (value: unknown) => isRecord(value) && Object.values(value).every(item => typeof item === 'number');
const isNumber = (value: unknown) => typeof value === 'number';
const isBoolean = (value: unknown) => typeof value === 'boolean';
const isTrue = (value: unknown) => value === true;
const isObjectList = (value: unknown) => Array.isArray(value) && value.every(isRecord);

function validRow(row: LedgerRow): boolean {
  if (row.format !== ROW_FORMAT || ![CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE].some(event => row.event === event)) return true;
  const fields = {
    ts: isText, file: isText, sha256: isText, reviewer: isText, note: isText, run: isText,
    units: isTextMap, kept: isTextList, excerpts: isRecord, pins: isRecord,
    covers: isTextList, round: isText, reply: isText, asked: isTextList, judged: isRecord,
    findings: isObjectList, extra: isTextList, mode: isText, final: isBoolean, reviewedBy: isRecord,
    quotes: isNumberMap, merit: isTextList, scripts: isTextList, manual: isTrue, superseded: isTextList,
    reason: isText, reviewHash: isText, verdict: isVerdict,
    plugin: isText, bytes: isNumber,
  };
  return isText(row.file) && Object.entries(fields).every(([key, valid]) => !Object.hasOwn(row, key) || valid(row[key]));
}

// Read a complete top-level file field from the intact prefix of a damaged line.
function damagedFile(text: string): string | null {
  try {
    if (!text.trimStart().startsWith('{')) return null;
    let depth = 0;
    let keyStart: number | null = null;
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{},[\]]|"/g)) {
      const value = token[0];
      if (value === '"') break;
      if (value === '{' || value === '[') {
        depth += 1;
        if (depth === 1) keyStart = token.index + 1;
      }
      else if (value === '}' || value === ']') depth -= 1;
      else if (depth === 1 && value === ',') keyStart = token.index + 1;
      else if (depth === 1 && keyStart !== null) {
        // Only the first string can have nothing but whitespace before it.
        const start = keyStart;
        keyStart = null;
        if (text.slice(start, token.index).trim()) continue;
        if (parseJson(value) !== 'file') continue;
        const field = /^\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text.slice(token.index + value.length));
        if (field?.[1]) {
          const file = parseJson(field[1]);
          if (typeof file === 'string') return file;
        }
      }
    }
  } catch { return null; }
  return null;
}

function parseLedger(text: string): LedgerState {
  const state: LedgerState = { rows: [], byFile: new Map(), damaged: [] };
  for (const [index, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    let row: unknown;
    try { row = parseJson(raw); } catch { /* the line is damaged */ }
    const line = index + 1;
    if (!isRecord(row) || !validRow(row)) {
      const file = isRecord(row) && typeof row.file === 'string' ? row.file : damagedFile(raw);
      state.damaged.push({ line, file });
      continue;
    }
    const located = { row, line };
    state.rows.push(located);
    if (typeof row.file === 'string') {
      const rows = state.byFile.get(row.file);
      if (rows) rows.push(located);
      else state.byFile.set(row.file, [located]);
    }
  }
  return state;
}

function readLedger(root: string): LedgerState | null {
  const fd = openLedger(root, constants.O_RDONLY);
  if (fd === null) return null;
  try { return parseLedger(readFileSync(fd, 'utf8')); }
  finally { closeSync(fd); }
}

export function readLedgerState(root: string): LedgerState {
  return readLedger(root) ?? parseLedger('');
}

export function ledgerReader() {
  const states = new Map<string, LedgerState>();
  return Object.assign((root: string): LedgerState => {
    const key = realpathSync(root);
    const existing = states.get(key);
    if (existing) return existing;
    const state = readLedgerState(key);
    states.set(key, state);
    return state;
  }, { forget: (root: string) => states.delete(realpathSync(root)) });
}

export function claimsRows(state: LedgerState, file: string, charge?: ChargeReplay) {
  const damaged = state.damaged.findLast(item => item.file === null || item.file === file)?.line;
  const located = state.byFile.get(file) ?? [];
  let start = located.length;
  while (start > 0 && (located[start - 1]?.line ?? 0) > (damaged ?? 0)) {
    charge?.(1);
    start -= 1;
  }
  return { rows: located.slice(start).map(({ row }) => row), damaged };
}

export function inspectLedger(repoRoot: string): { rows: LedgerRow[]; damagedLines: number[] } | null {
  const state = readLedger(repoRoot);
  return state && { rows: state.rows.map(({ row }) => row), damagedLines: state.damaged.map(({ line }) => line) };
}

export function ledgerRows(repoRoot: string, ledger: ReadLedger = readLedgerState): LedgerRow[] {
  return ledger(repoRoot).rows.map(({ row }) => row);
}

function acquireLedgerLock(root: string, now: Date) {
  const lock = join(root, LEDGER_LOCK);
  const deadline = performance.now() + LEDGER_WAIT_MS;
  for (;;) {
    if (performance.now() >= deadline) {
      throw Object.assign(new Error(`ledger lock ${screenName(lock)} is held. Wait, or delete the folder by hand once no research-vault command runs on any machine that shares it`), { code: LEDGER_BUSY });
    }
    const attempt = tryLock({ root, lock }, 'gate-ledger', now);
    if (attempt.stage === undefined) return attempt.release;
    if (attempt.stage !== 'mkdir' || errorCode(attempt.error) !== 'EEXIST') throw attempt.error;
    const remaining = deadline - performance.now();
    Atomics.wait(lockWait, 0, 0, Math.max(0, Math.min(LOCK_POLL_MS, remaining)));
  }
}

type LedgerWriteOptions = { reader?: ReturnType<typeof ledgerReader> | undefined; now?: Date };

export function ledgerTransaction(root: string, decide: (state: LedgerState) => LedgerRow | null, { reader, now = new Date() }: LedgerWriteOptions = {}): void {
  const absolute = resolve(root);
  const lockedRoot = realpathSync(absolute);
  const release = acquireLedgerLock(lockedRoot, now);
  let fd: number | null = null;
  try {
    const mode = constants.O_RDWR | constants.O_APPEND;
    fd = openLedger(absolute, mode, lockedRoot);
    const text = fd === null ? '' : readFileSync(fd, 'utf8');
    const row = decide(parseLedger(text));
    if (row === null) return;
    const append = (text && !text.endsWith('\n') ? '\n' : '') + JSON.stringify(row) + '\n';
    fd ??= openLedger(absolute, mode | constants.O_CREAT | constants.O_EXCL, lockedRoot);
    if (fd === null) throw new Error('could not open the ledger for append');
    appendFileSync(fd, append);
    reader?.forget(lockedRoot);
  } finally {
    try { if (fd !== null) closeSync(fd); }
    finally { release(); }
  }
}

export function appendLedgerRow(repoRoot: string, row: LedgerRow, options?: LedgerWriteOptions): void {
  ledgerTransaction(repoRoot, () => row, options);
}
