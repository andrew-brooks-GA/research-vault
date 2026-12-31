import { compareText } from './ordering.ts';
import { readFileSync, existsSync } from 'node:fs';
import { assertInsideVault, compareContainment } from './containment.ts';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { textValue, tryTextValue } from './escape.ts';
import { TYPE_FOLDER, writeAtomic } from './fsutil.ts';
import type { ShapedEntry } from './fsutil.ts';
import { scanVault } from './vault-scan.ts';
import type { EntryCollector } from './vault-scan.ts';
import type { OnMalformed } from './malformed.ts';
import { excerptProblems } from './excerpt.ts';
import { normalizeUrlSafe } from './ids.ts';
import { isRecord, parseJson } from './unknowns.ts';
import type { HeldVault } from './writer-lock.ts';
import type { ShapedFields } from './validate.ts';
import { isoDay } from './time.ts';
import { sha256Tagged } from './hash.ts';
import { JSON_INDENT } from './units.ts';

type MatchRow = {
  type?: unknown;
  domain: readonly unknown[];
  series?: unknown;
  topics: readonly unknown[];
  title?: unknown;
  summary?: unknown;
};

type Query = { type?: unknown; domain?: unknown; series?: unknown; topic?: unknown; text?: string | undefined };
type ManifestEntry = MatchRow & {
  id: string;
  type: unknown;
  title: unknown;
  summary: string | null;
  source_url: unknown;
  content_hash: unknown;
  volatility: unknown;
  last_verified: unknown;
  status: unknown;
  subject: object | null;
  series: unknown;
  stage: unknown;
  state: unknown;
  confidence: unknown;
  outcome: unknown;
  authority_tier: unknown;
  authority_basis: unknown;
  superseded_by: string | null;
  related: readonly string[];
  contributing_ids: readonly string[];
  sources: readonly string[];
  excerpt_of?: string;
  excerpt_problem?: string;
  private?: true;
};

export type ManifestEdge = { from: string; rel: string; to: string };
type ManifestEntries = { entries: readonly { id: string }[] };
export type Manifest = {
  generated: string;
  entries: ManifestEntry[];
  edges: ManifestEdge[];
  backlinks: Record<string, string[]>;
};

// Edge fields are declared once in the schema (see edge_fields) and shared with lint's
// dangling-ref check; read the plugin's own schema so callers can pass just the vault path.
const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schema', 'frontmatter.schema.json');
const schemaText = readFileSync(SCHEMA_PATH, 'utf8');
export const SCHEMA_HASH = sha256Tagged(schemaText);
let schema: unknown;
try { schema = parseJson(schemaText); } catch { throw new Error(`${SCHEMA_PATH}: expected valid JSON`); }
if (!isRecord(schema)) throw new Error(`${SCHEMA_PATH}: expected an object`);
const edgeFields = schema.edge_fields;
if (!isRecord(edgeFields)) throw new Error(`${SCHEMA_PATH}: edge_fields must be an object`);
const requireEdgeField = (name: string, value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((item: unknown): item is string => typeof item === 'string'))
    throw new Error(`${SCHEMA_PATH}: edge_fields.${name} must be an array of strings`);
  return value;
};
const BACKLINK_FIELDS = requireEdgeField('backlink', edgeFields.backlink);
const REFERENCE_ONLY_FIELDS = requireEdgeField('reference_only', edgeFields.reference_only);
const EDGE_FIELDS = [...BACKLINK_FIELDS, ...REFERENCE_ONLY_FIELDS];

// Only these results attest freshness. `captured`-method seeds carry `confirmed`, so
// capture-time freshness counts; `outdated`/`unreachable`/`inconclusive` must not reset the clock.
export const CONFIRMING_RESULTS: readonly unknown[] = ['confirmed', 'changed-trivially'];
// Rows that are not an independent check of a source: the capture-time seed, and a quote found on
// its page by a program (spec 53 point 4: the words are on the page and no more).
const UNCHECKED_METHODS: readonly unknown[] = ['captured', 'quote-matched'];
export const isUnverifiedSource = (data: { type?: unknown; status?: unknown; verifications?: ShapedFields['verifications'] }): boolean =>
  data.type === 'source' && data.status !== 'superseded' && !(data.verifications || []).some(verification =>
    verification.method && !UNCHECKED_METHODS.includes(verification.method) && CONFIRMING_RESULTS.includes(verification.result));

export function lastVerified(verifications?: ShapedFields['verifications'] | null): unknown {
  return (verifications || [])
    .filter((verification: Readonly<Record<string, unknown>>) => CONFIRMING_RESULTS.includes(verification.result))
    .map((verification: Readonly<Record<string, unknown>>) => verification.date).sort().pop() || null;
}

export function manifestClock(now: unknown): Date {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('buildManifest: now must be a Date');
  return now;
}

type BuildOptions = { onMalformed?: OnMalformed | undefined };
type ManifestInput = Pick<ShapedEntry, 'id' | 'data'>;

export function* entryEdges({ id, data }: ManifestInput, relations: readonly string[] = EDGE_FIELDS): Generator<ManifestEdge> {
  // Wrap scalar references so they are not iterated character by character.
  for (const rel of relations) for (const to of [data[rel] ?? []].flat()) {
    if (!to) continue;
    if (typeof to !== 'string') throw new Error('buildManifest: expected a string edge target');
    yield { from: id, rel, to };
  }
}

export function buildManifest(vaultPath: string, now: unknown = new Date(), options?: BuildOptions): Manifest {
  const collector = manifestCollector(now, excerptProblems(vaultPath).problemOf);
  scanVault(vaultPath, [collector.consume], options);
  return collector.finish();
}

export function manifestFromEntries(files: Iterable<ManifestInput>, now: unknown, checkExcerpt: (id: string) => string | null): Manifest {
  const collector = manifestCollector(now, checkExcerpt);
  for (const entry of files) collector.consume(entry);
  return collector.finish();
}

export function manifestCollector(now: unknown, checkExcerpt: (id: string) => string | null): EntryCollector<ManifestInput, Manifest> {
  const clock = manifestClock(now);
  const entries: ManifestEntry[] = [];
  const edgeKeys = new Set<string>();
  const edges: ManifestEdge[] = [];
  function consume({ id, data }: ManifestInput): void {
    const last = lastVerified(data.verifications);
    // Copy slices so a kept row or edge does not retain the entry text.
    entries.push(structuredClone({
      id, type: data.type, title: data.title,
      summary: data.summary != null ? textValue(data.summary) : null,
      domain: data.domain || [], topics: data.topics || [],
      source_url: data.excerpt_of ? null : normalizeUrlSafe(data.source_url),
      content_hash: data.content_hash || null,
      volatility: data.volatility || null, last_verified: last,
      status: data.status || 'active',
      subject: data.subject || null, series: data.series || null,
      // Per-type facets an agent needs to judge a node without opening it (spec 08); null when absent.
      stage: data.stage || null, state: data.state || null, confidence: data.confidence || null,
      outcome: data.outcome || null, authority_tier: data.authority_tier || null,
      authority_basis: data.authority_basis || null, superseded_by: data.superseded_by || null,
      related: data.related || [], contributing_ids: data.contributing_ids || [],
      sources: data.sources || [],
      ...(data.excerpt_of && { excerpt_of: data.excerpt_of }),
      ...(data.private === true && { private: true }),
    }));
    for (const edge of entryEdges({ id, data })) {
      const key = `${edge.from}\0${edge.rel}\0${edge.to}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(structuredClone(key));
      edges.push(structuredClone(edge));
    }
  }
  function finish(): Manifest {
    // An excerpt (excerpt.ts) has no address in the graph, so an address finds the whole document as it did before one was
    // cut; it is as fresh as its parent, and says here when it no longer stands.
    for (const excerpt of entries) {
      if (!excerpt.excerpt_of) continue;
      const parent = entries.find((entry: ManifestEntry) => entry.id === excerpt.excerpt_of);
      excerpt.volatility = parent?.volatility ?? null;
      excerpt.last_verified = parent?.last_verified ?? null;
      const problem = checkExcerpt(excerpt.id);
      if (problem) excerpt.excerpt_problem = problem;
    }
    entries.sort((leftEntry: ManifestEntry, rightEntry: ManifestEntry) => compareText(leftEntry.id, rightEntry.id));
    edges.sort((leftEdge: ManifestEdge, rightEdge: ManifestEdge) => compareText(leftEdge.from, rightEdge.from) || compareText(leftEdge.rel, rightEdge.rel) || compareText(leftEdge.to, rightEdge.to));
    // Keyed by references from entries, so a Map: `constructor` or `__proto__` is an id like any other (S-13).
    const backlinks = new Map<string, Set<string>>();
    for (const edge of edges) if (BACKLINK_FIELDS.includes(edge.rel)) {
      let from = backlinks.get(edge.to);
      if (!from) {
        from = new Set<string>();
        backlinks.set(edge.to, from);
      }
      from.add(edge.from);
    }
    // fromEntries defines each key as its own property, `__proto__` too; read it with Object.hasOwn.
    const sortedBacklinks = Object.fromEntries([...backlinks].sort(([leftTarget]: [string, Set<string>], [rightTarget]: [string, Set<string>]) => compareText(leftTarget, rightTarget)).map(([target, from]: [string, Set<string>]): [string, string[]] => [target, [...from].sort()]));
    return { generated: isoDay(clock), entries, edges, backlinks: sortedBacklinks };
  }
  return { consume, finish };
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');

function isManifestEntry(row: unknown): boolean {
  if (!isRecord(row) || typeof row.id !== 'string') return false;
  return Array.isArray(row.domain) && Array.isArray(row.topics)
    && strings(row.related) && strings(row.contributing_ids) && strings(row.sources)
    && (row.private === undefined || row.private === true)
    && (row.subject === null || isRecord(row.subject))
    && ['type', 'title', 'excerpt_of', 'excerpt_problem'].every(key => row[key] === undefined || typeof row[key] === 'string')
    && ['summary', 'source_url', 'content_hash', 'volatility', 'last_verified', 'status', 'series',
      'stage', 'state', 'confidence', 'outcome', 'authority_tier', 'authority_basis', 'superseded_by']
      .every(key => row[key] === null || typeof row[key] === 'string');
}

export function isManifest(value: unknown): value is Manifest {
  return isRecord(value) && typeof value.generated === 'string'
    && Array.isArray(value.entries) && value.entries.every(isManifestEntry)
    && Array.isArray(value.edges) && value.edges.every((edge: unknown) =>
      isRecord(edge) && typeof edge.from === 'string' && typeof edge.rel === 'string' && typeof edge.to === 'string')
    && isRecord(value.backlinks) && Object.values(value.backlinks).every(strings);
}

// Edges whose `to` names no entry: what lint reports as DANGLING_REF, for the command that writes.
export const MANIFEST_FILENAME = '.vault-manifest.json';

export function manifestState(vaultPath: string, now: unknown, fresh = buildManifest(vaultPath, now)): 'current' | 'stale' | 'missing' {
  const comparable = ({ generated, ...rest }: Readonly<Record<string, unknown>>) => JSON.stringify(rest);
  const path = join(vaultPath, MANIFEST_FILENAME);
  assertInsideVault(vaultPath, path);
  if (!existsSync(path)) return 'missing';
  const text = readFileSync(path, 'utf8');
  let stored: unknown;
  try { stored = parseJson(text); } catch { return 'stale'; }
  return isRecord(stored) && comparable(stored) === comparable(fresh) ? 'current' : 'stale';
}

export function danglingEdges(manifest: ManifestEntries & { edges: readonly ManifestEdge[] }): ManifestEdge[] {
  const ids = new Set(manifest.entries.map((entry: { id: string }) => entry.id));
  return manifest.edges.filter((edge: ManifestEdge) => !ids.has(edge.to));
}

const hasTypeFolder = (type: string): type is keyof typeof TYPE_FOLDER => Object.hasOwn(TYPE_FOLDER, type);

// Shrink guard (spec 18 D1). A missing row counts as a shrink when its type folder is missing or its
// file still exists, except when the folder or file is known to resolve outside the vault.
// Removing the derived file overrides the guard.
function refuseShrink(vaultPath: string, path: string, manifest: ManifestEntries): void {
  let prev: unknown;
  try { prev = parseJson(readFileSync(path, 'utf8')); } catch { return; } // none, or unreadable: nothing to guard
  if (!isRecord(prev)) return;
  const entries = prev.entries ?? [];
  if (!Array.isArray(entries)) return;
  const ids = new Set(manifest.entries.map((currentEntry: { id: string }) => currentEntry.id));
  const kept = [];
  for (const previousEntry of entries) {
    if (!isRecord(previousEntry) || typeof previousEntry.id !== 'string' || typeof previousEntry.type !== 'string') continue;
    const folder = hasTypeFolder(previousEntry.type) ? TYPE_FOLDER[previousEntry.type] : null;
    if (ids.has(previousEntry.id) || !folder) continue;
    const dir = join(vaultPath, folder);
    const entry = join(dir, `${previousEntry.id}.md`);
    if (compareContainment(vaultPath, dir) === false || compareContainment(vaultPath, entry) === false) continue;
    if (!existsSync(dir)) kept.push(`${previousEntry.id}: ${folder}/ is missing`);
    else if (existsSync(entry)) kept.push(`${previousEntry.id}: ${folder}/${previousEntry.id}.md still exists`);
  }
  if (kept.length) throw new Error(`manifest not written: it would drop ${kept.length} listed ${kept.length === 1 ? 'entry that is' : 'entries that are'} not gone (${kept[0]}); remove ${path} to accept the shrink`);
}

export function writeManifest(vaultPath: HeldVault, manifest: ManifestEntries & Readonly<Record<string, unknown>> = buildManifest(vaultPath)): string {
  return writeManifestFile(vaultPath, manifest);
}

// Write a manifest for a folder such as an evidence packet. For a vault, use writeManifest.
export function writeFolderManifest(dir: string, manifest: ManifestEntries & Readonly<Record<string, unknown>>): void {
  writeManifestFile(dir, manifest);
}

function writeManifestFile(vaultPath: string, manifest: ManifestEntries & Readonly<Record<string, unknown>>): string {
  const path = join(vaultPath, MANIFEST_FILENAME);
  assertInsideVault(vaultPath, path);
  refuseShrink(vaultPath, path, manifest);
  const text = JSON.stringify(manifest, null, JSON_INDENT);
  writeAtomic(path, text, { vaultPath });
  return text;
}

// Use the list's own join for readable lists and convert items individually if one cannot be turned into text.
const joinText = (list: readonly unknown[]): string => {
  try { return list.join(' '); }
  catch { return list.map(item => textValue(item ?? '')).join(' '); }
};

// A topic as the vocabulary spells it, using only the alias map's own keys.
export function topicExpander(aliases: Readonly<Record<string, unknown>>): (topic: unknown) => unknown {
  return (topic) => {
    const key = tryTextValue(topic);
    return key !== undefined && Object.hasOwn(aliases, key) ? aliases[key] : topic;
  };
}

// The in-memory filters (type, domain, series, topic through the aliases, text over title, topics and
// summary) over manifest rows; shared with `teach path candidates`, which runs them over one manifest.
export function matchRows<Row extends MatchRow>(rows: Row[], filters: Query, aliases: Readonly<Record<string, unknown>> = {}): Row[] {
  const expand = topicExpander(aliases);
  if (filters.type) rows = rows.filter((row: Row) => row.type === filters.type);
  if (filters.domain) rows = rows.filter((row: Row) => row.domain.includes(filters.domain));
  if (filters.series) rows = rows.filter((row: Row) => row.series === filters.series);
  if (filters.topic) { const want = expand(filters.topic); rows = rows.filter((row: Row) => row.topics.map(expand).includes(want)); }
  if (filters.text) {
    const query = filters.text.toLowerCase();
    rows = rows.filter((row: Row) => {
      const title = row.title ?? '';
      const titleText = typeof title === 'symbol' ? String(title) : textValue(title);
      if (titleText.toLowerCase().includes(query)) return true;
      const topics = joinText(row.topics);
      return topics.toLowerCase().includes(query) || String(row.summary ?? '').toLowerCase().includes(query);
    });
  }
  return rows;
}
