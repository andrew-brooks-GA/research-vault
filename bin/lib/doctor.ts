import { referenceHosts } from './addresses.ts';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { isInside } from './containment.ts';
import { atomicTemporaryKind } from './atomic-file.ts';
import { ENTRY_FOLDERS } from './fsutil.ts';
import { inspectLedger, LEDGER_FILENAME } from './gate-ledger.ts';
import { subjectVersionKey } from './ids.ts';
import type { MalformedEntry } from './malformed.ts';
import { buildManifest, manifestState } from './manifest.ts';
import { findProjectConfigPath, loadProjectConfig } from './projectconfig.ts';
import { hasVaultContent, resolveVault } from './resolve.ts';
import type { VaultResolution } from './resolve.ts';
import { isBindingAcknowledged } from './trust.ts';
import { captureOperationsFolder, writerLockState } from './writer-lock.ts';

type Manifest = ReturnType<typeof buildManifest>;
type Duplicate = { url: string; version: string | null; ids: string[] };
type LedgerLocation = { root: 'binding' | 'vault'; path: string };
type LedgerItem = LedgerLocation & ({ rows: number; damagedLines: number[] } | { problem: string });
type Leftover = { path: string; kind: 'atomic' | 'operation'; ageMinutes: number };
type Item = MalformedEntry | Duplicate | LedgerItem | Leftover;
type Finding = { level: 'ok' | 'note' | 'problem'; detail: string; items?: Item[] };

const MS_PER_MINUTE = 60_000;
const OLD_TEMP_MINUTES = 10;
const NO_VAULT: Finding = { level: 'note', detail: 'not checked: no vault' };
const NO_ENTRIES: Finding = { level: 'note', detail: 'not checked: entries could not be read' };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkVault(resolution: VaultResolution): Finding {
  const { path, source } = resolution;
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory() || !hasVaultContent(path)) {
    return { level: 'problem', detail: `no vault at ${path} (from ${source})` };
  }
  return { level: 'ok', detail: `${path} (from ${source})` };
}

function checkBinding(path: string | null, cwd: string, schema: Parameters<typeof loadProjectConfig>[1]['schema']): Finding {
  if (!path) return { level: 'note', detail: 'none above the folder' };
  const { problem } = referenceHosts(loadProjectConfig(cwd, { schema })?.config.references ?? {});
  if (problem !== undefined) return { level: 'problem', detail: `${problem} (${path})` };
  return { level: 'ok', detail: `${path} (${isBindingAcknowledged(path) ? 'acknowledged' : 'unacknowledged'})` };
}

function checkLock(vault: string): Finding {
  const lock = writerLockState(vault);
  if (lock.state === 'free') return { level: 'ok', detail: 'free' };
  return { level: lock.state === 'running' ? 'note' : 'problem', detail: lock.line };
}

function checkEntries(manifest: Manifest, malformed: MalformedEntry[]): Finding {
  if (malformed.length) return { level: 'problem', detail: `${malformed.length} could not be parsed. Run lint --check.`, items: malformed };
  return { level: 'ok', detail: String(manifest.entries.length) };
}

function checkManifest(vault: string, now: Date, manifest: Manifest, malformed: MalformedEntry[]): Finding {
  if (malformed.length) return { level: 'note', detail: 'not compared: an entry cannot be parsed' };
  const state = manifestState(vault, now, manifest);
  if (state === 'current') return { level: 'ok', detail: 'current' };
  return { level: 'problem', detail: `${state}; run lint` };
}

function checkDuplicateSources(manifest: Manifest, malformed: MalformedEntry[]): Finding {
  const sources = new Map<string, Duplicate>();
  for (const entry of manifest.entries) {
    if (entry.type !== 'source' || entry.status === 'superseded' || typeof entry.source_url !== 'string') continue;
    const url = entry.source_url;
    const version = subjectVersionKey(entry.subject);
    const key = JSON.stringify([url, version]);
    const group = sources.get(key);
    if (group) group.ids.push(entry.id);
    else sources.set(key, { url, version, ids: [entry.id] });
  }
  const items = [...sources.values()].filter(group => group.ids.length > 1);
  if (items.length) return { level: 'problem', detail: `${items.length} groups share a normalised address and subject version`, items };
  if (malformed.length) return { level: 'note', detail: `none among the entries read; incomplete (${malformed.length} left out)` };
  return { level: 'ok', detail: 'none' };
}

function ledgerItem(root: LedgerLocation['root'], folder: string): LedgerItem | null {
  const path = join(folder, LEDGER_FILENAME);
  try {
    const ledger = inspectLedger(folder);
    return ledger && { root, path, rows: ledger.rows.length, damagedLines: ledger.damagedLines };
  } catch (error) {
    return { root, path, problem: errorMessage(error) };
  }
}

function checkLedger(binding: string | null, vault: string | null): Finding {
  const bindingFolder = binding && dirname(binding);
  const items: LedgerItem[] = [];
  if (bindingFolder) {
    const item = ledgerItem('binding', bindingFolder);
    if (item) items.push(item);
  }
  if (vault && (!bindingFolder || realpathSync(bindingFolder) !== realpathSync(vault))) {
    const item = ledgerItem('vault', vault);
    if (item) items.push(item);
  }
  if (!items.length) return { level: 'note', detail: 'no ledger found' };
  if (items.some(item => 'problem' in item || item.damagedLines.length)) {
    return { level: 'problem', detail: 'damaged lines or unreadable ledger', items };
  }
  return { level: 'ok', detail: `${items.length} ledgers checked`, items };
}

function checkLeftoverFiles(vault: string, now: Date): Finding {
  const folders = [vault, ...[...ENTRY_FOLDERS, '_index'].map(folder => join(vault, folder)), captureOperationsFolder(vault)];
  const items: Leftover[] = [];
  for (const folder of folders) {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (!stat || (stat.isSymbolicLink() && !isInside(vault, folder))) continue;
    for (const name of readdirSync(folder).sort()) {
      const kind = atomicTemporaryKind(name);
      if (!kind) continue;
      const path = join(folder, name);
      const temporary = lstatSync(path, { throwIfNoEntry: false });
      if (!temporary?.isFile()) continue;
      const ageMinutes = (now.getTime() - temporary.mtimeMs) / MS_PER_MINUTE;
      if (ageMinutes > OLD_TEMP_MINUTES) items.push({ path: relative(vault, path), kind, ageMinutes: Math.floor(ageMinutes) });
    }
  }
  if (items.length) return { level: 'problem', detail: 'temporary files older than ten minutes', items };
  return { level: 'ok', detail: 'none' };
}

type DoctorInputs = {
  cwd: string;
  flag: string | undefined;
  now: Date;
  schema: Parameters<typeof loadProjectConfig>[1]['schema'];
};

export function doctor({ cwd, flag, now, schema }: DoctorInputs) {
  const checked = (check: string, run: () => Finding): Finding & { check: string } => {
    try { return { check, ...run() }; }
    catch (error) { return { check, level: 'problem', detail: errorMessage(error) }; }
  };
  let vault: string | null = null;
  let binding: string | null = null;
  let manifest: Manifest | null = null;
  const malformed: MalformedEntry[] = [];
  return [
    checked('vault', () => {
      const resolution = resolveVault({ cwd, flag });
      const result = checkVault(resolution);
      if (result.level === 'ok') vault = resolution.path;
      return result;
    }),
    checked('binding', () => {
      binding = findProjectConfigPath(cwd);
      return checkBinding(binding, cwd, schema);
    }),
    checked('lock', () => vault ? checkLock(vault) : NO_VAULT),
    checked('entries', () => {
      if (!vault) return NO_VAULT;
      manifest = buildManifest(vault, now, { onMalformed: entry => malformed.push(entry) });
      return checkEntries(manifest, malformed);
    }),
    checked('manifest', () => vault ? manifest ? checkManifest(vault, now, manifest, malformed) : NO_ENTRIES : NO_VAULT),
    checked('duplicate-sources', () => vault ? manifest ? checkDuplicateSources(manifest, malformed) : NO_ENTRIES : NO_VAULT),
    checked('ledger', () => binding || vault ? checkLedger(binding, vault) : NO_VAULT),
    checked('leftover-files', () => vault ? checkLeftoverFiles(vault, now) : NO_VAULT),
  ];
}
