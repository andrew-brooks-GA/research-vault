import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema } from '../lib/schema.ts';
import { buildManifest, matchRows } from '../lib/manifest.ts';
import { walkEntries, readEntry } from '../lib/fsutil.ts';
import { resolveVault } from '../lib/resolve.ts';
import { staleness } from '../lib/stale.ts';
import { appendUsage, USAGE_LOG } from '../lib/usagelog.ts';
import { VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { textValue } from '../lib/escape.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { cosine, embeddingDestination, embeddingGate, embedTexts, parseUrl, readIndex } from '../lib/embed.ts';
import { screenText } from '../lib/screen.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export { matchRows };

export const SORTS = ['authority', 'fresh'];

// Spec 23: `authority` orders by the taxonomy's tier array, untiered rows last; `fresh` orders fresh, stale,
// not assessable. Ties keep their incoming (manifest) order. Pure: a new array, no file read.
export function sortRows(rows, by, schema, now) {
  if (!SORTS.includes(by)) throw new Error(`--sort must be ${SORTS.join(' or ')}`);
  const tiers = schema.taxonomy.authority_tier;
  let key;
  if (by === 'authority') {
    key = e => { const i = tiers.indexOf(e.authority_tier); return i < 0 ? tiers.length : i; };
  } else {
    if (now === undefined) throw new Error('sortRows: the fresh sort needs now');
    key = e => { const s = staleness(e, schema, now); return s === false ? 0 : s === null ? 2 : 1; };
  }
  return [...rows].sort((a, b) => key(a) - key(b));
}

// The text line's suffix: the tier or `no tier`, then `fresh` or `stale` when the volatility window is known.
export function annotate(e, schema, now) {
  const s = staleness(e, schema, now);
  return `(${textValue(e.authority_tier || 'no tier')}${s === null ? '' : s === false ? ', fresh' : ', stale'})`;
}

export function searchVault(vaultPath, q, repoRoot = REPO_ROOT) {
  const schema = loadSchema(repoRoot, { vaultPath });
  let rows = buildManifest(vaultPath, q.usageNow).entries;
  // Validity gate: superseded entries are retired from search; traversal (`related`) still sees them.
  if (!q.includeSuperseded) rows = rows.filter(e => e.status !== 'superseded');
  rows = matchRows(rows, q, schema.taxonomy.topic_aliases);
  if (q.body) {
    const needle = q.body.toLowerCase();
    const bodyById = new Map();
    for (const abs of walkEntries(vaultPath)) {
      const e = readEntry(abs, { folderChecked: true });
      bodyById.set(e.id, (e.body || '').toLowerCase());
    }
    rows = rows.filter(e => (bodyById.get(e.id) || '').includes(needle));
  }
  if (q.sort !== undefined) rows = sortRows(rows, q.sort, schema, new Date(q.now || new Date().toISOString().slice(0, 10)));
  return rows;
}

// Spec 34: the stale multiplier on a semantic score. ponytail: one constant; make it a binding key if vaults disagree.
export const STALE_WEIGHT = 0.8;

// Spec 34: rank the facet-filtered, non-superseded rows by the best cosine over their windows.
export async function semanticSearch(vaultPath, cfg, query, q, { fetch, repoRoot = REPO_ROOT } = {}) {
  const { display, refusal, url } = embeddingDestination(cfg.url);
  if (refusal) throw new Error(refusal);
  const index = readIndex(vaultPath);
  if (!index) throw new Error('no embedding index; run embed first');
  if (parseUrl(index.header.url)?.href !== url || index.header.model !== (cfg.model ?? null)) {
    throw new Error('embedding index was built for another endpoint or model; run embed again');
  }
  const schema = loadSchema(repoRoot, { vaultPath });
  const rows = matchRows(buildManifest(vaultPath, q.usageNow).entries.filter(e => e.status !== 'superseded'), q, schema.taxonomy.topic_aliases);
  process.stderr.write(`search: sending the query to ${display}\n`);
  const [qv] = await embedTexts(cfg, [query], { fetch });
  if (qv === undefined) throw new Error('semanticSearch: expected a query vector');
  if (index.rows.length && qv.length !== index.header.dimensions) {
    throw new Error(`embedding index has ${index.header.dimensions} dimensions and the endpoint returned ${qv.length}; run embed again`);
  }
  const best = new Map();
  for (const r of index.rows) {
    const s = cosine(qv, r.vector);
    const previous = best.get(r.id);
    if (previous === undefined || s > previous.score) best.set(r.id, { score: s, chunk: r.chunk });
  }
  const now = new Date(q.now || new Date().toISOString().slice(0, 10));
  const ranked = [];
  for (const e of rows) {
    const hit = best.get(e.id);
    if (hit === undefined) continue;
    const { score, chunk: { index, start, end, total } } = hit;
    ranked.push({ ...e, score: staleness(e, schema, now) ? score * STALE_WEIGHT : score, chunk: { index, start, end, total } });
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, Number(q.limit) || 10);
}

function warnUsageRefusal(error) {
  if (error !== null && (typeof error === 'object' || typeof error === 'function') && 'code' in error && error.code === VAULT_PATH_OUTSIDE) {
    process.stderr.write(`search: usage log was not written because it resolves outside the vault (${USAGE_LOG})\n`);
  }
}

export async function run(args) {
  const usageNow = new Date();
  const now = args.now || usageNow.toISOString().slice(0, 10);
  if (typeof now !== 'string') throw new Error('run: expected a string for --now');
  const semantic = args.semantic;
  if (semantic !== undefined) return runSemantic(args, semantic, now, usageNow);
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const text = args.text;
  const body = args.body;
  const sort = args.sort;
  if (text !== undefined && typeof text !== 'string') throw new Error('run: expected a string for --text');
  if (body !== undefined && typeof body !== 'string') throw new Error('run: expected a string for --body');
  if (sort !== undefined && typeof sort !== 'string') throw new Error('run: expected a string for --sort');
  const rows = searchVault(vaultPath, { type: args.type, domain: args.domain, topic: args.topic, series: args.series, text, body, includeSuperseded: !!args['include-superseded'], sort, now, usageNow });
  // The usage log (spec 29): the facets and the ids returned; --text only behind usage.text.
  try {
    const cwd = args.cwd ?? process.cwd();
    if (typeof cwd !== 'string') throw new Error('run: expected a string for --cwd');
    const cfg = loadProjectConfig(cwd, { schema: loadSchema(REPO_ROOT) })?.config;
    appendUsage(vaultPath, { kind: 'queried', via: 'search', type: args.type, topic: args.topic, outcome: rows.length ? 'hits' : 'no-match', ids: rows.map(e => e.id), text: cfg?.usage?.text === true && text ? text : undefined }, usageNow);
  } catch (e) { warnUsageRefusal(e); }
  // --json is data (JSON.stringify escapes it); a text line's values from entries pass screenText (S-11).
  if (args.json) process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
  else {
    const schema = loadSchema(REPO_ROOT);
    rows.forEach(e => process.stdout.write(`${screenText(e.id)}  [${screenText(e.type)}]  ${screenText(e.title)}  ${screenText(annotate(e, schema, new Date(now)))}${e.status === 'superseded' ? ` (superseded by ${screenText(e.superseded_by)})` : ''}\n`));
  }
  return 0;
}

async function runSemantic(args, semantic, now, usageNow) {
  for (const f of ['sort', 'text', 'body']) if (args[f] !== undefined) { process.stderr.write(`search refused: --semantic cannot be combined with --${f}\n`); return 1; }
  if (!semantic) { process.stderr.write('search refused: --semantic needs a query\n'); return 1; }
  if (typeof semantic !== 'string') throw new Error('runSemantic: expected a string for --semantic');
  const cwd = args.cwd;
  if (cwd != null && typeof cwd !== 'string') throw new Error('runSemantic: expected a string for --cwd');
  const gate = embeddingGate('search', { cwd, 'ack-data-egress': !!args['ack-data-egress'] });
  if (!gate) return 1;
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  let rows;
  try {
    rows = await semanticSearch(vaultPath, gate.cfg, semantic, { type: args.type, domain: args.domain, topic: args.topic, series: args.series, limit: args.limit, now, usageNow }, { fetch: typeof args.fetch === 'function' ? args.fetch : undefined });
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    process.stderr.write(`search refused: ${e.message}\n`); return 1;
  }
  try {
    const usage = loadProjectConfig(cwd ?? process.cwd(), { schema: loadSchema(REPO_ROOT) })?.config?.usage;
    appendUsage(vaultPath, { kind: 'queried', via: 'search', semantic: true, type: args.type, topic: args.topic, outcome: rows.length ? 'hits' : 'no-match', ids: rows.map(e => e.id), text: usage?.text === true ? semantic : undefined }, usageNow);
  } catch (e) { warnUsageRefusal(e); }
  if (args.json) process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
  else {
    const schema = loadSchema(REPO_ROOT);
    rows.forEach(e => process.stdout.write(`${screenText(e.id)}  [${screenText(e.type)}]  ${screenText(e.title)}  ${screenText(annotate(e, schema, new Date(now)))}  score ${e.score.toFixed(2)} #${e.chunk.index}\n`));
  }
  return 0;
}
