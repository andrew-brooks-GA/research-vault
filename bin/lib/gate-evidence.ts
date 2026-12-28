import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkCitations, extractCitations } from './citations.ts';
import { checkCodeLinks, codeRowsWithUnits, codeUnits, extractCodeLinks, worstStatus } from './codelinks.ts';
import { assertInsideVault, compareContainment } from './containment.ts';
import { excerptProblemFrom } from './excerpt.ts';
import { sha256Tagged } from './hash.ts';
import { contentHash } from './gate-format.ts';
import type { CodeLanguage, EvidenceBasis, GateCut, GatePin, GateRange } from './gate-contract.ts';
import { markdownEvidence } from './gate-markdown.ts';
import type { Basis, MarkdownUnit, UnitRange, UnitSelection } from './gate-markdown.ts';
import { pinEvidencePrint } from './pin-evidence.ts';
import { walkEntries, readEntry, TYPE_FOLDER } from './fsutil.ts';
import { buildManifest, manifestFromEntries } from './manifest.ts';
import { compareText } from './ordering.ts';
import { loadSchema } from './schema.ts';
import { screenName, screenText } from './screen.ts';
import { listStale } from './stale.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { isoDay } from './time.ts';

export type UnitEvidence = {
  list: (units: readonly string[], extra?: readonly string[]) => { ids: string[]; uncovered: string[] };
  fingerprint: (id: string) => string | null;
  text: (id: string) => string | undefined;
  isExcerpt: (id: string) => boolean;
  basis: ReadonlyMap<string, EvidenceBasis>;
  printPin: (id: string) => string | null;
  printExcerpt: (id: string) => string | null;
  render: (options: RoundEvidenceOptions) => Evidence;
  citationRows: (schema?: ReturnType<typeof loadSchema>) => ReturnType<typeof checkCitations> | ReturnType<typeof checkCodeLinks>;
  ranges: readonly UnitRange[];
};
type Manifest = ReturnType<typeof buildManifest>;
type ManifestEntry = Manifest['entries'][number];
export type ManifestCache = { manifest?: Manifest | null | undefined };
type Citation = ReturnType<typeof extractCitations>[number];
export type CodeContext = { lang: CodeLanguage; versions: Readonly<Record<string, string | undefined>> };
type CodeApproval = { approval: { pending: readonly string[] }; verification: readonly (GatePin & { unit: string })[] };
type RoundEvidenceOptions = {
  extra?: readonly string[] | undefined;
  changed?: readonly string[] | null | undefined;
  decision?: CodeApproval | undefined;
  includeCodeAgeExemptions?: boolean;
};
export type EvidenceOptions = RoundEvidenceOptions & {
  code?: CodeContext | null | undefined;
  content?: Buffer | undefined;
  now?: Date | undefined;
};
type EvidenceEntry = { id: string; type: unknown; status: unknown; stale: boolean; noBody: boolean; bytes: number; behindNote?: true; excerptOf?: string };
export type EvidenceImage = { path: string; sha256: string };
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

type ResolvedUnit = Readonly<UnitSelection & {
  entries: readonly string[];
  uncovered: readonly string[];
  behindNotes: readonly string[];
  pins: readonly GatePin[];
}>;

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
function resolveEvidence(text: string, cut: GateCut, view: Pick<VaultView, 'list'>, extra: readonly string[], all: readonly Citation[]) {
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

function evidenceList(manifest: Manifest, schema: ReturnType<typeof loadSchema>, day: string,
  byId = new Map(manifest.entries.map(entry => [entry.id, entry])),
) {
  // `draft` is all the draft cites: an excerpt it names is selected for the whole of it (checkCitations).
  // An excerpt is on a list only through a citation: a note made from one that is not there yet brings the whole source.
  return (cites: readonly Citation[], draft: readonly Citation[]) => {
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
}

// The vault as an evidence list is derived from it on one day.
// An explicit evidence: all marker selects the whole draft through the resolver.
function readVault(vaultPath: string, now: Date, pluginRoot: string) {
  const files = walkEntries(vaultPath).map(path => readEntry(path, { vaultPath, includeRaw: true }));
  const sources = new Map(files.filter(entry => entry.folder === TYPE_FOLDER.source).map(entry => [entry.id, entry]));
  const manifest = manifestFromEntries(files, now, id => excerptProblemFrom(id, key => sources.get(key)));
  const byId = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry]));
  const day = isoDay(now);
  const schema = loadSchema(pluginRoot);
  const stale = new Map(listStale(vaultPath, { manifest, now: day }).map(row => [row.id, row]));
  const list = evidenceList(manifest, schema, day, byId);
  return { manifest, schema, day, stale, list, files: new Map(files.map(entry => [entry.id, entry])), byId };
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
  decisionForCode: (page: string, bytes: Buffer, code: CodeContext, vaultPath: string) => CodeApproval;
}) {
  function unitEvidence(text: string, cut: GateCut, vaultPath: string | undefined, now: Date, code?: CodeContext | null): UnitEvidence {
    const links = code ? extractCodeLinks(text, code.lang) : null;
    const all = links ? links.map(({ id }): Citation => ({ type: 'id', value: id })) : extractCitations(text);
    const basis = new Map(evidenceSelection(text, cut, all).select(null).map(unit => [unit.unit, code ? 'whole-draft' : unit.basis]));
    let heldView: VaultView | undefined;
    const view = () => vaultPath === undefined ? undefined : (heldView ??= readVault(vaultPath, now, pluginRoot));
    const read = (id: string) => view()?.files.get(id);
    const prints = new Map<string, string | null>();
    return {
      basis,
      render: options => {
        const current = view();
        return current ? renderEvidenceList(text, cut, current, all, links, code, options) : { entries: [], uncovered: [] };
      },
      citationRows: schema => {
        const current = view();
        if (!current) return [];
        const { manifest, day } = current;
        const rules = schema ?? current.schema;
        return code && links ? checkCodeLinks(links, manifest.entries, rules, code.versions, day)
          : checkCitations(all, manifest.entries, rules, day);
      },
      ranges: cut.ranges.map(evidenceRange),
      list: (units, extra = []) => {
        const current = view();
        if (!current) return { ids: [], uncovered: [] };
        const round = resolveEvidence(text, cut, current, extra, all);
        const { hit, uncovered } = round.union(round.units(units), Boolean(code) || (!cut.markdown && !cut.ranges.length));
        return { ids: [...hit.keys()].sort(), uncovered: uncovered.map(({ type, value }) => `${type} ${value}`).sort() };
      },
      fingerprint: id => {
        if (!prints.has(id)) {
          const current = view();
          const entry = read(id);
          const summary = current?.byId.get(id);
          prints.set(id, entry && summary ? contentHash(JSON.stringify([
            pinEvidencePrint(entry), current?.stale.has(id), summary.excerpt_problem, summary.status,
          ])) : null);
        }
        return prints.get(id) ?? null;
      },
      text: id => read(id)?.raw,
      isExcerpt: id => Boolean(read(id)?.data.excerpt_of),
      printPin: id => {
        const entry = read(id);
        return !entry || entry.data.status === 'superseded' || view()?.byId.get(id)?.excerpt_problem ? null : pinEvidencePrint(entry);
      },
      printExcerpt: id => {
        const entry = read(id);
        const summary = view()?.byId.get(id);
        return entry?.data.excerpt_of && summary && !summary.excerpt_problem ? sha256Tagged(entry.body) : null;
      },
    };
  }

  function renderEvidenceList(
    text: string, cut: GateCut, view: VaultView, all: readonly Citation[],
    links: ReturnType<typeof extractCodeLinks> | null, code: CodeContext | null | undefined,
    { extra = [], changed = null, decision, includeCodeAgeExemptions }: RoundEvidenceOptions,
  ): Evidence {
    const { manifest, schema, day, stale } = view;
    const resolved = resolveEvidence(text, cut, view, extra, all);
    const selected = code ? [] : resolved.units(changed);
    const { hit, uncovered, sourcesByNote, behindNotes } = resolved.union(selected,
      Boolean(code) || (!cut.markdown && (!changed?.length || !cut.ranges.length)));
    const indirect = new Set(behindNotes);
    // A verdict ends with the excerpts it rests on, so the draft has to name them.
    const unnamed = extra.find((id: string) => hit.get(id)?.excerpt_of);
    if (unnamed !== undefined) throw new Error(`${screenText(unnamed)} is an excerpt: cite it in the draft and not with --extra`);
    const entries = [...hit.values()].sort((left: ManifestEntry, right: ManifestEntry) => compareText(left.id, right.id)).map((entry: ManifestEntry): EvidenceEntry => {
      const file = view.files.get(entry.id);
      if (!file) throw new Error(`evidenceFor: expected the file for ${screenName(entry.id)}`);
      return {
        id: entry.id, type: entry.type, status: entry.status, stale: stale.has(entry.id),
        noBody: BODY_TYPES.has(entry.type) && bodyText(file.body).length < MIN_BODY_CHARS,
        bytes: file.rawBytes,
        ...(indirect.has(entry.id) && { behindNote: true }),
        ...(entry.excerpt_of && { excerptOf: entry.excerpt_of }),
      };
    });
    const wholeFileUnits = cut?.ranges.length ? selected.filter(unit => unit.basis === 'whole-draft').map(unit => unit.unit) : [];
    const uncitedUnits = selected.filter(unit => unit.basis === 'none').map(unit => unit.unit);
    const out: Evidence = { entries, uncovered, ...(wholeFileUnits.length && { wholeFileUnits }), ...(uncitedUnits.length && { uncitedUnits }) };
    if (code && links) {
      if (!decision) throw new Error('evidenceFor: expected a code decision');
      const { approval, verification } = decision;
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
      const byUnit = new Map(resolved.units(null).map(unit => [unit.unit, unit]));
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

  function evidenceFor(draftPath: string, vaultPath: string, options: EvidenceOptions = {}): Evidence {
    const { code = null, now = new Date(), content, decision, ...round } = options;
    if (compareContainment(vaultPath, draftPath, undefined, null)) assertInsideVault(vaultPath, draftPath);
    const bytes = content ?? readFileSync(draftPath);
    const text = bytes.toString('utf8');
    const cut = code ? { units: [], ranges: [] } : draftCut(text, draftPath);
    const evidence = unitEvidence(text, cut, vaultPath, now, code);
    return evidence.render({ ...round, decision: decision ?? (code ? decisionForCode(resolve(draftPath), bytes, code, vaultPath) : undefined) });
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
      const manifest = cache.manifest ??= buildManifest(vaultPath, now);
      const view = { list: evidenceList(manifest, loadSchema(pluginRoot), isoDay(now)) };
      const resolved = resolveEvidence(text, cut, view, [], all);
      const whole = !cut.markdown && (!units?.length || !cut.ranges.length);
      const { uncovered } = resolved.union(whole ? [] : resolved.units(units ?? null), whole);
      return uncovered.filter(citation => citation.type === 'id').length;
    } catch { return 0; }
  }

  return { evidenceFor, missingEvidence, unitEvidence };
}
