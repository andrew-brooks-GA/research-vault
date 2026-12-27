// Claims-gate ledger: append-only JSONL of reviewer verdicts keyed to a draft's sha256,
// so any edit to the draft invalidates the record. Also derives a draft's evidence list
// from what it cites, and finds the files the gate covers. A code file the binding's
// code.globs name is keyed by linked symbol (spec 15); everything else as before.
import { compareText } from './ordering.ts';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, appendFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join, resolve, relative, dirname, extname, isAbsolute, matchesGlob, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCitations, extractCitations } from './citations.ts';
import { buildManifest } from './manifest.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { listStale } from './stale.ts';
import { loadSchema } from './schema.ts';
import { SKIP_DIRS, expandFiles, insideFileFilter, noExtraDirectoryExclusion } from './files.ts';
import type { SkippedDirectoryPredicate } from './files.ts';
import { linkedWorktreeTop, runGit } from './git.ts';
import type { GitOptions } from './git.ts';
import { findProjectConfig, loadProjectConfig } from './projectconfig.ts';
import { resolveVault } from './resolve.ts';
import { assertInsideVault, compareContainment, isInside } from './containment.ts';
import { langFor, codeFiles, codePathsRoot, findWorkingCodeFile, extractCodeLinks, codeUnits, codeProvider, checkCodeLinks, codeRowsWithUnits, worstStatus, readVersions, pinProblem, requireContainedCodeVault } from './codelinks.ts';
import { contentApproval, endedUnits, gateDecision, isExcerptMap, isPassingRow, passing } from './gate-decision.ts';
import type { GateDecision, GateSnapshot, UnitExcerpts, UnitPins } from './gate-decision.ts';
import { cutDraft } from './gate-format.ts';
import type { CodeLanguage, GateCut, GateFormatProvider, GatePin, GateRange, GateUnit } from './gate-format.ts';
import { markdownProvider } from './gate-markdown.ts';
import type { MarkdownUnit } from './gate-markdown.ts';
import { isPlainName, screenName, screenText } from './screen.ts';
import { sha256Hex } from './hash.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { isoDay } from './time.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { excerptPrints } from './excerpt.ts';
import type { ExcerptPrints } from './excerpt.ts';
import { pinEvidencePrints } from './pin-evidence.ts';
import type { PinEvidencePrints } from './pin-evidence.ts';

type LedgerRow = Record<string, unknown>;
type ConfigReadOptions = NonNullable<Parameters<typeof findProjectConfig>[1]>;
// `vaultPath` is where the excerpts a verdict rests on are looked up; without it such a verdict does not count.
type CodeContext = { lang: CodeLanguage; versions: NonNullable<GateSnapshot['versions']> };
type GateOptions = ConfigReadOptions & { content?: Buffer | null | undefined; vaultPath?: string | undefined; code?: CodeContext | null };
type ProjectConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type GateConfig = {
  vault?: ProjectConfig['vault'];
  gates?: { globs?: readonly string[] | null | undefined; exclude?: readonly string[] | null | undefined } | null | undefined;
  code?: Pick<NonNullable<ProjectConfig['code']>, 'globs'> & Partial<Pick<NonNullable<ProjectConfig['code']>, 'languages' | 'versions'>> | null;
};
export type GateSetup = {
  providers: readonly GateFormatProvider[];
  acceptsLegacyWholePass: (page: string) => boolean;
  files: {
    isSkippedDirectory: SkippedDirectoryPredicate;
    ledgerKeyAlias: (path: string) => string;
    workspace: {
      find: (repoRoot: string, vaultPath: string, isSkippedDirectory: SkippedDirectoryPredicate) => string[];
      globs: readonly string[];
    };
  };
  dependencies: {
    referencedImages: (page: string) => string[];
    referencedScripts: (page: string) => string[];
    taskFile: (page: string) => string | null;
    pageDeps: (text: string, page: string) => string[];
  };
};

export { mdUnits } from './gate-markdown.ts';
export type UnitRange = Readonly<MarkdownUnit>;
type UnitHashes = Record<string, string>;
type DraftState = { sha256: string; units: UnitHashes; reviewHash: string };
type RecordedVerdict = Omit<DraftState, 'reviewHash'> & {
  ts: string; event: 'claims'; file: string; verdict: unknown; reviewer?: string; note?: unknown; manual?: true; run?: string;
} & RoundFields;
// What a row says of the round behind it (gate-kept.ts): the units the reviewer was asked about, those of them whose
// support a failed round keeps, and, on a row recorded after a narrowed round, the units it was not asked about.
export type KeptSupport = { hash: string; evidence: Record<string, string> };
// `excerpts`, on a passing row, holds for each unit the excerpts on the evidence list it was judged with, each with the
// hash of its text (gate-kept.ts); a row in which it has another form does not count.
export type { UnitExcerpts } from './gate-decision.ts';
export type RoundFields = {
  asked?: string[]; supported?: Record<string, KeptSupport>; kept?: string[]; excerpts?: UnitExcerpts; pins?: UnitPins;
};
type GateStatus = {
  file: string; sha256: string; verdict: unknown; ts: unknown; units: string[]; reviewerChanged?: true; ended?: string[];
  pending: string[];
  content?: unknown; unfresh?: GateDecision['freshness']; unverified?: GateDecision['verification'];
};
type StagedGate = Omit<GateStatus, 'sha256' | 'ts' | 'units' | 'pending'> & { missing?: number; differs?: string[] };
export type UnitEvidence = {
  list: (units: readonly string[], extra?: readonly string[]) => { ids: string[]; uncovered: string[] };
  fingerprint: (id: string) => string | undefined;
  ranges: readonly UnitRange[];
};
type Manifest = ReturnType<typeof buildManifest>;
type ManifestEntry = Manifest['entries'][number];
type ManifestCache = { manifest?: Manifest | null | undefined };
type Citation = ReturnType<typeof extractCitations>[number];
type EvidenceOptions = {
  extra?: readonly string[] | undefined;
  code?: CodeContext | null | undefined;
  includeCodeAgeExemptions?: boolean;
  content?: Buffer | undefined;
  decision?: GateDecision | undefined;
  changed?: readonly string[] | null | undefined;
  now?: Date | undefined;
};
type EvidenceEntry = { id: string; type: unknown; status: unknown; stale: boolean; noBody: boolean; bytes: number; behindNote?: true; excerptOf?: string };
type EvidenceImage = { path: string; sha256: string };
type EvidenceUnit = MarkdownUnit & { status: string; approval?: 'approved' | 'pending'; verify?: GatePin[] };
type Evidence = {
  entries: EvidenceEntry[];
  uncovered: Citation[];
  units?: EvidenceUnit[];
  images?: EvidenceImage[];
  wholeFileUnits?: string[];
  codeAgeExemptIds?: ReadonlySet<string>;
};
type RenderEvidenceInput = {
  entries: readonly { id: unknown; type: unknown; status: unknown; stale: unknown; noBody: unknown }[];
  uncovered: readonly { value: unknown; type?: unknown }[];
  images?: readonly EvidenceImage[] | undefined;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const LEDGER_FILENAME: '.research-vault-ledger.jsonl' = '.research-vault-ledger.jsonl';
export const VERDICTS: readonly unknown[] = ['PASS', 'FAIL-as-sent', 'MERIT'];
const REVIEWER_FILE = join(PLUGIN_ROOT, 'agents', 'claims-reviewer.md');
const RUN_REVIEWER_FILE = join(PLUGIN_ROOT, 'agents', 'run-reviewer.md');

// The reviewer is the agent file: its frontmatter pins the model and effort, its body is the
// procedure. Its hash goes into every row (spec 18 D3); null when the file is not shipped.
const hashReviewer = (file: string) => existsSync(file) ? contentHash(readFileSync(file)) : null;
export function reviewerHash(): string | null { return hashReviewer(REVIEWER_FILE); }
export function runReviewerHash(): string | null { return hashReviewer(RUN_REVIEWER_FILE); }
export const installedReviewerHashes = () => [reviewerHash(), runReviewerHash()];

// Raw bytes (a Buffer) or a string; a string hashes as its UTF-8 encoding.
export function contentHash(data: string | Buffer): string { return sha256Hex(data); }

// The ledger root for a file: the repo bound above it, else the vault when the file is inside it, else null.
export function ledgerRoot(abs: string, vaultPath: string, opts?: ConfigReadOptions): string | null {
  if (compareContainment(vaultPath, abs, undefined, null)) assertInsideVault(vaultPath, abs);
  const cfg = findProjectConfig(dirname(abs), opts);
  return cfg ? dirname(cfg.path) : isInside(vaultPath, abs) ? resolve(vaultPath) : null;
}

export function relativeFile(repoRoot: string, filePath: string): string {
  return relative(resolve(repoRoot), resolve(repoRoot, filePath)).split(sep).join('/');
}

function hashUnits(units: readonly GateUnit[]): UnitHashes {
  return Object.fromEntries(units.map(({ id, hashInput }) => [id, contentHash(hashInput)]));
}

function checkLedgerFile(ledger: string, stat: Stats): void {
  if (stat.isFile()) return;
  const kind = stat.isSymbolicLink() ? 'symbolic link' : stat.isDirectory() ? 'directory' : stat.isFIFO() ? 'FIFO'
    : stat.isSocket() ? 'socket' : stat.isBlockDevice() ? 'block device' : stat.isCharacterDevice() ? 'character device' : 'special file';
  const ledgerRefusal = `${kind}, replace it with a regular file`;
  throw Object.assign(new Error(`${ledger}: ${ledgerRefusal}`), { ledgerRefusal });
}

// Read the existing lines and, for an append, finish a cut line on the same descriptor.
function readLedger(repoRoot: string, append?: string): string | null {
  const ledger = join(repoRoot, LEDGER_FILENAME);
  const stat = lstatSync(ledger, { throwIfNoEntry: false });
  if (stat) checkLedgerFile(ledger, stat);
  assertInsideVault(repoRoot, ledger);
  if (!stat && append === undefined) return null;
  const mode = append === undefined ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT | constants.O_APPEND;
  let fd: number;
  try {
    fd = openSync(ledger, mode | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (errorCode(err) === 'ELOOP') {
      const current = lstatSync(ledger, { throwIfNoEntry: false });
      if (current?.isSymbolicLink()) checkLedgerFile(ledger, current);
    }
    throw err;
  }
  try {
    checkLedgerFile(ledger, fstatSync(fd));
    const text = readFileSync(fd, 'utf8');
    if (append !== undefined) appendFileSync(fd, text && !text.endsWith('\n') ? '\n' + append : append);
    return text;
  } finally { closeSync(fd); }
}

export function inspectLedger(repoRoot: string): { rows: LedgerRow[]; damagedLines: number[] } | null {
  const text = readLedger(repoRoot);
  if (text === null) return null;
  const rows: LedgerRow[] = [];
  const damagedLines: number[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = parseJson(line); } catch { /* the line is damaged */ }
    if (isRecord(row)) rows.push(row);
    else damagedLines.push(index + 1);
  }
  return { rows, damagedLines };
}

export function ledgerRows(repoRoot: string): LedgerRow[] {
  return inspectLedger(repoRoot)?.rows ?? [];
}

export function appendLedgerRow(repoRoot: string, row: LedgerRow): void {
  readLedger(repoRoot, JSON.stringify(row) + '\n');
}

function withReviewHash(state: Omit<DraftState, 'reviewHash'>): DraftState {
  return { ...state, reviewHash: contentHash(JSON.stringify(state)) };
}

function draftStateFor(content: Buffer, cut: GateCut): DraftState {
  return withReviewHash({ sha256: contentHash(content), units: hashUnits(cut.units) });
}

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
function vaultReader(vaultPath: string, now: Date) {
  const manifest = buildManifest(vaultPath, now);
  const byId = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry]));
  const day = isoDay(now);
  const schema = loadSchema(PLUGIN_ROOT);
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

// Keep uncovered citation values readable at their usual lengths.
const DISPLAY_MAX = 4096;

// S-11: screen entry values and uncovered citations, and list images only when screening leaves their paths unchanged.
export function renderEvidence({ entries, uncovered, images = [] }: RenderEvidenceInput): string {
  const lines = entries.map((entry: RenderEvidenceInput['entries'][number]) =>
    `${screenText(entry.id)} [${[entry.type, entry.status, entry.stale && 'STALE', entry.noBody && 'no-body'].filter(Boolean).map((label: unknown) => screenText(label)).join(', ')}]`);
  for (const citation of uncovered) lines.push(`uncovered: ${screenText(citation.value, DISPLAY_MAX)}`);
  for (const image of images) {
    if (screenText(image.path, DISPLAY_MAX) === image.path) lines.push(`image: ${image.path} sha256:${image.sha256}`);
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}

export function renderVerification(units: readonly EvidenceUnit[] = []): string {
  return units.flatMap(({ unit, verify }) => (verify ?? []).map(({ id, key, version }) =>
    `verify ${screenName(unit)} ${screenName(id)}@${screenName(key)}=${screenText(version, DISPLAY_MAX)}\n`)).join('');
}

// A path matches as expandFiles finds it on disk: relative to the root
// it is expanded at (a pattern's leading ./ dropped, an absolute pattern against the absolute path), with no folder
// above it in SKIP_DIRS (expandFiles prunes those folders; a file of such a name it prunes for some patterns only, and
// it matches here). A pattern with a .. segment matches the absolute path as resolved against the root, so one that
// leaves the root gates nothing under it. On Node 26, path.matchesGlob and fs.globSync agree on * and **, which pass no dot name.
function match(root: string, file: string, globs: readonly string[]): boolean {
  const slash = (nativePath: string) => nativePath.split(sep).join('/');
  const rel = slash(relative(root, file));
  if (/^\.\.(\/|$)/.test(rel) || rel.split('/').slice(0, -1).some((folder: string) => SKIP_DIRS.has(folder))) return false;
  return globs.some((glob: string) => (glob.split('/').includes('..') ? matchesGlob(slash(file), slash(resolve(root, glob)))
    : isAbsolute(glob) ? matchesGlob(file, glob) : matchesGlob(rel, glob.replace(/^(\.\/)+/, ''))));
}

// gates.exclude takes a file out of gates.globs only: a workspace page and a code file with a link stay gated.
const isExcluded = (repoRoot: string, file: string, cfg: GateConfig | null | undefined) => match(repoRoot, file, cfg?.gates?.exclude ?? []);

export function createGate(setup: GateSetup) {
  const { acceptsLegacyWholePass, files: { isSkippedDirectory, ledgerKeyAlias, workspace } } = setup;
  const { referencedImages, referencedScripts, taskFile } = setup.dependencies;

  function ledgerKey(repoRoot: string, filePath: string): string {
    return relativeFile(repoRoot, ledgerKeyAlias(resolve(repoRoot, filePath)));
  }

  function draftCut(content: string | Buffer, page: string | null, language: CodeLanguage | null = null): GateCut {
    const text = typeof content === 'string' ? content : content.toString('utf8');
    return cutDraft(setup.providers, { text, page, language });
  }

  function unitHashes(content: string | Buffer, lang: CodeLanguage | null = null, page: string | null = null): UnitHashes {
    return hashUnits(draftCut(content, page, lang).units);
  }

  // The binding of this repo root and the language of a code.globs file under it, else null. A
  // binding found above the root belongs to another repo and is not read.
  function codeLang(repoRoot: string, filePath: string, opts?: ConfigReadOptions | null) {
    const hit = loadProjectConfig(resolve(repoRoot), { ...opts, schema: loadSchema(PLUGIN_ROOT) });
    const cfg = hit && dirname(hit.path) === resolve(repoRoot) ? hit.config : null;
    if (!cfg?.code) return null;
    const abs = resolve(repoRoot, filePath);
    const preferredRoot = codePathsRoot(repoRoot, linkedWorktreeTop(dirname(abs)));
    // ponytail: expands code.globs per call; switch to path.matchesGlob if large repos make this slow.
    const match = findWorkingCodeFile(repoRoot, preferredRoot, abs,
      root => new Set(codeFiles(cfg, repoRoot, isSkippedDirectory, root)));
    return match && { cfg, codeRoot: match.root, lang: langFor(extname(match.file), cfg) };
  }

  function workingCodeContext(repoRoot: string, filePath: string, opts?: ConfigReadOptions | null): CodeContext | null {
    const language = codeLang(repoRoot, filePath, opts);
    return language && { lang: language.lang, versions: readVersions(language.cfg, language.codeRoot) };
  }

  function hasRecordedPass(repoRoot: string, filePath: string, sha256: string, run: string, reviewer: string): boolean {
    const file = ledgerKey(repoRoot, filePath);
    return ledgerRows(repoRoot).some(row =>
      isPassingRow(row, file, [reviewer]) && row.sha256 === sha256 && row.run === run && row.reviewer === reviewer);
  }

  function buildSnapshot(repoRoot: string | null, page: string, content: Buffer, cut: GateCut, versions: GateSnapshot['versions'], vaultPath?: string, printPin: PinEvidencePrints = vaultPath === undefined ? () => null : pinEvidencePrints(vaultPath)): GateSnapshot {
    const file = repoRoot === null ? page : ledgerKey(repoRoot, page);
    const rows = repoRoot === null ? [] : ledgerRows(repoRoot);
    const reviewerHashes = installedReviewerHashes();
    const excerptIds = new Set<string>();
    for (const row of rows) {
      if (!isPassingRow(row, file, reviewerHashes) || !isExcerptMap(row.excerpts)) continue;
      for (const held of Object.values(row.excerpts)) {
        for (const id of Object.keys(held)) excerptIds.add(id);
      }
    }
    const print = excerptPrints(vaultPath);
    const prints = new Map([...excerptIds].map(id => [id, print(id)]));
    const units = cut.units.map(({ id, hashInput, invalidatesExactPass, shipped, pins }) => ({
      id, hash: contentHash(hashInput), invalidatesExactPass, shipped: Boolean(shipped), ...(pins && { pins }),
    }));
    const pinIds = new Set(units.flatMap(unit => (unit.pins ?? []).map(pin => pin.id)));
    const pinEvidence = new Map([...pinIds].map(id => [id, printPin(id)]));
    return { file, sha256: contentHash(content), units, rows, reviewerHashes, excerptPrints: prints,
      acceptsLegacyWholePass: acceptsLegacyWholePass(page), versions, pinEvidence };
  }

  function draftDecision(repoRoot: string, filePath: string, opts?: GateOptions | null, printPin?: PinEvidencePrints) {
    const page = resolve(repoRoot, filePath);
    const content = opts?.content ?? readFileSync(page);
    const code = opts?.code === undefined ? workingCodeContext(repoRoot, page, opts) : opts.code;
    const cut = draftCut(content, page, code?.lang);
    const snapshot = buildSnapshot(repoRoot, page, content, cut, code?.versions ?? null, opts?.vaultPath, printPin);
    return { content, cut, snapshot, decision: gateDecision(snapshot, pinProblem) };
  }

  function draftReview(repoRoot: string, filePath: string, opts: GateOptions, printPin?: PinEvidencePrints) {
    const { content, cut, snapshot, decision } = draftDecision(repoRoot, filePath, opts, printPin);
    const units = Object.fromEntries(snapshot.units.map(({ id, hash }) => [id, hash]));
    return { content, cut, decision, state: withReviewHash({ sha256: snapshot.sha256, units }) };
  }

  // Units of the draft's current content that no PASS or MERIT row for this file has covered,
  // by unit id: the reviewer's worklist after an edit. `opts.content` (bytes) stands in for the file on disk.
  function changedUnits(repoRoot: string, filePath: string, opts?: GateOptions | null): string[] {
    return draftDecision(repoRoot, filePath, opts).decision.units;
  }

  // The excerpts the last standing passing row that covers a unit names for it: a row of that unit, or else of another with
  // the same text.
  function passedWith(repoRoot: string, filePath: string, unitId: string, unitHash: string, print: ExcerptPrints): Record<string, string> {
    const file = ledgerKey(repoRoot, filePath);
    const rows = ledgerRows(repoRoot);
    const hashes = installedReviewerHashes();
    const passed = rows.filter((row: LedgerRow) => isPassingRow(row, file, hashes)).reverse().flatMap((row: LedgerRow) => {
      const ended = endedUnits(row, print);
      return Object.entries(isRecord(row.units) ? row.units : {}).filter(([unit, hash]: [string, unknown]) => hash === unitHash && !ended.has(unit))
        .map(([unit]: [string, unknown]) => ({ unit, held: (isExcerptMap(row.excerpts) ? row.excerpts[unit] : undefined) ?? {} }));
    });
    return (passed.find(({ unit }) => unit === unitId) ?? passed[0])?.held ?? {};
  }

  // What a claims row stores of the draft and the files beside it (its sha256 and its unit hashes, which hold the
  // images, scripts and requirements file), with `reviewHash`, the SHA-256 over exactly those: `gate evidence` prints
  // it and `gate record --expect` compares it, so a row is refused when anything it would store changed since.
  function draftState(repoRoot: string, filePath: string): DraftState {
    const page = resolve(repoRoot, filePath);
    const content = readFileSync(page);
    return draftStateFor(content, draftCut(content, page, codeLang(repoRoot, filePath)?.lang));
  }

  // `expect` is the review hash `gate evidence` printed: a mismatch throws (code DRAFT_CHANGED, `actual` the current
  // hash) and writes nothing. A row recorded without it is marked `manual`; nothing reads the mark for the verdict.
  function recordVerdict(repoRoot: string, filePath: string, verdict: unknown, note?: unknown, expect?: string, now: Date = new Date(), runReview?: { run: string; reviewer: string }, round: RoundFields = {}): RecordedVerdict {
    if (!VERDICTS.includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(', ')}`);
    const page = resolve(repoRoot, filePath);
    const content = readFileSync(page);
    const cut = draftCut(content, page, codeLang(repoRoot, filePath)?.lang);
    const { sha256, units, reviewHash } = draftStateFor(content, cut);
    if (expect !== undefined && expect.toLowerCase() !== reviewHash) {
      throw Object.assign(new Error('draft changed since gate evidence'), { code: 'DRAFT_CHANGED', actual: reviewHash });
    }
    if (passing(verdict) && Object.keys(units).some((unit) => !isPlainName(unit))) {
      const { pending } = contentApproval(buildSnapshot(repoRoot, page, content, cut, null));
      const marked = pending.filter((unit) => !isPlainName(unit));
      if (marked.length) {
        throw Object.assign(new Error('has a changed unit whose name cannot be printed as it is'), { code: 'UNIT_NAME_SCREENED', units: marked });
      }
    }
    const row: RecordedVerdict = { ts: now.toISOString(), event: 'claims', file: ledgerKey(repoRoot, filePath), sha256, verdict, units, ...round };
    const reviewer = runReview?.reviewer ?? reviewerHash();
    if (reviewer) row.reviewer = reviewer;
    if (runReview) row.run = runReview.run;
    if (note !== undefined) row.note = note;
    if (expect === undefined) row.manual = true;
    appendLedgerRow(repoRoot, row);
    return row;
  }

  // `opts.content` stands in for the file on disk, and `opts.code` supplies the code context when already resolved.
  function gateStatus(repoRoot: string, filePath: string, opts?: GateOptions | null): GateStatus {
    const { snapshot: { file, sha256 }, decision } = draftDecision(repoRoot, filePath, opts);
    const { approval, verdict, freshness, verification } = decision;
    const { ts, pending, reviewerChanged, ended } = approval;
    return {
      file, sha256, verdict, ts, units: verdict ? approval.units : decision.units, pending,
      ...(reviewerChanged && { reviewerChanged }), ...(ended && { ended }),
      ...(approval.verdict !== verdict && { content: approval.verdict }),
      ...(freshness.length && { unfresh: freshness }), ...(verification.length && { unverified: verification }),
    };
  }

  // A PASS or MERIT for the file's current content, by gate status's rule and the ledger ledgerRoot finds;
  // false when no ledger resolves or the file cannot be read. `teach next` and `teach export` ask this.
  function hasVerdict(file: string, vaultPath: string, workspaceDir?: string | null): boolean {
    try {
      const opts = { workspaceDir, vaultPath };
      const root = ledgerRoot(file, vaultPath, opts);
      return Boolean(root && gateStatus(root, file, opts).verdict);
    } catch { return false; }
  }

  // The evidence list evidenceFor gives for some units of a draft that is not a code file, asked for as often as there
  // are units, and what identifies an entry as it was judged: its file's bytes and whether it is stale. `ranges` are
  // the line ranges of units that have a list of their own; a lesson of data-block elements has one list and no ranges.
  function unitEvidence(draftPath: string, vaultPath: string, now: Date): UnitEvidence {
    const { manifest, stale, list } = vaultReader(vaultPath, now);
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
    const { manifest, schema, day, stale, list } = vaultReader(vaultPath, now);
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
      const { approval, verification } = decision ?? gateDecision(
        buildSnapshot(ledgerRoot(page, vaultPath), page, bytes, draftCut(bytes, page, code.lang), code.versions, vaultPath), pinProblem);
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

  function renderChangedUnits(repoRoot: string, filePath: string, changed: readonly string[], units?: Evidence['units']): string {
    let out = `changed units: ${changed.map(screenName).join(', ') || 'none'}\n`;
    for (const evidenceUnit of units ?? []) {
      if (!changed.includes(evidenceUnit.unit)) continue;
      out += `unit ${screenName(evidenceUnit.unit)} ${screenName(ledgerKey(repoRoot, filePath))}:${evidenceUnit.start}-${evidenceUnit.end} ${screenText(evidenceUnit.status, DISPLAY_MAX)}\n`;
      out += renderVerification([evidenceUnit]);
    }
    return out;
  }

  function findWorkspaces(repoRoot: string, vaultPath: string): string[] {
    return workspace.find(repoRoot, vaultPath, isSkippedDirectory);
  }

  function matchesCodePath(root: string, file: string, config: GateConfig | null | undefined): boolean {
    return match(root, file, config?.code?.globs ?? []);
  }

  function affectedVersionKeys(root: string, config: GateConfig | null | undefined, affected: ReadonlySet<string>): Set<string> {
    return new Set(Object.entries(config?.code?.versions ?? {})
      .filter(([, { file }]) => affected.has(resolve(root, file))).map(([key]) => key));
  }

  function hasAffectedPin(file: string, config: GateConfig | null | undefined, keys: ReadonlySet<string>, content: Buffer | null): boolean {
    if (content === null) return false;
    const language = langFor(extname(file), config);
    return extractCodeLinks(content.toString('utf8'), language)
      .some(({ symbol, key }) => symbol !== null && key !== null && keys.has(key));
  }

  // Staged files that are gated, chosen by gateRule from their paths and index content (a clean one on disk only when it
  // is a regular file after any link is followed, as expandFiles finds it), each with the verdict for its
  // staged content by gateStatus's rule. A file git reports clean is judged by its working copy, the bytes gate record
  // hashed; one whose working copy differs or is gone, by the index blob as a checkout would write it (cat-file
  // --filters), so a changed file under a line-ending, ident or filter rule is judged in that checkout form. A gated
  // page not staged is judged when its content, read the same way, references a staged image, script or requirements
  // file (pageDeps, present or not). A page whose images, scripts or requirements file differ between the index and
  // the working tree, an untracked one included, has no verdict and names them in `differs`; otherwise those files are
  // read from disk. A tracked code file with an attached pin is also judged when the pin's versions file is staged,
  // deleted or renamed. Declared versions come from the index, with a working-tree fallback for paths
  // absent from both the index and HEAD. Throws when git cannot be inspected or a required file cannot be read.
  // Each file is judged by its nearest binding (globs, vault and ledger), as `gate status` finds it, and by the one passed
  // in, found from cwd, when it has none above it. A nearest binding that cannot be read, or whose vault is refused, throws.
  // `flag` is --vault, which names the vault for every binding. Paths are printed relative to bindingRoot.
  // The index is the one git finds from cwd, so a worktree that inherits the binding above it is
  // judged by its own index, with the binding's globs and versions paths resolved at its own top; the ledger key stays
  // relative to the bound root, as `gate record` writes it.
  function stagedGates(bindingRoot: string, vaultPath: string, cfg?: GateConfig | null, cwd: string = bindingRoot, now: Date = new Date(), flag?: unknown): StagedGate[] {
    function git(args: readonly string[], encoding?: BufferEncoding): string;
    function git(args: readonly string[], encoding: 'buffer'): Buffer;
    function git(args: readonly string[], encoding?: NonNullable<GitOptions['encoding']>): string | Buffer {
      // Node stops a child after 1 MiB of output by default; a list of names or a page can be longer.
      try { return runGit(['--literal-pathspecs', ...args], { cwd, timeout: 0, maxBuffer: Infinity, stderr: 'pipe', encoding }); } catch (err) {
        const cmd = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
        const message = isRecord(err) ? err.stderr || err.message : undefined;
        throw new Error(`git ${cmd.join(' ')} failed in ${cwd}: ${String(message).trim().split('\n').at(-1)}`);
      }
    }
    const top = git(['rev-parse', '--show-toplevel']).trim();
    const paths = (out: string) => out.split('\0').filter(Boolean).map((gitPath: string) => resolve(top, gitPath));
    // A submodule (gitlink) holds no file to judge; T is a type change (a link replaced by a file, or the reverse).
    const staged = new Set(paths(git(['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '--ignore-submodules=all', '-z'])));
    const affected = new Set(paths(git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=ACDMRT', '--ignore-submodules=all', '-z'])));
    // Tracked files whose working copy differs from the index or is gone.
    const dirty = new Set(paths(git(['diff', '--name-only', '--ignore-submodules=all', '-z'])));
    const blobs = new Map<string, Buffer>();
    const blob = (filePath: string) => {
      const cached = blobs.get(filePath);
      if (cached !== undefined) return cached;
      const bytes = git(['cat-file', '--filters', `:0:${relativeFile(top, filePath)}`], 'buffer');
      blobs.set(filePath, bytes);
      return bytes;
    };
    // The bytes a file is judged by; null for a clean file that cannot be read.
    const read = (filePath: string, regular = false) => {
      if (dirty.has(filePath) || !existsSync(filePath)) return blob(filePath);
      try {
        // Tracked links may resolve to a directory or special file in the working tree.
        return regular && !statSync(filePath).isFile() ? null : readFileSync(filePath);
      } catch { return null; }
    };
    const indexEntries = staged.size || affected.size
      ? git(['ls-files', '--stage', '--full-name', '-z', '--', top]).split('\0').filter(Boolean).map(entry => {
        const separator = entry.indexOf('\t');
        return { path: resolve(top, entry.slice(separator + 1)), stageZero: entry.slice(0, separator).endsWith(' 0') };
      })
      : [];
    const indexPaths = new Set(indexEntries.filter(entry => entry.stageZero).map(entry => entry.path));
    let head: string | undefined;
    const versionTexts = new Map<string, string>();
    function readStagedVersionsFile(filePath: string): string {
      if (!isInside(top, filePath, undefined, null) || !isInside(top, filePath)) throw new Error('versions file is outside the Git repository');
      const cached = versionTexts.get(filePath);
      if (cached !== undefined) return cached;
      const gitPath = relativeFile(top, filePath);
      if (indexPaths.has(filePath)) {
        const text = git(['cat-file', 'blob', `:0:${gitPath}`]);
        versionTexts.set(filePath, text);
        return text;
      }
      // rev-parse emits no revision for an unborn HEAD.
      head ??= git(['rev-parse', '--revs-only', 'HEAD']).trim();
      if (head && paths(git(['ls-tree', '--full-tree', '--name-only', '-z', head, '--', gitPath])).includes(filePath)) {
        throw new Error('versions file was deleted from the index');
      }
      const text = readFileSync(filePath, 'utf8');
      versionTexts.set(filePath, text);
      return text;
    }
    const deps = new Map<string, string[]>();
    const depsOf = (pagePath: string) => {
      const cached = deps.get(pagePath);
      if (cached !== undefined) return cached;
      const files = setup.dependencies.pageDeps(read(pagePath)?.toString('utf8') ?? '', pagePath);
      deps.set(pagePath, files);
      return files;
    };
    // Git reports physical paths. Use the physical binding root for ledger keys and output paths too.
    const repoRoot = realpathSync(bindingRoot);
    const bind = (root: string, findVault: () => string, config: GateConfig | null | undefined) => {
      const cache: ManifestCache = {};
      // Gate staged passes the top of the index it judges.
      const globRoot = codePathsRoot(root, top);
      const keys = affectedVersionKeys(globRoot, config, affected);
      let versions: CodeContext['versions'] | undefined;
      let vault: string | undefined;
      let rule: ReturnType<typeof gateRule> | undefined;
      const getVault = () => vault ??= findVault();
      return {
        root, globRoot, config, keys, cache, getVault,
        gates: (file: string, content: () => Buffer) => (rule ??= gateRule(globRoot, getVault(), config))(file, content),
        codeContext: (file: string): CodeContext | null => {
          if (isSkippedDirectory(dirname(file)) || !matchesCodePath(globRoot, file, config)) return null;
          if (config?.vault !== undefined) requireContainedCodeVault(root, config.vault);
          return { lang: langFor(extname(file), config), versions: versions ??= readVersions(config, globRoot, readStagedVersionsFile) };
        },
      };
    };
    const fallback = bind(repoRoot, () => vaultPath, cfg);
    const bindings = new Map([[repoRoot, fallback]]);
    const bindingErrors = new Map<string, Error>();
    const bindingOf = (filePath: string) => {
      // Only the path is wanted here: the binding is read below, where an error can name it.
      const found = findProjectConfig(dirname(filePath), { readFileSync: () => '' });
      if (!found) return fallback;
      const root = dirname(found.path);
      const known = bindings.get(root);
      if (known) return known;
      const priorError = bindingErrors.get(root);
      if (priorError) throw priorError;
      let config;
      try { config = loadProjectConfig(root, { schema: loadSchema(PLUGIN_ROOT) })?.config; } catch (err) {
        const error = new Error(`${screenName(found.path)}: ${err instanceof Error ? err.message : err}`);
        bindingErrors.set(root, error);
        throw error;
      }
      const binding = bind(root, () => resolveVault({ flag, cwd: root }).path, config);
      bindings.set(root, binding);
      return binding;
    };
    const gates = (filePath: string, content: () => Buffer) => bindingOf(filePath).gates(filePath, content);
    const own = [...staged].filter((stagedFile: string) => (dirty.has(stagedFile) || !existsSync(stagedFile) || statSync(stagedFile).isFile()) && gates(stagedFile, () => blob(stagedFile)));
    // Only an HTML page references an image, a script or a requirements file. The pages are those git tracks, since nothing
    // of an untracked one is committed; one that differs or is gone is read from the index, and one a sparse checkout
    // leaves out is passed over. The globs are matched before the page is read. In this scan, an unusable binding stops
    // the command only when a page under it references something staged, so it stops no unrelated commit.
    const tracked = indexEntries.map(entry => entry.path);
    const isGated = (pagePath: string) => gates(pagePath, () => read(pagePath) ?? Buffer.alloc(0));
    const mayBeGated = (pagePath: string) => { try { return isGated(pagePath); } catch { return true; } };
    const others = tracked.filter((pagePath: string) => extname(pagePath) === '.html' && !staged.has(pagePath) && (dirty.has(pagePath) || existsSync(pagePath) && statSync(pagePath).isFile())
      && mayBeGated(pagePath) && depsOf(pagePath).some((dependency: string) => staged.has(dependency)) && isGated(pagePath));
    const affectedCode = (file: string) => {
      if (isSkippedDirectory(dirname(file))) return false;
      let binding;
      // A tracked file alone does not make its binding relevant to the staged changes.
      try { binding = bindingOf(file); } catch { return false; }
      const { globRoot, config, keys } = binding;
      return keys.size > 0 && matchesCodePath(globRoot, file, config) && hasAffectedPin(file, config, keys, read(file, true));
    };
    const pages = new Set([...own, ...others]);
    if (affected.size) {
      // Check the binding before looking for pinned code: an unreadable binding cannot tell us which paths declare
      // versions, and a deleted path or the old name of a rename may be absent from both staged and tracked.
      for (const file of affected) bindingOf(file).getVault();
      for (const file of tracked) {
        if (!pages.has(file) && affectedCode(file)) pages.add(file);
      }
    }
    const all = [...new Set([...pages].flatMap(depsOf))];
    const inside = all.filter((dependency: string) => !/^\.\.(\/|$)/.test(relativeFile(top, dependency)));
    // A file outside the repository cannot be staged: it differs when it exists.
    const differ = new Set(all.filter((dependency: string) => !inside.includes(dependency) && existsSync(dependency)));
    if (inside.length) {
      for (const dirtyDependency of paths(git(['diff', '--name-only', '-z', '--', ...inside]))) differ.add(dirtyDependency);
      for (const untrackedDependency of paths(git(['ls-files', '--others', '--full-name', '-z', '--', ...inside]))) differ.add(untrackedDependency);
    }
    return [...pages].map((pagePath: string) => {
      const content = read(pagePath) ?? undefined;
      const { root, cache, getVault, codeContext } = bindingOf(pagePath);
      const vault = getVault();
      const code = codeContext(pagePath);
      const { verdict, units, pending: _pending, sha256: _sha256, ts: _ts, ...status } = gateStatus(root, pagePath, { content, vaultPath: vault, code });
      const missing = verdict || code ? 0 : missingEvidence(root, pagePath, vault, units, cache, content, now);
      const differs = depsOf(pagePath).filter((dependency: string) => differ.has(dependency)).map((dependency: string) => ledgerKey(repoRoot, dependency));
      return { ...status, file: relativeFile(repoRoot, pagePath), verdict: differs.length ? null : verdict, ...(missing && { missing }), ...(differs.length && { differs }) };
    });
  }

  // Issue 72 item 12: how many ids the changed units of a Markdown file cite that this vault does not hold. A doc gated
  // against another vault cites them, and those units cannot pass here until that evidence is rebuilt. Code files are not
  // counted. `cache` lets a caller build the vault's manifest once for many files; `content` (bytes) stands in for the file.
  function missingEvidence(repoRoot: string, filePath: string, vaultPath: string, units?: readonly string[] | null, cache: ManifestCache = {}, content: Buffer | null = null, now: Date = new Date()): number {
    try {
      const abs = resolve(repoRoot, filePath);
      if (codeLang(repoRoot, abs)) return 0;
      const text = (content ?? readFileSync(abs)).toString('utf8');
      const { ranges } = draftCut(text, abs);
      const { cites } = changedCites(text, ranges, units?.length ? units : null);
      const rows = checkCitations(cites, (cache.manifest ??= buildManifest(vaultPath, now)).entries, loadSchema(PLUGIN_ROOT), isoDay(now));
      return new Set(rows.filter((checked: ReturnType<typeof checkCitations>[number]) => checked.status === 'uncovered' && checked.type === 'id').map((checked: ReturnType<typeof checkCitations>[number]) => checked.value)).size;
    } catch { return 0; }
  }

  // gatedFiles's rule for one file (absolute, under repoRoot) whose content `read()` returns, read only for a code.globs
  // match: what gate staged applies to the index.
  function gateRule(repoRoot: string, vaultPath: string, cfg: GateConfig | null | undefined) {
    const workspaces = findWorkspaces(repoRoot, vaultPath);
    return (file: string, read: () => Buffer) => !isSkippedDirectory(dirname(file)) && (
      workspaces.some((ws: string) => match(ws, file, workspace.globs)) || (match(repoRoot, file, cfg?.gates?.globs ?? []) && !isExcluded(repoRoot, file, cfg))
      || (matchesCodePath(repoRoot, file, cfg) && extractCodeLinks(read().toString('utf8'), langFor(extname(file), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol))
    );
  }

  function gatedFiles(repoRoot: string, vaultPath: string, cfg?: GateConfig | null): string[] {
    const inside = insideFileFilter(repoRoot);
    const files = findWorkspaces(repoRoot, vaultPath).flatMap((ws: string) => expandFiles(workspace.globs, ws, isSkippedDirectory)).filter(inside);
    const globs = cfg?.gates?.globs ?? [];
    if (globs.length) files.push(...expandFiles(globs, resolve(repoRoot), isSkippedDirectory).filter(inside).filter((file: string) => !isExcluded(repoRoot, file, cfg)));
    for (const codeFile of codeFiles(cfg, repoRoot, isSkippedDirectory).filter(inside)) {
      if (extractCodeLinks(readFileSync(codeFile, 'utf8'), langFor(extname(codeFile), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol)) files.push(codeFile);
    }
    return [...new Set(files)];
  }

  return {
    changedUnits, codeLang, draftCut, draftDecision, draftReview, draftState, evidenceFor, findWorkspaces, gatedFiles, gateStatus, hasRecordedPass, workingCodeContext,
    hasVerdict, ledgerKey, missingEvidence, passedWith, recordVerdict, referencedImages, referencedScripts,
    renderChangedUnits, stagedGates, taskFile, unitEvidence, unitHashes,
  };
}

const noFiles = (): string[] => [];
const coreSetup: GateSetup = {
  providers: [codeProvider, markdownProvider],
  acceptsLegacyWholePass: () => false,
  files: {
    isSkippedDirectory: noExtraDirectoryExclusion,
    ledgerKeyAlias: (path) => path,
    workspace: { find: noFiles, globs: [] },
  },
  dependencies: {
    referencedImages: noFiles,
    referencedScripts: noFiles,
    taskFile: () => null,
    pageDeps: noFiles,
  },
};
export const coreGate = createGate(coreSetup);
