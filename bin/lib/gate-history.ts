import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { realLocation } from './containment.ts';
import { markdownText } from './escape.ts';
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE, MERIT, isVerdict } from './gate-contract.ts';
import { LEDGER_FILENAME, readLedgerState } from './gate-ledger.ts';
import { screenName, screenText } from './screen.ts';
import { LEDGER_USAGE_KIND, readUsage } from './usagelog.ts';
import { isRecord } from './unknowns.ts';

export function listLedgers(vaultPath: string): string {
  let usage: unknown[] = [];
  try { usage = readUsage(vaultPath); }
  catch { /* The vault's own ledger can still be listed. */ }
  const folders = new Set<string>();
  for (const event of usage) {
    if (isRecord(event) && event.kind === LEDGER_USAGE_KIND && typeof event.folder === 'string' && isAbsolute(event.folder)) {
      folders.add(event.folder);
    }
  }
  folders.add(realLocation(vaultPath) ?? resolve(vaultPath));
  return [...folders].map(folder => {
    const path = join(folder, LEDGER_FILENAME);
    return screenName(path) + (existsSync(path) ? '' : '  (no ledger there)') + '\n';
  }).join('');
}

const NOT_KEPT = 'not kept';
const NOT_APPLICABLE = '-';
const textCell = (value: unknown) => typeof value === 'string' ? markdownText(screenText(value)) : NOT_KEPT;
const numberCell = (value: unknown) => typeof value === 'number' ? String(value) : NOT_KEPT;
const countCell = (value: unknown) => Array.isArray(value) ? String(value.length) : NOT_KEPT;

export function draftHistory(root: string, file: string): string {
  const headers = ['Round', 'Time', 'Plugin', 'Parts', 'Units asked', 'Findings', 'Result', 'Evidence in bytes'];
  const line = (cells: string[]) => `| ${cells.join(' | ')} |\n`;
  const rows = readLedgerState(root).byFile.get(file) ?? [];
  const lines = [line(headers), line(headers.map(() => '---'))];
  let round = 0;
  for (const { row } of rows) {
    const { event, verdict } = row;
    if (event !== CLAIMS_EVENT && event !== CLAIMS_PROVISIONAL && event !== CLAIMS_UNUSABLE) continue;
    const decision = verdict === MERIT;
    const usable = event !== CLAIMS_UNUSABLE && !decision && typeof row.reply === 'string';
    const label = (usable ? String(++round) : NOT_APPLICABLE) + (row.final === true ? ' (final)' : '');
    const result = event === CLAIMS_UNUSABLE ? 'unusable' : event === CLAIMS_PROVISIONAL ? 'provisional'
      : isVerdict(verdict) ? verdict : NOT_KEPT;
    const parts = row.parts === undefined ? NOT_APPLICABLE : numberCell(row.parts);
    const [asked, findings, bytes] = decision ? [NOT_APPLICABLE, NOT_APPLICABLE, NOT_APPLICABLE]
      : [countCell(row.asked), countCell(row.findings), numberCell(row.bytes)];
    lines.push(line([label, textCell(row.ts), textCell(row.plugin), parts, asked, findings, result, bytes]));
  }
  return lines.join('');
}
