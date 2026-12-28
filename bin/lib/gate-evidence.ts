import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkIndexedCitations, citationIndex, extractCitations } from './citations.ts';
import { checkCodeLinks, codeRowsWithUnits, codeUnits, extractCodeLinks, worstStatus } from './codelinks.ts';
import { assertInsideVault, compareContainment } from './containment.ts';
import { excerptProblemFrom } from './excerpt.ts';
import { sha256Tagged } from './hash.ts';
import { contentHash } from './gate-format.ts';
import type { CodeLanguage, EvidenceBasis, GateCut, GatePin, GateRange } from './gate-contract.ts';
import { textItems } from './gate-work.ts';
import type { ChargeReplay } from './gate-work.ts';
import { markdownEvidence } from './gate-markdown.ts';
import type { Basis, MarkdownUnit, UnitRange, UnitSelection } from './gate-markdown.ts';
import { pinEvidencePrint, pinEvidencePrints } from './pin-evidence.ts';
import { walkEntries, readEntry, TYPE_FOLDER } from './fsutil.ts';
import { buildManifest, manifestFromEntries } from './manifest.ts';
import { compareText } from './ordering.ts';
import { loadSchema } from './schema.ts';
import { screenName, screenText } from './screen.ts';
import { listStale } from './stale.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { isoDay } from './time.ts';

export type UnitEvidence = {
  list: (units: readonly string[], extra?: readonly string[], charge?: ChargeReplay) => { ids: string[]; uncovered: string[] };
  fingerprint: (id: string, charge?: ChargeReplay) => string | null;
  text: (id: string) => string | undefined;
  isExcerpt: (id: string) => boolean;
  basis: ReadonlyMap<string, EvidenceBasis>;
  printPin: (id: string, charge?: ChargeReplay) => string | null;
  printExcerpt: (id: string, charge?: ChargeReplay) => string | null;
  render: (options: RoundEvidenceOptions) => Evidence;
  citationRows: (schema?: ReturnType<typeof loadSchema>) => ReturnType<typeof checkIndexedCitations> | ReturnType<typeof checkCodeLinks>;
  ranges: readonly UnitRange[];
};
type Manifest = ReturnType<typeof buildManifest>;
type ManifestEntry = Manifest['entries'][number];
export type ManifestCache = { list?: ReturnType<typeof evidenceList> };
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
  const byName = Map.groupBy(units, unit => unit.unit);
  const select = (asked: readonly string[] | null): UnitSelection[] => {
    const names = asked && new Set(asked);
    const selected = asked?.length === 1 ? byName.get(asked[0] ?? '') ?? [] :
      names ? units.filter(unit => names.has(unit.unit)) : units;
    // A short page's uncited rest adds nothing beside a step and takes the whole page's evidence when alone.
    if (!cut.markdown && selected.length === 1 && selected[0]?.basis === 'none') {
      return [{ ...selected[0], basis: 'whole-draft', citations: all }];
    }
    return selected;
  };
  return { select, all };
}

type VaultView = ReturnType<typeof readVault>;
export type VaultViews = Map<string, VaultReplayView>;
type VaultReplayView = { evidence?: VaultView; paths?: string[]; pins?: ReturnType<typeof pinEvidencePrints> };

export function vaultReplayView(vaultPath: string, views?: VaultViews): VaultReplayView {
  const cached = views?.get(vaultPath);
  if (cached) return cached;
  const view = {};
  views?.set(vaultPath, view);
  return view;
}

function vaultPaths(vaultPath: string, view: VaultReplayView, charge?: ChargeReplay) {
  if (view.paths) return view.paths;
  const paths = walkEntries(vaultPath);
  charge?.(paths.length);
  return view.paths = paths;
}

// Legacy pin checks read only the named entry files. Share their path index with
// other files in this command and reuse its path list if claims evidence is needed.
export function pinPrints(vaultPath: string, view = vaultReplayView(vaultPath), charge?: ChargeReplay) {
  return (id: string) => {
    const paths = vaultPaths(vaultPath, view, charge);
    const print = view.pins ??= pinEvidencePrints(vaultPath, () => paths);
    return print(id);
  };
}

// Resolve citations together so URLs and explicitly cited excerpts are considered as a set.
function resolveEvidence(selection: ReturnType<typeof evidenceSelection>, vaultList: VaultView['list']) {
  const list = vaultList(selection.all);
  return {
    units: selection.select,
    union(units: readonly UnitSelection[], whole: boolean, extra: readonly string[], charge?: ChargeReplay) {
      const count = (citations: readonly Citation[]) => {
        for (const { value } of citations) charge?.(1 + textItems(value));
      };
      if (charge) for (const id of extra) charge(1 + textItems(id));
      const citations = extra.map((value): Citation => ({ type: 'id', value }));
      if (whole) {
        if (charge) count(selection.all);
        return list([...selection.all, ...citations], charge);
      }
      const groups = new Set(units.map(unit => unit.citations));
      if (charge) for (const group of groups) count(group);
      return list([...Array.from(groups).flat(), ...citations], charge);
    },
  };
}

function evidenceList(manifest: Manifest, schema: ReturnType<typeof loadSchema>, day: string,
  index = citationIndex(manifest.entries),
) {
  // `draft` is all the draft cites: an excerpt it names is selected for the whole of it (checkCitations).
  // An excerpt is on a list only through a citation: a note made from one that is not there yet brings the whole source.
  const { byId } = index;
  return (draft: readonly Citation[]) => {
    const selected = index.select(draft);
    return (cites: readonly Citation[], charge?: ChargeReplay) => {
      const hit = new Map<string, ManifestEntry>();
      const uncovered: Citation[] = [];
      const missing = new Set<string>();
      const checkedRows = cites.length ? checkIndexedCitations(cites, selected, schema, day, undefined, charge) : [];
      for (const checked of checkedRows) {
        if (checked.status !== 'uncovered') {
          const entry = byId.get(checked.id);
          if (!entry) throw new Error('evidenceFor: expected the cited entry in the manifest');
          hit.set(checked.id, entry);
        } else {
          const key = `${checked.type} ${checked.value}`;
          if (missing.has(key)) continue;
          missing.add(key);
          uncovered.push({ type: checked.type, value: checked.value });
        }
      }
      // The sources behind a listed note (spec 52 point 1). One step: a note named by a note is listed and not followed.
      const cited = new Set(hit.keys());
      const sourcesByNote = new Map<string, string[]>();
      for (const noteEntry of [...hit.values()]) {
        if (noteEntry.type !== 'note') continue;
        const sources: string[] = [];
        for (const id of noteEntry.sources || []) {
          charge?.(1);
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
  };
}

// The vault as an evidence list is derived from it on one day.
// An explicit evidence: all marker selects the whole draft through the resolver.
function readVault(vaultPath: string, paths: readonly string[], now: Date, pluginRoot: string) {
  const files = paths.map(path => readEntry(path, { vaultPath, includeRaw: true }));
  const sources = new Map(files.filter(entry => entry.folder === TYPE_FOLDER.source).map(entry => [entry.id, entry]));
  const manifest = manifestFromEntries(files, now, id => excerptProblemFrom(id, key => sources.get(key)));
  const index = citationIndex(manifest.entries);
  const day = isoDay(now);
  const schema = loadSchema(pluginRoot);
  const stale = new Map(listStale(vaultPath, { manifest, now: day }).map(row => [row.id, row]));
  const list = evidenceList(manifest, schema, day, index);
  return { manifest, schema, day, stale, list, files: new Map(files.map(entry => [entry.id, entry])), index };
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
  function unitEvidence(text: string, cut: GateCut, vaultPath: string | undefined, now: Date, code?: CodeContext | null, replayView?: VaultReplayView, chargeView?: ChargeReplay): UnitEvidence {
    const links = code ? extractCodeLinks(text, code.lang) : null;
    const all = links ? links.map(({ id }): Citation => ({ type: 'id', value: id })) : extractCitations(text);
    const selection = evidenceSelection(text, cut, all);
    const basis = new Map(selection.select(null).map(unit => [unit.unit, code ? 'whole-draft' : unit.basis]));
    const vault = replayView ?? {};
    const view = (charge?: ChargeReplay) => {
      if (vaultPath === undefined) return undefined;
      return vault.evidence ??= readVault(vaultPath, vaultPaths(vaultPath, vault, chargeView ?? charge), now, pluginRoot);
    };
    let resolved: ReturnType<typeof resolveEvidence> | undefined;
    const resolver = (current: VaultView) => resolved ??= resolveEvidence(selection, current.list);
    const read = (id: string) => view()?.files.get(id);
    const prints = new Map<string, string | null>();
    return {
      basis,
      render: options => {
        const current = view();
        return current ? renderEvidenceList(text, cut, current, resolver(current), links, code, options) : { entries: [], uncovered: [] };
      },
      citationRows: schema => {
        const current = view();
        if (!current) return [];
        const { manifest, day } = current;
        const rules = schema ?? current.schema;
        return code && links ? checkCodeLinks(links, manifest.entries, rules, code.versions, day)
          : checkIndexedCitations(all, current.index.select(all), rules, day);
      },
      ranges: cut.ranges.map(evidenceRange),
      list: (units, extra = [], charge) => {
        const current = view(charge);
        if (!current) return { ids: [], uncovered: [] };
        const round = resolver(current);
        const { hit, uncovered } = round.union(round.units(units), Boolean(code) || (!cut.markdown && !cut.ranges.length), extra, charge);
        return { ids: [...hit.keys()].sort(), uncovered: uncovered.map(({ type, value }) => `${type} ${value}`).sort() };
      },
      fingerprint: (id, charge) => {
        if (!prints.has(id)) {
          const current = view(charge);
          const entry = read(id);
          const summary = current?.index.byId.get(id);
          prints.set(id, entry && summary ? contentHash(JSON.stringify([
            pinEvidencePrint(entry), current?.stale.has(id), summary.excerpt_problem, summary.status,
          ])) : null);
        }
        return prints.get(id) ?? null;
      },
      text: id => read(id)?.raw,
      isExcerpt: id => Boolean(read(id)?.data.excerpt_of),
      printPin: (id, charge) => {
        const entry = view(charge)?.files.get(id);
        return !entry || entry.data.status === 'superseded' || view()?.index.byId.get(id)?.excerpt_problem ? null : pinEvidencePrint(entry);
      },
      printExcerpt: (id, charge) => {
        const entry = view(charge)?.files.get(id);
        const summary = view()?.index.byId.get(id);
        return entry?.data.excerpt_of && summary && !summary.excerpt_problem ? sha256Tagged(entry.body) : null;
      },
    };
  }

  function renderEvidenceList(
    text: string, cut: GateCut, view: VaultView, resolved: ReturnType<typeof resolveEvidence>,
    links: ReturnType<typeof extractCodeLinks> | null, code: CodeContext | null | undefined,
    { extra = [], changed = null, decision, includeCodeAgeExemptions }: RoundEvidenceOptions,
  ): Evidence {
    const { manifest, schema, day, stale } = view;
    const selected = code ? [] : resolved.units(changed);
    const { hit, uncovered, sourcesByNote, behindNotes } = resolved.union(selected,
      Boolean(code) || (!cut.markdown && (!changed?.length || !cut.ranges.length)), extra);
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
  function missingEvidence(repoRoot: string, filePath: string, vaultPath: string, units?: readonly string[] | null, cache: ManifestCache = {}, content: Buffer | null = null, now: Date = new Date(), views?: VaultViews): number {
    try {
      const abs = resolve(repoRoot, filePath);
      if (isCode(repoRoot, abs)) return 0;
      const text = (content ?? readFileSync(abs)).toString('utf8');
      const cut = draftCut(text, abs);
      const all = extractCitations(text);
      const list = views?.get(vaultPath)?.evidence?.list ?? (cache.list ??= evidenceList(buildManifest(vaultPath, now), loadSchema(pluginRoot), isoDay(now)));
      const resolved = resolveEvidence(evidenceSelection(text, cut, all), list);
      const whole = !cut.markdown && (!units?.length || !cut.ranges.length);
      const { uncovered } = resolved.union(whole ? [] : resolved.units(units ?? null), whole, []);
      return uncovered.filter(citation => citation.type === 'id').length;
    } catch { return 0; }
  }

  return { evidenceFor, missingEvidence, unitEvidence };
}
