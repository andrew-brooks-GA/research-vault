// research-teach static export of a course of short lessons, without a server.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, lstatSync, rmSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapePathControls, isInside, isInsideWorkspaceFolder } from './containment.ts';
import { ASSET_DIR, RETIRED_DIRS, retiredPath, serveFile } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { attrOf, openingTags } from './lesson-format.ts';
import { findSecrets, secretSafe } from './secrets.ts';
import { ledgerReader } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { publication, shortRefusal, shortSubject } from './short-checks.ts';
import { courseState } from './short-course.ts';
import { hasShortCoursePage, overShortMax, retiredShortLinks, SHORT_COURSE_PAGE, SHORT_DIR, SHORT_SCRIPT } from './short-lesson.ts';
import { screenName, screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { EXIT_FAIL } from './exit-codes.ts';
import { citationIndex } from './citations.ts';
import { decodeHtmlEntities } from './extract.ts';
import { privateEntryIds } from './graph.ts';
import { normalizeUrlSafe } from './ids.ts';
import { buildManifest } from './manifest.ts';

type ServedBody = string | Buffer;
type ExportOptions = { vaultPath: string; skipUngated?: boolean | undefined; includePrivate?: boolean | undefined; now?: Date | undefined };
type ExportResult = { code: typeof EXIT_FAIL; lines: string[]; error: string | null } |
  { code: 0; lines: string[]; files: Map<string, ServedBody> };

// `teach export`, a static copy of the course that works from file://. Everything is built in memory and checked before
// the command writes a byte.
const PLUGIN_ASSETS = fileURLToPath(new URL('../../skills/research-teach/assets/', import.meta.url));
// A page's terminal is the learner's own, so a page may name that; the glossary may not.
const PLUGIN_MENTION_RE = /\bteach serve\b|\bClaude Code\b/i;
export const MENTION_RE: RegExp = /\bin (?:the|your) terminal\b|\bteach serve\b|\bClaude Code\b/i;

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

// index.html of the copy: it leads to the course page, which stays in short/ for the reason teach serve gives at /.
const COURSE_START = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Course</title><meta http-equiv="refresh" content="0; url=${SHORT_DIR}/${SHORT_COURSE_PAGE}"></head>
<body><p><a href="${SHORT_DIR}/${SHORT_COURSE_PAGE}">Open the course</a></p></body></html>
`;

function entriesAt(path: string) {
  try { return readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : 1); }
  catch { return []; }
}

// Only descend into contained directories. A nested link is listed for serveFile to check as a file.
function walk(ws: string, root: string, rel: string, refused: string[], retired: string[]): string[] {
  const path = join(ws, rel);
  if (!isInsideWorkspaceFolder(ws, root, path)) { refused.push(rel); return []; }
  return entriesAt(path).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return walk(ws, root, child, refused, retired);
    if (retiredPath(child)) { retired.push(child); return []; }
    if (!isInside(root, join(ws, child))) { refused.push(child); return []; }
    return [child];
  });
}
const urlOf = (relativePath: string) => '/' + relativePath.split('/').map(encodeURIComponent).join('/');
export function unservableLine(path: string): string {
  return `unservable ${escapePathControls(JSON.stringify(path))}`;
}

function unservableExport(paths: readonly string[], leftOut: readonly string[]): Extract<ExportResult, { code: typeof EXIT_FAIL }> {
  return {
    code: EXIT_FAIL,
    lines: [...leftOut, ...[...new Set(paths.map((path) => secretSafe(path)))].map(unservableLine)],
    error: 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written',
  };
}

// A page's rendered text: <pre> and <code> removed, a non-breaking space a space, every whitespace run one space (a source
// line break is a space), then a block-level tag a line break and any other tag nothing; then its sentences, cut at a line
// break or after . ! ?, that name teach serve or Claude Code. GLOSSARY.md is Markdown: a blank line ends a paragraph, a
// single line break is a space.
const BLOCK_TAG = /<\/?(?:p|div|section|article|aside|header|footer|main|nav|ul|ol|li|dl|dt|dd|h[1-6]|table|thead|tbody|tr|td|th|figure|figcaption|blockquote|script|style|title|head|body|br|hr)\b[^>]*>/gi;
const NBSP = /&nbsp;|&#160;|&#x0*a0;/gi;
const pageText = (html: string) => html.replace(/<pre\b[\s\S]*?<\/pre>/gi, '<br>').replace(/<code\b[\s\S]*?<\/code>/gi, ' ')
  .replace(NBSP, ' ').replace(/\s+/g, ' ').replace(BLOCK_TAG, '\n').replace(/<[^>]*>/g, '');
const markdownText = (md: string) => md.replace(NBSP, ' ').split(/\n[ \t]*\n/).map((paragraph) => paragraph.replace(/\s+/g, ' ')).join('\n');
const mentions = (text: string, pattern: RegExp) => text.split(/\n|(?<=[.!?])\s/).map((sentence) => sentence.trim()).filter((sentence) => pattern.test(sentence));

type FileRefusal = (path: string) => void;
type ExportFiles = Map<string, ServedBody>;
type CourseState = ReturnType<typeof courseState>['state'];
type ShortInput = { path: string; html: string | null; refusal: string | null };
type ShortInputs = { courseIs: CourseState; notGated: string[]; pages: ShortInput[] };
type PageSelection = { pages: Map<string, string>; assets: string[]; notGated: string[]; refusals: Map<string, string> };

const coursePage = `${SHORT_DIR}/${SHORT_COURSE_PAGE}`;
const isHtml = (path: string): boolean => /\.html?$/i.test(path);

function discoverExportPaths(ws: string): { assets: string[]; shortPaths: string[]; refused: string[]; retired: string[] } {
  const refused: string[] = [];
  const retired: string[] = [];
  for (const entry of entriesAt(ws)) {
    const { name } = entry;
    if (entry.isDirectory() && RETIRED_DIRS.includes(name.toLowerCase())) walk(ws, join(ws, name), name, [], retired);
    else if (entry.isFile() && retiredPath(name)) retired.push(name);
  }
  const assets = walk(ws, join(ws, ASSET_DIR), ASSET_DIR, refused, retired);
  const shortPaths = walk(ws, join(ws, SHORT_DIR), SHORT_DIR, refused, retired);
  for (const name of ['PATH.md', 'GLOSSARY.md']) {
    const file = join(ws, name);
    try {
      if (lstatSync(file, { throwIfNoEntry: false }) && !isInside(ws, file)) refused.push(name);
    } catch { refused.push(name); }
  }
  return { assets, shortPaths, refused, retired };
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
    const retired = subject && !overShortMax(content) ? retiredShortLinks(content.toString('utf8')) : [];
    // Beside a generated course page the copy holds the lessons that page links.
    const refusal = retired.length ? retired.map(({ code, message }) => `${code}: ${screenText(message, WORKSPACE_TEXT_MAX)}`).join('; ')
      : subject ? shortRefusal(subject, vaultPath, content, { ledger })
      ?? (generated && publication(subject, vaultPath, content, { ledger }) !== 'current' ? 'its present content is not published (teach publish)' : null)
      : null;
    pages.push({ path, html: shortPageContent(content, refusal, skipUngated), refusal });
  }
  return { courseIs, notGated, pages };
}

// Raw files of assets/ go out. An HTML page there has no check, so it is named and left out.
function selectExportPages(ws: string, assetPaths: readonly string[], shortInputs: ShortInputs): PageSelection {
  const served = assetPaths.filter((path) => serveFile(ws, urlOf(path), { bytes: false }).status === HTTP.ok);
  const pages = new Map<string, string>();
  const refusals = new Map<string, string>();
  for (const { path, html, refusal } of shortInputs.pages) {
    if (refusal) refusals.set(path, refusal);
    if (html !== null) pages.set(path, html);
  }
  return { pages, assets: served.filter((path) => !isHtml(path)), notGated: [...served.filter(isHtml), ...shortInputs.notGated], refusals };
}

function readServed(ws: string, files: ExportFiles, path: string, refuse: FileRefusal): ServedBody | undefined {
  const { body } = serveFile(ws, urlOf(path));
  if (body === undefined) refuse(path);
  else files.set(path, body);
  return body;
}

function renderCourse(files: ExportFiles, { pages, refusals }: PageSelection, skipUngated: boolean): void {
  files.set('index.html', COURSE_START);
  if (pages.size) files.set(`${ASSET_DIR}/short.js`, classicSource('short.js'));
  const leftOut = new Set(skipUngated ? [...refusals.keys()].map((path) => posix.basename(path)) : []);
  for (const [path, body] of pages) files.set(path, shortExportPage(body, leftOut));
}

function scanExportSecrets(files: ExportFiles): Map<string, Set<string>> {
  const hitsByFile = new Map<string, Set<string>>();
  for (const [path, body] of files) {
    const kinds = new Set(findSecrets(body, { first: true }).map(({ kind }) => kind));
    if (kinds.size) hitsByFile.set(path, kinds);
  }
  return hitsByFile;
}

type Screen = (text: string) => string;

function mentionLines(files: ExportFiles, glossary: ServedBody | undefined, quoteCourse: boolean, nameOf: Screen): string[] {
  const found = [...files].filter(([path]) => isHtml(path)).flatMap(([path, body]) => mentions(pageText(body.toString('utf8')), PLUGIN_MENTION_RE).map((sentence) => [path, sentence] as const));
  if (glossary !== undefined) found.push(...mentions(markdownText(glossary.toString('utf8')), MENTION_RE).map((sentence) => ['GLOSSARY.md', sentence] as const));
  return found.map(([path, sentence]) => `mention ${nameOf(path)}: ${quoteCourse ? screenText(secretSafe(sentence), WORKSPACE_TEXT_MAX) : 'mentions the terminal, teach serve or Claude Code'}`);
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

export function gateReport({ notGated, refusals }: Pick<PageSelection, 'notGated' | 'refusals'>, skipUngated: boolean, nameOf: Screen): { lines: string[]; error: string | null } {
  const lines = [
    ...notGated.map((path) => `not gated ${nameOf(path)}`),
    ...[...refusals].map(([path, reason]) => `${skipUngated ? 'skipped' : 'ungated'} ${nameOf(path)}: ${reason}`),
  ];
  const error = skipUngated || !refusals.size ? null
    : `teach export: ${refusals.size} page(s) have a check that does not hold (listed above); nothing written (--skip-ungated leaves them out)`;
  return { lines, error };
}

// Export checks the copied source, including examples and link targets. Match whole tokens before comparing them.
const ID_TOKEN = /[\p{L}\p{N}_-]+/gu;
const ADDRESS_TOKEN = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:[^\s<>"`]+/gi;
const ADDRESS_CLOSER = /[)\]|#']/;
const MAX_CLOSING_MARKS = 8;

// Where an address ends in prose or Markdown is a guess, so each likely end is looked up. Only an exact match counts.
function possibleAddresses(token: string): string[] {
  const candidates: string[] = [];
  for (const start of [token, token.split(ADDRESS_CLOSER, 1)[0] ?? '']) {
    let address = start;
    for (let mark = 0; mark <= MAX_CLOSING_MARKS; mark++) {
      candidates.push(address);
      if (!/[^\p{L}\p{N}/]$/u.test(address)) break;
      address = address.slice(0, -1);
    }
  }
  return candidates;
}

function privateCitations(vaultPath: string, files: ExportFiles, now: Date): string[] {
  const manifest = buildManifest(vaultPath, now);
  const labelled = privateEntryIds(manifest);
  if (!labelled.size) return [];
  const { byUrl } = citationIndex(manifest.entries.filter(({ id }) => labelled.has(id))).select([]);
  const cited = new Set<string>();
  for (const [path, body] of files) {
    if (!isHtml(path) && path !== 'GLOSSARY.md') continue;
    const text = decodeHtmlEntities(body.toString('utf8'));
    for (const [token] of text.matchAll(ID_TOKEN)) {
      const id = token.replace(/^_+|_+$/g, '');
      if (labelled.has(id)) cited.add(id);
    }
    for (const [token] of text.matchAll(ADDRESS_TOKEN)) {
      for (const address of possibleAddresses(token)) {
        for (const { id } of byUrl.get(normalizeUrlSafe(address)) ?? []) cited.add(id);
      }
    }
  }
  return [...cited].sort();
}

// The files of the export (path under --out to content) and the lines to print, or code 1 and the refusals. Nothing is
// written here.
export function exportWorkspace(ws: string, { vaultPath, skipUngated = false, includePrivate = false, now = new Date() }: ExportOptions): ExportResult {
  const nameOf = (path: string) => screenName(secretSafe(path));
  const { assets, shortPaths, refused, retired } = discoverExportPaths(ws);
  const leftOut = retired.map((path) => `left out ${nameOf(path)}: long lesson format`);
  if (refused.length) return unservableExport(refused, leftOut);
  if (!hasShortCoursePage(ws)) return { code: EXIT_FAIL, lines: leftOut, error: 'teach export: the workspace has no course page; run teach course <workspace>; nothing written' };
  const refuse: FileRefusal = (path) => { refused.push(path); };

  const shortInputs = readShortInputs(ws, vaultPath, shortPaths, skipUngated, refuse, ledgerReader());
  const selection = selectExportPages(ws, assets, shortInputs);
  const files: ExportFiles = new Map();
  for (const path of selection.assets) readServed(ws, files, path, refuse);
  renderCourse(files, selection, skipUngated);
  const glossary = serveFile(ws, '/GLOSSARY.md', { bytes: false }).status === HTTP.ok ? readServed(ws, files, 'GLOSSARY.md', refuse) : undefined;
  if (refused.length) return unservableExport(refused, leftOut);
  if (!includePrivate) {
    const cited = privateCitations(vaultPath, files, now);
    if (cited.length) return { code: EXIT_FAIL, lines: leftOut, error: `teach export: private entries cited: ${cited.map(nameOf).join(', ')}; nothing written` };
  }

  const hitsByFile = scanExportSecrets(files);
  const secrets = [...hitsByFile].flatMap(([path, kinds]) => [...kinds].map((kind) => `secret ${nameOf(path)}: ${kind}`));
  const mention = mentionLines(files, glossary, hitsByFile.size === 0, nameOf);
  const courseLines = shortInputs.courseIs === 'stale' ? [`course ${coursePage}: not what teach course writes now; run teach lint`] : [];
  const { lines, error } = gateReport(selection, skipUngated, nameOf);
  const findings = [...mention, ...caseCollisionLines(files.keys(), nameOf), ...secrets, ...courseLines];
  const report = [...leftOut, ...lines, ...findings];
  return error || findings.length ? { code: EXIT_FAIL, lines: report, error } : { code: 0, lines: report, files };
}

// Writes the export under `dir`, which the caller has checked is absent or an empty directory; never overwrites.
// When a write fails, what this run created is removed (`dir` itself when it was absent) and the error rethrown.
export function writeExport(dir: string, files: Iterable<readonly [string, ServedBody]>): void {
  const existed = lstatSync(dir, { throwIfNoEntry: false }) !== undefined; // a dangling link exists: never removed
  const made = [];
  try {
    mkdirSync(dir, { recursive: true });
    for (const [filePath, body] of files) {
      const dest = join(dir, filePath);
      if (!isInside(dir, dest)) throw new Error(`${filePath} would be written outside ${dir}`);
      const sub = mkdirSync(dirname(dest), { recursive: true });
      if (sub) made.push(sub);
      writeFileSync(dest, body, { flag: 'wx' });
      made.push(dest);
    }
  } catch (caught) {
    for (const createdPath of existed ? made.reverse() : [dir]) rmSync(createdPath, { recursive: true, force: true });
    throw caught;
  }
}
