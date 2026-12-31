import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema } from './schema.ts';
import { manifestCollector, matchRows } from './manifest.ts';
import { excerptProblems } from './excerpt.ts';
import { scanVault } from './vault-scan.ts';
import { advisoryManifest } from './manifest-stamp.ts';
import type { OnMalformed } from './malformed.ts';
import { staleness } from './stale.ts';
import { isoDay } from './time.ts';

type StalenessRow = Parameters<typeof staleness>[0] & { authority_tier?: unknown };
export type SearchQuery = Parameters<typeof matchRows>[1] & { now?: string | Date | undefined; usageNow?: unknown; onMalformed?: OnMalformed };
export type ManifestRow = ReturnType<typeof advisoryManifest>['entries'][number];

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FRESH_UNASSESSABLE_RANK = 2;

export const SORTS: readonly unknown[] = ['authority', 'fresh'];

// Spec 23: `authority` orders by the taxonomy's tier array, untiered rows last; `fresh` orders fresh, stale,
// not assessable. Ties keep their incoming (manifest) order. Pure: a new array, no file read.
export function sortRows<Row extends StalenessRow>(rows: readonly Row[], by: unknown, schema: Parameters<typeof staleness>[1] & { taxonomy: { authority_tier: readonly unknown[] } }, now?: Date): Row[] {
  if (!SORTS.includes(by)) throw new Error(`--sort must be ${SORTS.join(' or ')}`);
  const tiers: readonly unknown[] = schema.taxonomy.authority_tier;
  let key: (row: Row) => number;
  if (by === 'authority') {
    key = (row: Row) => { const i = tiers.indexOf(row.authority_tier); return i < 0 ? tiers.length : i; };
  } else {
    if (now === undefined) throw new Error('sortRows: the fresh sort needs now');
    key = (row: Row) => { const staleState = staleness(row, schema, now); return staleState === false ? 0 : staleState === null ? FRESH_UNASSESSABLE_RANK : 1; };
  }
  return [...rows].sort((left: Row, right: Row) => key(left) - key(right));
}

export function searchVault(vaultPath: string, filters: SearchQuery & { body?: string | undefined; includeSuperseded?: unknown; sort?: unknown },
  pluginRoot: string = PLUGIN_ROOT, schema = loadSchema(pluginRoot, { vaultPath })): ManifestRow[] {
  const { onMalformed } = filters;
  let rows: ManifestRow[];
  const bodyMatches = new Map<string, boolean>();
  // --body uses live manifest rows and body matches from the same read.
  if (filters.body) {
    const needle = filters.body.toLowerCase();
    const now = filters.usageNow === undefined ? new Date() : filters.usageNow;
    const collector = manifestCollector(now, excerptProblems(vaultPath).problemOf);
    scanVault(vaultPath, [collector.consume, ({ id, body }) => {
      bodyMatches.set(id, (body || '').toLowerCase().includes(needle));
    }], { onMalformed });
    rows = collector.finish().entries;
  } else {
    rows = advisoryManifest(vaultPath, filters.usageNow, { onMalformed }).entries;
  }
  // Validity gate: superseded entries are retired from search; traversal (`related`) still sees them.
  if (!filters.includeSuperseded) rows = rows.filter((row: ManifestRow) => row.status !== 'superseded');
  rows = matchRows(rows, filters, schema.taxonomy.topic_aliases);
  if (filters.body) rows = rows.filter(row => bodyMatches.get(row.id));
  if (filters.sort !== undefined) rows = sortRows(rows, filters.sort, schema, new Date(filters.now || isoDay(new Date())));
  return rows;
}
