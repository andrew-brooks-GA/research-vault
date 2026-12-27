import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkCitations, extractCitations } from './citations.ts';
import { checkCodeLinks, codeRowsWithUnits, codeUnits, extractCodeLinks, worstStatus } from './codelinks.ts';
import { assertInsideVault, compareContainment } from './containment.ts';
import type { CodeContext, GateDecision } from './gate-decision.ts';
import { contentHash } from './gate-format.ts';
import type { GateCut, GatePin, GateRange } from './gate-format.ts';
import type { MarkdownUnit, UnitRange } from './gate-markdown.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { buildManifest } from './manifest.ts';
import { compareText } from './ordering.ts';
import { loadSchema } from './schema.ts';
import { screenName, screenText } from './screen.ts';
import { listStale } from './stale.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { isoDay } from './time.ts';

export type UnitEvidence = {
  list: (units: readonly string[], extra?: readonly string[]) => { ids: string[]; uncovered: string[] };
  fingerprint: (id: string) => string | undefined;
  ranges: readonly UnitRange[];
};
type Manifest = ReturnType<typeof buildManifest>;
type ManifestEntry = Manifest['entries'][number];
export type ManifestCache = { manifest?: Manifest | null | undefined };
type Citation = ReturnType<typeof extractCitations>[number];
export type EvidenceOptions = {
  extra?: readonly string[] | undefined;
  code?: CodeContext | null | undefined;
  includeCodeAgeExemptions?: boolean;
  content?: Buffer | undefined;
  decision?: GateDecision | undefined;
  changed?: readonly string[] | null | undefined;
  now?: Date | undefined;
};
type EvidenceEntry = { id: string; type: unknown; status: unknown; stale: boolean; noBody: boolean; bytes: number; behindNote?: true; excerptOf?: string };
export type EvidenceImage = { path: string; sha256: string };
export type EvidenceUnit = MarkdownUnit & { status: string; approval?: 'approved' | 'pending'; verify?: GatePin[] };
export type Evidence = {
  entries: EvidenceEntry[];
  uncovered: Citation[];
  units?: EvidenceUnit[];
  images?: EvidenceImage[];
  wholeFileUnits?: string[];
  codeAgeExemptIds?: ReadonlySet<string>;
};

const BODY_TYPES = new Set<unknown>(['source', 'note']);

// The citations of a Markdown draft or a short page inside the `changed` units' line ranges. A changed row with none takes
// its section's, from the section's lines outside rows. A changed unit with none, or no changed unit,
// gives the whole file's: the list is never empty for want of a citation in range. A short page's `rest` (its head
// and the markup between the steps) with none adds nothing beside a changed step, and alone gives the whole page's.
type ChangedCites = { cites: Citation[]; wholeFileUnits: string[] };

function changedCites(text: string, ranges: readonly GateRange[], changed: readonly string[] | null): ChangedCites {
  const all = extractCitations(text);
  if (!changed || !ranges.length) return { cites: all, wholeFileUnits: [] };
  const lines = text.split(/\r?\n/);
  const rowLines = new Set(ranges.filter(range => range.row).map(row => row.start));
  const cut = (range: GateRange, rows: boolean) => extractCitations(lines.slice(range.start - 1, range.end).filter((_: string, lineOffset: number) => rows || !rowLines.has(range.start + lineOffset)).join('\n'));
  const out: Citation[] = [];
  const uncited = new Set<string>();
  const skipped = new Set<string>();
  for (const changedRange of ranges.filter(candidate => changed.includes(candidate.unit))) {
    let cites = cut(changedRange, true);
    if (!cites.length && changedRange.row) {
      const section = ranges.find(candidate => !candidate.row && candidate.start <= changedRange.start && changedRange.end <= candidate.end);
      if (!section) throw new Error('changedCites: expected a section for the table row');
      cites = cut(section, false);
    }
    if (cites.length) out.push(...cites);
    else (changedRange.skippedWhenUncited ? skipped : uncited).add(changedRange.unit);
  }
  if (uncited.size) return { cites: all, wholeFileUnits: [...uncited] };
  if (out.length) return { cites: out, wholeFileUnits: [] };
  return { cites: all, wholeFileUnits: [...skipped] };
}

// The vault as an evidence list is derived from it on one day.
function vaultReader(vaultPath: string, now: Date, pluginRoot: string) {
  const manifest = buildManifest(vaultPath, now);
  const byId = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry]));
  const day = isoDay(now);
  const schema = loadSchema(pluginRoot);
  const stale = new Map(listStale(vaultPath, { manifest, now: day }).map(row => [row.id, row]));
  // `draft` is all the draft cites: an excerpt it names is selected for the whole of it (checkCitations).
  // An excerpt is on a list only through a citation: a note made from one that is not there yet brings the whole source.
  const list = (cites: Citation[], draft: readonly Citation[]) => {
    const hit = new Map<string, ManifestEntry>();
    const uncovered: Citation[] = [];
    for (const checked of checkCitations(cites, manifest.entries, schema, day, undefined, draft)) {
      if (checked.status !== 'uncovered') {
        const entry = byId.get(checked.id);
        if (!entry) throw new Error('evidenceFor: expected the cited entry in the manifest');
        hit.set(checked.id, entry);
      } else if (!uncovered.some((citation: Citation) => citation.type === checked.type && citation.value === checked.value)) uncovered.push({ type: checked.type, value: checked.value });
    }
    // The sources behind a listed note (spec 52 point 1). One step: a note named by a note is listed and not followed.
    const cited = new Set(hit.keys());
    const sourcesByNote = new Map<string, string[]>();
    for (const noteEntry of [...hit.values()]) {
      if (noteEntry.type !== 'note') continue;
      const sources: string[] = [];
      for (const id of noteEntry.sources || []) {
        const referenced = byId.get(id);
        const source = referenced?.excerpt_of && !hit.has(id) ? byId.get(referenced.excerpt_of) : referenced;
        if (!source) continue;
        hit.set(source.id, source);
        sources.push(source.id);
      }
      sourcesByNote.set(noteEntry.id, sources);
    }
    return { hit, uncovered, sourcesByNote, cited };
  };
  return { manifest, schema, day, stale, list };
}

function codeAgeExemptions(
  rows: ReturnType<typeof checkCodeLinks>,
  extra: readonly string[],
  sourcesByNote: ReadonlyMap<string, readonly string[]>,
  stale: ReadonlyMap<string, ReturnType<typeof listStale>[number]>,
): ReadonlySet<string> {
  const namedExtras = new Set(extra);
  const eligible = new Set<string>();
  for (const [id, links] of Map.groupBy(rows, row => row.value)) {
    if (!namedExtras.has(id) && links.every(row => row.key !== null && row.status === 'ok')) eligible.add(id);
  }
  // A source needs its own matching links. If a note brings it onto the list too,
  // that note must also qualify. Follow only the edges actually used to build the list.
  const blocked = [...sourcesByNote.keys()].filter(id => !eligible.has(id));
  for (const note of blocked) {
    for (const source of sourcesByNote.get(note) ?? []) {
      if (eligible.delete(source) && sourcesByNote.has(source)) blocked.push(source);
    }
  }
  return new Set([...eligible].filter(id => {
    const assessment = stale.get(id);
    return assessment !== undefined && 'ageDays' in assessment;
  }));
}

function evidenceRange({ unit, start, end, row }: GateRange): UnitRange {
  return { unit, start, end, ...(row && { row }) };
}


export function createGateEvidence({ pluginRoot, draftCut, isCode, decisionForCode }: {
  pluginRoot: string;
  draftCut: (content: string | Buffer, page: string) => GateCut;
  isCode: (repoRoot: string, filePath: string) => boolean;
  decisionForCode: (page: string, bytes: Buffer, code: CodeContext, vaultPath: string) => GateDecision;
}) {
  // The evidence list evidenceFor gives for some units of a draft that is not a code file, asked for as often as there
  // are units, and what identifies an entry as it was judged: its file's bytes and whether it is stale. `ranges` are
  // the line ranges of units that have a list of their own; a lesson of data-block elements has one list and no ranges.
  function unitEvidence(draftPath: string, vaultPath: string, now: Date): UnitEvidence {
    const { manifest, stale, list } = vaultReader(vaultPath, now, pluginRoot);
    const fallen = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry.excerpt_problem]));
    const text = readFileSync(draftPath, 'utf8');
    const { ranges } = draftCut(text, draftPath);
    const files = new Map(walkEntries(vaultPath).map((abs: string): [string, string] => [readEntry(abs).id, abs]));
    return {
      ranges: ranges.map(evidenceRange),
      list: (units: readonly string[], extra: readonly string[] = []) => {
        const { cites } = changedCites(text, ranges, units);
        const { hit, uncovered } = list([...cites, ...extra.map((value: string): Citation => ({ type: 'id', value }))], extractCitations(text));
        return { ids: [...hit.keys()].sort(), uncovered: uncovered.map(({ value }: Citation) => value).sort() };
      },
      fingerprint: (id: string) => {
        const file = files.get(id);
        return file === undefined ? undefined : contentHash(Buffer.concat([Buffer.from(`${stale.has(id)}\0${fallen.get(id) ?? ''}`), readFileSync(file)]));
      },
    };
  }

  // `code` ({ lang, versions }) marks a code file: its citations are its links, and the result
  // gains `units`, one per linked declaration with its line range and the worst status of its links.
  // A caller that already has the draft bytes and their decision can pass both for the unit's approval and pins.
  // `changed` (unit names, from `gate evidence --changed`) narrows the citations of a Markdown draft or a short page (changedCites).
  function evidenceFor(draftPath: string, vaultPath: string, options: EvidenceOptions = {}): Evidence {
    const { extra = [], code = null, changed = null, now = new Date(), decision, content, includeCodeAgeExemptions } = options;
    if (compareContainment(vaultPath, draftPath, undefined, null)) assertInsideVault(vaultPath, draftPath);
    const bytes = content ?? readFileSync(draftPath);
    const text = bytes.toString('utf8');
    const links = code ? extractCodeLinks(text, code.lang) : null;
    const cut = code ? null : draftCut(text, draftPath);
    const selection: ChangedCites = links
      ? { cites: links.map(link => ({ type: 'id', value: link.id })), wholeFileUnits: [] }
      : changedCites(text, cut?.ranges ?? [], changed);
    const cites = [...selection.cites, ...extra.map((value: string): Citation => ({ type: 'id', value }))];
    const { manifest, schema, day, stale, list } = vaultReader(vaultPath, now, pluginRoot);
    const { hit, uncovered, sourcesByNote, cited } = list(cites, links ? cites : extractCitations(text));
    // A verdict ends with the excerpts it rests on, so the draft has to name them.
    const unnamed = extra.find((id: string) => hit.get(id)?.excerpt_of);
    if (unnamed !== undefined) throw new Error(`${screenText(unnamed)} is an excerpt: cite it in the draft and not with --extra`);
    const files = new Map<string, { body: string; bytes: number }>();
    for (const abs of walkEntries(vaultPath)) {
      const { id, body } = readEntry(abs);
      if (hit.has(id)) files.set(id, { body: bodyText(body), bytes: statSync(abs).size });
    }
    const entries = [...hit.values()].sort((left: ManifestEntry, right: ManifestEntry) => compareText(left.id, right.id)).map((entry: ManifestEntry): EvidenceEntry => {
      const file = files.get(entry.id);
      if (!file) throw new Error(`evidenceFor: expected the file for ${screenName(entry.id)}`);
      return {
        id: entry.id, type: entry.type, status: entry.status, stale: stale.has(entry.id),
        noBody: BODY_TYPES.has(entry.type) && file.body.length < MIN_BODY_CHARS,
        bytes: file.bytes,
        ...(!cited.has(entry.id) && { behindNote: true }),
        ...(entry.excerpt_of && { excerptOf: entry.excerpt_of }),
      };
    });
    const { wholeFileUnits } = selection;
    const out: Evidence = { entries, uncovered, ...(wholeFileUnits.length && { wholeFileUnits }) };
    if (code && links) {
      const page = resolve(draftPath);
      const { approval, verification } = decision ?? decisionForCode(page, bytes, code, vaultPath);
      const rows = checkCodeLinks(links, manifest.entries, schema, code.versions, day);
      if (includeCodeAgeExemptions) out.codeAgeExemptIds = codeAgeExemptions(rows, extra, sourcesByNote, stale);
      const pending = new Set(approval.pending);
      const pinsByUnit = Map.groupBy(verification, pin => pin.unit);
      const units = codeUnits(text, code.lang);
      const rowsByUnit = Map.groupBy(codeRowsWithUnits(rows, links, units), item => item.unit);
      out.units = units.map(({ unit, start, end }) => {
        const verify = pinsByUnit.get(unit)?.map(({ id, key, version }) => ({ id, key, version }));
        const status = worstStatus((rowsByUnit.get(unit) ?? []).map(item => item.row));
        return { unit, start, end, status, approval: pending.has(unit) ? 'pending' : 'approved', ...(verify?.length && { verify }) };
      });
    } else if (cut?.evidenceImages) {
      out.images = cut.evidenceImages.map(({ path, bytes }) => ({ path, sha256: contentHash(bytes) }));
    } else if (cut?.ranges.length) {
      out.units = cut.ranges.map(range => ({ ...evidenceRange(range), status: 'prose' }));
    }
    return out;
  }

  // Issue 72 item 12: how many ids the changed units of a Markdown file cite that this vault does not hold. A doc gated
  // against another vault cites them, and those units cannot pass here until that evidence is rebuilt. Code files are not
  // counted. `cache` lets a caller build the vault's manifest once for many files; `content` (bytes) stands in for the file.
  function missingEvidence(repoRoot: string, filePath: string, vaultPath: string, units?: readonly string[] | null, cache: ManifestCache = {}, content: Buffer | null = null, now: Date = new Date()): number {
    try {
      const abs = resolve(repoRoot, filePath);
      if (isCode(repoRoot, abs)) return 0;
      const text = (content ?? readFileSync(abs)).toString('utf8');
      const { ranges } = draftCut(text, abs);
      const { cites } = changedCites(text, ranges, units?.length ? units : null);
      const rows = checkCitations(cites, (cache.manifest ??= buildManifest(vaultPath, now)).entries, loadSchema(pluginRoot), isoDay(now));
      return new Set(rows.filter((checked: ReturnType<typeof checkCitations>[number]) => checked.status === 'uncovered' && checked.type === 'id').map((checked: ReturnType<typeof checkCitations>[number]) => checked.value)).size;
    } catch { return 0; }
  }

  return { evidenceFor, missingEvidence, unitEvidence };
}
