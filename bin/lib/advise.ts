import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { buildManifest, isUnverifiedSource } from './manifest.ts';
import { listStale, staleness } from './stale.ts';
import { traverse, DEPENDENCY_RELS } from './graph.ts';
import { loadSchema } from './schema.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { verKey } from './ids.ts';
import { termsOf } from './terms.ts';
import { readUsage } from './usagelog.ts';
import { tryTextValue } from './escape.ts';
import { isRecord } from './unknowns.ts';
import { isoDay, ISO_DAY_LENGTH, MS_PER_DAY } from './time.ts';

const NEAR_DUPLICATE_MAJORITY_FACTOR = 2;
const NEAR_DUPLICATE_TITLE_TERMS_MIN = 2;

type Manifest = ReturnType<typeof buildManifest>;
type ManifestEntry = Manifest['entries'][number];
type Schema = ReturnType<typeof loadSchema>;
type StaleEvidenceReason = 'superseded' | 'stale';
type SupersedeRow = Pick<ManifestEntry, 'id' | 'type' | 'status' | 'source_url'> & {
  subject: { version?: unknown; name?: unknown } | null;
};
type TopicUsage = { queried: number; noMatch: number };

export const isStubBody = (body: string | null | undefined): boolean => !(body || '').split('\n').some(l => {
  const t = l.trim();
  return t && t !== '-' && !t.startsWith('#') && t !== '```';
});

function listStubBodies(vaultPath: string) {
  const out = [];
  for (const abs of walkEntries(vaultPath)) {
    const e = readEntry(abs);
    if (e.data.type !== 'source' && isStubBody(e.body)) out.push(e.id);
  }
  return out;
}

// Sources whose verification log is only `captured` (capture-time provenance) and never an
// independent check. The manifest doesn't carry methods, so read entries directly (cheap,
// off the hot path) — mirrors how listStale operates independently of the manifest row shape.
function listUnverifiedSources(vaultPath: string) {
  const out = [];
  for (const abs of walkEntries(vaultPath)) {
    try {
      const { id, data } = readEntry(abs);
      if (isUnverifiedSource(data)) out.push(id);
    } catch { /* parse errors surface via lint */ }
  }
  return out;
}

// Multi-cycle quote residue: a frontmatter scalar containing a literal backslash-doublequote
// (`\"`) is almost certainly the baked-in remnant of the pre-0.3.0 emit-only escaping (see
// CHANGELOG "Upgrading an existing vault"). Read-only surfacing so residue stays visible for
// human review; the lossless 0.3.0 serializer will otherwise preserve it as genuine content.
function listQuoteResidue(vaultPath: string) {
  const out = [];
  for (const abs of walkEntries(vaultPath)) {
    const raw = readFileSync(abs, 'utf8');
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) continue;
    const [, frontmatter] = m;
    if (frontmatter === undefined) throw new Error('listQuoteResidue: expected a frontmatter capture');
    if (frontmatter.includes('\\"')) out.push(basename(abs, '.md'));
  }
  return out;
}

// Notes/syntheses whose evidence chain (sources/contributing_ids, transitively) reaches a stale
// or superseded entry. The dependent's own staleness is reported under `stale`, not here.
function listStaleEvidence(manifest: Manifest, schema: Schema, now: Date) {
  const rows = new Map(manifest.entries.map(e => [e.id, e]));
  const assessed = new Map<string, StaleEvidenceReason | null>();
  const reasonFor = (id: string) => {
    if (!assessed.has(id)) {
      const r = rows.get(id);
      if (r === undefined) throw new Error('listStaleEvidence: expected a manifest row');
      assessed.set(id, r.status === 'superseded' ? 'superseded' : staleness(r, schema, now) ? 'stale' : null);
    }
    return assessed.get(id);
  };
  const out = [];
  for (const entry of manifest.entries) {
    if (!(entry.type === 'note' || entry.type === 'synthesis') || entry.status !== 'active') continue;
    const traversal = traverse(manifest, entry.id, { direction: 'out', depth: Infinity, rels: DEPENDENCY_RELS });
    const via = [];
    for (const node of traversal.nodes) {
      if (node.distance === 0 || node.missing) continue; // dangling refs are lint's job
      const reason = reasonFor(node.id);
      if (!reason) continue;
      const path = [node.id];
      for (let child = node.id; child !== entry.id;) {
        const parent = traversal.parents[child];
        if (parent === undefined) throw new Error('listStaleEvidence: expected a traversal parent');
        path.unshift(parent);
        child = parent;
      }
      via.push({ id: node.id, reason, path });
    }
    if (via.length) out.push({ id: entry.id, via: via.sort((a, b) => a.id.localeCompare(b.id)) });
  }
  return out;
}

export const OPEN_QUESTION_DAYS = 60;

// Active questions not yet answered, older than the threshold by their id's date prefix (a
// manifest row carries no creation date).
function listOpenQuestions(manifest: Manifest, now: Date) {
  return manifest.entries
    .filter(e => e.type === 'question' && e.status === 'active' && e.state !== 'answered')
    .map(e => ({ id: e.id, state: e.state, ageDays: Math.floor((now.getTime() - new Date(e.id.slice(0, ISO_DAY_LENGTH)).getTime()) / MS_PER_DAY) }))
    .filter(q => q.ageDays > OPEN_QUESTION_DAYS);
}

// Pairs of non-superseded rows of one type at one subject version (absent and empty equal) that
// claim the same thing twice: the same source_url (capture's own dedup key) or the same subject
// name. Siblings at different versions are the succession the verify skill prescribes.
// ponytail: O(n²) pair scan; index rows by url and subject name if a vault grows past tens of thousands.
function listSupersedeSuspects(manifest: { entries: readonly SupersedeRow[] }) {
  const live = manifest.entries.filter(e => e.status !== 'superseded');
  const out: { older: string; newer: string; by: 'source_url-unversioned' | 'source_url' | 'subject' }[] = [];
  for (const [i, a] of live.entries()) for (const b of live.slice(i + 1)) {
    if (a.type !== b.type) continue;
    // Issue 72 item 8: capture keeps one URL with a version and without one as two sources; pair them too.
    const bare = a.source_url && a.source_url === b.source_url && (verKey(a.subject?.version) === null) !== (verKey(b.subject?.version) === null);
    if (!bare && verKey(a.subject?.version) !== verKey(b.subject?.version)) continue;
    const by = bare ? 'source_url-unversioned' : a.source_url && a.source_url === b.source_url ? 'source_url'
      : a.subject?.name && a.subject.name === b.subject?.name ? 'subject' : null;
    if (by) out.push({ older: a.id, newer: b.id, by });
  }
  return out;
}

// Pairs of live sources at different normalised URLs that look like one page captured twice: the
// same host with more than half of the longer path's segments shared, or titles sharing at least
// two terms and more than half of the longer title's terms. Equal URLs belong to supersedeSuspects.
function listNearDuplicates(manifest: Manifest) {
  const live = manifest.entries.filter(e => e.type === 'source' && e.status !== 'superseded').map(e => {
    let url: URL | null = null;
    try { url = new URL(String(e.source_url)); } catch { /* unparsable: no url signal */ }
    return { id: e.id, source_url: e.source_url, host: url?.host, segs: url ? url.pathname.split('/').filter(Boolean) : [], terms: termsOf(e.title) };
  });
  const most = (shared: number, a: readonly string[], b: readonly string[]) => shared * NEAR_DUPLICATE_MAJORITY_FACTOR > Math.max(a.length, b.length);
  const out: { older: string; newer: string; by: 'url' | 'title' }[] = [];
  for (const [i, a] of live.entries()) for (const b of live.slice(i + 1)) {
    if (a.source_url && a.source_url === b.source_url) continue;
    const segs = a.segs.filter(s => b.segs.includes(s)).length;
    const terms = a.terms.filter(t => b.terms.includes(t)).length;
    const by = a.host && a.host === b.host && a.segs.length && b.segs.length && most(segs, a.segs, b.segs) ? 'url'
      : terms >= NEAR_DUPLICATE_TITLE_TERMS_MIN && most(terms, a.terms, b.terms) ? 'title' : null;
    if (by) out.push({ older: a.id, newer: b.id, by });
  }
  return out;
}

// The usage report (spec 30), from the spec 29 log alone: per entry how often a `queried` event
// surfaced it and a `cited` event cited it; per logged `topic` the query and no-match counts; and
// the live sources never cited, split by whether one of their topics was ever queried.
// Ids and topics come from the log, so the counters are Maps: `__proto__` or `constructor` is a name like any other (S-13).
function listUsage(vaultPath: string, manifest: Manifest) {
  const surfaced = new Map<string, number>(), cited = new Map<string, number>(), topics = new Map<string, TopicUsage>();
  // Count by text key so a logged number still matches a text id.
  const count = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const ev of readUsage(vaultPath)) {
    if (!isRecord(ev)) continue;
    const { kind } = ev;
    if (kind === 'queried') {
      if (Array.isArray(ev.ids)) {
        for (const id of ev.ids) {
          const key = tryTextValue(id);
          if (key !== undefined) count(surfaced, key);
        }
      }
      if (ev.topic) {
        const k = String(ev.topic);
        let t = topics.get(k);
        if (t === undefined) topics.set(k, t = { queried: 0, noMatch: 0 });
        t.queried++;
        if (ev.outcome === 'no-match') t.noMatch++;
      }
    } else if (kind === 'cited' && ev.id) count(cited, String(ev.id));
  }
  const entries = manifest.entries.filter(e => surfaced.has(e.id) || cited.has(e.id)).map(e => ({ id: e.id, surfaced: surfaced.get(e.id) ?? 0, cited: cited.get(e.id) ?? 0 })).sort((a, b) => a.id.localeCompare(b.id));
  const cold = manifest.entries.filter(e => e.type === 'source' && e.status !== 'superseded' && !cited.has(e.id));
  const asked = (e: ManifestEntry) => e.topics.some(t => typeof t === 'string' && topics.has(t));
  // fromEntries defines each topic as an own key, `__proto__` too.
  return { entries, topics: Object.fromEntries(topics), cold: { queried: cold.filter(asked).map(e => e.id), unqueried: cold.filter(e => !asked(e)).map(e => e.id) } };
}

type AdviseReport = {
  stale: ReturnType<typeof listStale>;
  staleEvidence: ReturnType<typeof listStaleEvidence>;
  orphans: string[];
  sourcesWithoutNotes: string[];
  unverifiedSources: string[];
  missingSummaries: string[];
  stubBodies: string[];
  aliasable: string[];
  quoteResidue: string[];
  openQuestions: ReturnType<typeof listOpenQuestions>;
  supersedeSuspects: ReturnType<typeof listSupersedeSuspects>;
  nearDuplicates: ReturnType<typeof listNearDuplicates>;
  usage: ReturnType<typeof listUsage>;
};

export function advise(vaultPath: string, pluginRoot: string, { now }: { now?: string | Date | undefined } = {}): AdviseReport {
  const date = new Date(now || isoDay(new Date()));
  const manifest = buildManifest(vaultPath, date);
  const schema = loadSchema(pluginRoot, { vaultPath });
  const aliases = schema.taxonomy.topic_aliases;
  const noteSources = new Set(manifest.entries.filter(e => e.type === 'note').flatMap(e => e.sources));
  // Orphan = no backlinks and no outgoing edge of any rel (incl. superseded_by).
  const outgoing = new Set(manifest.edges.map(e => e.from));
  return {
    stale: listStale(vaultPath, { pluginRoot, now: date, manifest: manifest }),
    staleEvidence: listStaleEvidence(manifest, schema, date),
    orphans: manifest.entries.filter(e => {
      const back = Object.hasOwn(manifest.backlinks, e.id) ? manifest.backlinks[e.id] : undefined;
      return !(back !== undefined && back.length) && !outgoing.has(e.id);
    }).map(e => e.id),
    sourcesWithoutNotes: manifest.entries.filter(e => e.type === 'source' && !noteSources.has(e.id)).map(e => e.id),
    unverifiedSources: listUnverifiedSources(vaultPath),
    missingSummaries: manifest.entries.filter(e => (e.type === 'note' || e.type === 'synthesis') && !(e.summary && e.summary.trim())).map(e => e.id),
    stubBodies: listStubBodies(vaultPath),
    aliasable: manifest.entries.filter(e => e.topics.some(t => {
      const key = tryTextValue(t);
      return key !== undefined && Object.hasOwn(aliases, key);
    })).map(e => e.id),
    quoteResidue: listQuoteResidue(vaultPath),
    openQuestions: listOpenQuestions(manifest, date),
    supersedeSuspects: listSupersedeSuspects(manifest),
    nearDuplicates: listNearDuplicates(manifest),
    usage: listUsage(vaultPath, manifest),
  };
}
