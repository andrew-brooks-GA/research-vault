import { relative } from 'node:path';
import { readEntry } from './fsutil.ts';
import type { ShapedEntry } from './fsutil.ts';
import { screenText } from './screen.ts';

export type MalformedEntry = { path: string; problem: string };
export type OnMalformed = (entry: MalformedEntry) => void;

export function readUnlessMalformed(absPath: string, vaultPath: string, onMalformed: OnMalformed | undefined,
  options: { includeRaw: true }): (ShapedEntry & { raw: string; rawBytes: number }) | null;
export function readUnlessMalformed(absPath: string, vaultPath: string, onMalformed?: OnMalformed): ShapedEntry | null;
export function readUnlessMalformed(absPath: string, vaultPath: string, onMalformed?: OnMalformed,
  { includeRaw = false }: { includeRaw?: boolean } = {}): ShapedEntry | null {
  try {
    return readEntry(absPath, { vaultPath, includeRaw });
  } catch (error) {
    if (!onMalformed || !(error instanceof Error) || !('entryCode' in error) || error.entryCode !== 'ENTRY_PARSE') throw error;
    onMalformed({
      path: relative(vaultPath, absPath),
      problem: error.cause instanceof Error ? error.cause.message : error.message,
    });
    return null;
  }
}

export function malformedNotice(entries: readonly MalformedEntry[], format: 'cli' | 'hook' = 'cli'): string | null {
  const [first] = entries;
  if (!first) return null;
  const single = entries.length === 1;
  const summary = single
    ? '1 entry is left out because it cannot be parsed'
    : `${entries.length} entries are left out because they cannot be parsed`;
  const detail = format === 'hook' ? '' : `${single ? '' : ', the first'}: ${screenText(first.path)}: ${screenText(first.problem)}`;
  return `${summary}${detail}. Run lint --check.`;
}
