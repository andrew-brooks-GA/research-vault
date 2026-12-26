// Claims-gate ledger: append-only JSONL of reviewer verdicts keyed to a draft's sha256,
// so any edit to the draft invalidates the record. Also derives a draft's evidence list
// from what it cites, and finds the files the gate covers. A code file the binding's
// code.globs name is keyed by linked symbol (spec 15); everything else as before.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, appendFileSync, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { join, resolve, relative, dirname, extname, basename, isAbsolute, matchesGlob, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCitations, extractCitations } from './citations.ts';
import { buildManifest } from './manifest.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { listStale } from './stale.ts';
import { loadSchema } from './schema.ts';
import { SKIP_DIRS, expandFiles, insideFileFilter } from './files.ts';
import { isFitScratchPath } from './fit-store.ts';
import { runGit } from './git.ts';
import type { GitOptions } from './git.ts';
import { imageTarget, STATIC_DIRS } from './serve-file.ts';
import { parseBlocks, blockSpans, imgAttr, DRAFTS_DIR, LESSONS_DIR, isLessonWorkspace, lessonPage, lessonNumberOf, lessonShape, publishedPagePath, taskRequirementsBlock } from './lesson-format.ts';
import { TASK_REQUIREMENTS_FILE } from './task-requirements.ts';
import { SHORT_DIR, isShortPage, shortSteps } from './short-lesson.ts';
import type { ShortStep } from './short-lesson.ts';
import { findProjectConfig, loadProjectConfig } from './projectconfig.ts';
import { resolveVault } from './resolve.ts';
import { assertInsideVault, compareContainment, isInside } from './containment.ts';
import { langFor, codeFiles, extractCodeLinks, codeUnits, codeUnitHashes, checkCodeLinks, worstStatus } from './codelinks.ts';
import { isPlainName, screenName, screenText } from './screen.ts';
import { sha256Hex } from './hash.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { isoDay } from './time.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { excerptPrints } from './excerpt.ts';
import type { ExcerptPrints } from './excerpt.ts';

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
type CodeLanguage = ReturnType<typeof langFor>;
type UnitStart = { unit: string; start: number };
type MarkdownUnit = UnitStart & { end: number; row?: true };
export type UnitRange = Readonly<MarkdownUnit>;
type UnitHashes = Record<string, string>;
type RemovedSpan = { start: number; end: number; replacement: string };
type ImageRef = { shipped: boolean; src: string; markup: string; path: string; file: string; ok: boolean; body: Buffer | null };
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
const UNIT_SLUG_MAX_CHARS = 40;
const UNIT_SUFFIX_START = 2;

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

export function ledgerKey(repoRoot: string, filePath: string): string {
  return relativeFile(repoRoot, publishedPagePath(resolve(repoRoot, filePath)));
}

// Markdown sections: one unit per ATX heading, `sec:<slug>`, from the heading line to the line before
// the next heading (headings inside fenced code are text); what precedes the first heading is
// `sec:preamble`. A document with no heading has no sections. Line numbers are 1-based.
// Each data row of a table (the `|` lines after a `|---|` separator) is its own unit,
// `sec:<slug>/<first-cell slug>` with `row: true`, listed after its section, so a one-row edit reopens
// that row only; the header and separator stay in the section.
export const HEADING_RE: RegExp = /^#{1,6}\s+(.+?)\s*#*\s*$/;
export const TABLE_SEP_RE: RegExp = /^\s*\|[\s:|-]*-[\s:|-]*$/;
const slugOf = (text: string) => text.toLowerCase().replace(/`/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, UNIT_SLUG_MAX_CHARS) || 'untitled';
export function mdUnits(text: string): MarkdownUnit[] {
  const lines = text.split(/\r?\n/);
  const out: MarkdownUnit[] = [];
  let fence = false, table = false, cur: UnitStart | null = null, rows: MarkdownUnit[] = [];
  const unitCounts = new Map<string, number>();
  const freeUnitName = (name: string) => {
    const count = unitCounts.get(name) ?? 0;
    unitCounts.set(name, count + 1);
    return name + '#'.repeat(count);
  };
  const close = (end: number) => {
    // Trailing blank lines belong to no section.
    while (cur && end >= cur.start) {
      const line = lines[end - 1];
      if (line === undefined) throw new Error('mdUnits: expected a section line');
      if (line.trim()) break;
      end--;
    }
    if (cur && end >= cur.start) {
      if (!unitCounts.has(cur.unit)) unitCounts.set(cur.unit, 1); // The synthetic preamble.
      out.push({ ...cur, end });
    }
    out.push(...rows);
    cur = null; rows = [];
  };
  lines.forEach((line: string, lineIndex: number) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const headingMatch = !fence && HEADING_RE.exec(line);
    if (!headingMatch) {
      if (!cur) cur = { unit: 'sec:preamble', start: lineIndex + 1 };
      const pipe = !fence && /^\s*\|/.test(line);
      if (pipe && table) {
        const cell = line.split(/(?<!\\)\|/)[1];
        if (cell === undefined) throw new Error('mdUnits: expected a table cell');
        rows.push({ unit: freeUnitName(`${cur.unit}/${slugOf(cell)}`), start: lineIndex + 1, end: lineIndex + 1, row: true });
      }
      else table = pipe && TABLE_SEP_RE.test(line) && /^\s*\|/.test(lines[lineIndex - 1] ?? '');
      return;
    }
    close(lineIndex);
    table = false;
    const heading = headingMatch[1];
    if (heading === undefined) throw new Error('mdUnits: expected a heading capture');
    cur = { unit: freeUnitName(`sec:${slugOf(heading)}`), start: lineIndex + 1 };
  });
  close(lines.length);
  return out.some((markdownUnit: MarkdownUnit) => markdownUnit.unit !== 'sec:preamble' && !markdownUnit.row) ? out : [];
}

// Block pages cover every raw text position: each removed span is hashed by its unit;
// all remaining text and a NUL separator per removed span are hashed by `rest`. NUL is not
// valid HTML text. Parsed quiz scripts alone are canonicalized: item values keep their
// existing JSON.stringify hashes, and rest holds all other keys and the item count.
// Changes discarded by JSON.parse/JSON.stringify (such as whitespace) are exempt.
// Claim units of a draft, each hashed on its own: for a lesson, every data-block (the fact block
// per <p>, the quiz per item), so a verdict carries over to the units an edit did not touch.
// A lesson or reference page's <img> tags that are also units, `img:<src>` as written, hashed over the enclosing <figure>
// (the tag itself outside one) and the file's bytes, so a pixel change reopens it alone and a caption or alt change also
// reopens the data-block holding the figure (for a fact block, the paragraph holding it; none for a figure between fact paragraphs);
// a missing file hashes differently from a present one. Given the page's path, so src can be resolved as the image lint does.
// The `task` or `step` block of a checked task includes the requirements file's bytes in its unit hash.
// With a language, one `sym:<name>` unit per linked declaration; a Markdown draft without data-block
// elements is one unit per heading section and per table row (mdUnits); a short lesson page is one unit per step and
// `rest` (stepUnits); anything else, or a code file without an attached link, is one unit, "all". A page whose path ends in .md is never cut as a lesson (pageBlocks).
export function unitHashes(content: string | Buffer, lang: CodeLanguage | null = null, page: string | null = null): UnitHashes {
  const html = typeof content === 'string' ? content : content.toString('utf8');
  if (lang) {
    const code = codeUnitHashes(html, lang);
    if (Object.keys(code).length) return code;
  }
  const units: UnitHashes = {};
  const blocks = pageBlocks(html, page);
  if (!blocks.size) {
    const steps = page && isShortPage(page) ? stepUnits(html) : [];
    if (steps.length) return stepHashes(html, steps);
    const lines = html.split(/\r?\n/);
    const md = proseUnits(html, page);
    const rowLines = new Set(md.filter((unit: MarkdownUnit) => unit.row).map((row: MarkdownUnit) => row.start));
    // A section hashes without its table rows, so a row edit leaves the section's hash as it was.
    for (const markdownUnit of md) units[markdownUnit.unit] = contentHash(lines.slice(markdownUnit.start - 1, markdownUnit.end).filter((_: string, lineOffset: number) => markdownUnit.row || !rowLines.has(markdownUnit.start + lineOffset)).join('\n'));
    return Object.keys(units).length ? units : { all: contentHash(html) };
  }
  const task = page && taskFile(page);
  const requirementsBlock = taskRequirementsBlock(lessonShape(html));
  const spans = blockSpans(html);
  const names = new Set(spans.map((span: ReturnType<typeof blockSpans>[number]) => span.name));
  const seen = new Set<string>();
  const removed: RemovedSpan[] = [];
  // Reserve real names before assigning suffixes: note#2 can itself be a real name.
  // rest is the residual; __proto__ cannot be assigned as an own property of units.
  const unique = (base: string, repeated: boolean = false) => {
    let name = repeated ? base + `#${UNIT_SUFFIX_START}` : base, suffix = repeated ? UNIT_SUFFIX_START + 1 : UNIT_SUFFIX_START;
    while (name === 'rest' || name === '__proto__' || Object.hasOwn(units, name) || (name !== base && names.has(name))) name = base + '#' + suffix++;
    return name;
  };
  for (const { name, html: inner, start, end } of spans) {
    const repeated = seen.has(name);
    seen.add(name);
    const cover = (spanStart: number, spanEnd: number, replacement: string = '\0') => removed.push({ start: spanStart, end: spanEnd, replacement });
    if (name === 'fact' && !repeated) {
      const paragraphs = [...inner.matchAll(/<p\b[^>]*>[\s\S]*?<\/p>/gi)];
      paragraphs.forEach((pm: RegExpExecArray, i: number) => {
        units[unique(`fact:${i}`)] = contentHash(pm[0]);
        cover(start + pm.index, start + pm.index + pm[0].length);
      });
      if (!paragraphs.length) { units[unique(name)] = contentHash(inner); cover(start, end); }
    } else if (name === 'quiz' && !repeated) {
      const script = /<script\b[^>]*\bdata-quiz\b[^>]*>([\s\S]*?)<\/script>/i.exec(inner);
      const scriptText = script?.[1];
      let quiz = null;
      try { quiz = parseJson(scriptText ?? 'null'); } catch { /* the whole block is a unit */ }
      if (script && scriptText !== undefined && isRecord(quiz) && Array.isArray(quiz.items)) {
        quiz.items.forEach((it: unknown, i: number) => { units[unique(`quiz:${i}`)] = contentHash(JSON.stringify(it)); });
        const offset = start + script.index + script[0].indexOf('>') + 1;
        cover(offset, offset + scriptText.length, '\0' + JSON.stringify({ ...quiz, items: quiz.items.map(() => null) }) + '\0');
      } else { units[unique(name)] = contentHash(inner); cover(start, end); }
    } else {
      units[unique(name, repeated)] = name === requirementsBlock && task
        ? contentHash(Buffer.concat([Buffer.from(inner + '\0'), readFileSync(task)])) : contentHash(inner);
      cover(start, end);
    }
  }
  // Only remove spans whose raw bytes were hashed (or canonical quiz text). Merge overlaps
  // from nested blocks; an enclosing raw unit already covers anything it contains.
  let rest = '', offset = 0;
  for (const span of removed.sort((left: RemovedSpan, right: RemovedSpan) => left.start - right.start || right.end - left.end)) {
    if (span.start < offset) continue;
    rest += html.slice(offset, span.start) + span.replacement;
    offset = span.end;
  }
  units.rest = contentHash('rest\0' + rest + html.slice(offset));
  if (page) {
    for (const script of imageRefs(html, page, { scripts: true })) {
      units[unique(`script:${script.src}`)] = scriptHash(script);
    }
    for (const im of imageRefs(html, page)) {
      let name = `img:${im.src}`;
      while (name === '__proto__' || Object.hasOwn(units, name)) name += '#';
      units[name] = contentHash(Buffer.concat([Buffer.from(im.markup + '\0'), im.body ? Buffer.concat([Buffer.from('f'), im.body]) : Buffer.from('m')]));
    }
  }
  return units;
}

// A page's data-block elements, none for a Markdown file: what it quotes in a code span or fence is not its own block.
const pageBlocks = (text: string, page: string | null) => (page && extname(page) === '.md' ? new Map<string, unknown>() : parseBlocks(text));
// The heading sections of a draft, or the steps of a short lesson page, which has no other: a line of a command that
// starts with # is not a heading.
const proseUnits = (text: string, page: string | null): MarkdownUnit[] => (page && isShortPage(page) ? stepRanges(text) : mdUnits(text));

// A short page's steps under the name of a heading section, `sec:<slug of the step's heading>`, which the reviewer
// finds by the line range on its `unit` line; a repeated name gets one more `#`, as in mdUnits.
const REST_UNIT = 'rest';
function stepUnits(html: string): (ShortStep & { unit: string })[] {
  const seen = new Map<string, number>();
  return shortSteps(html).map((step: ShortStep) => {
    const name = `sec:${slugOf(step.heading)}`;
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return { ...step, unit: name + '#'.repeat(count) };
  });
}

// A step is hashed with its place among the steps and what the steps before it hold that it builds on (shortSteps), so
// a changed command or definition reopens the steps after it. `rest` holds every byte outside the steps.
function stepHashes(html: string, steps: readonly (ShortStep & { unit: string })[]): UnitHashes {
  const units: UnitHashes = {};
  let rest = '', offset = 0;
  steps.forEach(({ unit, start, end, premises }: ShortStep & { unit: string }, place: number) => {
    units[unit] = contentHash(JSON.stringify([place, premises, html.slice(start, end)]));
    rest += html.slice(offset, start) + '\0';
    offset = end;
  });
  units[REST_UNIT] = contentHash('rest\0' + rest + html.slice(offset));
  return units;
}

// The line ranges of a short page's units: one for each step, and one for each stretch of `rest` that is not blank.
function stepRanges(html: string): MarkdownUnit[] {
  const steps = stepUnits(html);
  const lineAt = (offset: number) => html.slice(0, offset).split('\n').length;
  const ranges: MarkdownUnit[] = [];
  const addRest = (from: number, to: number) => {
    const between = html.slice(from, to);
    if (between.trim()) ranges.push({ unit: REST_UNIT, start: lineAt(from + between.search(/\S/)), end: lineAt(from + between.trimEnd().length) });
  };
  let offset = 0;
  for (const { unit, start, end } of steps) {
    addRest(offset, start);
    ranges.push({ unit, start: lineAt(start), end: lineAt(end) });
    offset = end;
  }
  if (steps.length) addRest(offset, html.length);
  return ranges;
}

// The workspace is the nearest directory above the page that holds MISSION.md, else the page's grandparent.
function workspaceOf(page: string) {
  for (let dir = dirname(page); dirname(dir) !== dir; dir = dirname(dir)) if (existsSync(join(dir, 'MISSION.md'))) return dir;
  return dirname(dirname(page));
}

// What the gate treats as an image file; any other target of an <img> (a lesson, a text file) counts as no file.
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp']);

// Each <img> of the page that has a src (a tag named in prose has none): its src, its figure markup, and
// imageTarget's workspace-relative path with the bytes read from disk (body null when the target is no image file).
// Scripts use the same resolution and containment, without the image extension filter; URLs are excluded before resolution.
function imageRefs(html: string, page: string, { bytes = true, scripts = false }: { bytes?: boolean; scripts?: boolean } = {}): ImageRef[] {
  const abs = resolve(page);
  const ws = workspaceOf(abs);
  const figs = [...html.matchAll(/<figure\b[\s\S]*?<\/figure>/gi)];
  const refs: ImageRef[] = [];
  for (const tagMatch of html.matchAll(scripts ? /<script\b([^>]*)>/gi : /<img\b([^>]*)>/gi)) {
    const attrs = tagMatch[1];
    if (attrs === undefined) throw new Error('imageRefs: expected tag attributes');
    const src = imgAttr(attrs, 'src');
    if (src === undefined || (scripts && /^[a-z][a-z0-9+.-]*:|^\/\//i.test(src))) continue;
    const fig = figs.find((figureMatch: RegExpExecArray) => figureMatch.index < tagMatch.index && tagMatch.index < figureMatch.index + figureMatch[0].length);
    const target = imageTarget(ws, dirname(publishedPagePath(abs)), src, { bytes: false, dirs: scripts ? STATIC_DIRS : undefined });
    if (scripts && (!existsSync(join(ws, 'MISSION.md')) || src.includes('\\') || !STATIC_DIRS.includes(target.path.replace(/\/.*/s, '')))) continue;
    const file = join(ws, target.path);
    const ok = target.ok && (scripts || IMAGE_EXTS.has(extname(target.path).toLowerCase()));
    let body = null;
    if (ok && bytes) try { body = readFileSync(file); } catch { /* unreadable: the image counts as missing */ }
    let shipped = false;
    if (scripts && body) {
      const asset = join(PLUGIN_ROOT, 'skills', 'research-teach', target.path);
      try { shipped = body.equals(readFileSync(asset)); } catch { /* not a shipped asset */ }
    }
    refs.push({ shipped, src, markup: fig ? fig[0] : tagMatch[0], path: target.path, file, ok: ok && (!bytes || body !== null), body });
  }
  return refs;
}

// Path identity prevents passed bytes from another script satisfying this unit.
function scriptHash(script: Pick<ImageRef, 'path' | 'body'>) {
  return contentHash(Buffer.concat([Buffer.from(`script\0${script.path}\0${script.body === null ? 'missing' : 'file'}\0`), script.body ?? Buffer.alloc(0)]));
}

export function referencedScripts(page: string): string[] {
  if (extname(page) !== '.html') return [];
  try { return imageRefs(readFileSync(page, 'utf8'), page, { bytes: false, scripts: true }).filter((script: ImageRef) => script.ok).map((script: ImageRef) => script.file); } catch { return []; }
}

// The existing image files a lesson or reference page references, as absolute paths; none for a page that cannot be read.
// Existence only: no image bytes are read.
export function referencedImages(page: string): string[] {
  if (extname(page) !== '.html') return [];
  try { return imageRefs(readFileSync(page, 'utf8'), page, { bytes: false }).filter((ref: ImageRef) => ref.ok).map((ref: ImageRef) => ref.file); } catch { return []; }
}

// Issue 79 D9: a lesson page's evidence/NNNN/requirements.json as an absolute path when the file exists, else null.
export function taskFile(page: string): string | null {
  const file = taskPath(page);
  return file && existsSync(file) ? file : null;
}

// The path to the requirements file a lesson page reads, present or not.
function taskPath(page: string): string | null {
  const abs = resolve(page);
  const lesson = lessonPage(abs);
  // Keep the requirements lookup for older published page names outside the lesson id format.
  const lessonNumber = lesson ? lessonNumberOf(lesson.id) :
    basename(dirname(abs)) === LESSONS_DIR ? /^(\d{4})-.*\.html$/.exec(basename(abs))?.[1] : undefined;
  if (!lessonNumber) return null;
  if (lesson?.draft && !isLessonWorkspace(lesson.workspace)) return null;
  const ws = lesson?.draft ? lesson.workspace : workspaceOf(abs);
  const file = join(ws, 'evidence', lessonNumber, TASK_REQUIREMENTS_FILE);
  return isInside(ws, file) ? file : null;
}

// The files beside a page whose bytes or absence its verdict reads, present or not: the images under the folders
// imageTarget serves, the local scripts, and the requirements file. None for a page with no data-block (unitHashes).
function pageDeps(html: string, page: string) {
  if (!pageBlocks(html, page).size) return [];
  const images = imageRefs(html, page, { bytes: false }).filter((ref: ImageRef) => IMAGE_EXTS.has(extname(ref.path).toLowerCase()) && ['lessons', 'reference', 'assets'].includes(ref.path.replace(/\/.*/s, '')));
  return [...images, ...imageRefs(html, page, { bytes: false, scripts: true })].map((ref: ImageRef) => ref.file).concat(taskPath(page) ?? []);
}

// The binding of this repo root and the language of a code.globs file under it, else null. A
// binding found above the root belongs to another repo and is not read.
export function codeLang(repoRoot: string, filePath: string, opts?: ConfigReadOptions | null): { cfg: ProjectConfig | null; lang: CodeLanguage } | null {
  const hit = loadProjectConfig(resolve(repoRoot), { ...opts, schema: loadSchema(PLUGIN_ROOT) });
  const cfg = hit && dirname(hit.path) === resolve(repoRoot) ? hit.config : null;
  const abs = resolve(repoRoot, filePath);
  // ponytail: expands code.globs per call; switch to path.matchesGlob if large repos make this slow.
  return codeFiles(cfg, repoRoot, isFitScratchPath).includes(abs) ? { cfg, lang: langFor(extname(abs), cfg) } : null;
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

export function hasRecordedPass(repoRoot: string, filePath: string, sha256: string, run: string, reviewer: string): boolean {
  const file = ledgerKey(repoRoot, filePath);
  return ledgerRows(repoRoot).some(row =>
    isPassingRow(row, file, [reviewer]) && row.sha256 === sha256 && row.run === run && row.reviewer === reviewer);
}

// Units of the draft's current content that no PASS or MERIT row for this file has covered,
// by unit id: the reviewer's worklist after an edit. `opts.content` (bytes) stands in for the file on disk.
export function changedUnits(repoRoot: string, filePath: string, opts?: GateOptions | null): string[] {
  const content = opts?.content ?? readFileSync(resolve(repoRoot, filePath));
  const units = unitHashes(content, codeLang(repoRoot, filePath, opts)?.lang, resolve(repoRoot, filePath));
  return pendingUnitNames(repoRoot, filePath, content, units, reviewers(), opts?.vaultPath);
}

function pendingUnitNames(repoRoot: string, filePath: string, content: Buffer, units: UnitHashes, reviewerHashes: (string | null)[], vaultPath: string | undefined): string[] {
  const file = ledgerKey(repoRoot, filePath);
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
    if (row.sha256 === sha256 && !ended.size && isShortPage(resolve(repoRoot, filePath)) && isRecord(hashes) && Object.keys(hashes).join() === 'all') return [];
    // Array values can also cover a hash. A string's enumerable values are single characters.
    if (isRecord(hashes) || Array.isArray(hashes)) {
      for (const [unit, coveredHash] of Object.entries<unknown>(hashes)) {
        if (ended.has(unit)) { fallen.add(pair(unit, coveredHash)); continue; }
        covered.add(coveredHash);
        standing.add(pair(unit, coveredHash));
      }
    }
  }
  const shipped = new Set(imageRefs(content.toString('utf8'), resolve(repoRoot, filePath), { scripts: true }).filter((script: ImageRef) => script.shipped).map(scriptHash));
  const open = (id: string, unitHash: string) => !covered.has(unitHash) || (fallen.has(pair(id, unitHash)) && !standing.has(pair(id, unitHash)));
  return Object.entries(units).filter(([id, unitHash]: [string, string]) => open(id, unitHash) && !(id.startsWith('script:') && shipped.has(unitHash))).map(([id]: [string, string]) => id);
}

// The excerpts the last standing passing row that covers a unit names for it: a row of that unit, or else of another with
// the same text.
export function passedWith(repoRoot: string, filePath: string, unitId: string, unitHash: string, print: ExcerptPrints): Record<string, string> {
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
export function draftState(repoRoot: string, filePath: string): DraftState {
  return draftStateFor(repoRoot, filePath, readFileSync(resolve(repoRoot, filePath)));
}

function draftStateFor(repoRoot: string, filePath: string, content: Buffer): DraftState {
  const state = { sha256: contentHash(content), units: unitHashes(content, codeLang(repoRoot, filePath)?.lang, resolve(repoRoot, filePath)) };
  return { ...state, reviewHash: contentHash(JSON.stringify(state)) };
}

// `expect` is the review hash `gate evidence` printed: a mismatch throws (code DRAFT_CHANGED, `actual` the current
// hash) and writes nothing. A row recorded without it is marked `manual`; nothing reads the mark for the verdict.
export function recordVerdict(repoRoot: string, filePath: string, verdict: unknown, note?: unknown, expect?: string, now: Date = new Date(), runReview?: { run: string; reviewer: string }, round: RoundFields = {}): RecordedVerdict {
  if (!VERDICTS.includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(', ')}`);
  const content = readFileSync(resolve(repoRoot, filePath));
  const { sha256, units, reviewHash } = draftStateFor(repoRoot, filePath, content);
  if (expect !== undefined && expect.toLowerCase() !== reviewHash) {
    throw Object.assign(new Error('draft changed since gate evidence'), { code: 'DRAFT_CHANGED', actual: reviewHash });
  }
  if (passing(verdict) && Object.keys(units).some((unit) => !isPlainName(unit))) {
    const marked = pendingUnitNames(repoRoot, filePath, content, units, reviewers(), undefined).filter((unit) => !isPlainName(unit));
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
export function gateStatus(repoRoot: string, filePath: string, opts?: GateOptions | null): GateStatus {
  const file = ledgerKey(repoRoot, filePath);
  const content = opts?.content ?? readFileSync(resolve(repoRoot, filePath));
  const sha256 = contentHash(content);
  const rows = ledgerRows(repoRoot);
  const hashes = reviewers();
  const print = excerptPrints(opts?.vaultPath);
  const hit = rows.findLast((row: LedgerRow) => isPassingRow(row, file, hashes) && row.sha256 === sha256 && !endedUnits(row, print).size);
  const pending = changedUnits(repoRoot, filePath, { ...opts, content });
  // The page's exact bytes were passed, unless a referenced image, script or requirements file (taskFile) has changed
  // since. Only step keeps the legacy exception for rows without its hash.
  const hitUnits = hit?.units;
  const requirementsBlock = taskRequirementsBlock(lessonShape(content.toString('utf8')));
  if (hit && !pending.some((unitId: string) => unitId.startsWith('img:') || unitId.startsWith('script:') ||
    (unitId === requirementsBlock && (requirementsBlock === 'task' || (isRecord(hitUnits) && hitUnits.step))))) {
    return { file, sha256, verdict: hit.verdict, ts: hit.ts, units: [] };
  }
  // No row for these exact bytes: the draft still passes when every unit of it was passed in some row.
  if (pending.length) {
    // Say why a file covered yesterday is not today: a passing row exists, from another reviewer.
    const reviewerChanged = rows.some((row: LedgerRow) => row.event === 'claims' && row.file === file && passing(row.verdict) && !knownReviewer(row.reviewer, hashes));
    // Or because what it rested on changed: the excerpts that ended the verdict of a unit now open.
    const ended = rows.filter((row: LedgerRow) => isPassingRow(row, file, hashes)).flatMap((row: LedgerRow) => [...endedUnits(row, print)].filter(([unit]: [string, string[]]) => pending.includes(unit)).flatMap(([, ids]: [string, string[]]) => ids));
    return { file, sha256, verdict: null, ts: null, units: pending, ...(reviewerChanged && { reviewerChanged }), ...(ended.length && { ended: [...new Set(ended)] }) };
  }
  const last = rows.findLast((row: LedgerRow) => isPassingRow(row, file, hashes) && row.units);
  return { file, sha256, verdict: last ? `${last.verdict} (by unit)` : null, ts: last?.ts ?? null, units: [] };
}

// A PASS or MERIT for the file's current content, by gate status's rule and the ledger ledgerRoot finds;
// false when no ledger resolves or the file cannot be read. `teach next` and `teach export` ask this.
export function hasVerdict(file: string, vaultPath: string, workspaceDir?: string | null): boolean {
  try {
    const opts = { workspaceDir, vaultPath };
    const root = ledgerRoot(file, vaultPath, opts);
    return Boolean(root && gateStatus(root, file, opts).verdict);
  } catch { return false; }
}

const BODY_TYPES = new Set<unknown>(['source', 'note']);

// The citations of a Markdown draft or a short page inside the `changed` units' line ranges. A changed row with none takes
// its section's, from the section's lines outside rows. A changed unit with none, or no changed unit,
// gives the whole file's: the list is never empty for want of a citation in range. A short page's `rest` (its head
// and the markup between the steps) with none adds nothing beside a changed step, and alone gives the whole page's.
function changedCites(text: string, sections: readonly MarkdownUnit[], changed: readonly string[] | null) {
  const all = extractCitations(text);
  if (!changed || !sections.length) return all;
  const lines = text.split(/\r?\n/);
  const rowLines = new Set(sections.filter((unit: MarkdownUnit) => unit.row).map((row: MarkdownUnit) => row.start));
  const cut = (unit: MarkdownUnit, rows: boolean) => extractCitations(lines.slice(unit.start - 1, unit.end).filter((_: string, lineOffset: number) => rows || !rowLines.has(unit.start + lineOffset)).join('\n'));
  const out: Citation[] = [];
  for (const changedUnit of sections.filter((candidate: MarkdownUnit) => changed.includes(candidate.unit))) {
    let cites = cut(changedUnit, true);
    if (!cites.length && changedUnit.row) {
      const section = sections.find((candidateSection: MarkdownUnit) => !candidateSection.row && candidateSection.start <= changedUnit.start && changedUnit.end <= candidateSection.end);
      if (!section) throw new Error('changedCites: expected a section for the table row');
      cites = cut(section, false);
    }
    if (!cites.length && changedUnit.unit === REST_UNIT) continue;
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

// The evidence list evidenceFor gives for some units of a draft that is not a code file, asked for as often as there
// are units, and what identifies an entry as it was judged: its file's bytes and whether it is stale. `ranges` are
// the line ranges of units that have a list of their own; a lesson of data-block elements has one list and no ranges.
export function unitEvidence(draftPath: string, vaultPath: string, now: Date): UnitEvidence {
  const { manifest, stale, list } = vaultReader(vaultPath, now);
  const fallen = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry.excerpt_problem]));
  const text = readFileSync(draftPath, 'utf8');
  const sections = pageBlocks(text, draftPath).size ? [] : proseUnits(text, draftPath);
  const files = new Map(walkEntries(vaultPath).map((abs: string): [string, string] => [readEntry(abs).id, abs]));
  return {
    ranges: sections,
    list: (units: readonly string[], extra: readonly string[] = []) => {
      const { hit, uncovered } = list([...changedCites(text, sections, units), ...extra.map((value: string): Citation => ({ type: 'id', value }))], extractCitations(text));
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
export function evidenceFor(draftPath: string, vaultPath: string, { extra = [], code = null, changed = null, now = new Date() }: EvidenceOptions = {}): Evidence {
  if (compareContainment(vaultPath, draftPath, undefined, null)) assertInsideVault(vaultPath, draftPath);
  const text = readFileSync(draftPath, 'utf8');
  const links = code ? extractCodeLinks(text, code.lang) : null;
  const sections = !code && !pageBlocks(text, draftPath).size ? proseUnits(text, draftPath) : null;
  const cites: Citation[] = [...(links ? links.map((link: ReturnType<typeof extractCodeLinks>[number]): Citation => ({ type: 'id', value: link.id })) : changedCites(text, sections ?? [], changed)), ...extra.map((value: string): Citation => ({ type: 'id', value }))];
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
  } else if (sections) {
    // A Markdown draft or a short page: one line per heading section or step, so the reviewer can read only the changed ones.
    if (sections.length) out.units = sections.map((section: MarkdownUnit) => ({ ...section, status: 'prose' }));
  } else {
    // A lesson or reference page: the image files it references that exist, for the reviewer to open.
    out.images = [...new Map(imageRefs(text, draftPath).flatMap(({ path, body }: ImageRef): [string, EvidenceImage][] => body ? [[path, { path, sha256: contentHash(body) }]] : [])).values()];
  }
  return out;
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

export function renderChangedUnits(repoRoot: string, filePath: string, changed: readonly string[], units?: Evidence['units']): string {
  let out = `changed units: ${changed.map(screenName).join(', ') || 'none'}\n`;
  for (const evidenceUnit of units ?? []) if (changed.includes(evidenceUnit.unit)) out += `unit ${screenName(evidenceUnit.unit)} ${screenName(ledgerKey(repoRoot, filePath))}:${evidenceUnit.start}-${evidenceUnit.end} ${screenText(evidenceUnit.status, DISPLAY_MAX)}\n`;
  return out;
}

// Directories holding MISSION.md, walked from repoRoot; the vault itself is never searched.
export function findWorkspaces(repoRoot: string, vaultPath: string): string[] {
  const vault = resolve(vaultPath);
  const out: string[] = [];
  const walk = (dir: string) => {
    if (isFitScratchPath(dir)) return;
    let dirents;
    try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return; } // unreadable: skip it
    if (dirents.some((dirent: Dirent) => dirent.isFile() && dirent.name === 'MISSION.md')) out.push(dir);
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || SKIP_DIRS.has(dirent.name)) continue;
      const sub = join(dir, dirent.name);
      if (sub !== vault) walk(sub);
    }
  };
  walk(resolve(repoRoot));
  return out;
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
export function stagedGates(bindingRoot: string, vaultPath: string, cfg?: GateConfig | null, cwd: string = bindingRoot, now: Date = new Date(), flag?: unknown): StagedGate[] {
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
    const files = pageDeps(read(pagePath)?.toString('utf8') ?? '', pagePath);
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
export function missingEvidence(repoRoot: string, filePath: string, vaultPath: string, units?: readonly string[] | null, cache: ManifestCache = {}, content: Buffer | null = null, now: Date = new Date()): number {
  try {
    const abs = resolve(repoRoot, filePath);
    if (codeLang(repoRoot, abs)) return 0;
    const text = (content ?? readFileSync(abs)).toString('utf8');
    const cites = changedCites(text, !pageBlocks(text, abs).size ? proseUnits(text, abs) : [], units?.length ? units : null);
    const rows = checkCitations(cites, (cache.manifest ??= buildManifest(vaultPath, now)).entries, loadSchema(PLUGIN_ROOT), isoDay(now));
    return new Set(rows.filter((checked: ReturnType<typeof checkCitations>[number]) => checked.status === 'uncovered' && checked.type === 'id').map((checked: ReturnType<typeof checkCitations>[number]) => checked.value)).size;
  } catch { return 0; }
}

// The published files of a teach workspace the gate covers. `teach export` gates these, and short pages by shortRefusal.
export const WORKSPACE_GATES: readonly string[] = [`${LESSONS_DIR}/*.html`, 'reference/*.html', 'README.md'];
// A short lesson page is gated where it is written. The course page (index.html) is generated from the mission and the
// path, with fixed help text (short-course.ts), so it is not gated.
const WORKSPACE_GATE_FILES = [...WORKSPACE_GATES, `${DRAFTS_DIR}/*.html`, `${SHORT_DIR}/[0-9][0-9][0-9][0-9]-*.html`];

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

// gatedFiles's rule for one file (absolute, under repoRoot) whose content `read()` returns, read only for a code.globs
// match: what gate staged applies to the index.
function gateRule(repoRoot: string, vaultPath: string, cfg: GateConfig | null | undefined) {
  const workspaces = findWorkspaces(repoRoot, vaultPath);
  return (file: string, read: () => Buffer) => !isFitScratchPath(dirname(file)) && (
    workspaces.some((ws: string) => match(ws, file, WORKSPACE_GATE_FILES)) || (match(repoRoot, file, cfg?.gates?.globs ?? []) && !isExcluded(repoRoot, file, cfg))
    || (!!cfg?.code && match(repoRoot, file, cfg.code.globs) && extractCodeLinks(read().toString('utf8'), langFor(extname(file), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol))
  );
}

export function gatedFiles(repoRoot: string, vaultPath: string, cfg?: GateConfig | null): string[] {
  const inside = insideFileFilter(repoRoot);
  const files = findWorkspaces(repoRoot, vaultPath).flatMap((ws: string) => expandFiles(WORKSPACE_GATE_FILES, ws, isFitScratchPath)).filter(inside);
  const globs = cfg?.gates?.globs ?? [];
  if (globs.length) files.push(...expandFiles(globs, resolve(repoRoot), isFitScratchPath).filter(inside).filter((file: string) => !isExcluded(repoRoot, file, cfg)));
  for (const codeFile of codeFiles(cfg, repoRoot, isFitScratchPath).filter(inside)) {
    if (extractCodeLinks(readFileSync(codeFile, 'utf8'), langFor(extname(codeFile), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol)) files.push(codeFile);
  }
  return [...new Set(files)];
}
