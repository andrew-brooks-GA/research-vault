// A verification of an entry: what the verify command writes, and teach replay --store for the entries of a run.
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, fieldOrder } from './schema.ts';
import { walkEntries, readEntry, sameWords, writeEntry } from './fsutil.ts';
import { buildManifest, writeManifest, CONFIRMING_RESULTS } from './manifest.ts';
import type { VaultRoot } from './resolve.ts';
import { assertControlledValues } from './validate.ts';
import { isoDay } from './time.ts';

type VerificationOptions = {
  id: string;
  method?: unknown;
  result?: unknown;
  byId?: string | undefined;
  notes?: string | undefined;
  supersededBy?: string | undefined;
  succession?: boolean | undefined;
  now?: string | undefined;
  clock?: Date | undefined;
  pluginRoot?: string | undefined;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function findEntry(vaultPath: string, id: string): string {
  for (const abs of walkEntries(vaultPath)) if (basename(abs, '.md') === id) return abs;
  throw new Error(`entry not found: ${id}${sameWords(vaultPath, id)}`);
}

export function applyVerification(vaultPath: VaultRoot, opts: VerificationOptions): { action: 'version-succeeded' | 'superseded' | 'updated' | 'recorded' } {
  const clock = opts.clock ?? new Date();
  buildManifest(vaultPath, clock);
  const pluginRoot = opts.pluginRoot || PLUGIN_ROOT;
  const schema = loadSchema(pluginRoot, { vaultPath });
  const now = opts.now || isoDay(clock);
  const abs = findEntry(vaultPath, opts.id);
  const entry = readEntry(abs);

  if (typeof opts.method !== 'string' || !schema.taxonomy.verification_method.includes(opts.method))
    throw new Error(`invalid method: ${opts.method}`);
  if (opts.method === 'captured') throw new Error('captured is a capture-time seed, not a verification method');
  if (opts.method === 'quote-matched') throw new Error('quote-matched is written by verify --quotes, not given as a method');
  if (typeof opts.result !== 'string' || !schema.taxonomy.verification_result.includes(opts.result))
    throw new Error(`invalid result: ${opts.result}`);
  if (entry.data.excerpt_of && (opts.result !== 'outdated' || opts.succession))
    throw new Error(`${opts.id} is an excerpt and has the checks of ${entry.data.excerpt_of}; verify that entry and cut the excerpt again`);
  if (opts.result === 'outdated' && !opts.supersededBy)
    throw new Error('outdated requires --superseded-by <id> (supersede must name its replacement)');
  if (opts.method === 'inferred-stable') {
    const sourceType = entry.data.source_type;
    const durable = typeof sourceType === 'string' && schema.taxonomy.durable_source_types.includes(sourceType);
    if (entry.data.volatility !== 'stable' || !durable)
      throw new Error('inferred-stable requires volatility=stable AND a durable source type');
  }
  const verifications = entry.data.verifications || [];
  entry.data.verifications = [...verifications, { date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method: opts.method, result: opts.result, notes: opts.notes || '' }];
  assertControlledValues(entry.data, schema);

  if (opts.succession) {
    // Version succession: entry remains correct for its version → stay active, do NOT supersede.
    // The newer version is captured as a separate sibling entry sharing the same `series`.
    entry.data.updated = now;
    writeEntry(abs, entry.data, entry.body, fieldOrder(schema, entry.data.type));
    writeManifest(vaultPath, buildManifest(vaultPath, clock));
    return { action: 'version-succeeded' };
  }

  if (opts.result === 'outdated') {
    entry.data.status = 'superseded';
    if (opts.supersededBy) entry.data.superseded_by = opts.supersededBy;
  } else if (CONFIRMING_RESULTS.includes(opts.result)) {
    entry.data.updated = now;
  }
  // Non-confirming results (unreachable, inconclusive) are recorded for audit but never bump
  // `updated` — a failed or indeterminate check must not reset the freshness clock.
  writeEntry(abs, entry.data, entry.body, fieldOrder(schema, entry.data.type));
  writeManifest(vaultPath, buildManifest(vaultPath, clock));
  if (opts.result === 'outdated') return { action: 'superseded' };
  return { action: CONFIRMING_RESULTS.includes(opts.result) ? 'updated' : 'recorded' };
}
