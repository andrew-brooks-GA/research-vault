import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkCitations, extractCitations, hasProseLine } from './citations.ts';
import { checkCodeLinks, codeRowsWithUnits, codeUnits, extractCodeLinks, worstStatus } from './codelinks.ts';
import { assertInsideVault, compareContainment } from './containment.ts';
import type { CodeContext, GateDecision } from './gate-decision.ts';
import { contentHash } from './gate-format.ts';
import type { GateCut, GatePin, GateRange } from './gate-format.ts';
import { HEADING_RE } from './gate-markdown.ts';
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
type EvidenceBasis = 'own' | 'section' | 'parent' | 'none' | 'whole-draft';
type Basis = { basis: EvidenceBasis; from?: string };
export type EvidenceUnit = MarkdownUnit & Basis & { status: string; approval?: 'approved' | 'pending'; verify?: GatePin[] };
export type Evidence = {
  entries: EvidenceEntry[];
  uncovered: Citation[];
  units?: EvidenceUnit[];
  images?: EvidenceImage[];
  wholeFileUnits?: string[];
  uncitedUnits?: string[];
  codeAgeExemptIds?: ReadonlySet<string>;
};

const BODY_TYPES = new Set<unknown>(['source', 'note']);

const WHOLE_DRAFT_MARKER = '<!-- evidence: all -->';
type UnitSelection = Basis & { unit: string; section: string; row: boolean; text: string; citations: readonly Citation[] };
type ResolvedUnit = Readonly<UnitSelection & {
  entries: readonly string[];
  uncovered: readonly string[];
  behindNotes: readonly string[];
  pins: readonly GatePin[];
}>;

function markdownEvidence(cut: GateCut, all: readonly Citation[]): UnitSelection[] {
  const ranges = new Map(cut.ranges.map(range => [range.unit, range]));
  const parents: { unit: string; level: number; citations: readonly Citation[] }[] = [];
  let section: UnitSelection | undefined;
  return cut.units.map(({ id: unit, hashInput }) => {
    const text = hashInput.toString();
    const own = extractCitations(text);
    if (ranges.get(unit)?.row && section) {
      const row = { unit, section: section.unit, row: true, text };
      if (own.length) return { ...row, basis: 'own', citations: own };
      if (section.basis === 'none') return { ...row, basis: 'none', citations: [] };
      return { ...row, basis: 'section', from: section.unit, citations: section.citations };
    }
    const level = HEADING_RE.test(text.split('\n', 1)[0] ?? '') ? /^#+/.exec(text)?.[0].length : undefined;
    while (level !== undefined && (parents.at(-1)?.level ?? 0) >= level) parents.pop();
    const parent = level === undefined ? undefined : parents.findLast(candidate => candidate.citations.length > 0);
    const fields = { unit, section: unit, row: false, text };
    const whole = text.includes(WHOLE_DRAFT_MARKER) && hasProseLine(text, WHOLE_DRAFT_MARKER);
    if (whole) section = { ...fields, basis: 'whole-draft', citations: all };
    else if (own.length) section = { ...fields, basis: 'own', citations: own };
    else if (parent) section = { ...fields, basis: 'parent', from: parent.unit, citations: parent.citations };
    else section = { ...fields, basis: 'none', citations: [] };
    if (level !== undefined) parents.push({ unit, level, citations: whole ? [] : own });
    return section;
  });
}

function otherEvidence(text: string, cut: GateCut, all: readonly Citation[]): UnitSelection[] {
  const lines = text.split(/\r?\n/);
  const ranges = Map.groupBy(cut.ranges, range => range.unit);
  return cut.units.map(({ id: unit }) => {
    const segments = ranges.get(unit) ?? [];
    const parts = segments.map(({ start, end }) => lines.slice(start - 1, end).join('\n'));
    const citations = parts.flatMap(extractCitations);
    const fields = { unit, section: unit, row: false, text: parts.length ? parts.join('\n') : text };
    if (citations.length) return { ...fields, basis: 'own', citations };
    if (segments[0]?.skippedWhenUncited) return { ...fields, basis: 'none', citations: [] };
    return { ...fields, basis: 'whole-draft', citations: all };
  });
}

function evidenceSelection(text: string, cut: GateCut, all: readonly Citation[]) {
  const units = cut.markdown ? markdownEvidence(cut, all) : otherEvidence(text, cut, all);
  const select = (asked: readonly string[] | null): UnitSelection[] => {
    const names = asked && new Set(asked);
    const selected = names ? units.filter(unit => names.has(unit.unit)) : units;
    // A short page's uncited rest adds nothing beside a step and takes the whole page's evidence when alone.
    if (!cut.markdown && selected.length === 1 && selected[0]?.basis === 'none') {
      return [{ ...selected[0], basis: 'whole-draft', citations: all }];
    }
    return selected;
  };
  const citations = (selected: readonly UnitSelection[], extra: readonly string[]) => [
    ...selected.flatMap(unit => unit.citations), ...extra.map((value): Citation => ({ type: 'id', value })),
  ];
  return { select, citations };
}

type VaultView = ReturnType<typeof readVault>;

// Keep citation resolution for a round together so URLs and explicitly cited excerpts are considered as a set.
function resolveEvidence(text: string, cut: GateCut, view: VaultView, extra: readonly string[], all = extractCitations(text)) {
  const selection = evidenceSelection(text, cut, all);
  const pins = new Map(cut.units.map(({ id, pins }) => [id, pins ?? []]));
  return {
    units(asked: readonly string[] | null): ResolvedUnit[] {
      return selection.select(asked).map(unit => {
        let resolved: ReturnType<VaultView['list']> | undefined;
        const list = () => resolved ??= view.list(unit.citations, all);
        return {
          ...unit, pins: pins.get(unit.unit) ?? [],
          get entries() { return [...list().hit.keys()]; },
          get uncovered() { return list().uncovered.map(citation => citation.value); },
          get behindNotes() { return list().behindNotes; },
        };
      });
    },
    union(units: readonly ResolvedUnit[], whole = false, extraIds = extra) {
      return view.list(whole ? [...all, ...selection.citations([], extraIds)] : selection.citations(units, extraIds), all);
    },
  };
}

// The vault as an evidence list is derived from it on one day.
function readVault(vaultPath: string, now: Date, pluginRoot: string) {
  const manifest = buildManifest(vaultPath, now);
  const byId = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry]));
  const day = isoDay(now);
  const schema = loadSchema(pluginRoot);
  const stale = new Map(listStale(vaultPath, { manifest, now: day }).map(row => [row.id, row]));
  // `draft` is all the draft cites: an excerpt it names is selected for the whole of it (checkCitations).
  // An excerpt is on a list only through a citation: a note made from one that is not there yet brings the whole source.
  const list = (cites: readonly Citation[], draft: readonly Citation[]) => {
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
    return { hit, uncovered, sourcesByNote, behindNotes: [...hit.keys()].filter(id => !cited.has(id)) };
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
    const view = readVault(vaultPath, now, pluginRoot);
    const { manifest, stale } = view;
    const fallen = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry.excerpt_problem]));
    const text = readFileSync(draftPath, 'utf8');
    const cut = draftCut(text, draftPath);
    const { ranges } = cut;
    const round = resolveEvidence(text, cut, view, []);
    const files = new Map(walkEntries(vaultPath).map((abs: string): [string, string] => [readEntry(abs).id, abs]));
    return {
      ranges: ranges.map(evidenceRange),
      list: (units: readonly string[], extra: readonly string[] = []) => {
        const { hit, uncovered } = round.union(round.units(units), !ranges.length || (!cut.markdown && !units.length), extra);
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
  // `changed` (unit names, from `gate evidence --changed`) narrows the citations of a Markdown draft or a short page (resolveEvidence).
  function evidenceFor(draftPath: string, vaultPath: string, options: EvidenceOptions = {}): Evidence {
    const { extra = [], code = null, changed = null, now = new Date(), decision, content, includeCodeAgeExemptions } = options;
    if (compareContainment(vaultPath, draftPath, undefined, null)) assertInsideVault(vaultPath, draftPath);
    const bytes = content ?? readFileSync(draftPath);
    const text = bytes.toString('utf8');
    const links = code ? extractCodeLinks(text, code.lang) : null;
    const cut = code ? null : draftCut(text, draftPath);
    const view = readVault(vaultPath, now, pluginRoot);
    const { manifest, schema, day, stale } = view;
    const resolved = cut && resolveEvidence(text, cut, view, extra);
    const selected = resolved?.units(changed) ?? [];
    const { hit, uncovered, sourcesByNote, behindNotes } = resolved
      ? resolved.union(selected, !cut?.markdown && (!changed?.length || !cut?.ranges.length))
      : view.list([...(links ?? []).map(({ id }): Citation => ({ type: 'id', value: id })),
        ...extra.map((value): Citation => ({ type: 'id', value }))], []);
    const indirect = new Set(behindNotes);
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
        ...(indirect.has(entry.id) && { behindNote: true }),
        ...(entry.excerpt_of && { excerptOf: entry.excerpt_of }),
      };
    });
    const wholeFileUnits = cut?.ranges.length ? selected.filter(unit => unit.basis === 'whole-draft').map(unit => unit.unit) : [];
    const uncitedUnits = selected.filter(unit => unit.basis === 'none').map(unit => unit.unit);
    const out: Evidence = { entries, uncovered, ...(wholeFileUnits.length && { wholeFileUnits }), ...(uncitedUnits.length && { uncitedUnits }) };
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
        return { unit, start, end, status, basis: 'whole-draft', approval: pending.has(unit) ? 'pending' : 'approved', ...(verify?.length && { verify }) };
      });
    } else if (cut?.evidenceImages) {
      out.images = cut.evidenceImages.map(({ path, bytes }) => ({ path, sha256: contentHash(bytes) }));
    } else if (cut?.ranges.length) {
      const byUnit = new Map(resolved?.units(null).map(unit => [unit.unit, unit]));
      for (const unit of selected) byUnit.set(unit.unit, unit);
      out.units = cut.ranges.map(range => {
        const evidence = byUnit.get(range.unit);
        if (!evidence) throw new Error('evidenceFor: expected evidence basis for the unit');
        const { basis, from } = evidence;
        return { ...evidenceRange(range), status: 'prose', basis, ...(from !== undefined && { from }) };
      });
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
      const cut = draftCut(text, abs);
      const all = extractCitations(text);
      const selection = evidenceSelection(text, cut, all);
      const cites = !cut.markdown && (!units?.length || !cut.ranges.length) ? all
        : selection.citations(selection.select(units ?? null), []);
      const rows = checkCitations(cites, (cache.manifest ??= buildManifest(vaultPath, now)).entries, loadSchema(pluginRoot), isoDay(now), undefined, all);
      return new Set(rows.filter((checked: ReturnType<typeof checkCitations>[number]) => checked.status === 'uncovered' && checked.type === 'id').map((checked: ReturnType<typeof checkCitations>[number]) => checked.value)).size;
    } catch { return 0; }
  }

  return { evidenceFor, missingEvidence, unitEvidence };
}
