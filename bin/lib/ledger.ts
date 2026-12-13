import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { assertInsideVault, compareContainment, isInside } from './containment.ts';
import { findProjectConfig } from './projectconfig.ts';
import { publishedPagePath } from './lesson-format.ts';
import { sha256Hex } from './hash.ts';
import { isRecord, parseJson } from './unknowns.ts';
type LedgerRow = Record<string, unknown>;
type ConfigReadOptions = NonNullable<Parameters<typeof findProjectConfig>[1]>;
export const LEDGER_FILENAME = '.research-vault-ledger.jsonl';
export function contentHash(data: string | Buffer): string { return sha256Hex(data); }

// The ledger root for a file: the repo bound above it, else the vault when the file is inside it, else null.
export function ledgerRoot(abs: string, vaultPath: string, opts?: ConfigReadOptions): string | null {
  if (compareContainment(vaultPath, abs, undefined, null)) assertInsideVault(vaultPath, abs);
  const cfg = findProjectConfig(dirname(abs), opts);
  return cfg ? dirname(cfg.path) : isInside(vaultPath, abs) ? resolve(vaultPath) : null;
}

export function relativeFile(repoRoot: string, filePath: string): string {
  return relative(resolve(repoRoot), resolve(repoRoot, filePath)).replace(/\\/g, '/');
}

export function ledgerKey(repoRoot: string, filePath: string): string {
  return relativeFile(repoRoot, publishedPagePath(resolve(repoRoot, filePath)));
}


export function ledgerRows(repoRoot: string): LedgerRow[] {
  const ledger = join(repoRoot, LEDGER_FILENAME);
  assertInsideVault(repoRoot, ledger);
  return existsSync(ledger)
    ? readFileSync(ledger, 'utf8').split('\n').filter(Boolean).flatMap((line: string) => {
      try {
        const row = parseJson(line);
        return isRecord(row) ? [row] : [];
      } catch { return []; }
    }) : [];
}

export function appendLedgerRow(repoRoot: string, row: LedgerRow): void {
  const ledger = join(repoRoot, LEDGER_FILENAME);
  const line = JSON.stringify(row) + '\n';
  assertInsideVault(repoRoot, ledger);
  appendFileSync(ledger, line);
}

