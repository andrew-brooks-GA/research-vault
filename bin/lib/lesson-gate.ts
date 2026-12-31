// Gate units, dependencies and file discovery for teaching workspaces.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside } from './containment.ts';
import { SKIP_DIRS } from './files.ts';
import type { SkippedDirectoryPredicate } from './files.ts';
import type { GateEvidenceImage, GateFormatProvider, GateUnit } from './gate-contract.ts';
import { parseBlocks, blockSpans, imgAttr, DRAFTS_DIR, LESSONS_DIR, isLessonWorkspace, lessonPage, lessonNumberOf, lessonShape, publishedPagePath, taskRequirementsBlock } from './lesson-format.ts';
import { imageTarget } from './serve-file.ts';
import { SHORT_DIR } from './short-lesson.ts';
import { TASK_REQUIREMENTS_FILE } from './task-requirements.ts';
import { isRecord, parseJson } from './unknowns.ts';

export { publishedPagePath as lessonLedgerKeyAlias } from './lesson-format.ts';

type RemovedSpan = { start: number; end: number; replacement: string };
type ImageRef = { shipped: boolean; src: string; markup: string; path: string; file: string; ok: boolean; body: Buffer | null };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const UNIT_SUFFIX_START = 2;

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
export const lessonProvider: GateFormatProvider = ({ text: html, page }) => {
  if (!pageBlocks(html, page).size) return undefined;
  const units = new Map<string, GateUnit>();
  const task = page && taskFile(page);
  const requirementsBlock = taskRequirementsBlock(lessonShape(html));
  const addUnit = (id: string, hashInput: GateUnit['hashInput'] | (() => Buffer), shipped: boolean = false) => {
    let invalidatesExactPass: GateUnit['invalidatesExactPass'] = 'never';
    if (id.startsWith('img:') || id.startsWith('script:')) invalidatesExactPass = 'always';
    else if (id === requirementsBlock) invalidatesExactPass = requirementsBlock === 'task' ? 'always' : 'whenPreviouslyHashed';
    let input = hashInput;
    units.set(id, {
      id,
      get hashInput() {
        if (typeof input === 'function') input = input();
        return input;
      },
      invalidatesExactPass,
      ...(shipped ? { shipped: true } : {}),
    });
  };
  const spans = blockSpans(html);
  const names = new Set(spans.map((span: ReturnType<typeof blockSpans>[number]) => span.name));
  const seen = new Set<string>();
  const removed: RemovedSpan[] = [];
  // Reserve real names before assigning suffixes: note#2 can itself be a real name.
  // Reserve rest for the residual and keep the legacy suffix for __proto__.
  const unique = (base: string, repeated: boolean = false) => {
    let name = repeated ? base + `#${UNIT_SUFFIX_START}` : base, suffix = repeated ? UNIT_SUFFIX_START + 1 : UNIT_SUFFIX_START;
    while (name === 'rest' || name === '__proto__' || units.has(name) || (name !== base && names.has(name))) name = base + '#' + suffix++;
    return name;
  };
  for (const { name, html: inner, start, end } of spans) {
    const repeated = seen.has(name);
    seen.add(name);
    const cover = (spanStart: number, spanEnd: number, replacement: string = '\0') => removed.push({ start: spanStart, end: spanEnd, replacement });
    if (name === 'fact' && !repeated) {
      const paragraphs = [...inner.matchAll(/<p\b[^>]*>[\s\S]*?<\/p>/gi)];
      paragraphs.forEach((paragraph: RegExpExecArray, i: number) => {
        addUnit(unique(`fact:${i}`), paragraph[0]);
        cover(start + paragraph.index, start + paragraph.index + paragraph[0].length);
      });
      if (!paragraphs.length) { addUnit(unique(name), inner); cover(start, end); }
    } else if (name === 'quiz' && !repeated) {
      const script = /<script\b[^>]*\bdata-quiz\b[^>]*>([\s\S]*?)<\/script>/i.exec(inner);
      const scriptText = script?.[1];
      let quiz = null;
      try { quiz = parseJson(scriptText ?? 'null'); } catch { /* the whole block is a unit */ }
      if (script && scriptText !== undefined && isRecord(quiz) && Array.isArray(quiz.items)) {
        quiz.items.forEach((item: unknown, i: number) => { addUnit(unique(`quiz:${i}`), JSON.stringify(item)); });
        const offset = start + script.index + script[0].indexOf('>') + 1;
        cover(offset, offset + scriptText.length, '\0' + JSON.stringify({ ...quiz, items: quiz.items.map(() => null) }) + '\0');
      } else { addUnit(unique(name), inner); cover(start, end); }
    } else {
      // Evidence can use the cut without opening the requirements file. Hashing still requires its bytes.
      addUnit(unique(name, repeated), name === requirementsBlock && task
        ? () => Buffer.concat([Buffer.from(inner + '\0'), readFileSync(task)]) : inner);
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
  addUnit('rest', 'rest\0' + rest + html.slice(offset));
  const evidenceImages = new Map<string, GateEvidenceImage>();
  if (page) {
    for (const script of imageRefs(html, page, { scripts: true })) {
      addUnit(unique(`script:${script.src}`), scriptHashInput(script), script.shipped);
    }
    for (const image of imageRefs(html, page)) {
      let name = `img:${image.src}`;
      while (units.has(name)) name += '#';
      const marker = Buffer.from(image.markup + (image.body ? '\0f' : '\0m'));
      addUnit(name, image.body ? Buffer.concat([marker, image.body]) : marker);
      if (image.body) evidenceImages.set(image.path, { path: image.path, file: image.file, bytes: image.body });
    }
  }
  return { units: [...units.values()], ranges: [], evidenceImages: [...evidenceImages.values()] };
};

// A page's data-block elements, none for a Markdown file: what it quotes in a code span or fence is not its own block.
const pageBlocks = (text: string, page: string | null) => (page && extname(page) === '.md' ? new Map<string, unknown>() : parseBlocks(text));

// The workspace is the nearest directory above the page that holds MISSION.md, else the page's grandparent.
function workspaceOf(page: string) {
  for (let dir = dirname(page); dirname(dir) !== dir; dir = dirname(dir)) if (existsSync(join(dir, 'MISSION.md'))) return dir;
  return dirname(dirname(page));
}

// These folders supply bytes to the claims verdict and are independent of the serving allowlist.
const IMAGE_DIRS: readonly string[] = ['lessons', 'reference', 'assets'];
const SCRIPT_DIRS: readonly string[] = [...IMAGE_DIRS, 'brand'];
// What the gate treats as an image file; any other target of an <img> (a lesson, a text file) counts as no file.
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp']);

// Each <img> of the page that has a src (a tag named in prose has none): its src, its figure markup, and
// imageTarget's workspace-relative path with the bytes read from disk (body null when the target is no image file).
// Scripts use the same resolution and containment, without the image extension filter; URLs are excluded before resolution.
function imageRefs(html: string, page: string, { bytes = true, scripts = false }: { bytes?: boolean; scripts?: boolean } = {}): ImageRef[] {
  const abs = resolve(page);
  const ws = workspaceOf(abs);
  const dirs = scripts ? SCRIPT_DIRS : IMAGE_DIRS;
  const figs = [...html.matchAll(/<figure\b[\s\S]*?<\/figure>/gi)];
  const refs: ImageRef[] = [];
  for (const tagMatch of html.matchAll(scripts ? /<script\b([^>]*)>/gi : /<img\b([^>]*)>/gi)) {
    const attrs = tagMatch[1];
    if (attrs === undefined) throw new Error('imageRefs: expected tag attributes');
    const src = imgAttr(attrs, 'src');
    if (src === undefined || (scripts && /^[a-z][a-z0-9+.-]*:|^\/\//i.test(src))) continue;
    const fig = figs.find((figureMatch: RegExpExecArray) => figureMatch.index < tagMatch.index && tagMatch.index < figureMatch.index + figureMatch[0].length);
    const target = imageTarget(ws, dirname(publishedPagePath(abs)), src, { bytes: false, dirs });
    if (scripts && (!existsSync(join(ws, 'MISSION.md')) || src.includes('\\') || !dirs.includes(target.path.replace(/\/.*/s, '')))) continue;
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
function scriptHashInput(script: Pick<ImageRef, 'path' | 'body'>): Buffer {
  return Buffer.concat([Buffer.from(`script\0${script.path}\0${script.body === null ? 'missing' : 'file'}\0`), script.body ?? Buffer.alloc(0)]);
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

// The files beside a page whose bytes or absence its verdict reads, present or not: local images and scripts
// in the gate's folders, and the requirements file. None for a page with no data-block (unitHashes).
export function pageDeps(html: string, page: string) {
  if (!pageBlocks(html, page).size) return [];
  const images = imageRefs(html, page, { bytes: false }).filter((ref: ImageRef) => IMAGE_EXTS.has(extname(ref.path).toLowerCase()) && IMAGE_DIRS.includes(ref.path.replace(/\/.*/s, '')));
  return [...images, ...imageRefs(html, page, { bytes: false, scripts: true })].map((ref: ImageRef) => ref.file).concat(taskPath(page) ?? []);
}

// Directories holding MISSION.md, walked from repoRoot; the vault itself is never searched.
export function findWorkspaces(repoRoot: string, vaultPath: string, isSkippedDirectory: SkippedDirectoryPredicate): string[] {
  const vault = resolve(vaultPath);
  const out: string[] = [];
  const walk = (dir: string) => {
    if (isSkippedDirectory(dir)) return;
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

// The published files of a teach workspace the gate covers. `teach export` gates these, and short pages by shortRefusal.
export const WORKSPACE_GATES: readonly string[] = [`${LESSONS_DIR}/*.html`, 'reference/*.html', 'README.md'];
// A short lesson page is gated where it is written. The course page (index.html) is generated from the mission and the
// path, with fixed help text (short-course.ts), so it is not gated.
export const WORKSPACE_GATE_FILES = [...WORKSPACE_GATES, `${DRAFTS_DIR}/*.html`, `${SHORT_DIR}/[0-9][0-9][0-9][0-9]-*.html`];
