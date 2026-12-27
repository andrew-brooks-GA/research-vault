import { compareText } from './ordering.ts';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isUnverifiedSource } from './manifest.ts';
import { advisoryManifest } from './manifest-stamp.ts';
import { listStale, staleness } from './stale.ts';
import { DEPENDENCY_RELS, linkIndex, reach } from './graph.ts';
import { loadSchema } from './schema.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { subjectVersionKey } from './ids.ts';
import { termsOf } from './terms.ts';
import { readUsage } from './usagelog.ts';
import { tryTextValue } from './escape.ts';
import { isRecord } from './unknowns.ts';
import { isoDay, ISO_DAY_LENGTH, MS_PER_DAY } from './time.ts';

const NEAR_DUPLICATE_MAJORITY_FACTOR = 2;
const NEAR_DUPLICATE_TITLE_TERMS_MIN = 2;

type Manifest = ReturnType<typeof advisoryManifest>;
type ManifestEntry = Manifest['entries'][number];
type Schema = ReturnType<typeof loadSchema>;
type StaleEvidenceReason = 'superseded' | 'stale';
type SupersedeRow = Pick<ManifestEntry, 'id' | 'type' | 'status' | 'source_url' | 'excerpt_of'> & {
  subject: { version?: unknown; name?: unknown } | null;
};
type TopicUsage = { queried: number; noMatch: number };

export const isStubBody = (body: string | null | undefined): boolean => !(body || '').split('\n').some(line => {
  const trimmedLine = line.trim();
  return trimmedLine && trimmedLine !== '-' && !trimmedLine.startsWith('#') && trimmedLine !== '```';
});

function listStubBodies(vaultPath: string) {
  const out = [];
  for (const abs of walkEntries(vaultPath)) {
    const entry = readEntry(abs);
    if (entry.data.type !== 'source' && isStubBody(entry.body)) out.push(entry.id);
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
      if (isUnverifiedSource(data) && !data.excerpt_of) out.push(id);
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
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) continue;
    const [, frontmatter] = match;
    if (frontmatter === undefined) throw new Error('listQuoteResidue: expected a frontmatter capture');
    if (frontmatter.includes('\\"')) out.push(basename(abs, '.md'));
  }
  return out;
}

// Notes/syntheses whose evidence chain (sources/contributing_ids, transitively) reaches a stale
// or superseded entry. The dependent's own staleness is reported under `stale`, not here.
function listStaleEvidence(manifest: Manifest, schema: Schema, now: Date) {
  const rows = new Map(manifest.entries.map(entry => [entry.id, entry]));
  const index = linkIndex(manifest, DEPENDENCY_RELS);
  const assessed = new Map<string, StaleEvidenceReason | null>();
  const reasonFor = (id: string) => {
    if (!assessed.has(id)) {
      const row = rows.get(id);
      if (row === undefined) throw new Error('listStaleEvidence: expected a manifest row');
      assessed.set(id, row.status === 'superseded' ? 'superseded' : staleness(row, schema, now) ? 'stale' : null);
    }
    return assessed.get(id);
  };
  const out = [];
  for (const entry of manifest.entries) {
    if (!(entry.type === 'note' || entry.type === 'synthesis') || entry.status !== 'active') continue;
    const traversal = reach(index, entry.id, { direction: 'out', depth: Infinity });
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
    if (via.length) out.push({ id: entry.id, via: via.sort((left, right) => compareText(left.id, right.id)) });
  }
  return out;
}

export const OPEN_QUESTION_DAYS = 60;

// Active questions not yet answered, older than the threshold by their id's date prefix (a
// manifest row carries no creation date).
function listOpenQuestions(manifest: Manifest, now: Date) {
  return manifest.entries
    .filter(entry => entry.type === 'question' && entry.status === 'active' && entry.state !== 'answered')
    .map(question => ({ id: question.id, state: question.state, ageDays: Math.floor((now.getTime() - new Date(question.id.slice(0, ISO_DAY_LENGTH)).getTime()) / MS_PER_DAY) }))
    .filter(questionWithAge => questionWithAge.ageDays > OPEN_QUESTION_DAYS);
}

// Pairs of non-superseded rows of one type at one subject version (absent and empty equal) that
// claim the same thing twice: the same source_url (capture's own dedup key) or the same subject
// name. Siblings at different versions are the succession the verify skill prescribes.
// ponytail: O(n²) pair scan; index rows by url and subject name if a vault grows past tens of thousands.
function listSupersedeSuspects(manifest: { entries: readonly SupersedeRow[] }) {
  const live = manifest.entries.filter(entry => entry.status !== 'superseded' && !entry.excerpt_of);
  const out: { older: string; newer: string; by: 'source_url-unversioned' | 'source_url' | 'subject' }[] = [];
  for (const [i, older] of live.entries()) for (const newer of live.slice(i + 1)) {
    if (older.type !== newer.type) continue;
    // Issue 72 item 8: capture keeps one URL with a version and without one as two sources; pair them too.
    const bare = older.source_url && older.source_url === newer.source_url && (subjectVersionKey(older.subject) === null) !== (subjectVersionKey(newer.subject) === null);
    if (!bare && subjectVersionKey(older.subject) !== subjectVersionKey(newer.subject)) continue;
    const by = bare ? 'source_url-unversioned' : older.source_url && older.source_url === newer.source_url ? 'source_url'
      : older.subject?.name && older.subject.name === newer.subject?.name ? 'subject' : null;
    if (by) out.push({ older: older.id, newer: newer.id, by });
  }
  return out;
}

// Pairs of live sources at different normalised URLs that look like one page captured twice: the
// same host with more than half of the longer path's segments shared, or titles sharing at least
// two terms and more than half of the longer title's terms. Equal URLs belong to supersedeSuspects.
function listNearDuplicates(manifest: Manifest) {
  const live = manifest.entries.filter(entry => entry.type === 'source' && entry.status !== 'superseded' && !entry.excerpt_of).map(source => {
    let url: URL | null = null;
    try { url = new URL(String(source.source_url)); } catch { /* unparsable: no url signal */ }
    return { id: source.id, source_url: source.source_url, host: url?.host, segs: url ? url.pathname.split('/').filter(Boolean) : [], terms: termsOf(source.title) };
  });
  const most = (shared: number, leftParts: readonly string[], rightParts: readonly string[]) => shared * NEAR_DUPLICATE_MAJORITY_FACTOR > Math.max(leftParts.length, rightParts.length);
  const out: { older: string; newer: string; by: 'url' | 'title' }[] = [];
  for (const [i, older] of live.entries()) for (const newer of live.slice(i + 1)) {
    if (older.source_url && older.source_url === newer.source_url) continue;
    const segs = older.segs.filter(segment => newer.segs.includes(segment)).length;
    const terms = older.terms.filter(term => newer.terms.includes(term)).length;
    const by = older.host && older.host === newer.host && older.segs.length && newer.segs.length && most(segs, older.segs, newer.segs) ? 'url'
      : terms >= NEAR_DUPLICATE_TITLE_TERMS_MIN && most(terms, older.terms, newer.terms) ? 'title' : null;
    if (by) out.push({ older: older.id, newer: newer.id, by });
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
        const topicKey = String(ev.topic);
        let usage = topics.get(topicKey);
        if (usage === undefined) topics.set(topicKey, usage = { queried: 0, noMatch: 0 });
        usage.queried++;
        if (ev.outcome === 'no-match') usage.noMatch++;
      }
    } else if (kind === 'cited' && ev.id) count(cited, String(ev.id));
  }
  const entries = manifest.entries.filter(entry => surfaced.has(entry.id) || cited.has(entry.id)).map(countedEntry => ({ id: countedEntry.id, surfaced: surfaced.get(countedEntry.id) ?? 0, cited: cited.get(countedEntry.id) ?? 0 })).sort((left, right) => compareText(left.id, right.id));
  const cold = manifest.entries.filter(uncitedCandidate => uncitedCandidate.type === 'source' && uncitedCandidate.status !== 'superseded' && !cited.has(uncitedCandidate.id));
  const asked = (coldSource: ManifestEntry) => coldSource.topics.some(topic => typeof topic === 'string' && topics.has(topic));
  // fromEntries defines each topic as an own key, `__proto__` too.
  return { entries, topics: Object.fromEntries(topics), cold: { queried: cold.filter(asked).map(queriedSource => queriedSource.id), unqueried: cold.filter(source => !asked(source)).map(unqueriedSource => unqueriedSource.id) } };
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
  const manifest = advisoryManifest(vaultPath, date);
  const schema = loadSchema(pluginRoot, { vaultPath });
  const aliases = schema.taxonomy.topic_aliases;
  const noteSources = new Set(manifest.entries.filter(entry => entry.type === 'note').flatMap(note => note.sources));
  // Orphan = no backlinks and no outgoing edge of any rel (incl. superseded_by).
  const outgoing = new Set(manifest.edges.map(edge => edge.from));
  return {
    stale: listStale(vaultPath, { pluginRoot, now: date, manifest: manifest }),
    staleEvidence: listStaleEvidence(manifest, schema, date),
    orphans: manifest.entries.filter(orphanCandidate => {
      const back = Object.hasOwn(manifest.backlinks, orphanCandidate.id) ? manifest.backlinks[orphanCandidate.id] : undefined;
      return !(back !== undefined && back.length) && !outgoing.has(orphanCandidate.id);
    }).map(orphan => orphan.id),
    sourcesWithoutNotes: manifest.entries.filter(sourceCandidate => sourceCandidate.type === 'source' && !sourceCandidate.excerpt_of && !noteSources.has(sourceCandidate.id)).map(sourceWithoutNotes => sourceWithoutNotes.id),
    unverifiedSources: listUnverifiedSources(vaultPath),
    missingSummaries: manifest.entries.filter(summaryCandidate => (summaryCandidate.type === 'note' || summaryCandidate.type === 'synthesis') && !(summaryCandidate.summary && summaryCandidate.summary.trim())).map(unsummarizedEntry => unsummarizedEntry.id),
    stubBodies: listStubBodies(vaultPath),
    aliasable: manifest.entries.filter(aliasCandidate => aliasCandidate.topics.some(topic => {
      const key = tryTextValue(topic);
      return key !== undefined && Object.hasOwn(aliases, key);
    })).map(aliasableEntry => aliasableEntry.id),
    quoteResidue: listQuoteResidue(vaultPath),
    openQuestions: listOpenQuestions(manifest, date),
    supersedeSuspects: listSupersedeSuspects(manifest),
    nearDuplicates: listNearDuplicates(manifest),
    usage: listUsage(vaultPath, manifest),
  };
}
