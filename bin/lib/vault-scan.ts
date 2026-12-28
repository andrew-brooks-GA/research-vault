// A command or hook scans the vault at most once per stable state, with the exceptions in
// the scan budget. Make everything the command needs from that scan. After writing an entry,
// do not use a prior scan for a manifest, a duplicate check or a judgement about the vault.
// Use a scan made under the writer lock only within that hold, except for the D11 checkpoint.
// Keep the scan in the call that made it, without module state. For each entry, a gate evidence
// list, a ledger row, and a lint finding with its manifest row must each use one reading.
import { walkEntries } from './fsutil.ts';
import type { ShapedEntry } from './fsutil.ts';
import { readUnlessMalformed } from './malformed.ts';
import type { OnMalformed } from './malformed.ts';

export type ScannedEntry = ShapedEntry & { path: string; raw: string; rawBytes: number };
export type EntryCollector<Entry, Result> = { consume: (entry: Entry) => void; finish: () => Result };

export function scanVault(vaultPath: string, consumers: readonly ((entry: ScannedEntry) => void)[],
  { onMalformed }: { onMalformed?: OnMalformed | undefined } = {}): void {
  for (const path of walkEntries(vaultPath)) {
    const entry = readUnlessMalformed(path, vaultPath, onMalformed, { includeRaw: true });
    if (!entry) continue;
    const scanned = { ...entry, path };
    for (const consume of consumers) consume(scanned);
  }
}

export function matchingIds(matches: (entry: ScannedEntry) => boolean): EntryCollector<ScannedEntry, string[]> {
  const ids: string[] = [];
  return {
    consume(entry) { if (matches(entry)) ids.push(entry.id); },
    finish: () => ids,
  };
}
