import { lessonClaimsSnapshot, lessonLintSnapshot, lessonReaderSnapshot } from './lesson-inputs.ts';
import type { LessonReaderKind } from './lesson-inputs.ts';
import { appendLedgerRow, contentHash, ledgerKey, ledgerRoot, ledgerRows, relativeFile, LEDGER_FILENAME } from './ledger.ts';
export { appendLedgerRow, contentHash, ledgerKey, ledgerRoot, ledgerRows, relativeFile, LEDGER_FILENAME } from './ledger.ts';
import { fitStatus, fitSubject } from './fit.ts';
import { designSnapshot, designFile, pageName } from './design-inputs.ts';
import type { DesignOptions } from './design-inputs.ts';
import { readReaderPrompt, storeReaderPrompt, storeReaderReply } from './fit-store.ts';
// Claims-gate ledger: append-only JSONL of reviewer verdicts keyed to a draft's sha256,
// so any edit to the draft invalidates the record. Also derives a draft's evidence list
// from what it cites, and finds the files the gate covers. A code file the binding's
// code.globs name is keyed by linked symbol (spec 15); everything else as before.
import { readFileSync, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { join, resolve, relative, dirname, extname, basename, isAbsolute, matchesGlob, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCitations, extractCitations } from './citations.ts';
import { buildManifest } from './manifest.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { listStale } from './stale.ts';
import { loadSchema } from './schema.ts';
import { SKIP_DIRS, expandFiles, insideFileFilter, isFitScratchPath } from './files.ts';
import { runGit } from './git.ts';
import type { GitOptions } from './git.ts';
import { imageTarget, STATIC_DIRS } from './serve-file.ts';
import { parseBlocks, blockSpans, parseSegments, lessonElements, isFormat2, attrOf, imgAttr, DRAFTS_DIR, LESSONS_DIR, isLessonWorkspace, lessonPage, lessonNumberOf, lessonShape, publishedPagePath, taskRequirementsBlock } from './lesson-format.ts';
import { TASK_REQUIREMENTS_FILE } from './task-requirements.ts';
import { findProjectConfig, loadProjectConfig } from './projectconfig.ts';
import { assertInsideVault, compareContainment, isInside } from './containment.ts';
import { langFor, codeFiles, extractCodeLinks, codeUnits, codeUnitHashes, checkCodeLinks, worstStatus } from './codelinks.ts';
import { isPlainName, screenName, screenText } from './screen.ts';
import { isRecord, parseJson } from './unknowns.ts';
import { isoDay } from './time.ts';

type LedgerRow = Record<string, unknown>;
type ConfigReadOptions = NonNullable<Parameters<typeof findProjectConfig>[1]>;
type GateOptions = ConfigReadOptions & { vaultPath?: string; content?: Buffer | null | undefined };
type ProjectConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type GateConfig = {
  vault?: ProjectConfig['vault'];
  gates?: { globs?: readonly string[] | null | undefined } | null | undefined;
  code?: Pick<NonNullable<ProjectConfig['code']>, 'globs'> & Partial<Pick<NonNullable<ProjectConfig['code']>, 'languages'>> | null;
};
type CodeLanguage = ReturnType<typeof langFor>;
type UnitStart = { unit: string; start: number };
type MarkdownUnit = UnitStart & { end: number; row?: true };
type UnitHashes = Record<string, string>;
type RemovedSpan = { start: number; end: number; replacement: string };
type ImageRef = { shipped: boolean; src: string; markup: string; path: string; file: string; ok: boolean; body: Buffer | null };
type ClaimsSnapshotOptions = { vaultPath?: string; extra?: readonly string[] };
type DraftState = { extra?: readonly string[]; inputHash?: string; repairHash?: string; sha256: string; units: UnitHashes; reviewHash: string };
type RecordedVerdict = Omit<DraftState, 'reviewHash'> & {
  ts: string; event: 'claims'; file: string; verdict: unknown; reviewer?: string; note?: unknown; manual?: true; run?: string;
};
type GateStatus = { file: string; sha256: string; verdict: unknown; ts: unknown; units: string[]; reviewerChanged?: true };
type StagedGate = Pick<GateStatus, 'file' | 'verdict' | 'reviewerChanged'> & { missing?: number; differs?: string[] };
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
type EvidenceEntry = { id: string; type: unknown; status: unknown; stale: boolean; noBody: boolean };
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
  row.event === 'claims' && row.file === file && passing(row.verdict) && knownReviewer(row.reviewer, hashes);

// Raw bytes (a Buffer) or a string; a string hashes as its UTF-8 encoding.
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
// elements is one unit per heading section and per table row (mdUnits); anything else, or a code file without an
// attached link, is one unit, "all". A page whose path ends in .md is never cut as a lesson (pageBlocks).
export function unitHashes(content: string | Buffer, lang: CodeLanguage | null = null, page: string | null = null): UnitHashes {
  const html = typeof content === 'string' ? content : content.toString('utf8');
  if (lang) {
    const code = codeUnitHashes(html, lang);
    if (Object.keys(code).length) return code;
  }
  const units: UnitHashes = {};
  const blocks = pageBlocks(html, page);
  if (!blocks.size) {
    const lines = html.split(/\r?\n/);
    const md = mdUnits(html);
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
  if (isFormat2(html)) format2Units(html, units, removed, task || null, requirementsBlock);
  for (const { name, html: inner, start, end } of isFormat2(html) ? [] : spans) {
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
  if (isFormat2(html) && task) {
    const checker = join(dirname(task), 'check.sh');
    const name = `script:evidence/${basename(dirname(task))}/check.sh`;
    const bytes = isInside(workspaceOf(page ?? task), checker) && existsSync(checker) ? readFileSync(checker) : null;
    units[name] = contentHash(Buffer.concat([Buffer.from(name + (bytes === null ? '\0missing\0' : '\0file\0')), bytes ?? Buffer.alloc(0)]));
  }
  if (page) {
    for (const script of imageRefs(html, page, { scripts: true })) {
      const name = unique(`script:${script.src}`);
      units[name] = dependencyUnitHash(html, name, scriptHash(script));
    }
    for (const im of imageRefs(html, page)) {
      let name = `img:${im.src}`;
      while (name === '__proto__' || Object.hasOwn(units, name)) name += '#';
      units[name] = dependencyUnitHash(html, name, contentHash(Buffer.concat([Buffer.from(im.markup + '\0'), im.body ? Buffer.concat([Buffer.from('f'), im.body]) : Buffer.from('m')])));
    }
  }
  return units;
}

function dependencyUnitHash(html: string, name: string, hash: string): string {
  return isFormat2(html) ? contentHash(name + '\0' + hash) : hash;
}

// Format 2 identities are part of each hash: equal claims in different segments need their own review.
function format2Units(html: string, units: UnitHashes, removed: RemovedSpan[], task: string | null, requirementsBlock: string): void {
  const segments = parseSegments(html);
  const add = (base: string, text: string | Buffer) => {
    let name = base;
    while (Object.hasOwn(units, name)) name += '#';
    units[name] = contentHash(Buffer.concat([Buffer.from(name + '\0'), Buffer.from(text)]));
    return name;
  };
  for (const block of blockSpans(html)) {
    const segment = segments.find(segment => block.offset >= segment.start && block.end <= segment.end);
    const name = segment ? `segment:${segment.id}/${block.name}` : `frame:${block.name}`;
    const cover = (start: number, end: number, identity: string) => removed.push({ start, end, replacement: '\0' + identity + '\0' });
    if (block.name === 'fact') {
      const paragraphs = [...block.html.matchAll(/<p\b[^>]*>[\s\S]*?<\/p>/gi)];
      if (paragraphs.length) {
        paragraphs.forEach((paragraph, i) => cover(block.start + paragraph.index, block.start + paragraph.index + paragraph[0].length, add(`${name}:${i}`, paragraph[0])));
        continue;
      }
    }
    let inner = block.html;
    const identities: string[] = [];
    if (block.name === 'predict' || block.name === 'quiz') {
      const scripts = lessonElements(inner, 'data-quiz').filter(script => script.name === 'script' && attrOf(script.attrs, 'type') === 'application/json');
      for (const script of scripts.toReversed()) {
        let quiz: unknown;
        try { quiz = parseJson(script.html); } catch { continue; }
        if (!isRecord(quiz) || !Array.isArray(quiz.items) || !quiz.items.every(item => isRecord(item) && typeof item.id === 'string')) continue;
        const names = quiz.items.map((item: unknown) => {
          if (!isRecord(item)) throw new Error('expected a question object');
          return add(`question:${String(item.id)}`, JSON.stringify(item));
        });
        identities.unshift(...names);
        inner = inner.slice(0, script.start) + JSON.stringify({ ...quiz, items: names }) + inner.slice(script.end);
      }
    }
    const bytes = block.name === requirementsBlock && task ? Buffer.concat([Buffer.from(inner + '\0'), readFileSync(task)]) : inner;
    cover(block.start, block.end, add(name, bytes) + '\0' + identities.join('\0'));
  }
}

// A page's data-block elements, none for a Markdown file: what it quotes in a code span or fence is not its own block.
const pageBlocks = (text: string, page: string | null) => (page && extname(page) === '.md' ? new Map<string, unknown>() : parseBlocks(text));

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
  return codeFiles(cfg, repoRoot).includes(abs) ? { cfg, lang: langFor(extname(abs), cfg) } : null;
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
  return pendingUnitNames(repoRoot, filePath, content, units);
}

function pendingUnitNames(repoRoot: string, filePath: string, content: Buffer, units: UnitHashes, reviewerHashes = reviewers()): string[] {
  const file = ledgerKey(repoRoot, filePath);
  const covered = new Set<unknown>();
  for (const row of ledgerRows(repoRoot)) {
    if (!isPassingRow(row, file, reviewerHashes)) continue;
    const hashes = row.units;
    // Array values can also cover a hash. A string's enumerable values are single characters.
    if (isRecord(hashes) || Array.isArray(hashes)) {
      for (const coveredHash of Object.values<unknown>(hashes)) covered.add(coveredHash);
    }
  }
  const shipped = new Set(imageRefs(content.toString('utf8'), resolve(repoRoot, filePath), { scripts: true }).filter((script: ImageRef) => script.shipped).flatMap(script => Object.keys(units).filter(name => name.startsWith('script:')).map(name => dependencyUnitHash(content.toString('utf8'), name, scriptHash(script)))));
  return Object.entries(units).filter(([id, unitHash]: [string, string]) => !covered.has(unitHash) && !(id.startsWith('script:') && shipped.has(unitHash))).map(([id]: [string, string]) => id);
}

// What a claims row stores of the draft and the files beside it (its sha256 and its unit hashes, which hold the
// images, scripts and requirements file), with `reviewHash`, the SHA-256 over exactly those: `gate evidence` prints
// it and `gate record --expect` compares it, so a row is refused when anything it would store changed since.
export function draftState(repoRoot: string, filePath: string, options: ClaimsSnapshotOptions = {}): DraftState {
  return draftStateFor(repoRoot, filePath, readFileSync(resolve(repoRoot, filePath)), options);
}

function draftStateFor(repoRoot: string, filePath: string, content: Buffer, options: ClaimsSnapshotOptions = {}): DraftState {
  const state = { sha256: contentHash(content), units: unitHashes(content, codeLang(repoRoot, filePath)?.lang, resolve(repoRoot, filePath)) };
  const lesson = lessonPage(resolve(repoRoot, filePath));
  const cfg = loadProjectConfig(repoRoot, { schema: loadSchema(PLUGIN_ROOT) });
  const vault = options.vaultPath ?? (cfg?.config.vault ? resolve(dirname(cfg.path), cfg.config.vault) : repoRoot);
  const snapshot = lesson && isFormat2(content.toString('utf8')) ? { ...lessonClaimsSnapshot(lesson.workspace, relativeFile(lesson.workspace, resolve(repoRoot, filePath)), vault, options.extra), extra: options.extra ?? [] } : {};
  return { ...state, ...snapshot, reviewHash: contentHash(JSON.stringify({ ...state, ...snapshot })) };
}

// `expect` is the review hash `gate evidence` printed: a mismatch throws (code DRAFT_CHANGED, `actual` the current
// hash) and writes nothing. A row recorded without it is marked `manual`; nothing reads the mark for the verdict.
export function recordVerdict(repoRoot: string, filePath: string, verdict: unknown, note?: unknown, expect?: string, now: Date = new Date(), runReview?: { run: string; reviewer: string }, options: ClaimsSnapshotOptions = {}): RecordedVerdict {
  if (!VERDICTS.includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(', ')}`);
  const content = readFileSync(resolve(repoRoot, filePath));
  const { sha256, units, reviewHash, inputHash, repairHash, extra } = draftStateFor(repoRoot, filePath, content, options);
  if (expect !== undefined && expect.toLowerCase() !== reviewHash) {
    throw Object.assign(new Error('draft changed since gate evidence'), { code: 'DRAFT_CHANGED', actual: reviewHash });
  }
  if (passing(verdict) && Object.keys(units).some((unit) => !isPlainName(unit))) {
    const marked = pendingUnitNames(repoRoot, filePath, content, units).filter((unit) => !isPlainName(unit));
    if (marked.length) {
      throw Object.assign(new Error('has a changed unit whose name cannot be printed as it is'), { code: 'UNIT_NAME_SCREENED', units: marked });
    }
  }
  const row: RecordedVerdict = { ts: now.toISOString(), event: 'claims', file: ledgerKey(repoRoot, filePath), sha256, verdict, units, ...(inputHash ? { inputHash, repairHash, extra } : {}) };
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
  if (isFormat2(content.toString('utf8')) && lessonPage(resolve(repoRoot, filePath))) {
    try {
      const row = rows.findLast(row => {
        if (!isPassingRow(row, file, hashes) || row.sha256 !== sha256 || !Array.isArray(row.extra) || !row.extra.every((id: unknown): id is string => typeof id === 'string')) return false;
        const snapshot = draftStateFor(repoRoot, filePath, content, { extra: row.extra, ...(opts?.vaultPath ? { vaultPath: opts.vaultPath } : {}) });
        return row.inputHash === snapshot.inputHash && row.repairHash === snapshot.repairHash;
      });
      return { file, sha256, verdict: row?.verdict ?? null, ts: row?.ts ?? null, units: row ? [] : changedUnits(repoRoot, filePath, { ...opts, content }) };
    } catch { return { file, sha256, verdict: null, ts: null, units: [] }; }
  }
  const hit = rows.findLast((row: LedgerRow) => isPassingRow(row, file, hashes) && row.sha256 === sha256);
  const pending = changedUnits(repoRoot, filePath, { ...opts, content });
  // The page's exact bytes were passed, unless a referenced image, script or requirements file (taskFile) has changed
  // since. Only step keeps the legacy exception for rows without its hash.
  const hitUnits = hit?.units;
  const requirementsBlock = taskRequirementsBlock(lessonShape(content.toString('utf8')));
  if (hit && !(isFormat2(content.toString('utf8')) && pending.length) && !pending.some((unitId: string) => unitId.startsWith('img:') || unitId.startsWith('script:') ||
    (unitId === requirementsBlock && (requirementsBlock === 'task' || (isRecord(hitUnits) && hitUnits.step))))) {
    return { file, sha256, verdict: hit.verdict, ts: hit.ts, units: [] };
  }
  // No row for these exact bytes: the draft still passes when every unit of it was passed in some row.
  if (pending.length) {
    // Say why a file covered yesterday is not today: a passing row exists, from another reviewer.
    const reviewerChanged = rows.some((row: LedgerRow) => row.event === 'claims' && row.file === file && passing(row.verdict) && !knownReviewer(row.reviewer, hashes));
    return { file, sha256, verdict: null, ts: null, units: pending, ...(reviewerChanged && { reviewerChanged }) };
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

export const MIN_BODY_CHARS = 200;
const BODY_TYPES = new Set<unknown>(['source', 'note']);

// Body text after the first `# ` title line, trimmed.
export function bodyText(body: string): string {
  const title = /(?:^|\n)# /.exec(body);
  if (!title) return body.trim();
  const end = body.indexOf('\n', title.index + title[0].length);
  return end < 0 ? '' : body.slice(end + 1).trim();
}

// A Markdown draft's citations inside the `changed` units' line ranges. A changed row with none takes
// its section's, from the section's lines outside rows. A changed unit with none, or no changed unit,
// gives the whole file's: the list is never empty for want of a citation in range.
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
    if (!cites.length) return all;
    out.push(...cites);
  }
  return out.length ? out : all;
}

// `code` ({ lang, versions }) marks a code file: its citations are its links, and the result
// gains `units`, one per linked declaration with its line range and the worst status of its links.
// `changed` (unit names, from `gate evidence --changed`) narrows a Markdown draft's citations (changedCites).
export function evidenceFor(draftPath: string, vaultPath: string, { extra = [], code = null, changed = null, now = new Date() }: EvidenceOptions = {}): Evidence {
  if (compareContainment(vaultPath, draftPath, undefined, null)) assertInsideVault(vaultPath, draftPath);
  const manifest = buildManifest(vaultPath, now);
  const byId = new Map(manifest.entries.map((entry: ManifestEntry) => [entry.id, entry]));
  const text = readFileSync(draftPath, 'utf8');
  const links = code ? extractCodeLinks(text, code.lang) : null;
  const sections = !code && !pageBlocks(text, draftPath).size ? mdUnits(text) : null;
  const cites: Citation[] = [...(links ? links.map((link: ReturnType<typeof extractCodeLinks>[number]): Citation => ({ type: 'id', value: link.id })) : changedCites(text, sections ?? [], changed)), ...extra.map((value: string): Citation => ({ type: 'id', value }))];
  const day = isoDay(now);
  const schema = loadSchema(PLUGIN_ROOT);
  const hit = new Map<string, ManifestEntry>();
  const uncovered: Citation[] = [];
  for (const checked of checkCitations(cites, manifest.entries, schema, day)) {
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
      const source = byId.get(id);
      if (source) hit.set(id, source);
    }
  }
  const stale = new Set(listStale(vaultPath, { manifest, now: day }).map((staleRow: ReturnType<typeof listStale>[number]) => staleRow.id));
  const bodies = new Map<string, string>();
  for (const abs of walkEntries(vaultPath)) {
    const { id, body } = readEntry(abs);
    if (hit.has(id)) bodies.set(id, bodyText(body));
  }
  const entries = [...hit.values()].sort((left: ManifestEntry, right: ManifestEntry) => left.id.localeCompare(right.id)).map((entry: ManifestEntry) => ({
    id: entry.id, type: entry.type, status: entry.status, stale: stale.has(entry.id),
    noBody: BODY_TYPES.has(entry.type) && (bodies.get(entry.id) ?? '').length < MIN_BODY_CHARS,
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
    // A Markdown draft: one line per heading section, so the reviewer can read only the changed ones.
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
// The index is the one git finds from cwd, so a worktree that inherits the binding above it is
// judged by its own index and the binding's globs matched at its own top; the ledger key stays
// relative to the bound root, as `gate record` writes it.
export function stagedGates(bindingRoot: string, vaultPath: string, cfg?: GateConfig | null, cwd: string = bindingRoot, now: Date = new Date()): StagedGate[] {
  function git(args: readonly string[], encoding?: BufferEncoding): string;
  function git(args: readonly string[], encoding: 'buffer'): Buffer;
  function git(args: readonly string[], encoding?: NonNullable<GitOptions['encoding']>): string | Buffer {
    try { return runGit(['--literal-pathspecs', ...args], { cwd, timeout: 0, stderr: 'pipe', encoding }); } catch (err) {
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
  const gates = gateRule(top, vaultPath, cfg);
  const own = [...staged].filter((stagedFile: string) => (dirty.has(stagedFile) || !existsSync(stagedFile) || statSync(stagedFile).isFile()) && gates(stagedFile, () => blob(stagedFile)));
  // Only an HTML page references an image, a script or a requirements file. A page on disk and clean is gated as
  // gatedFiles finds it; one that differs or is gone, by its index version.
  const others = [...new Set([...gatedFiles(top, vaultPath, cfg), ...dirty])]
    .filter((pagePath: string) => !staged.has(pagePath) && extname(pagePath) === '.html' && (!dirty.has(pagePath) || gates(pagePath, () => blob(pagePath))) && depsOf(pagePath).some((dependency: string) => staged.has(dependency)));
  // A page that is untracked is skipped: nothing of it is committed.
  const untracked = others.length ? paths(git(['ls-files', '--others', '--full-name', '-z', '--', ...others])) : [];
  const pages = [...own, ...others.filter((pagePath: string) => !untracked.includes(pagePath))];
  const all = [...new Set(pages.flatMap(depsOf))];
  const inside = all.filter((dependency: string) => !/^\.\.(\/|$)/.test(relativeFile(top, dependency)));
  // A file outside the repository cannot be staged: it differs when it exists.
  const differ = new Set(all.filter((dependency: string) => !inside.includes(dependency) && existsSync(dependency)));
  if (inside.length) {
    for (const dirtyDependency of paths(git(['diff', '--name-only', '-z', '--', ...inside]))) differ.add(dirtyDependency);
    for (const untrackedDependency of paths(git(['ls-files', '--others', '--full-name', '-z', '--', ...inside]))) differ.add(untrackedDependency);
  }
  // Git reports physical paths. Use the physical binding root for ledger keys and output paths too.
  const repoRoot = realpathSync(bindingRoot);
  const cache: ManifestCache = {};
  return pages.map((pagePath: string) => {
    const content = read(pagePath) ?? undefined;
    const { verdict, reviewerChanged, units } = gateStatus(repoRoot, pagePath, { content, vaultPath });
    const missing = verdict ? 0 : missingEvidence(repoRoot, pagePath, vaultPath, units, cache, content, now);
    const differs = depsOf(pagePath).filter((dependency: string) => differ.has(dependency)).map((dependency: string) => ledgerKey(repoRoot, dependency));
    return { file: relativeFile(repoRoot, pagePath), verdict: differs.length ? null : verdict, ...(reviewerChanged && { reviewerChanged }), ...(missing && { missing }), ...(differs.length && { differs }) };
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
    const cites = changedCites(text, !pageBlocks(text, abs).size ? mdUnits(text) : [], units?.length ? units : null);
    const rows = checkCitations(cites, (cache.manifest ??= buildManifest(vaultPath, now)).entries, loadSchema(PLUGIN_ROOT), isoDay(now));
    return new Set(rows.filter((checked: ReturnType<typeof checkCitations>[number]) => checked.status === 'uncovered' && checked.type === 'id').map((checked: ReturnType<typeof checkCitations>[number]) => checked.value)).size;
  } catch { return 0; }
}

// The published files of a teach workspace the gate covers; `teach export` gates exactly these.
export const WORKSPACE_GATES: readonly string[] = [`${LESSONS_DIR}/*.html`, 'reference/*.html', 'README.md'];
const WORKSPACE_GATE_FILES = [...WORKSPACE_GATES, `${DRAFTS_DIR}/*.html`];

// gatedFiles's rule for one file (absolute, under repoRoot) whose content `read()` returns, read only for a code.globs
// match: what gate staged applies to the index. A path matches as expandFiles finds it on disk: relative to the root
// it is expanded at (a pattern's leading ./ dropped, an absolute pattern against the absolute path), with no folder
// above it in SKIP_DIRS (expandFiles prunes those folders; a file of such a name it prunes for some patterns only, and
// it matches here). A pattern with a .. segment matches the absolute path as resolved against the root, so one that
// leaves the root gates nothing under it. On Node 26, path.matchesGlob and fs.globSync agree on * and **, which pass no dot name.
function gateRule(repoRoot: string, vaultPath: string, cfg: GateConfig | null | undefined) {
  const workspaces = findWorkspaces(repoRoot, vaultPath);
  const slash = (nativePath: string) => nativePath.split(sep).join('/');
  const match = (root: string, file: string, globs: readonly string[]) => {
    const rel = slash(relative(root, file));
    if (/^\.\.(\/|$)/.test(rel) || rel.split('/').slice(0, -1).some((folder: string) => SKIP_DIRS.has(folder))) return false;
    return globs.some((glob: string) => (glob.split('/').includes('..') ? matchesGlob(slash(file), slash(resolve(root, glob)))
      : isAbsolute(glob) ? matchesGlob(file, glob) : matchesGlob(rel, glob.replace(/^(\.\/)+/, ''))));
  };
  return (file: string, read: () => Buffer) => !isFitScratchPath(dirname(file)) && (
    workspaces.some((ws: string) => match(ws, file, WORKSPACE_GATE_FILES)) || match(repoRoot, file, cfg?.gates?.globs ?? [])
    || (!!cfg?.code && match(repoRoot, file, cfg.code.globs) && extractCodeLinks(read().toString('utf8'), langFor(extname(file), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol))
  );
}

export function gatedFiles(repoRoot: string, vaultPath: string, cfg?: GateConfig | null): string[] {
  const inside = insideFileFilter(repoRoot);
  const files = findWorkspaces(repoRoot, vaultPath).flatMap((ws: string) => expandFiles(WORKSPACE_GATE_FILES, ws)).filter(inside);
  const globs = cfg?.gates?.globs ?? [];
  if (globs.length) files.push(...expandFiles(globs, resolve(repoRoot)).filter(inside));
  for (const codeFile of codeFiles(cfg, repoRoot).filter(inside)) {
    if (extractCodeLinks(readFileSync(codeFile, 'utf8'), langFor(extname(codeFile), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol)) files.push(codeFile);
  }
  return [...new Set(files)];
}

// P8a: design replies are bound to a captured prompt and the complete current input snapshot.
export { designSnapshot } from './design-inputs.ts';
export const DESIGN_IDS: readonly string[] = ['V01', 'V02', 'V03', 'V04', 'V05', 'V06', 'V07', 'V08', 'V09', 'V10', 'V11', 'V12'];
export const DESIGN_STATUSES: readonly string[] = ['MET', 'NOT MET', 'NOT APPLICABLE', 'CANNOT JUDGE'];

export function designPrompt(workspace: string, selector: string, options: DesignOptions = {}) {
  const snapshot = designSnapshot(workspace, selector, options);
  const reader = storeReaderPrompt(workspace, 'design', { ...snapshot, options });
  return { reader, prompt: `Reader: ${reader}\n${snapshot.prompt}` };
}

function designReply(doc: unknown, snapshot: ReturnType<typeof designSnapshot>) {
  const invalid = () => new Error('design reply: expected twelve known criteria with valid status, evidence and reason');
  if (!isRecord(doc) || doc.version !== 1 || !Array.isArray(doc.criteria) || doc.criteria.length !== DESIGN_IDS.length) throw invalid();
  const seen = new Set<string>();
  let pass = true;
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  if ('notes' in doc && (!Array.isArray(doc.notes) || !doc.notes.every(text))) throw invalid();
  for (const entry of doc.criteria) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !DESIGN_IDS.includes(entry.id) || seen.has(entry.id) ||
        typeof entry.status !== 'string' || !DESIGN_STATUSES.includes(entry.status) || !text(entry.reason) ||
        !Array.isArray(entry.evidence) || !entry.evidence.length) throw invalid();
    seen.add(entry.id);
    for (const evidence of entry.evidence) if (!isRecord(evidence) || !text(evidence.file) || !snapshot.read.includes(evidence.file) ||
        !text(evidence.location) || !text(evidence.quote)) throw invalid();
    if (entry.status === 'NOT APPLICABLE' && (!/^Absent condition:\s*\S.+/s.test(entry.reason) || /(?:cannot|could not|unable to|lack(?:ed|ing)? access|unreadable|not supplied|missing evidence)/i.test(entry.reason))) throw invalid();
    if (entry.id === 'V11' && !snapshot.rendering && ['MET', 'NOT APPLICABLE'].includes(entry.status)) throw new Error('design reply: V11 needs rendering evidence');
    if (!['MET', 'NOT APPLICABLE'].includes(entry.status)) pass = false;
  }
  return { verdict: pass ? 'PASS' : 'FAIL', evidence: doc };
}

export function recordDesign(root: string, workspace: string, selector: string, reader: string, reply: unknown, now = new Date()) {
  const capture = readReaderPrompt(workspace, 'design', reader);
  const options = isRecord(capture.options) && typeof capture.options.rendering === 'string' ? { rendering: capture.options.rendering } : {};
  const snapshot = designSnapshot(workspace, selector, options);
  if (snapshot.page !== capture.page || snapshot.inputHash !== capture.inputHash || snapshot.repairHash !== capture.repairHash) throw new Error('design reply: snapshot changed; run teach design again');
  const result = designReply(reply, snapshot);
  const file = ledgerKey(root, join(workspace, snapshot.page));
  if (file.startsWith('../') || isAbsolute(file)) throw new Error('design reply: ledger does not contain the lesson');
  assertInsideVault(root, join(root, LEDGER_FILENAME));
  const current = designSnapshot(workspace, selector, options);
  if (current.inputHash !== snapshot.inputHash) throw new Error('design reply: snapshot changed before recording');
  storeReaderReply(workspace, 'design', reader, result.evidence, () => appendLedgerRow(root, {
    event: 'teach-gate', version: 2, gate: 'design', file, sha256: snapshot.sha256, renderingRecord: options.rendering ?? snapshot.renderingName,
    inputHash: snapshot.inputHash, repairHash: snapshot.repairHash, verdict: result.verdict,
    ts: now.toISOString(), readers: [reader], evidence: result.evidence,
  }));
  return { verdict: result.verdict, file };
}

export function lessonReaderPrompt(workspace: string, selector: string, kind: LessonReaderKind, vault: string) {
  const snapshot = lessonReaderSnapshot(workspace, selector, kind, vault);
  const reader = storeReaderPrompt(workspace, kind, snapshot);
  return { reader, prompt: snapshot.prompt };
}

const LESSON_CHECKS: Readonly<Record<string, string>> = {
  L01: 'Lead', L02: 'Thread', L03: 'Terms', L04: 'Why', L05: 'Example', L06: 'Quiz',
  L07: 'Step or task', L08: 'Register', L09: 'Contradictions', L10: 'Before the first step', L11: 'Meaning for the learner',
};
type ReaderFinding = { location: string; quote: string; problem: string };
type ReaderCheck = { id: string; result: string; findings: ReaderFinding[]; reason: string };

function lessonReply(reply: string): ReaderCheck[] {
  const block = /^\s*```json\r?\n([\s\S]*?)\r?\n```[ \t]*\r?\n(?:[ \t]*\r?\n)*(?=VERDICT:)/.exec(reply);
  if (!block) throw new Error('reader reply: expected one fenced JSON block before the verdict');
  let doc: unknown;
  try { doc = JSON.parse(block[1] ?? ''); }
  catch { throw new Error('reader reply: malformed JSON'); }
  const invalid = () => new Error('reader reply: expected eleven known checks with valid result, location, quote, problem and reason');
  if (!isRecord(doc) || doc.version !== 1 || !Array.isArray(doc.checks) || doc.checks.length !== Object.keys(LESSON_CHECKS).length) throw invalid();
  const seen = new Set<string>();
  const checks: ReaderCheck[] = [];
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  for (const entry of doc.checks) {
    if (!isRecord(entry) || !text(entry.id) || !Object.hasOwn(LESSON_CHECKS, entry.id) || seen.has(entry.id) ||
        !text(entry.result) || !['PASS', 'FAIL', 'CANNOT JUDGE'].includes(entry.result)) throw invalid();
    seen.add(entry.id);
    const findings: ReaderFinding[] = [];
    if (entry.result === 'FAIL') {
      if (!Array.isArray(entry.findings) || !entry.findings.length) throw invalid();
      for (const finding of entry.findings) {
        if (!isRecord(finding) || !text(finding.location) || !text(finding.quote) || !text(finding.problem)) throw invalid();
        findings.push({ location: finding.location, quote: finding.quote, problem: finding.problem });
      }
    }
    if (entry.result === 'PASS' && 'findings' in entry && (!Array.isArray(entry.findings) || entry.findings.length)) throw invalid();
    if (entry.result === 'CANNOT JUDGE' && !text(entry.reason)) throw invalid();
    checks.push({ id: entry.id, result: entry.result, findings, reason: text(entry.reason) ? entry.reason : '' });
  }
  return checks.sort((left, right) => left.id.localeCompare(right.id));
}

export function recordLessonReader(root: string, workspace: string, selector: string, kind: LessonReaderKind, reader: string, reply: string, vault: string, now = new Date()) {
  const capture = readReaderPrompt(workspace, kind, reader);
  const snapshot = lessonReaderSnapshot(workspace, selector, kind, vault);
  if (capture.page !== snapshot.page || capture.inputHash !== snapshot.inputHash || capture.repairHash !== snapshot.repairHash) throw new Error('reader reply: snapshot changed; prepare a fresh reader');
  const matches = [...reply.matchAll(/^VERDICT:.*$/gm)];
  const verdict = /^VERDICT: (READS|REVISE|COMPLETE|INCOMPLETE)(?!\p{L})/u.exec(matches[0]?.[0] ?? '')?.[1];
  const allowed = kind === 'lesson' ? ['READS', 'REVISE'] : ['COMPLETE', 'INCOMPLETE'];
  const passed = verdict === 'READS' || verdict === 'COMPLETE';
  if (matches.length !== 1 || !verdict || !allowed.includes(verdict) || (passed && !/^VERDICT: (READS|COMPLETE)\s*$/.test(reply.slice(matches[0]?.index)))) throw new Error('reader reply: missing or malformed final verdict');
  if (kind === 'lesson' && lessonReply(reply).every(check => check.result === 'PASS') !== passed) throw new Error('reader reply: verdict disagrees with checks');
  if (verdict === 'COMPLETE') for (const id of snapshot.deferred) {
    const matching = reply.split(/\r?\n/).map(line => line.replace(/^\s*\||\|\s*$/g, '').split('|').map(field => field.trim())).filter(fields => fields[0] === id);
    const stateIndex = 3;
    const evidenceIndex = 4;
    if (matching.length !== 1 || matching[0]?.[stateIndex] !== 'safe later' || !matching[0]?.[evidenceIndex]) throw new Error('reader reply: each deferral needs one safe later assessment with evidence');
  }
  const file = ledgerKey(root, join(workspace, snapshot.page));
  if (file.startsWith('../') || isAbsolute(file)) throw new Error('reader reply: ledger does not contain the lesson');
  assertInsideVault(root, join(root, LEDGER_FILENAME));
  const current = lessonReaderSnapshot(workspace, selector, kind, vault);
  if (current.inputHash !== snapshot.inputHash) throw new Error('reader reply: snapshot changed before recording');
  storeReaderReply(workspace, kind, reader, reply, () => appendLedgerRow(root, {
    event: 'teach-gate', version: 2, gate: kind, file, sha256: snapshot.sha256,
    inputHash: snapshot.inputHash, repairHash: snapshot.repairHash, verdict: passed ? 'PASS' : 'FAIL',
    ts: now.toISOString(), readers: [reader], evidence: { reply },
  }));
  return { verdict: passed ? 'PASS' : 'FAIL', file };
}

const FINDING_READER_PREFIX = 8;
type LessonFinding = { id: string; text: string };

function readerFindings(row: LedgerRow): (string | null)[] {
  if (!isRecord(row.evidence)) return [];
  if (row.gate === 'design') {
    const criteria = Array.isArray(row.evidence.criteria) ? row.evidence.criteria : [];
    const notes = Array.isArray(row.evidence.notes) ? row.evidence.notes : [];
    return [...criteria.filter(entry => isRecord(entry) && !['MET', 'NOT APPLICABLE'].includes(String(entry.status)))
      .flatMap(entry => isRecord(entry) && typeof entry.reason === 'string' ? [entry.reason] : []),
    ...notes.filter(note => typeof note === 'string' && note.trim().length > 0).map(() => null)];
  }
  if (!['lesson', 'depth'].includes(String(row.gate)) || typeof row.evidence.reply !== 'string') return [];
  if (row.gate === 'lesson' && /^\s*```json\s*$/m.test(row.evidence.reply)) {
    return lessonReply(row.evidence.reply).flatMap(check => {
      const label = `${check.id} ${LESSON_CHECKS[check.id]}`;
      if (check.result === 'CANNOT JUDGE') return [`${label}: CANNOT JUDGE — ${check.reason}`];
      return check.findings.map(finding => `${label}, ${finding.location}: "${finding.quote}" — ${finding.problem}`);
    });
  }
  const findings: (string | null)[] = [];
  let active = row.gate === 'lesson';
  let advisory = false;
  let current: string[] | undefined;
  const finish = () => { if (current) findings.push(advisory ? null : current.join('\n').trim()); current = undefined; };
  for (const line of row.evidence.reply.split(/\r?\n/)) {
    if (/^\s*VERDICT:/.test(line)) break;
    if (row.gate === 'depth' && /^\S.*:\s*.*$/.test(line) && !line.startsWith('- ')) {
      finish();
      active = /^(?:Lacking|Not asked):\s*$/.test(line);
      advisory = /^Not asked:/.test(line);
      continue;
    }
    const item = active && (row.gate === 'lesson' ? /^\s*\d+\.\s+(.*)$/.exec(line) : /^- (.*)$/.exec(line));
    if (item) { finish(); current = [item[1] ?? '']; }
    else if (current) current.push(line);
  }
  finish();
  return findings;
}

function lessonFindings(rows: LedgerRow[]): LessonFinding[] {
  return rows.flatMap(row => {
    if (row.event !== 'teach-gate' || !Array.isArray(row.readers) || typeof row.readers[0] !== 'string') return [];
    const prefix = `${String(row.gate)}-${row.readers[0].slice(0, FINDING_READER_PREFIX)}`;
    if (!isPlainName(prefix)) return [];
    return readerFindings(row).map((text, index) => ({ id: `${prefix}-${index + 1}`, text }))
      .filter((finding): finding is LessonFinding => finding.text !== null);
  });
}

// Closure policy is separate from extraction.
function findingClosed(rows: LedgerRow[], finding: LessonFinding, page?: string): boolean {
  return rows.some(row => row.event === 'teach-finding' && row.version === 1 && row.finding === finding.id &&
    ((row.action === 'keep' && typeof row.reason === 'string' && row.reason.trim().length > 0) ||
     ((row.action === 'fixed' || (row.action === 'same-as-kept' && typeof row.fault === 'string' && row.fault.length > 0 && isPlainName(row.fault))) && typeof row.reader === 'string' && isPlainName(row.reader) &&
      typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) && (page === undefined || row.sha256 === page))));
}

const CLOSED_PASS = 'PASS (findings closed)';
function closedFailReceipt(rows: LedgerRow[], row: LedgerRow | undefined, page: string): boolean {
  if (!row || (row.gate !== 'lesson' && row.gate !== 'design') || row.verdict !== 'FAIL') return false;
  const findings = lessonFindings([row]);
  return findings.length > 0 && findings.every(finding => findingClosed(rows, finding, page));
}

function fixesSnapshot(workspace: string, selector: string, requireFormat = true) {
  const page = pageName(workspace, selector);
  const bytes = designFile(workspace, page);
  if (!bytes || (requireFormat && !isFormat2(bytes.toString('utf8')))) throw new Error('reader input: fixes requires a format 2 lesson');
  return { page, sha256: contentHash(bytes) };
}

export function fixesPrompt(root: string, workspace: string, selector: string) {
  const snapshot = fixesSnapshot(workspace, selector);
  const file = ledgerKey(root, join(workspace, snapshot.page));
  const rows = ledgerRows(root).filter(row => row.file === file);
  const allFindings = lessonFindings(rows);
  const findings = allFindings.filter(finding => !findingClosed(rows, finding));
  const kept = new Map<string, { reason: string; finding: LessonFinding }>();
  for (const row of rows) {
    if (row.event !== 'teach-finding' || row.version !== 1 || row.action !== 'keep' ||
        typeof row.fault !== 'string' || !row.fault || !isPlainName(row.fault) || kept.has(row.fault) ||
        typeof row.reason !== 'string' || !row.reason.trim()) continue;
    const finding = allFindings.find(entry => entry.id === row.finding);
    if (finding) kept.set(row.fault, { reason: row.reason, finding });
  }
  const keptLines = kept.size ? ['Kept faults:', ...[...kept].map(([fault, { reason, finding }]) =>
    `${screenName(fault)}: ${screenText(reason, DISPLAY_MAX)} (first kept as ${screenName(finding.id)}: ${screenText(finding.text, DISPLAY_MAX)})`)] : [];
  if (!findings.length) return ['no open findings', ...keptLines].join('\n');
  const reader = storeReaderPrompt(workspace, 'fixes', { ...snapshot, findings, keptFaults: [...kept.keys()] });
  return [`Reader: ${reader}`, `Page: ${screenName(snapshot.page)}`,
    ...findings.map(finding => `${screenName(finding.id)}: ${screenText(finding.text, DISPLAY_MAX)}`), ...keptLines].join('\n');
}

export function recordFixes(root: string, workspace: string, selector: string, reader: string, reply: string, now = new Date()) {
  const capture = readReaderPrompt(workspace, 'fixes', reader);
  const snapshot = fixesSnapshot(workspace, selector, false);
  if (capture.page !== snapshot.page || capture.sha256 !== snapshot.sha256) throw new Error('reader reply: snapshot changed; prepare a fresh checker');
  if (!Array.isArray(capture.findings) || !capture.findings.length) throw new Error('reader capture: invalid findings');
  const ids: string[] = [];
  for (const finding of capture.findings) {
    if (!isRecord(finding) || typeof finding.id !== 'string' || !isPlainName(finding.id) || typeof finding.text !== 'string') throw new Error('reader capture: invalid finding');
    ids.push(finding.id);
  }
  const lines = reply.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.pop() !== 'VERDICT: CHECKED') throw new Error('reader reply: missing or malformed final verdict');
  const seen = new Set<string>();
  const fixed: string[] = [];
  const sameAsKept: { finding: string; fault: string }[] = [];
  for (const line of lines) {
    const match = /^([^|]+) \| (fixed|not fixed|same as kept) \| (.+)$/.exec(line);
    const [, id, state, evidence] = match ?? [];
    if (!id || !evidence || !ids.includes(id) || seen.has(id)) throw new Error('reader reply: unknown, duplicate or malformed finding line');
    seen.add(id);
    if (state === 'fixed') {
      if (!/(?:"[^"\r\n]+?"|“[^”\r\n]+?”|'[^'\r\n]+?')/.test(evidence)) throw new Error('reader reply: fixed finding needs a quote');
      fixed.push(id);
    }
    if (state === 'same as kept') {
      const fault = Array.isArray(capture.keptFaults) ? capture.keptFaults.find((name): name is string =>
        typeof name === 'string' && name.length > 0 && isPlainName(name) && evidence.startsWith(`${name} | `)) : undefined;
      if (!fault) throw new Error('reader reply: unknown kept fault');
      const quote = evidence.slice(`${fault} | `.length);
      if (![...quote.matchAll(/"([^"\r\n]+)"|“([^”\r\n]+)”|'([^'\r\n]+)'/g)]
        .some(([, straight, curly, single]) => (straight ?? curly ?? single ?? '').trim().length > 0)) throw new Error('reader reply: same as kept finding needs a non-empty quote');
      sameAsKept.push({ finding: id, fault });
    }
  }
  if (seen.size !== ids.length) throw new Error('reader reply: missing finding line');
  const file = ledgerKey(root, join(workspace, snapshot.page));
  if (file.startsWith('../') || isAbsolute(file)) throw new Error('reader reply: ledger does not contain the lesson');
  assertInsideVault(root, join(root, LEDGER_FILENAME));
  if (fixesSnapshot(workspace, selector, false).sha256 !== snapshot.sha256) throw new Error('reader reply: snapshot changed before recording');
  storeReaderReply(workspace, 'fixes', reader, reply, () => {
    for (const finding of fixed) appendLedgerRow(root, {
      event: 'teach-finding', version: 1, action: 'fixed', file, finding, reader,
      sha256: snapshot.sha256, ts: now.toISOString(),
    });
    for (const { finding, fault } of sameAsKept) appendLedgerRow(root, {
      event: 'teach-finding', version: 1, action: 'same-as-kept', file, finding, fault, reader,
      sha256: snapshot.sha256, ts: now.toISOString(),
    });
  });
  return { fixed: fixed.length, sameAsKept: sameAsKept.length, notFixed: ids.length - fixed.length - sameAsKept.length };
}

export function keepLessonFinding(root: string, page: string, finding: string, reason: string, fault: string, now = new Date()) {
  if (!reason.trim()) throw new Error('finding keep: expected a non-empty reason');
  if (!fault || !isPlainName(fault)) throw new Error('finding keep: expected a non-empty plain fault name');
  const file = ledgerKey(root, page);
  if (file.startsWith('../') || isAbsolute(file)) throw new Error('finding keep: ledger does not contain the lesson');
  const rows = ledgerRows(root).filter(row => row.file === file);
  if (!isPlainName(finding) || !lessonFindings(rows).some(entry => entry.id === finding)) throw new Error('finding keep: unknown finding');
  assertInsideVault(root, join(root, LEDGER_FILENAME));
  appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'keep', file, finding, reason, fault, ts: now.toISOString() });
}

const LESSON_GATE_VERSION = 2;
type LessonGateRow = { gate: string; status: string };
// Receipts retain aggregate hashes, not per-file hashes: never infer a particular
// repair file from repairHash. Only design separates rendering from repair inputs.
function lessonReceiptReason(row: LedgerRow | undefined, snapshot: { sha256: string; repairHash: string; inputHash: string; rendering?: boolean }, rendering = false): string {
  if (!row) return 'missing: no receipt';
  if (row.sha256 !== snapshot.sha256) return 'stale: page changed';
  if (typeof row.repairHash === 'string' && row.repairHash !== snapshot.repairHash) return 'stale: repair inputs changed';
  if (rendering && !snapshot.rendering) return 'stale: rendering record missing or stale';
  if (row.inputHash !== snapshot.inputHash) return rendering && row.repairHash === snapshot.repairHash ? 'stale: rendering record changed' : 'stale: inputs changed';
  if (row.verdict === 'FAIL' || row.verdict === 'MISFIT' || row.verdict === 'FAIL-as-sent') return `failed: last receipt is ${row.verdict}`;
  return 'stale: inputs changed';
}

export function lessonGateStatus(root: string, page: string, vault: string) {
  const lesson = lessonPage(page);
  if (!lesson) throw new Error('lesson gates: expected one lesson');
  const file = ledgerKey(root, page);
  const rows = ledgerRows(root).filter(row => row.file === file);
  const modern = isFormat2(readFileSync(page, 'utf8'));
  const gates: LessonGateRow[] = [];
  const sha256 = contentHash(readFileSync(page));
  const inputs: string[] = [sha256];
  if (!modern) {
    const history = rows.some(row => row.event === 'teach-publish' && row.version === LESSON_GATE_VERSION);
    if (history || lesson.draft) gates.push({ gate: 'format', status: 'format 2 declaration required' });
    else {
      gates.push({ gate: 'claims', status: gateStatus(root, page).verdict ? 'PASS' : 'missing or stale' });
      const subject = fitSubject(page);
      if (subject) gates.push({ gate: 'fit', status: fitStatus(root, subject).verdict === 'FITS' ? 'PASS' : 'missing or stale' });
    }
  } else {
    for (const gate of ['lint', 'fit', 'lesson', 'design', 'depth', 'claims']) {
      if (gate === 'depth' && lesson.review) { gates.push({ gate, status: 'not required for a review lesson' }); continue; }
      let pass = false;
      const row = rows.findLast(row => gate === 'fit' || gate === 'claims' ? row.event === gate : row.event === 'teach-gate' && row.gate === gate);
      let reason = !row ? 'missing: no receipt' : row.sha256 !== sha256 ? 'stale: page changed' : 'stale: inputs changed';
      try {
        if (gate === 'lint') {
          const snapshot = lessonLintSnapshot(lesson.workspace, relativeFile(lesson.workspace, page), vault);
          reason = lessonReceiptReason(row, snapshot);
          inputs.push(snapshot.inputHash);
          pass = row?.verdict === 'PASS' && row.inputHash === snapshot.inputHash;
        } else if (gate === 'fit') {
          const subject = fitSubject(page);
          const fit = subject && fitStatus(root, subject);
          if (fit) inputs.push(fit.hash);
          pass = Boolean(fit && fit.verdict === 'FITS');
          if (fit) reason = lessonReceiptReason(row && { ...row, inputHash: row.fit }, { sha256, repairHash: designSnapshot(lesson.workspace, relativeFile(lesson.workspace, page)).repairHash, inputHash: fit.hash });
        } else if (gate === 'claims') {
          const claims = gateStatus(root, page, { vaultPath: vault });
          inputs.push(JSON.stringify(claims));
          pass = Boolean(claims.verdict);
          if (row && Array.isArray(row.extra) && row.extra.every((id: unknown): id is string => typeof id === 'string')) {
            const snapshot = lessonClaimsSnapshot(lesson.workspace, relativeFile(lesson.workspace, page), vault, row.extra);
            reason = lessonReceiptReason(row, { ...snapshot, sha256 });
            if (row.sha256 === sha256 && row.repairHash === snapshot.repairHash && !knownReviewer(row.reviewer, reviewers())) reason = 'stale: inputs changed';
          }
        } else if (gate === 'lesson' || gate === 'depth' || gate === 'design') {
          const options = typeof row?.renderingRecord === 'string' ? { rendering: row.renderingRecord } : {};
          const snapshot = gate === 'design' ? designSnapshot(lesson.workspace, relativeFile(lesson.workspace, page), options) : lessonReaderSnapshot(lesson.workspace, relativeFile(lesson.workspace, page), gate, vault);
          inputs.push(snapshot.inputHash);
          reason = lessonReceiptReason(row, snapshot, gate === 'design');
          const fresh = row?.inputHash === snapshot.inputHash && row.repairHash === snapshot.repairHash && (gate !== 'design' || 'rendering' in snapshot && snapshot.rendering === true);
          pass = row?.verdict === 'PASS' && fresh;
          if (fresh && row?.sha256 === sha256 && closedFailReceipt(rows, row, sha256)) reason = CLOSED_PASS;
        }
      } catch { /* An unreadable input cannot pass. */ }
      gates.push({ gate, status: pass ? 'PASS' : reason });
    }
  }
  const open = modern ? lessonFindings(rows).filter(finding => !findingClosed(rows, finding)) : [];
  if (modern) {
    gates.push({ gate: 'findings', status: open.length ? `${open.length} open` : 'PASS' });
    inputs.push(JSON.stringify(open));
  }
  return { inputHash: contentHash(JSON.stringify(inputs)), pass: gates.every(row => row.status === 'PASS' || row.status === CLOSED_PASS || row.status === 'not required for a review lesson'), gates, lines: [...gates.map(row => `${row.gate}: ${row.status}`), ...open.map(finding => `  ${screenName(finding.id)}: ${screenText(finding.text)}`)] };
}
