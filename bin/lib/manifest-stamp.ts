import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { assertInsideVault } from './containment.ts';
import { walkEntries, writeAtomic } from './fsutil.ts';
import { sha256Tagged } from './hash.ts';
import { isManifest, isUnverifiedSource, MANIFEST_FILENAME, manifestClock, manifestCollector, SCHEMA_HASH, writeManifest } from './manifest.ts';
import { excerptProblems } from './excerpt.ts';
import type { ExcerptProblems } from './excerpt.ts';
import { scanVault } from './vault-scan.ts';
import type { EntryCollector, ScannedEntry } from './vault-scan.ts';
import type { Manifest } from './manifest.ts';
import type { OnMalformed } from './malformed.ts';
import { isoDay, MS_PER_SECOND } from './time.ts';
import { JSON_INDENT } from './units.ts';
import { isRecord, parseJson } from './unknowns.ts';
import type { HeldVault } from './writer-lock.ts';

export const MANIFEST_STAMP = join('_index', 'manifest-stamp.json');
export const MANIFEST_NOT_WRITTEN = 'MANIFEST_NOT_WRITTEN';
const FORMAT = 2;
const RECENT_WINDOW_SECONDS = 3;
const RECENT_WINDOW_MS = RECENT_WINDOW_SECONDS * MS_PER_SECOND;
const MAX_CLOCK_LAG_MS = MS_PER_SECOND;
const NS_PER_MS = 1_000_000n;

type EntryFact = { path: string; line: string; recent: boolean };
type StampBasis = { since: string; entries: string; recent: string };
type ManifestReading = { manifest: Manifest; unverifiedSources: string[] };
export type ManifestSnapshot = ManifestReading & { basis: StampBasis | null };

export function pluginVersion(): string {
  const metadata = parseJson(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  if (!isRecord(metadata) || typeof metadata.version !== 'string') throw new Error('package.json: expected a version');
  return metadata.version;
}

function entryFacts(vaultPath: string, since: bigint): EntryFact[] {
  return walkEntries(vaultPath).map(path => {
    const { mtimeNs, ctimeNs, size, ino } = statSync(path, { bigint: true });
    return {
      path,
      line: JSON.stringify([relative(vaultPath, path), String(mtimeNs), String(ctimeNs), String(size), String(ino)]),
      recent: mtimeNs >= since || ctimeNs >= since,
    };
  });
}

const entriesHash = (facts: readonly EntryFact[]): string => sha256Tagged(facts.map(fact => fact.line).join('\n'));
const recentHash = (facts: readonly EntryFact[], textHash: (path: string) => string): string =>
  sha256Tagged(facts.filter(fact => fact.recent).map(fact => textHash(fact.path)).join('\n'));

type ReadingInput = Pick<ScannedEntry, 'id' | 'data'>;
type SnapshotInput = ReadingInput & Pick<ScannedEntry, 'path' | 'raw'>;

function readingCollector(now: Date, excerpts: ExcerptProblems): EntryCollector<ReadingInput, ManifestReading> {
  const collector = manifestCollector(now, excerpts.problemOf);
  const unverifiedSources: string[] = [];
  return {
    consume(entry) {
      collector.consume(entry);
      if (isUnverifiedSource(entry.data)) unverifiedSources.push(entry.id);
    },
    finish: () => ({ manifest: collector.finish(), unverifiedSources }),
  };
}

export function snapshotCollector(vaultPath: string, now: unknown = new Date(),
  excerpts: ExcerptProblems = excerptProblems(vaultPath)): EntryCollector<SnapshotInput, ManifestSnapshot> {
  const clock = manifestClock(now);
  const since = BigInt(clock.getTime() - RECENT_WINDOW_MS) * NS_PER_MS;
  const collector = readingCollector(clock, excerpts);
  let facts: EntryFact[] | undefined;
  try { facts = entryFacts(vaultPath, since); }
  catch { /* The manifest can still be built without a stamp. */ }

  // Take facts before the build and recent texts from the build's reads.
  const pending = new Map(facts?.map(fact => [fact.path, fact]));
  const recentTexts = new Map<string, string>();
  let settled = true;
  return {
    consume(entry) {
      const { path, raw } = entry;
      const fact = pending.get(path);
      if (!fact) settled = false;
      else if (fact.recent) recentTexts.set(path, sha256Tagged(raw));
      pending.delete(path);
      collector.consume(entry);
    },
    finish() {
      const reading = collector.finish();
      const readFailed = excerpts.unread.size > 0 && reading.manifest.entries.some(({ id }) => excerpts.unread.has(id));
      const basis = facts && settled && pending.size === 0 && !readFailed
        ? { since: String(since), entries: entriesHash(facts), recent: recentHash(facts, path => recentTexts.get(path) ?? '') }
        : null;
      return { ...reading, basis };
    },
  };
}

export function snapshotManifest(vaultPath: string, now: unknown = new Date()): ManifestSnapshot {
  const collector = snapshotCollector(vaultPath, now);
  scanVault(vaultPath, [collector.consume]);
  return collector.finish();
}

export function publishManifest(vaultPath: HeldVault, { manifest, basis, unverifiedSources }: ManifestSnapshot): void {
  const text = writeManifest(vaultPath, manifest);
  if (!basis) return;
  try {
    const { mtimeMs, ctimeMs } = statSync(join(vaultPath, MANIFEST_FILENAME));
    if (performance.timeOrigin + performance.now() - Math.max(mtimeMs, ctimeMs) > MAX_CLOCK_LAG_MS) return;
    const path = join(vaultPath, MANIFEST_STAMP);
    const folder = dirname(path);
    if (!existsSync(folder)) {
      assertInsideVault(vaultPath, folder);
      mkdirSync(folder);
    }
    const stamp = {
      format: FORMAT, plugin: pluginVersion(), schema: SCHEMA_HASH, manifest: sha256Tagged(text), ...basis,
      unverifiedSources, unverifiedHash: sha256Tagged(JSON.stringify(unverifiedSources)),
    };
    writeAtomic(path, JSON.stringify(stamp, null, JSON_INDENT), { vaultPath });
  } catch {
    // The manifest is already published. A previous stamp can only serve if it still fits.
  }
}

export function rebuildManifest(vault: HeldVault, now?: unknown): void {
  try { publishManifest(vault, snapshotManifest(vault, now)); }
  catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`the change is saved, but the manifest is not: ${problem}. Run research-vault manifest --rebuild; do not repeat the command`,
      { cause: error }), { code: MANIFEST_NOT_WRITTEN });
  }
}

function listFitsManifest(value: unknown, manifest: Manifest): value is string[] {
  if (!Array.isArray(value)) return false;
  const sources = new Set(manifest.entries.filter(({ type }) => type === 'source').map(({ id }) => id));
  return value.every((id: unknown) => typeof id === 'string' && sources.has(id));
}

function storedReading(vaultPath: string): ManifestReading | null {
  const stampPath = join(vaultPath, MANIFEST_STAMP);
  assertInsideVault(vaultPath, stampPath);
  const stamp = parseJson(readFileSync(stampPath, 'utf8'));
  if (!isRecord(stamp) || stamp.format !== FORMAT || stamp.plugin !== pluginVersion() || stamp.schema !== SCHEMA_HASH) return null;
  if (typeof stamp.since !== 'string' || !/^\d+$/.test(stamp.since)) return null;

  const facts = entryFacts(vaultPath, BigInt(stamp.since));
  if (entriesHash(facts) !== stamp.entries) return null;
  if (recentHash(facts, path => sha256Tagged(readFileSync(path, 'utf8'))) !== stamp.recent) return null;
  for (const { path } of facts) accessSync(path, constants.R_OK);

  const path = join(vaultPath, MANIFEST_FILENAME);
  assertInsideVault(vaultPath, path);
  const text = readFileSync(path, 'utf8');
  if (sha256Tagged(text) !== stamp.manifest) return null;
  const manifest = parseJson(text);
  if (!isManifest(manifest)) return null;
  const { unverifiedSources } = stamp;
  if (!listFitsManifest(unverifiedSources, manifest)) return null;
  // A truncated list can still consist entirely of valid source ids.
  if (sha256Tagged(JSON.stringify(unverifiedSources)) !== stamp.unverifiedHash) return null;
  return { manifest, unverifiedSources };
}

type AdvisoryOptions = { onMalformed?: OnMalformed | undefined };

export function liveReading(vaultPath: string, clock: Date, options?: AdvisoryOptions): ManifestReading {
  const collector = readingCollector(clock, excerptProblems(vaultPath));
  scanVault(vaultPath, [collector.consume], options);
  return collector.finish();
}

export function advisoryReading(vaultPath: string, now: unknown = new Date(), options?: AdvisoryOptions): ManifestReading {
  const clock = manifestClock(now);
  try {
    const reading = storedReading(vaultPath);
    if (reading) return { ...reading, manifest: { ...reading.manifest, generated: isoDay(clock) } };
  } catch {
    // A stamp is optional. Let the normal build report any entry errors.
  }
  return liveReading(vaultPath, clock, options);
}

export function advisoryManifest(vaultPath: string, now: unknown = new Date(), options?: AdvisoryOptions): Manifest {
  return advisoryReading(vaultPath, now, options).manifest;
}
