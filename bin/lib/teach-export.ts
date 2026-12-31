// research-teach export: build and write a static copy of the workspace.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, lstatSync, rmSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapePathControls, isInside, isInsideWorkspaceFolder } from './containment.ts';
import { expandFiles } from './files.ts';
import { isFitScratchPath } from './fit-store.ts';
import type { buildManifest } from './manifest.ts';
import { PICTURE_DIRS, STATIC_DIRS, imageTarget, navHtml, serveFile, withNav } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { LESSON_ID_RE, attrOf, openingTags, extractCites, loadsQuizScript, README_SECTIONS, FOLLOWUP, CONNECT_LEAD, uniq } from './lesson-format.ts';
import { WORKSPACE_GATES } from './lesson-gate.ts';
import { teachGate } from './teach-gate.ts';
import { fitSubject, lessonFits } from './fit.ts';
import { readLabs, checkLessonLabPin, labScripts, readLabScript, labSecretValues } from './labs.ts';
import { scanCast } from './cast.ts';
import { courseSecretExamples } from './lesson.ts';
import { findSecrets, secretSafe } from './secrets.ts';
import type { SecretValues } from './secrets.ts';
import type { labRunner } from './labs.ts';
import { ledgerReader } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { publication, shortRefusal, shortSubject } from './short-checks.ts';
import { courseState, isShortCourse } from './short-course.ts';
import { hasShortCoursePage, overShortMax, SHORT_COURSE_PAGE, SHORT_DIR, SHORT_SCRIPT } from './short-lesson.ts';
import { readBrand, withBrand } from './brand.ts';
import { screenName, screenText } from './screen.ts';
import { escapeHtml, escapeRegExp } from './escape.ts';
import { EXIT_FAIL } from './exit-codes.ts';
import { isReadingCourse, workspaceKey } from './teach.ts';
import { WORKSPACE_TEXT_MAX, readLessonIndex, linkable, FENCE_RE, readmeText, withDividers, dividerHtml, indexHtml } from './teach-pages.ts';
import type { Brand, DividedIndex, Labs, LessonIndex } from './teach-pages.ts';

// Positions in the imported README_SECTIONS tuple.
const README_HOW_TO_TAKE_INDEX = 2;
const EXECUTABLE_MODE = 0o755;

type ExportPageOptions = { key: string; index: DividedIndex; brand?: Brand | undefined; year?: number | undefined };
type SourceEntry = Pick<ReturnType<typeof buildManifest>['entries'][number], 'id' | 'title' | 'summary' | 'source_url' | 'excerpt_of'>;
export type RunnerOptions = Parameters<typeof labRunner>[1];
export type ServedBody = NonNullable<ReturnType<typeof serveFile>['body']>;
type ExportOptions = { vaultPath: string; entries: readonly SourceEntry[]; skipUngated?: boolean | undefined; env?: RunnerOptions['env'] | undefined; now?: Date | undefined };
type ExportResult = { code: typeof EXIT_FAIL; lines: string[]; error: string | null } |
  { code: 0; lines: string[]; files: Map<string, ServedBody>; executable: Set<string> };

// Spec 48: `teach export`, a static copy of the workspace that works from file://. An exported page is the
// served page (serveFile, indexHtml) passed through exportPage; everything is built in memory and checked before
// the command writes a byte.
const PLUGIN_ASSETS = fileURLToPath(new URL('../../skills/research-teach/assets/', import.meta.url));
const LESSON_ORDER = 'Open the lessons below in order.';
// D7: what an exported page says in place of FOLLOWUP and CONNECT_LEAD, and the README's How to take it body.
export const EXPORT_TEXT: { followup: string; connect: string; howToTake: string } = {
  followup: 'You can ask your instructor follow-up questions.',
  connect: 'Write your answer down, or send it to your instructor, in a few sentences:',
  howToTake: `${LESSON_ORDER} Your quiz answers are kept in this browser; use Export my results on the Progress page and send the file to your instructor.`,
};
export const MENTION_RE: RegExp = /\bin (?:the|your) terminal\b|\bteach serve\b|\bClaude Code\b/i;
// A short page's terminal is the learner's own, so only the other two are looked for there.
const PLUGIN_MENTION_RE = /\bteach serve\b|\bClaude Code\b/i;

// The plugin's copy of a page script, readable as a classic script.
const classicSource = (file: string) => readFileSync(join(PLUGIN_ASSETS, file), 'utf8').replace(/^export /gm, '');

// A page of short/ in the copy: as it was checked, but for the tag of the format's script, since a file:// page cannot
// load a module, and a link to a page the copy leaves out, which becomes plain text.
function shortExportPage(html: string, leftOut: ReadonlySet<string>): string {
  let out = '', from = 0;
  for (const { name, attrs, offset, end } of openingTags(html)) {
    const address = attrOf(attrs, name === 'script' ? 'src' : 'href') ?? '';
    const tag = name === 'script' && address === SHORT_SCRIPT ? `<script defer src="${SHORT_SCRIPT}">`
      : name === 'a' && leftOut.has(posix.normalize(address.replace(/[?#].*/s, ''))) ? '<a>' : null;
    if (tag === null) continue;
    out += html.slice(from, offset) + tag;
    from = end;
  }
  return out + html.slice(from);
}

// D2: the quiz.js tag made a deferred classic script, on a lesson the bar built here (D3), data-export and
// data-lesson on <body>, D7's two sentences replaced (not on sources.html), then every root-absolute href and src
// (one /, not //host) made relative to `path`, the page's path under --out: / is index.html, /progress progress.html.
// Spec 50 D4: first of all, the workspace's brand (readBrand's, null for none) with the year `year`.
export function exportPage(html: string, path: string, { key, index, brand = null, year }: ExportPageOptions): string {
  const name = /^lessons\/([^/]+)\.html$/.exec(path)?.[1];
  const id = name && LESSON_ID_RE.test(name) ? name : null;
  let out = withBrand(html, brand, { position: brand && lessonPosition(index, `/${path}`), year }).replace(/<script\b[^>]*quiz\.js[^>]*>/gi, (tag) => {
    const classicTag = tag.replace(/\s+type\s*=\s*(["'])module\1/i, '');
    return /\sdefer\b/i.test(classicTag) ? classicTag : classicTag.replace(/^<script\b/i, '<script defer');
  });
  if (loadsQuizScript(html)) out = out.replace(/<body\b[^>]*>/i, (bodyTag) => bodyTag + navHtml(index, id));
  out = out.replace(/<body\b([^>]*)>/i, (_: string, attrs: string) =>
    `<body data-export="${escapeHtml(key)}"${id && !/\sdata-lesson\s*=/i.test(attrs) ? ` data-lesson="${id}"` : ''}${attrs}>`);
  if (path !== 'sources.html') out = out.replace(loose(FOLLOWUP), EXPORT_TEXT.followup).replace(loose(CONNECT_LEAD), EXPORT_TEXT.connect);
  const up = '../'.repeat(path.split('/').length - 1);
  return out.replace(/(\s(?:href|src)\s*=\s*)(?:"\/(?!\/)([^"]*)"|'\/(?!\/)([^']*)')/gi, (_m: string, attr: string, dq: string | undefined, sq: string | undefined) => {
    const quote = dq === undefined ? "'" : '"';
    const href = dq ?? sq;
    const [, targetPath, tail] = href === undefined ? [] : /^([^?#]*)(.*)$/s.exec(href) ?? [];
    if (targetPath === undefined || tail === undefined) throw new Error('exportPage: expected a root-relative path and suffix');
    return `${attr}${quote}${up}${targetPath === '' ? 'index.html' : targetPath === 'progress' ? 'progress.html' : targetPath}${tail}${quote}`;
  });
}

// Spec 50 D3: [n, m] for the lesson served at `path`, its place among the index's lessons and their count, else null.
export const lessonPosition = (index: Pick<LessonIndex, 'lessons'>, path: string): [number, number] | null => {
  const i = index.lessons.findIndex((lesson) => lesson.path === path);
  return i === -1 ? null : [i + 1, index.lessons.length];
};

// D1: progress.html of an exported copy. quiz.js fills the progress section from this browser's storage, and
// exportPage adds the bar, as on any page that loads quiz.js.
export function localProgressHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Progress</title><link rel="stylesheet" href="/assets/lesson.css"><script defer src="/assets/quiz.js"></script></head>
<body><h1>Progress</h1>
<section data-block="progress"></section>
</body></html>
`;
}

// index.html of the copy of a course of short lessons only: it leads to the course page, which stays in short/ for the
// reason teach serve gives at /.
const COURSE_START = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Course</title><meta http-equiv="refresh" content="0; url=${SHORT_DIR}/${SHORT_COURSE_PAGE}"></head>
<body><p><a href="${SHORT_DIR}/${SHORT_COURSE_PAGE}">Open the course</a></p></body></html>
`;

// D5: one <li id> per cited entry, in id order: its title (linked only to an http: or https: source_url), the
// date its id begins with and its summary, all escaped.
// An excerpt has the address of the source it is cut from.
const addressOf = (entry: SourceEntry, byId: ReadonlyMap<string, SourceEntry>): unknown => (entry.excerpt_of ? byId.get(entry.excerpt_of) : entry)?.source_url;

function sourcesHtml(ids: readonly string[], byId: ReadonlyMap<string, SourceEntry>) {
  const li = (id: string) => {
    const entry = byId.get(id);
    if (!entry) throw new Error('sourcesHtml: expected a cited entry');
    const address = addressOf(entry, byId);
    const url = typeof address === 'string' ? address : '';
    const title = escapeHtml(String(entry.title ?? id));
    const date = /^\d{4}-\d{2}-\d{2}/.exec(id)?.[0];
    return `<li id="${escapeHtml(id)}">${/^https?:/i.test(url) && linkable(url) ? `<a href="${escapeHtml(url)}">${title}</a>` : title}` +
      `${date ? ` <small>${date}</small>` : ''}${entry.summary ? `: ${escapeHtml(String(entry.summary))}` : ''}</li>`;
  };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sources</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml()}<h1>Sources</h1>
<ul class="sources">${ids.map(li).join('')}</ul>
</body></html>
`;
}

// D7: the body of the README's "## How to take it" section (to the next # or ## heading outside a fence) replaced.
function exportReadme(text: string, howToTake: string) {
  const lines = text.split(/\r?\n/);
  let start = -1, end = lines.length, fence = false;
  for (let i = 0, line; (line = lines[i]) !== undefined; i++) {
    if (FENCE_RE.test(line)) fence = !fence;
    if (fence || !/^#{1,2}\s/.test(line)) continue;
    if (start !== -1) { end = i; break; }
    if (/^##\s+(.+?)\s*#*\s*$/.exec(line)?.[1]?.toLowerCase() === README_SECTIONS[README_HOW_TO_TAKE_INDEX].toLowerCase()) start = i;
  }
  return start === -1 ? text : [...lines.slice(0, start + 1), '', howToTake, '', ...lines.slice(end)].join('\n');
}

// Only descend into contained directories. A nested link is listed for serveFile to check as a file.
function walk(ws: string, root: string, rel: string, refused: string[], scriptPaths: ReadonlySet<string>): string[] {
  const path = join(ws, rel);
  if (!isInsideWorkspaceFolder(ws, root, path)) { refused.push(rel); return []; }
  let ents;
  try { ents = readdirSync(path, { withFileTypes: true }); } catch { return []; }
  return ents.sort((left, right) => (left.name < right.name ? -1 : 1)).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return walk(ws, root, child, refused, scriptPaths);
    if (scriptPaths.has(child)) return [];
    if (!isInside(root, join(ws, child))) { refused.push(child); return []; }
    return [child];
  });
}
const urlOf = (relativePath: string) => '/' + relativePath.split('/').map(encodeURIComponent).join('/');
export function unservableLine(path: string): string {
  return `unservable ${escapePathControls(JSON.stringify(path))}`;
}

function unservableExport(paths: readonly string[], safe: (path: string) => string): Extract<ExportResult, { code: typeof EXIT_FAIL }> {
  return {
    code: EXIT_FAIL,
    lines: [...new Set(paths.map(safe))].map(unservableLine),
    error: 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written',
  };
}

// A fixed sentence matched with any run of whitespace between its words, so a sentence wrapped in the source matches.
const loose = (sentence: string) => new RegExp(escapeRegExp(sentence).replace(/ /g, '\\s+'), 'g');
// D7: a page's rendered text: the sources block (vault titles, as on sources.html), <pre> and <code> removed, a
// non-breaking space a space, every whitespace run one space (a source line break is a space), then a block-level
// tag a line break and any other tag nothing (script text such as quiz JSON stays); then its sentences, cut at a
// line break or after . ! ?, that name the terminal, teach serve or Claude Code. GLOSSARY.md is Markdown: a blank
// line ends a paragraph, a single line break is a space.
const BLOCK_TAG = /<\/?(?:p|div|section|article|aside|header|footer|main|nav|ul|ol|li|dl|dt|dd|h[1-6]|table|thead|tbody|tr|td|th|figure|figcaption|blockquote|script|style|title|head|body|br|hr)\b[^>]*>/gi;
const NBSP = /&nbsp;|&#160;|&#x0*a0;/gi;
// Only the last element whose data-block is sources, and only when it closes (matched by depth, as parseBlocks does);
// an earlier one, or an unclosed one, is checked like any other text.
function withoutSources(html: string) {
  const sourcesTag = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bdata-block\s*=\s*(["'])sources\2[^>]*>/gi)].at(-1);
  if (!sourcesTag) return html;
  const [match] = sourcesTag;
  if (sourcesTag.index === undefined || match === undefined) throw new Error('withoutSources: expected a sources tag and its index');
  const start = sourcesTag.index + match.length;
  const re = new RegExp(`<(/?)${sourcesTag[1]}\\b[^>]*>`, 'gi');
  re.lastIndex = start;
  for (let depth = 1, tagMatch; (tagMatch = re.exec(html));) if ((depth += tagMatch[1] ? -1 : 1) === 0) return html.slice(0, start) + ' ' + html.slice(tagMatch.index);
  return html;
}
const pageText = (html: string) => withoutSources(html).replace(/<pre\b[\s\S]*?<\/pre>/gi, '<br>').replace(/<code\b[\s\S]*?<\/code>/gi, ' ')
  .replace(NBSP, ' ').replace(/\s+/g, ' ').replace(BLOCK_TAG, '\n').replace(/<[^>]*>/g, '');
const markdownText = (md: string) => md.replace(NBSP, ' ').split(/\n[ \t]*\n/).map((paragraph) => paragraph.replace(/\s+/g, ' ')).join('\n');
const mentions = (text: string) => text.split(/\n|(?<=[.!?])\s/).map((sentence) => sentence.trim()).filter((sentence) => MENTION_RE.test(sentence));

// Issue 65: a file:// page cannot fetch a cast (Chrome refuses it on CORS), so each element carrying data-cast whose cast
// teach serve returns gets the cast's text in data-cast-text, which quiz.js hands the player.
const withCastText = (ws: string, pagePath: string, html: string, onCast: (path: string, text: string) => void) => html.replace(/<[a-z][a-z0-9]*\b[^>]*?\sdata-cast\s*=\s*(["'])(.*?)\1/gi, (match: string, _q: string, src: string) => {
  const target = imageTarget(ws, dirname(join(ws, pagePath)), src, { dirs: PICTURE_DIRS });
  if (!target.ok) return match;
  if (target.body === undefined) throw new Error('withCastText: expected the cast body');
  const text = target.body.toString('utf8');
  onCast(target.path, text);
  return `${match} data-cast-text="${escapeHtml(text)}"`;
});

type FileRefusal = (path: string) => void;
type ExportFiles = Map<string, ServedBody>;
type CourseState = ReturnType<typeof courseState>['state'];
type LongInput = { path: string; status: 'asset' | 'not gated' | 'missing claims' | 'missing fit' | 'passed' };
type ShortInput = { path: string; html: string | null; refusal: string | null };
type ShortInputs = { courseIs: CourseState; notGated: string[]; pages: ShortInput[] };
type PageSelection = {
  longPages: string[];
  shortPages: Map<string, string>;
  rawAssets: string[];
  readme: string | null;
  notGated: string[];
  ungated: string[];
  misfit: Set<string>;
  shortRefused: Map<string, string>;
};
type LongPages = {
  files: ExportFiles;
  casts: Map<string, string>;
  replayPages: Map<string, string>;
  selectedLabs: Set<Labs[string]>;
  taskSetups: Set<string>;
  pinRefusals: { pagePath: string; problem: string }[];
  invalidManifest: boolean;
};
type ScriptResults = { executable: Set<string>; scriptRefusals: Map<string, string> };
type RenderedPage = [path: string, html: string];

const coursePage = `${SHORT_DIR}/${SHORT_COURSE_PAGE}`;
const isHtml = (path: string): boolean => /\.html?$/i.test(path);

function readExportManifest(ws: string): Labs | null {
  try { return readLabs(ws, { checkScriptPaths: false }).labs; }
  catch { return null; } // Refused below when a page has a lab section.
}

function htmlSecretValues(values: SecretValues): SecretValues {
  const escapedValues = values.flatMap(([name, value]): [string, string][] => {
    const escaped = escapeHtml(value);
    return escaped === value ? [] : [[name, escaped]];
  });
  return [...values, ...escapedValues];
}

function discoverExportPaths(ws: string, manifest: Labs | null): { paths: string[]; shortPaths: string[]; refused: string[] } {
  const refused: string[] = [];
  // Read manifest-named scripts under lessons/files/ through the pin check.
  const scriptPaths = new Set(Object.values(manifest ?? {}).flatMap(labScripts)
    .map(({ script }) => script).filter((script) => script.startsWith('lessons/files/')));
  const paths = STATIC_DIRS.flatMap((folder) => walk(ws, join(ws, folder), folder, refused, scriptPaths));
  const shortPaths = walk(ws, join(ws, SHORT_DIR), SHORT_DIR, refused, new Set());
  for (const name of ['PATH.md', 'README.md', 'GLOSSARY.md']) {
    const file = join(ws, name);
    try {
      if (lstatSync(file, { throwIfNoEntry: false }) && !isInside(ws, file)) refused.push(name);
    } catch { refused.push(name); }
  }
  return { paths, shortPaths, refused };
}

function readLongInputs(ws: string, vaultPath: string, paths: readonly string[], ledger: ReadLedger): LongInput[] {
  const gated = new Set(expandFiles(WORKSPACE_GATES.filter((pattern) => pattern.includes('/')), ws, isFitScratchPath));
  const found = paths.filter((path) => serveFile(ws, urlOf(path), { bytes: false }).status === HTTP.ok);
  return found.flatMap((path): LongInput[] => {
    // The plugin's copies go out, under any case of the name (a case-insensitive disk serves Quiz.js as quiz.js).
    if (['assets/quiz.js', 'assets/reading.html'].includes(path.toLowerCase())) return [];
    if (!isHtml(path)) return [{ path, status: 'asset' }];
    const page = join(ws, path);
    if (!gated.has(page)) return [{ path, status: 'not gated' }];
    if (!teachGate.hasVerdict(page, vaultPath, ws, { ledger })) return [{ path, status: 'missing claims' }];
    if (fitSubject(page) && !lessonFits(page, vaultPath, { ledger })) return [{ path, status: 'missing fit' }];
    return [{ path, status: 'passed' }];
  });
}

function shortPageContent(content: Buffer, refusal: string | null, skipUngated: boolean): string | null {
  // Check the other refusals on a page left in a strict export, within the parsing size limit.
  return !refusal || !skipUngated && !overShortMax(content) ? content.toString('utf8') : null;
}

function readShortInputs(ws: string, vaultPath: string, paths: readonly string[], skipUngated: boolean, refuse: FileRefusal, ledger: ReadLedger): ShortInputs {
  let courseIs: CourseState = 'none';
  try { courseIs = courseState(ws, vaultPath, undefined, { ledger }).state; } catch { refuse(coursePage); }
  const generated = courseIs === 'current' || courseIs === 'stale';
  const notGated: string[] = [];
  const pages: ShortInput[] = [];
  for (const path of paths) {
    const file = join(ws, path);
    const subject = shortSubject(file);
    const isCourse = path === coursePage && hasShortCoursePage(ws);
    // A page of a workspace nested under short/ is not this course's.
    if (!isCourse && subject?.file !== path) { notGated.push(path); continue; }
    let content: Buffer;
    try { content = readFileSync(file); } catch { refuse(path); continue; }
    // Beside a generated course page the copy holds the lessons that page links.
    const refusal = subject ? shortRefusal(subject, vaultPath, content, { ledger })
      ?? (generated && publication(subject, vaultPath, content, { ledger }) !== 'current' ? 'its present content is not published (teach publish)' : null)
      : null;
    pages.push({ path, html: shortPageContent(content, refusal, skipUngated), refusal });
  }
  return { courseIs, notGated, pages };
}

type ReadmeInput = { text: null } | { text: string; passed: boolean };

function readExportReadme(ws: string, vaultPath: string, ledger: ReadLedger): ReadmeInput {
  const text = readmeText(ws);
  return text === null ? { text } : { text, passed: teachGate.hasVerdict(join(ws, 'README.md'), vaultPath, ws, { ledger }) };
}

function selectExportPages(longInputs: readonly LongInput[], shortInputs: ShortInputs, readmeInput: ReadmeInput, skipUngated: boolean): PageSelection {
  const longPages: string[] = [], rawAssets: string[] = [], notGated: string[] = [], ungated: string[] = [];
  const misfit = new Set<string>();
  for (const { path, status } of longInputs) {
    if (status === 'asset') rawAssets.push(path);
    else if (status === 'not gated') notGated.push(path);
    else if (status === 'passed') longPages.push(path);
    else {
      ungated.push(path);
      if (status === 'missing fit') misfit.add(path);
    }
  }
  // In a strict export, check ungated pages too so the run can list every refusal.
  if (!skipUngated) longPages.push(...ungated);

  const shortPages = new Map<string, string>();
  const shortRefused = new Map<string, string>();
  for (const { path, html, refusal } of shortInputs.pages) {
    if (refusal) { ungated.push(path); shortRefused.set(path, refusal); }
    if (html !== null) shortPages.set(path, html);
  }

  let readme = readmeInput.text;
  if (readmeInput.text !== null && !readmeInput.passed) {
    ungated.push('README.md');
    if (skipUngated) readme = null;
  }
  return { longPages, shortPages, rawAssets, readme, notGated: [...notGated, ...shortInputs.notGated], ungated, misfit, shortRefused };
}

function filterExportIndex(full: LessonIndex, pages: readonly string[]): LessonIndex {
  const kept = new Set(pages);
  return {
    ...full,
    lessons: full.lessons.filter((lesson) => kept.has(lesson.path.slice(1))),
    reference: full.reference.filter((document) => kept.has(document.path.slice(1))),
  };
}

function readExportIndex(ws: string, pages: readonly string[], refuse: FileRefusal): LessonIndex {
  const full = readLessonIndex(ws, (path) => {
    try { return readFileSync(join(ws, path), 'utf8'); } catch { refuse(path); return undefined; }
  });
  return filterExportIndex(full, pages);
}

function renderLongPages(ws: string, pages: readonly string[], manifest: Labs | null, entries: readonly SourceEntry[],
  context: ExportPageOptions, refuse: FileRefusal): LongPages {
  const titles = Object.fromEntries(entries.map((entry) => [entry.id, entry.title ?? entry.id]));
  const sourceHref = (id: string) => `/sources.html#${encodeURIComponent(id)}`;
  const files: ExportFiles = new Map();
  const casts = new Map<string, string>();
  const replayPages = new Map<string, string>();
  const selectedLabs = new Set<Labs[string]>();
  const taskSetups = new Set<string>();
  const pinRefusals: LongPages['pinRefusals'] = [];
  let invalidManifest = false;
  for (const pagePath of pages) {
    const { body } = serveFile(ws, urlOf(pagePath), {
      titles, sourceHref,
      lab: {
        mode: 'copy', manifest,
        onLab: ({ id, pin }, lab) => {
          if (manifest === null) invalidManifest = true;
          else if (!id || !lab) pinRefusals.push({ pagePath, problem: 'lab is not in the manifest' });
          else if (!checkLessonLabPin(id, lab, pin).matchesPin) pinRefusals.push({ pagePath, problem: "lesson does not store the lab's current pin" });
          else selectedLabs.add(lab);
        },
        onTask: (lessonNumber) => { taskSetups.add(`evidence/${lessonNumber}/setup.sh`); },
      },
    });
    if (body === undefined) { refuse(pagePath); continue; }
    const page = body.toString('utf8');
    const inlined = withCastText(ws, pagePath, page, (path, replay) => {
      casts.set(path, replay);
      if (!replayPages.has(pagePath)) replayPages.set(pagePath, exportPage(page, pagePath, context));
    });
    files.set(pagePath, exportPage(inlined, pagePath, context));
  }
  return { files, casts, replayPages, selectedLabs, taskSetups, pinRefusals, invalidManifest };
}

function renderCoursePages(ws: string, files: ExportFiles, readme: string | null, context: ExportPageOptions): boolean {
  const readmeCopy = readme === null ? null : exportReadme(readme, isReadingCourse(ws) ? LESSON_ORDER : EXPORT_TEXT.howToTake);
  // A course of short lessons only gets no page, style or script of the long format.
  if (isShortCourse(ws)) {
    files.set('index.html', COURSE_START);
    return true;
  }
  files.set('index.html', exportPage(indexHtml(ws, { index: context.index, readme: readmeCopy }), 'index.html', context));
  // Spec 51 D3, D6: the divider pages are generated, so no verdict is asked. The phrase check reads them.
  for (let dividerNumber = 1, dividerPage; (dividerPage = dividerHtml(context.index, dividerNumber, context.brand ?? null)); dividerNumber++) {
    const path = `dividers/${dividerNumber}.html`;
    files.set(path, exportPage(dividerPage, path, context));
  }
  files.set('progress.html', exportPage(localProgressHtml(), 'progress.html', context));
  files.set('assets/reading.html', exportPage(withNav(readFileSync(join(PLUGIN_ASSETS, 'reading.html'), 'utf8')), 'assets/reading.html', context));
  files.set('assets/quiz.js', classicSource('quiz.js'));
  return false;
}

function readWorkspaceAssets(ws: string, files: ExportFiles, paths: readonly string[], refuse: FileRefusal): void {
  for (const path of paths) {
    const { body } = serveFile(ws, urlOf(path));
    if (body === undefined) refuse(path);
    else files.set(path, body);
  }
}

function renderShortPages(files: ExportFiles, { shortPages, shortRefused }: PageSelection, skipUngated: boolean): void {
  if (shortPages.size) files.set('assets/short.js', classicSource('short.js'));
  const leftOut = new Set(skipUngated ? [...shortRefused.keys()].map((path) => posix.basename(path)) : []);
  for (const [path, body] of shortPages) files.set(path, shortExportPage(body, leftOut));
}

function appendSupportingFiles(ws: string, files: ExportFiles, selection: PageSelection, isShort: boolean,
  skipUngated: boolean, refuse: FileRefusal): ServedBody | undefined {
  readWorkspaceAssets(ws, files, selection.rawAssets, refuse);
  renderShortPages(files, selection, skipUngated);
  if (!isShort && ![...files.keys()].some((path) => path.toLowerCase() === 'assets/lesson.css')) {
    files.set('assets/lesson.css', readFileSync(join(PLUGIN_ASSETS, 'lesson.css')));
  }
  if (serveFile(ws, '/GLOSSARY.md', { bytes: false }).status !== HTTP.ok) return undefined;
  const { body } = serveFile(ws, '/GLOSSARY.md');
  if (body === undefined) refuse('GLOSSARY.md');
  else files.set('GLOSSARY.md', body);
  return body;
}

function renderedHtml(files: ReadonlyMap<string, ServedBody>): RenderedPage[] {
  return [...files].filter(([path]) => isHtml(path)).map(([path, body]) => {
    if (typeof body !== 'string') throw new Error('exportWorkspace: expected a rendered HTML page');
    return [path, body];
  });
}

function readExportScripts(ws: string, { files, selectedLabs, taskSetups }: LongPages): ScriptResults {
  const executable = new Set<string>();
  const scriptRefusals = new Map<string, string>();
  const scripts: { script: string; sha256?: string }[] = [...selectedLabs].flatMap(labScripts);
  const pinnedPaths = new Set(scripts.map(({ script }) => script));
  for (const script of taskSetups) if (!pinnedPaths.has(script)) scripts.push({ script });
  for (const { script: path, sha256 } of scripts) {
    const script = readLabScript(ws, path, sha256);
    if (!script?.matchesPin) {
      const problem = script ? 'script does not match its pin' : 'script path is invalid or unreadable';
      scriptRefusals.set(path, problem);
      continue;
    }
    files.set(path, script.bytes);
    if (script.ownerExecutable) executable.add(path);
  }
  return { executable, scriptRefusals };
}

type PageCitations = [path: string, ids: string[]];

function exportCitations(html: readonly RenderedPage[], shortPages: ReadonlyMap<string, string>,
  byId: ReadonlyMap<string, SourceEntry>): { cited: PageCitations[]; ids: string[] } {
  // A short page names its sources itself: its data-cite is for the claims gate, and sources.html does not list it.
  const cited = html.filter(([path]) => !shortPages.has(path)).map(([path, pageHtml]): PageCitations => [path, extractCites(pageHtml)]);
  const ids = uniq(cited.flatMap(([, pageIds]) => pageIds)).filter((id) => byId.has(id)).sort();
  return { cited, ids };
}

function scanExportSecrets(pages: readonly string[], { files, casts, replayPages }: LongPages,
  values: SecretValues, pageValues: SecretValues): Map<string, Set<string>> {
  const examples = courseSecretExamples(pages.flatMap((path) => {
    const page = replayPages.get(path) ?? files.get(path);
    return typeof page === 'string' ? [page] : [];
  }));
  const hitsByFile = new Map<string, Set<string>>();
  for (const [path, replay] of casts) {
    let hits;
    try { hits = scanCast(replay, [], examples); }
    catch { hits = findSecrets(replay, [], examples, { first: true }); } // An invalid cast still has text in the copy.
    if (hits.length) hitsByFile.set(path, new Set(hits.map(({ kind }) => kind)));
  }
  for (const [path, body] of files) {
    const shapeText = casts.has(path) ? null : replayPages.get(path) ?? body;
    const valuesForFile = typeof body === 'string' && isHtml(path) ? pageValues : values;
    for (const { kind } of findSecrets(body, valuesForFile, examples, { shapeText, first: true })) {
      const kinds = hitsByFile.get(path) ?? new Set<string>();
      kinds.add(kind);
      hitsByFile.set(path, kinds);
    }
  }
  return hitsByFile;
}

type Screen = (text: string) => string;

function unknownSourceLines(cited: readonly PageCitations[], byId: ReadonlyMap<string, SourceEntry>,
  quoteCourse: boolean, safe: Screen, nameOf: Screen): string[] {
  return cited.flatMap(([pagePath, ids]) => ids.filter((id) => !byId.has(id)).map((id) =>
    `unknown-source ${nameOf(pagePath)}: ${quoteCourse ? screenText(safe(id)) : 'citation has no matching vault entry'}`));
}

function mentionLines(html: readonly RenderedPage[], glossaryBody: ServedBody | undefined, shortPages: ReadonlyMap<string, string>,
  quoteCourse: boolean, safe: Screen, nameOf: Screen): string[] {
  const prosePages = html.map(([path, pageHtml]): [string, string] => [path, pageText(pageHtml)]);
  if (glossaryBody !== undefined) prosePages.push(['GLOSSARY.md', markdownText(glossaryBody.toString('utf8'))]);
  return prosePages.flatMap(([path, prose]) => mentions(prose)
    .filter((sentence) => !shortPages.has(path) || PLUGIN_MENTION_RE.test(sentence)).map((sentence) =>
      `mention ${nameOf(path)}: ${quoteCourse ? screenText(safe(sentence), WORKSPACE_TEXT_MAX) : 'mentions the terminal, teach serve or Claude Code'}`));
}

function caseCollisionLines(paths: Iterable<string>, nameOf: Screen): string[] {
  // Two paths that differ only by case would be one file on a case-insensitive disk.
  const byCase = new Map<string, string>();
  return [...paths].flatMap((path) => {
    const caseKey = path.toLowerCase();
    const first = byCase.get(caseKey);
    if (first !== undefined) return [`case-collision ${nameOf(first)}: ${nameOf(path)}`];
    byCase.set(caseKey, path);
    return [];
  });
}

function labRefusalLines({ invalidManifest, pinRefusals }: LongPages, { scriptRefusals }: ScriptResults, safe: Screen, nameOf: Screen): string[] {
  // Spec 49 D8: a lab page needs a valid manifest. The copy is checked even when the manifest is invalid.
  if (invalidManifest) return ['lab-manifest labs/labs.json: invalid; run teach lint'];
  const pinLines = pinRefusals.map(({ pagePath, problem }) => `lab-pin ${nameOf(pagePath)}: ${safe(problem)}; run teach lint`);
  const scriptLines = [...scriptRefusals].map(([path, problem]) => `lab-script ${nameOf(path)}: ${safe(problem)}; run teach lint`);
  return [...pinLines, ...scriptLines];
}

export function gateReport({ notGated, ungated, misfit, shortRefused }: Pick<PageSelection, 'notGated' | 'ungated' | 'misfit' | 'shortRefused'>,
  skipUngated: boolean, nameOf: Screen): { lines: string[]; error: string | null } {
  const lines = [
    ...notGated.map((path) => `not gated ${nameOf(path)}`),
    ...ungated.map((path) => {
      const reason = misfit.has(path) ? 'needs a current FITS verdict from the fit gate' : shortRefused.get(path);
      return `${skipUngated ? 'skipped' : 'ungated'} ${nameOf(path)}${reason === undefined ? '' : `: ${reason}`}`;
    }),
  ];
  if (skipUngated || !ungated.length) return { lines, error: null };
  const reason = shortRefused.size ? 'a check that does not hold (listed above)'
    : misfit.size ? 'a missing claims or fit gate verdict' : 'no PASS or MERIT for their current content';
  return { lines, error: `teach export: ${ungated.length} page(s) have ${reason}; nothing written (--skip-ungated leaves them out)` };
}

function sourceLines(ids: readonly string[], byId: ReadonlyMap<string, SourceEntry>, safe: Screen): string[] {
  return ids.map((id) => {
    const entry = byId.get(id);
    if (!entry) throw new Error('exportWorkspace: expected a cited entry');
    const url = addressOf(entry, byId);
    return `source ${screenText(safe(id))} ${typeof url === 'string' && url ? screenText(safe(url), WORKSPACE_TEXT_MAX) : '-'}`;
  });
}

// The files of the export (path under --out to content) and the lines to print, or code 1 and the refusals.
// `entries` is the vault manifest's; nothing is written here.
export function exportWorkspace(ws: string, { vaultPath, entries, skipUngated = false, env = process.env, now = new Date() }: ExportOptions): ExportResult {
  const key = workspaceKey(ws);
  const manifest = readExportManifest(ws);
  const values = manifest === null ? [] : labSecretValues(manifest, env);
  const pageValues = htmlSecretValues(values);
  const safe = (text: string) => secretSafe(text, pageValues);
  const nameOf = (path: string) => screenName(safe(path));

  const { paths, shortPaths, refused } = discoverExportPaths(ws, manifest);
  if (refused.length) return unservableExport(refused, safe);
  const refuse: FileRefusal = (path) => { refused.push(path); };

  const ledger = ledgerReader();
  const longInputs = readLongInputs(ws, vaultPath, paths, ledger);
  const shortInputs = readShortInputs(ws, vaultPath, shortPaths, skipUngated, refuse, ledger);
  const selection = selectExportPages(longInputs, shortInputs, readExportReadme(ws, vaultPath, ledger), skipUngated);
  const index = readExportIndex(ws, selection.longPages, refuse);
  const { brand, problems: brandProblems } = readBrand(ws);
  const context = { key, index: withDividers(index, brand), brand, year: now.getFullYear() };

  const rendered = renderLongPages(ws, selection.longPages, manifest, entries, context, refuse);
  const { files } = rendered;
  const isShort = renderCoursePages(ws, files, selection.readme, context);
  const glossaryBody = appendSupportingFiles(ws, files, selection, isShort, skipUngated, refuse);
  if (refused.length) return unservableExport(refused, safe);

  const byId = new Map<string, SourceEntry>(entries.map((entry) => [entry.id, entry]));
  const html = renderedHtml(files);
  const scripts = readExportScripts(ws, rendered);
  const { cited, ids } = exportCitations(html, selection.shortPages, byId);
  if (!isShort) files.set('sources.html', exportPage(sourcesHtml(ids, byId), 'sources.html', context));

  const hitsByFile = scanExportSecrets(selection.longPages, rendered, values, pageValues);
  const quoteCourse = hitsByFile.size === 0;
  const secrets = [...hitsByFile].flatMap(([path, kinds]) => [...kinds].map((kind) => `secret ${nameOf(path)}: ${safe(kind)}`));
  const unknown = unknownSourceLines(cited, byId, quoteCourse, safe, nameOf);
  const mention = mentionLines(html, glossaryBody, selection.shortPages, quoteCourse, safe, nameOf);
  const collisions = caseCollisionLines(files.keys(), nameOf);
  const labs = labRefusalLines(rendered, scripts, safe, nameOf);
  const brandLines = brandProblems.length ? ['brand brand/brand.json: invalid; run teach lint'] : [];
  const courseLines = shortInputs.courseIs === 'stale' ? [`course ${coursePage}: not what teach course writes now; run teach lint`] : [];
  const { lines, error } = gateReport(selection, skipUngated, nameOf);
  const findings = [...mention, ...unknown, ...collisions, ...labs, ...secrets, ...brandLines, ...courseLines];
  const report = [...lines, ...findings];
  if (error || findings.length) return { code: EXIT_FAIL, lines: report, error };
  return { code: 0, lines: [...report, ...sourceLines(ids, byId, safe)], files, executable: scripts.executable };
}

// Writes the export under `dir`, which the caller has checked is absent or an empty directory; never overwrites.
// When a write fails, what this run created is removed (`dir` itself when it was absent) and the error rethrown.
export function writeExport(dir: string, files: Iterable<readonly [string, ServedBody]>, executable: ReadonlySet<string>): void {
  const existed = lstatSync(dir, { throwIfNoEntry: false }) !== undefined; // a dangling link exists: never removed
  const made = [];
  try {
    mkdirSync(dir, { recursive: true });
    for (const [filePath, body] of files) {
      const dest = join(dir, filePath);
      if (!isInside(dir, dest)) throw new Error(`${filePath} would be written outside ${dir}`);
      const sub = mkdirSync(dirname(dest), { recursive: true });
      if (sub) made.push(sub);
      writeFileSync(dest, body, { flag: 'wx', mode: executable.has(filePath) ? EXECUTABLE_MODE : undefined });
      made.push(dest);
    }
  } catch (caught) {
    for (const createdPath of existed ? made.reverse() : [dir]) rmSync(createdPath, { recursive: true, force: true });
    throw caught;
  }
}
