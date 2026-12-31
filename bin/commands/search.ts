import { statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema } from '../lib/schema.ts';
import { manifestCollector, matchRows } from '../lib/manifest.ts';
import { excerptProblems } from '../lib/excerpt.ts';
import { scanVault } from '../lib/vault-scan.ts';
import { advisoryManifest } from '../lib/manifest-stamp.ts';
import { malformedNotice } from '../lib/malformed.ts';
import type { MalformedEntry, OnMalformed } from '../lib/malformed.ts';
import { resolveVault } from '../lib/resolve.ts';
import { staleness, supersededReason } from '../lib/stale.ts';
import { appendUsage, USAGE_LOG } from '../lib/usagelog.ts';
import { VAULT_PATH_OUTSIDE, displayPath } from '../lib/containment.ts';
import { textValue } from '../lib/escape.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { cosine, embeddingDestination, embeddingGate, embedTexts, parseUrl, readIndex } from '../lib/embed.ts';
import { screenText } from '../lib/screen.ts';
import { textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import type { AcknowledgedEgress } from '../lib/embed.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type StalenessRow = Parameters<typeof staleness>[0] & { authority_tier?: unknown };
type SearchQuery = Parameters<typeof matchRows>[1] & { now?: string | Date | undefined; usageNow?: unknown; onMalformed?: OnMalformed };
type ManifestRow = ReturnType<typeof advisoryManifest>['entries'][number];
type SemanticHit = { score: number; chunk: { index: number; start: number; end: number; total: number } };
type RankedRow = ManifestRow & SemanticHit;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REFUSAL_TEXT_MAX = 4096;
const FRESH_UNASSESSABLE_RANK = 2;
const SEMANTIC_RESULT_DEFAULT_LIMIT = 10;
const SEMANTIC_SCORE_DECIMAL_PLACES = 2;

export { matchRows };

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

// The text line's suffix: the tier or `no tier`, then `fresh` or `stale` when the volatility window is known.
export function annotate(row: StalenessRow, schema: Parameters<typeof staleness>[1], now: Date): string {
  const staleState = staleness(row, schema, now);
  return `(${textValue(row.authority_tier || 'no tier')}${staleState === null ? '' : staleState === false ? ', fresh' : ', stale'})`;
}

export function searchVault(vaultPath: string, filters: SearchQuery & { body?: string | undefined; includeSuperseded?: unknown; sort?: unknown }, pluginRoot: string = PLUGIN_ROOT): ManifestRow[] {
  const schema = loadSchema(pluginRoot, { vaultPath });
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

// Spec 34: the stale multiplier on a semantic score. ponytail: one constant; make it a binding key if vaults disagree.
export const STALE_WEIGHT = 0.8;

// Spec 34: rank the facet-filtered, non-superseded rows by the best cosine over their windows.
export async function semanticSearch(vaultPath: string, cfg: AcknowledgedEgress, query: string, filters: SearchQuery & { limit?: unknown }, { fetch, pluginRoot = PLUGIN_ROOT }: { fetch?: NonNullable<Parameters<typeof embedTexts>[2]>['fetch']; pluginRoot?: string | undefined } = {}): Promise<RankedRow[]> {
  const { display, refusal, url } = embeddingDestination(cfg.url);
  if (refusal) throw new Error(refusal);
  const index = readIndex(vaultPath);
  if (!index) throw new Error('no embedding index; run embed first');
  if (parseUrl(index.header.url)?.href !== url || index.header.model !== (cfg.model ?? null)) {
    throw new Error('embedding index was built for another endpoint or model; run embed again');
  }
  const schema = loadSchema(pluginRoot, { vaultPath });
  const rows = matchRows(advisoryManifest(vaultPath, filters.usageNow, { onMalformed: filters.onMalformed }).entries.filter((row: ManifestRow) => row.status !== 'superseded'), filters, schema.taxonomy.topic_aliases);
  process.stderr.write(`search: sending the query to ${display}\n`);
  const [qv] = await embedTexts(cfg, [query], { fetch });
  if (qv === undefined) throw new Error('semanticSearch: expected a query vector');
  if (index.rows.length && qv.length !== index.header.dimensions) {
    throw new Error(`embedding index has ${index.header.dimensions} dimensions and the endpoint returned ${qv.length}; run embed again`);
  }
  const best = new Map<string, SemanticHit>();
  for (const embedding of index.rows) {
    const similarity = cosine(qv, embedding.vector);
    const previous = best.get(embedding.id);
    if (previous === undefined || similarity > previous.score) best.set(embedding.id, { score: similarity, chunk: embedding.chunk });
  }
  const now = new Date(filters.now || isoDay(new Date()));
  const ranked: RankedRow[] = [];
  for (const row of rows) {
    const hit = best.get(row.id);
    if (hit === undefined) continue;
    const { score, chunk: { index, start, end, total } } = hit;
    ranked.push({ ...row, score: staleness(row, schema, now) ? score * STALE_WEIGHT : score, chunk: { index, start, end, total } });
  }
  return ranked.sort((left: RankedRow, right: RankedRow) => right.score - left.score).slice(0, Number(filters.limit) || SEMANTIC_RESULT_DEFAULT_LIMIT);
}

function warnMalformed(entries: readonly MalformedEntry[]): void {
  const notice = malformedNotice(entries);
  if (notice) process.stderr.write(`search: ${notice}\n`);
}

function warnUsageRefusal(error: unknown): void {
  if (error !== null && (typeof error === 'object' || typeof error === 'function') && 'code' in error && error.code === VAULT_PATH_OUTSIDE) {
    process.stderr.write(`search: usage log was not written because it resolves outside the vault (${USAGE_LOG})\n`);
  }
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const usageNow = new Date();
  const now = textFlag(args, 'now') || isoDay(usageNow);
  if (args.semantic !== undefined) return runSemantic(args, now, usageNow);
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  // A mistyped --vault must not become a new folder with a usage log in it.
  if (!statSync(vaultPath, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write(`search: no vault folder at ${displayPath(vaultPath)}\n`);
    return EXIT_ERROR;
  }
  const text = textFlag(args, 'text');
  const body = textFlag(args, 'body');
  const sort = textFlag(args, 'sort');
  const malformed: MalformedEntry[] = [];
  const rows = searchVault(vaultPath, { type: args.type, domain: args.domain, topic: args.topic, series: args.series, text, body, includeSuperseded: !!args['include-superseded'], sort, now, usageNow, onMalformed: (entry) => malformed.push(entry) });
  warnMalformed(malformed);
  // The usage log (spec 29): the facets and the ids returned; --text only behind usage.text.
  try {
    const cwd = textFlag(args, 'cwd') ?? process.cwd();
    const cfg = loadProjectConfig(cwd, { schema: loadSchema(PLUGIN_ROOT) })?.config;
    appendUsage(vaultPath, { kind: 'queried', via: 'search', type: args.type, topic: args.topic, outcome: rows.length ? 'hits' : 'no-match', ids: rows.map((row: ManifestRow) => row.id), text: cfg?.usage?.text === true && text ? text : undefined }, usageNow);
  } catch (error) { warnUsageRefusal(error); }
  // --json is data (JSON.stringify escapes it); a text line's values from entries pass screenText (S-11).
  if (args.json) process.stdout.write(JSON.stringify(rows, null, JSON_INDENT) + '\n');
  else {
    const schema = loadSchema(PLUGIN_ROOT);
    rows.forEach((row: ManifestRow) => process.stdout.write(`${screenText(row.id)}  [${screenText(row.type)}]  ${screenText(row.title)}  ${screenText(annotate(row, schema, new Date(now)))}${row.status === 'superseded' ? ` (${screenText(supersededReason(row))})` : ''}\n`));
  }
  return EXIT_OK;
}

async function runSemantic(args: ReturnType<typeof parseArgs>, now: string, usageNow: Date): Promise<number> {
  for (const flag of ['sort', 'text', 'body']) if (args[flag] !== undefined) { process.stderr.write(`search refused: --semantic cannot be combined with --${flag}\n`); return EXIT_FAIL; }
  const semantic = textFlag(args, 'semantic');
  if (!semantic) { process.stderr.write('search refused: --semantic needs a query\n'); return EXIT_FAIL; }
  const cwd = textFlag(args, 'cwd');
  const gate = embeddingGate('search', { cwd, 'ack-data-egress': !!args['ack-data-egress'] });
  if (!gate) return EXIT_FAIL;
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const malformed: MalformedEntry[] = [];
  let rows;
  try {
    rows = await semanticSearch(vaultPath, gate.cfg, semantic, { type: args.type, domain: args.domain, topic: args.topic, series: args.series, limit: args.limit, now, usageNow, onMalformed: (entry) => malformed.push(entry) }, { fetch: typeof args.fetch === 'function' ? args.fetch : undefined });
  } catch (searchError) {
    if (!(searchError instanceof Error)) throw searchError;
    process.stderr.write(`search refused: ${screenText(searchError.message, REFUSAL_TEXT_MAX)}\n`); return EXIT_FAIL;
  }
  warnMalformed(malformed);
  try {
    const usage = loadProjectConfig(cwd ?? process.cwd(), { schema: loadSchema(PLUGIN_ROOT) })?.config?.usage;
    appendUsage(vaultPath, { kind: 'queried', via: 'search', semantic: true, type: args.type, topic: args.topic, outcome: rows.length ? 'hits' : 'no-match', ids: rows.map((row: RankedRow) => row.id), text: usage?.text === true ? semantic : undefined }, usageNow);
  } catch (usageError) { warnUsageRefusal(usageError); }
  if (args.json) process.stdout.write(JSON.stringify(rows, null, JSON_INDENT) + '\n');
  else {
    const schema = loadSchema(PLUGIN_ROOT);
    rows.forEach((row: RankedRow) => process.stdout.write(`${screenText(row.id)}  [${screenText(row.type)}]  ${screenText(row.title)}  ${screenText(annotate(row, schema, new Date(now)))}  score ${row.score.toFixed(SEMANTIC_SCORE_DECIMAL_PLACES)} #${row.chunk.index}\n`));
  }
  return EXIT_OK;
}
