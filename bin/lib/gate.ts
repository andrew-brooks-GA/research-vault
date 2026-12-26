// Claims-gate ledger: append-only JSONL of reviewer verdicts keyed to a draft's sha256,
// so any edit to the draft invalidates the record. Also derives a draft's evidence list
// from what it cites, and finds the files the gate covers. A code file the binding's
// code.globs name is keyed by linked symbol (spec 15); everything else as before.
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
import { runGit } from './git.ts';
import type { GitOptions } from './git.ts';
import { findProjectConfig, loadProjectConfig } from './projectconfig.ts';
import { resolveVault } from './resolve.ts';
import { assertInsideVault, compareContainment, isInside } from './containment.ts';
import { langFor, codeFiles, extractCodeLinks, codeUnits, codeProvider, checkCodeLinks, worstStatus } from './codelinks.ts';
import { cutDraft } from './gate-format.ts';
import type { CodeLanguage, GateCut, GateFormatProvider, GateRange, GateUnit } from './gate-format.ts';
import { markdownProvider } from './gate-markdown.ts';
import type { MarkdownUnit } from './gate-markdown.ts';
import { isPlainName, screenName, screenText } from './screen.ts';
import { sha256Hex } from './hash.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { isoDay } from './time.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { excerptPrints } from './excerpt.ts';
import type { ExcerptPrints } from './excerpt.ts';
import { isFitScratchPath } from './fit-store.ts';
import { findWorkspaces as findLessonWorkspaces, lessonLedgerKeyAlias, lessonProvider, pageDeps, referencedImages as lessonImages, referencedScripts as lessonScripts, taskFile as lessonTaskFile, WORKSPACE_GATE_FILES } from './lesson-gate.ts';
import { isShortPage, shortProvider } from './short-gate.ts';

type LedgerRow = Record<string, unknown>;
type ConfigReadOptions = NonNullable<Parameters<typeof findProjectConfig>[1]>;
// `vaultPath` is where the excerpts a verdict rests on are looked up; without it such a verdict does not count.
type GateOptions = ConfigReadOptions & { content?: Buffer | null | undefined; vaultPath?: string | undefined };
type ProjectConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type GateConfig = {
  vault?: ProjectConfig['vault'];
  gates?: { globs?: readonly string[] | null | undefined; exclude?: readonly string[] | null | undefined } | null | undefined;
  code?: Pick<NonNullable<ProjectConfig['code']>, 'globs'> & Partial<Pick<NonNullable<ProjectConfig['code']>, 'languages'>> | null;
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
export { lessonProvider, WORKSPACE_GATES } from './lesson-gate.ts';
export { shortProvider } from './short-gate.ts';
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
export type UnitExcerpts = Record<string, Record<string, string>>;
export type RoundFields = { asked?: string[]; supported?: Record<string, KeptSupport>; kept?: string[]; excerpts?: UnitExcerpts };
type GateStatus = { file: string; sha256: string; verdict: unknown; ts: unknown; units: string[]; reviewerChanged?: true; ended?: string[] };
type StagedGate = Pick<GateStatus, 'file' | 'verdict' | 'reviewerChanged' | 'ended'> & { missing?: number; differs?: string[] };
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
  code?: { lang: CodeLanguage; versions: Parameters<typeof checkCodeLinks>[3] } | null | undefined;
  changed?: readonly string[] | null | undefined;
  now?: Date | undefined;
};
type EvidenceEntry = { id: string; type: unknown; status: unknown; stale: boolean; noBody: boolean; excerptOf?: string };
type EvidenceImage = { path: string; sha256: string };
type Evidence = {
  entries: EvidenceEntry[];
  uncovered: Citation[];
  units?: (MarkdownUnit & { status: string })[];
  images?: EvidenceImage[];
};
type RenderEvidenceInput = {
  entries: readonly { id: unknown; type: unknown; status: unknown; stale: unknown; noBody: unknown }[];
  uncovered: readonly { value: unknown; type?: unknown }[];
  images?: readonly EvidenceImage[] | undefined;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const LEDGER_FILENAME: '.research-vault-ledger.jsonl' = '.research-vault-ledger.jsonl';
export const VERDICTS: readonly unknown[] = ['PASS', 'FAIL-as-sent', 'MERIT'];
const SATISFIES = new Set(['PASS', 'MERIT']);
const REVIEWER_FILE = join(PLUGIN_ROOT, 'agents', 'claims-reviewer.md');
const RUN_REVIEWER_FILE = join(PLUGIN_ROOT, 'agents', 'run-reviewer.md');

// The reviewer is the agent file: its frontmatter pins the model and effort, its body is the
// procedure. Its hash goes into every row (spec 18 D3); null when the file is not shipped.
const hashReviewer = (file: string) => existsSync(file) ? contentHash(readFileSync(file)) : null;
export function reviewerHash(): string | null { return hashReviewer(REVIEWER_FILE); }
export function runReviewerHash(): string | null { return hashReviewer(RUN_REVIEWER_FILE); }
const reviewers = () => [reviewerHash(), runReviewerHash()];
const knownReviewer = (value: unknown, hashes: (string | null)[]) => value == null || hashes.some(hash => hash === value);

const passing = (verdict: unknown) => typeof verdict === 'string' && SATISFIES.has(verdict);
// A row counts for a file while its verdict passes and the reviewer that gave it is the one
// installed; a row written before the reviewer field keeps standing.
const isPassingRow = (row: LedgerRow, file: string, hashes: (string | null)[]) =>
  row.event === 'claims' && row.file === file && passing(row.verdict) && knownReviewer(row.reviewer, hashes) && (row.excerpts === undefined || isExcerptMap(row.excerpts));

const isExcerptMap = (value: unknown): value is UnitExcerpts => isRecord(value) && Object.values(value).every((held: unknown) => isRecord(held) && Object.values(held).every((print: unknown) => typeof print === 'string'));

// The units of a passing row whose verdict has ended, each with the excerpts it rested on that are not what they were:
// the text one was cut from changed, its entry or itself is gone or superseded, or it was cut again under its id. A row
// that names no excerpts, as every row of the run reviewer, has none.
function endedUnits(row: LedgerRow, print: ExcerptPrints): Map<string, string[]> {
  const ended = new Map<string, string[]>();
  for (const [unit, held] of Object.entries(isExcerptMap(row.excerpts) ? row.excerpts : {})) {
    const fallen = Object.entries(held).filter(([id, was]: [string, string]) => print(id) !== was).map(([id]: [string, string]) => id);
    if (fallen.length) ended.set(unit, fallen);
  }
  return ended;
}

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
function readLedger(repoRoot: string, append?: string): string {
  const ledger = join(repoRoot, LEDGER_FILENAME);
  const stat = lstatSync(ledger, { throwIfNoEntry: false });
  if (stat) checkLedgerFile(ledger, stat);
  assertInsideVault(repoRoot, ledger);
  if (!stat && append === undefined) return '';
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

export function ledgerRows(repoRoot: string): LedgerRow[] {
  return readLedger(repoRoot).split('\n').filter(Boolean).flatMap((line: string) => {
    try {
      const row = parseJson(line);
      return isRecord(row) ? [row] : [];
    } catch { return []; }
  });
}

export function appendLedgerRow(repoRoot: string, row: LedgerRow): void {
  readLedger(repoRoot, JSON.stringify(row) + '\n');
}

function draftStateFor(content: Buffer, cut: GateCut): DraftState {
  const state = { sha256: contentHash(content), units: hashUnits(cut.units) };
  return { ...state, reviewHash: contentHash(JSON.stringify(state)) };
}

const BODY_TYPES = new Set<unknown>(['source', 'note']);

// The citations of a Markdown draft or a short page inside the `changed` units' line ranges. A changed row with none takes
// its section's, from the section's lines outside rows. A changed unit with none, or no changed unit,
// gives the whole file's: the list is never empty for want of a citation in range. A short page's `rest` (its head
// and the markup between the steps) with none adds nothing beside a changed step, and alone gives the whole page's.
function changedCites(text: string, ranges: readonly GateRange[], changed: readonly string[] | null) {
  const all = extractCitations(text);
  if (!changed || !ranges.length) return all;
  const lines = text.split(/\r?\n/);
  const rowLines = new Set(ranges.filter(range => range.row).map(row => row.start));
  const cut = (range: GateRange, rows: boolean) => extractCitations(lines.slice(range.start - 1, range.end).filter((_: string, lineOffset: number) => rows || !rowLines.has(range.start + lineOffset)).join('\n'));
  const out: Citation[] = [];
  for (const changedRange of ranges.filter(candidate => changed.includes(candidate.unit))) {
    let cites = cut(changedRange, true);
    if (!cites.length && changedRange.row) {
      const section = ranges.find(candidate => !candidate.row && candidate.start <= changedRange.start && changedRange.end <= candidate.end);
      if (!section) throw new Error('changedCites: expected a section for the table row');
      cites = cut(section, false);
    }
    if (!cites.length && changedRange.skippedWhenUncited) continue;
    if (!cites.length) return all;
    out.push(...cites);
  }
  return out.length ? out : all;
}

// The vault as an evidence list is derived from it on one day.
function vaultReader(vaultPath: string, now: Date) {
  const manifest = buildManifest(vaultPath, now);
  const byId = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry]));
  const day = isoDay(now);
  const schema = loadSchema(PLUGIN_ROOT);
  const stale = new Set(listStale(vaultPath, { manifest, now: day }).map((staleRow: ReturnType<typeof listStale>[number]) => staleRow.id));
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
    for (const noteEntry of [...hit.values()]) {
      if (noteEntry.type !== 'note') continue;
      for (const id of noteEntry.sources || []) {
        const cited = byId.get(id);
        const source = cited?.excerpt_of && !hit.has(id) ? byId.get(cited.excerpt_of) : cited;
        if (source) hit.set(source.id, source);
      }
    }
    return { hit, uncovered };
  };
  return { manifest, schema, day, stale, list };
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
  function codeLang(repoRoot: string, filePath: string, opts?: ConfigReadOptions | null): { cfg: ProjectConfig | null; lang: CodeLanguage } | null {
    const hit = loadProjectConfig(resolve(repoRoot), { ...opts, schema: loadSchema(PLUGIN_ROOT) });
    const cfg = hit && dirname(hit.path) === resolve(repoRoot) ? hit.config : null;
    const abs = resolve(repoRoot, filePath);
    // ponytail: expands code.globs per call; switch to path.matchesGlob if large repos make this slow.
    return codeFiles(cfg, repoRoot, isSkippedDirectory).includes(abs) ? { cfg, lang: langFor(extname(abs), cfg) } : null;
  }

  function hasRecordedPass(repoRoot: string, filePath: string, sha256: string, run: string, reviewer: string): boolean {
    const file = ledgerKey(repoRoot, filePath);
    return ledgerRows(repoRoot).some(row =>
      isPassingRow(row, file, [reviewer]) && row.sha256 === sha256 && row.run === run && row.reviewer === reviewer);
  }

  // Units of the draft's current content that no PASS or MERIT row for this file has covered,
  // by unit id: the reviewer's worklist after an edit. `opts.content` (bytes) stands in for the file on disk.
  function changedUnits(repoRoot: string, filePath: string, opts?: GateOptions | null): string[] {
    const page = resolve(repoRoot, filePath);
    const content = opts?.content ?? readFileSync(page);
    const cut = draftCut(content, page, codeLang(repoRoot, filePath, opts)?.lang);
    return pendingUnitNames(repoRoot, page, content, cut.units, reviewers(), opts?.vaultPath);
  }

  function pendingUnitNames(repoRoot: string, page: string, content: Buffer, units: readonly GateUnit[], reviewerHashes: (string | null)[], vaultPath: string | undefined): string[] {
    const unitHashesById = hashUnits(units);
    const file = ledgerKey(repoRoot, page);
    const covered = new Set<unknown>();
    // A unit whose own verdict ended is not covered by another unit of the same text, only by a standing row of its own.
    const standing = new Set<string>(), fallen = new Set<string>();
    const pair = (unit: string, unitHash: unknown) => `${unit}\0${String(unitHash)}`;
    const print = excerptPrints(vaultPath);
    const sha256 = contentHash(content);
    for (const row of ledgerRows(repoRoot)) {
      if (!isPassingRow(row, file, reviewerHashes)) continue;
      const hashes = row.units;
      const ended = endedUnits(row, print);
      // A short page passed as one unit, before its steps were units, keeps that verdict while its bytes are the same.
      if (row.sha256 === sha256 && !ended.size && acceptsLegacyWholePass(page) && isRecord(hashes) && Object.keys(hashes).join() === 'all') return [];
      // Array values can also cover a hash. A string's enumerable values are single characters.
      if (isRecord(hashes) || Array.isArray(hashes)) {
        for (const [unit, coveredHash] of Object.entries<unknown>(hashes)) {
          if (ended.has(unit)) { fallen.add(pair(unit, coveredHash)); continue; }
          covered.add(coveredHash);
          standing.add(pair(unit, coveredHash));
        }
      }
    }
    const shipped = new Set(units.filter(unit => unit.shipped).map(unit => unit.id));
    const open = (id: string, unitHash: string) => !covered.has(unitHash) || (fallen.has(pair(id, unitHash)) && !standing.has(pair(id, unitHash)));
    return Object.entries(unitHashesById).filter(([id, unitHash]) => open(id, unitHash) && !shipped.has(id)).map(([id]) => id);
  }

  // The excerpts the last standing passing row that covers a unit names for it: a row of that unit, or else of another with
  // the same text.
  function passedWith(repoRoot: string, filePath: string, unitId: string, unitHash: string, print: ExcerptPrints): Record<string, string> {
    const file = ledgerKey(repoRoot, filePath);
    const passed = ledgerRows(repoRoot).filter((row: LedgerRow) => isPassingRow(row, file, reviewers())).reverse().flatMap((row: LedgerRow) => {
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
      const marked = pendingUnitNames(repoRoot, page, content, cut.units, reviewers(), undefined).filter((unit) => !isPlainName(unit));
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

  // `opts.content` (bytes) is judged in place of the file on disk; files beside it are read from disk.
  function gateStatus(repoRoot: string, filePath: string, opts?: GateOptions | null): GateStatus {
    const page = resolve(repoRoot, filePath);
    const file = ledgerKey(repoRoot, filePath);
    const content = opts?.content ?? readFileSync(page);
    const sha256 = contentHash(content);
    const rows = ledgerRows(repoRoot);
    const hashes = reviewers();
    const print = excerptPrints(opts?.vaultPath);
    const hit = rows.findLast((row: LedgerRow) => isPassingRow(row, file, hashes) && row.sha256 === sha256 && !endedUnits(row, print).size);
    const cut = draftCut(content, page, codeLang(repoRoot, filePath, opts)?.lang);
    const pending = pendingUnitNames(repoRoot, page, content, cut.units, hashes, opts?.vaultPath);
    const pendingIds = new Set(pending);
    // Pending units can invalidate an exact pass even when the draft's own bytes are unchanged.
    const hitUnits = hit?.units;
    if (hit && !cut.units.some(({ id, invalidatesExactPass }) => pendingIds.has(id) &&
      (invalidatesExactPass === 'always' || (invalidatesExactPass === 'whenPreviouslyHashed' && isRecord(hitUnits) && hitUnits[id])))) {
      return { file, sha256, verdict: hit.verdict, ts: hit.ts, units: [] };
    }
    // No row for these exact bytes: the draft still passes when every unit of it was passed in some row.
    if (pending.length) {
      // Say why a file covered yesterday is not today: a passing row exists, from another reviewer.
      const reviewerChanged = rows.some((row: LedgerRow) => row.event === 'claims' && row.file === file && passing(row.verdict) && !knownReviewer(row.reviewer, hashes));
      // Or because what it rested on changed: the excerpts that ended the verdict of a unit now open.
      const ended = rows.filter((row: LedgerRow) => isPassingRow(row, file, hashes)).flatMap((row: LedgerRow) => [...endedUnits(row, print)].filter(([unit]: [string, string[]]) => pendingIds.has(unit)).flatMap(([, ids]: [string, string[]]) => ids));
      return { file, sha256, verdict: null, ts: null, units: pending, ...(reviewerChanged && { reviewerChanged }), ...(ended.length && { ended: [...new Set(ended)] }) };
    }
    const last = rows.findLast((row: LedgerRow) => isPassingRow(row, file, hashes) && row.units);
    return { file, sha256, verdict: last ? `${last.verdict} (by unit)` : null, ts: last?.ts ?? null, units: [] };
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
        const { hit, uncovered } = list([...changedCites(text, ranges, units), ...extra.map((value: string): Citation => ({ type: 'id', value }))], extractCitations(text));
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
  // `changed` (unit names, from `gate evidence --changed`) narrows the citations of a Markdown draft or a short page (changedCites).
  function evidenceFor(draftPath: string, vaultPath: string, { extra = [], code = null, changed = null, now = new Date() }: EvidenceOptions = {}): Evidence {
    if (compareContainment(vaultPath, draftPath, undefined, null)) assertInsideVault(vaultPath, draftPath);
    const text = readFileSync(draftPath, 'utf8');
    const links = code ? extractCodeLinks(text, code.lang) : null;
    const cut = code ? null : draftCut(text, draftPath);
    const cites: Citation[] = [...(links ? links.map((link: ReturnType<typeof extractCodeLinks>[number]): Citation => ({ type: 'id', value: link.id })) : changedCites(text, cut?.ranges ?? [], changed)), ...extra.map((value: string): Citation => ({ type: 'id', value }))];
    const { manifest, schema, day, stale, list } = vaultReader(vaultPath, now);
    const { hit, uncovered } = list(cites, links ? cites : extractCitations(text));
    // A verdict ends with the excerpts it rests on, so the draft has to name them.
    const unnamed = extra.find((id: string) => hit.get(id)?.excerpt_of);
    if (unnamed !== undefined) throw new Error(`${screenText(unnamed)} is an excerpt: cite it in the draft and not with --extra`);
    const bodies = new Map<string, string>();
    for (const abs of walkEntries(vaultPath)) {
      const { id, body } = readEntry(abs);
      if (hit.has(id)) bodies.set(id, bodyText(body));
    }
    const entries = [...hit.values()].sort((left: ManifestEntry, right: ManifestEntry) => left.id.localeCompare(right.id)).map((entry: ManifestEntry) => ({
      id: entry.id, type: entry.type, status: entry.status, stale: stale.has(entry.id),
      noBody: BODY_TYPES.has(entry.type) && (bodies.get(entry.id) ?? '').length < MIN_BODY_CHARS,
      ...(entry.excerpt_of && { excerptOf: entry.excerpt_of }),
    }));
    const out: Evidence = { entries, uncovered };
    if (code && links) {
      const rows = checkCodeLinks(links, manifest.entries, schema, code.versions, day);
      out.units = codeUnits(text, code.lang).map((codeUnit: ReturnType<typeof codeUnits>[number]) => ({
        unit: codeUnit.unit, start: codeUnit.start, end: codeUnit.end, status: worstStatus(rows.filter((_r: ReturnType<typeof checkCodeLinks>[number], i: number) => {
          const link = links[i];
          if (!link) throw new Error('evidenceFor: expected a link for the code check row');
          return link.declLine === codeUnit.declLine;
        })),
      }));
    } else if (cut?.evidenceImages) {
      out.images = cut.evidenceImages.map(({ path, bytes }) => ({ path, sha256: contentHash(bytes) }));
    } else if (cut?.ranges.length) {
      out.units = cut.ranges.map(range => ({ ...evidenceRange(range), status: 'prose' }));
    }
    return out;
  }

  function renderChangedUnits(repoRoot: string, filePath: string, changed: readonly string[], units?: Evidence['units']): string {
    let out = `changed units: ${changed.map(screenName).join(', ') || 'none'}\n`;
    for (const evidenceUnit of units ?? []) if (changed.includes(evidenceUnit.unit)) out += `unit ${screenName(evidenceUnit.unit)} ${screenName(ledgerKey(repoRoot, filePath))}:${evidenceUnit.start}-${evidenceUnit.end} ${screenText(evidenceUnit.status, DISPLAY_MAX)}\n`;
    return out;
  }

  function findWorkspaces(repoRoot: string, vaultPath: string): string[] {
    return workspace.find(repoRoot, vaultPath, isSkippedDirectory);
  }

  // Staged files that are gated, chosen by gateRule from their paths and index content (a clean one on disk only when it
  // is a regular file after any link is followed, as expandFiles finds it), each with the verdict for its
  // staged content by gateStatus's rule. A file git reports clean is judged by its working copy, the bytes gate record
  // hashed; one whose working copy differs or is gone, by the index blob as a checkout would write it (cat-file
  // --filters), so a changed file under a line-ending, ident or filter rule is judged in that checkout form. A gated
  // page not staged is judged when its content, read the same way, references a staged image, script or requirements
  // file (pageDeps, present or not). A page whose images, scripts or requirements file differ between the index and
  // the working tree, an untracked one included, has no verdict and names them in `differs`; otherwise those files are
  // read from disk. Throws when git cannot be inspected or a staged blob cannot be read.
  // Each file is judged by its nearest binding (globs, vault and ledger), as `gate status` finds it, and by the one passed
  // in, found from cwd, when it has none above it. A nearest binding that cannot be read, or whose vault is refused, throws.
  // `flag` is --vault, which names the vault for every binding. Paths are printed relative to bindingRoot.
  // The index is the one git finds from cwd, so a worktree that inherits the binding above it is
  // judged by its own index and the binding's globs matched at its own top; the ledger key stays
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
    const read = (filePath: string) => {
      if (dirty.has(filePath) || !existsSync(filePath)) return blob(filePath);
      try { return readFileSync(filePath); } catch { return null; }
    };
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
    const bind = (root: string, vault: string, config: GateConfig | null | undefined) => {
      const cache: ManifestCache = {};
      return { root, vault, cache, gates: gateRule(isInside(top, root) ? root : top, vault, config) };
    };
    const fallback = bind(repoRoot, vaultPath, cfg);
    const bindings = new Map([[repoRoot, fallback]]);
    const bindingOf = (filePath: string) => {
      // Only the path is wanted here: the binding is read below, where an error can name it.
      const found = findProjectConfig(dirname(filePath), { readFileSync: () => '' });
      if (!found) return fallback;
      const root = dirname(found.path);
      const known = bindings.get(root);
      if (known) return known;
      const schema = loadSchema(PLUGIN_ROOT);
      let config;
      try { config = loadProjectConfig(root, { schema })?.config; } catch (err) {
        throw new Error(`${screenName(found.path)}: ${err instanceof Error ? err.message : err}`);
      }
      const binding = bind(root, resolveVault({ flag, cwd: root }).path, config);
      bindings.set(root, binding);
      return binding;
    };
    const gates = (filePath: string, content: () => Buffer) => bindingOf(filePath).gates(filePath, content);
    const own = [...staged].filter((stagedFile: string) => (dirty.has(stagedFile) || !existsSync(stagedFile) || statSync(stagedFile).isFile()) && gates(stagedFile, () => blob(stagedFile)));
    // Only an HTML page references an image, a script or a requirements file. The pages are those git tracks, since nothing
    // of an untracked one is committed; one that differs or is gone is read from the index, and one a sparse checkout
    // leaves out is passed over. The globs are matched before the page is read. A binding that cannot be used stops the
    // command only when a page under it references something staged, so it stops no unrelated commit.
    const tracked = staged.size ? paths(git(['ls-files', '--full-name', '-z', '--', top])) : [];
    const isGated = (pagePath: string) => gates(pagePath, () => read(pagePath) ?? Buffer.alloc(0));
    const mayBeGated = (pagePath: string) => { try { return isGated(pagePath); } catch { return true; } };
    const others = tracked.filter((pagePath: string) => extname(pagePath) === '.html' && !staged.has(pagePath) && (dirty.has(pagePath) || existsSync(pagePath) && statSync(pagePath).isFile())
      && mayBeGated(pagePath) && depsOf(pagePath).some((dependency: string) => staged.has(dependency)) && isGated(pagePath));
    const pages = [...own, ...others];
    const all = [...new Set(pages.flatMap(depsOf))];
    const inside = all.filter((dependency: string) => !/^\.\.(\/|$)/.test(relativeFile(top, dependency)));
    // A file outside the repository cannot be staged: it differs when it exists.
    const differ = new Set(all.filter((dependency: string) => !inside.includes(dependency) && existsSync(dependency)));
    if (inside.length) {
      for (const dirtyDependency of paths(git(['diff', '--name-only', '-z', '--', ...inside]))) differ.add(dirtyDependency);
      for (const untrackedDependency of paths(git(['ls-files', '--others', '--full-name', '-z', '--', ...inside]))) differ.add(untrackedDependency);
    }
    return pages.map((pagePath: string) => {
      const content = read(pagePath) ?? undefined;
      const { root, vault, cache } = bindingOf(pagePath);
      const { verdict, reviewerChanged, ended, units } = gateStatus(root, pagePath, { content, vaultPath: vault });
      const missing = verdict ? 0 : missingEvidence(root, pagePath, vault, units, cache, content, now);
      const differs = depsOf(pagePath).filter((dependency: string) => differ.has(dependency)).map((dependency: string) => ledgerKey(repoRoot, dependency));
      return { file: relativeFile(repoRoot, pagePath), verdict: differs.length ? null : verdict, ...(reviewerChanged && { reviewerChanged }), ...(ended && { ended }), ...(missing && { missing }), ...(differs.length && { differs }) };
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
      const cites = changedCites(text, ranges, units?.length ? units : null);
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
      || (!!cfg?.code && match(repoRoot, file, cfg.code.globs) && extractCodeLinks(read().toString('utf8'), langFor(extname(file), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol))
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
    changedUnits, codeLang, draftState, evidenceFor, findWorkspaces, gatedFiles, gateStatus, hasRecordedPass,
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

// Try code, long lesson, short lesson and Markdown in that order. Short paths without
// steps use the whole-draft fallback.
const teachingMarkdownProvider: GateFormatProvider = (draft) =>
  draft.page && isShortPage(draft.page) ? undefined : markdownProvider(draft);

export const teachingSetup: GateSetup = {
  providers: [codeProvider, lessonProvider, shortProvider, teachingMarkdownProvider],
  acceptsLegacyWholePass: isShortPage,
  files: {
    isSkippedDirectory: isFitScratchPath,
    ledgerKeyAlias: lessonLedgerKeyAlias,
    workspace: { find: findLessonWorkspaces, globs: WORKSPACE_GATE_FILES },
  },
  dependencies: {
    referencedImages: lessonImages,
    referencedScripts: lessonScripts,
    taskFile: lessonTaskFile,
    pageDeps,
  },
};

// Temporary teaching delegation until the importers switch to a gate instance.
export const {
  changedUnits, codeLang, draftState, evidenceFor, findWorkspaces, gatedFiles, gateStatus, hasRecordedPass,
  hasVerdict, ledgerKey, missingEvidence, passedWith, recordVerdict, referencedImages, referencedScripts,
  renderChangedUnits, stagedGates, taskFile, unitEvidence, unitHashes,
} = createGate(teachingSetup);
