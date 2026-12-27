// The ledger is append-only JSONL, with file keys relative to its root.
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideVault, compareContainment, isInside } from './containment.ts';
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

// Read the existing lines and, for an append, finish a cut line on the same descriptor.
function readLedger(repoRoot: string, append?: string): string | null {
  const ledger = join(repoRoot, LEDGER_FILENAME);
  const stat = lstatSync(ledger, { throwIfNoEntry: false });
  if (stat) checkLedgerFile(ledger, stat);
  assertInsideVault(repoRoot, ledger);
  if (!stat && append === undefined) return null;
  const mode = append === undefined ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT | constants.O_APPEND;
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
    const text = readFileSync(fd, 'utf8');
    if (append !== undefined) appendFileSync(fd, text && !text.endsWith('\n') ? '\n' + append : append);
    return text;
  } finally { closeSync(fd); }
}

export function inspectLedger(repoRoot: string): { rows: LedgerRow[]; damagedLines: number[] } | null {
  const text = readLedger(repoRoot);
  if (text === null) return null;
  const rows: LedgerRow[] = [];
  const damagedLines: number[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = parseJson(line); } catch { /* the line is damaged */ }
    if (isRecord(row)) rows.push(row);
    else damagedLines.push(index + 1);
  }
  return { rows, damagedLines };
}

export function ledgerRows(repoRoot: string): LedgerRow[] {
  return inspectLedger(repoRoot)?.rows ?? [];
}

export function appendLedgerRow(repoRoot: string, row: LedgerRow): void {
  readLedger(repoRoot, JSON.stringify(row) + '\n');
}

export const PACKET_EVENT = 'packet';
