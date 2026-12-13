// research-teach export: build and write a static copy of the workspace.

import { randomUUID } from 'node:crypto';
import { readTaskExport } from './task-export.ts';
import { teachAssetIssues } from './teach-assets.ts';
import { sha256Hex } from './hash.ts';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, lstatSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapePathControls, isInside, isInsideWorkspaceFolder } from './containment.ts';
import { expandFiles } from './files.ts';
import type { buildManifest } from './manifest.ts';
import { STATIC_DIRS, imageTarget, navHtml, serveFile, withNav } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { lessonPage, isFormat2, commandFindings, LESSON_ID_RE, extractCites, loadsQuizScript, README_SECTIONS, FOLLOWUP, CONNECT_LEAD, uniq } from './lesson-format.ts';
import { WORKSPACE_GATES, hasVerdict, ledgerRoot, lessonGateStatus } from './gate.ts';
import { fitSubject, lessonFits } from './fit.ts';
import { readLabs, checkLessonLabPin, labScripts, readLabScript, labSecretValues } from './labs.ts';
import { scanCast } from './cast.ts';
import { courseSecretExamples } from './lesson.ts';
import { findSecrets, secretSafe } from './secrets.ts';
import type { labRunner } from './lab-runner.ts';
import { readBrand, withBrand } from './brand.ts';
import { screenName, screenText } from './screen.ts';
import { escapeHtml, escapeRegExp } from './escape.ts';
import { EXIT_FAIL } from './exit-codes.ts';
import { exportLessonState, isReadingCourse, missionPrefs, workspaceKey } from './teach.ts';
import { WORKSPACE_TEXT_MAX, readLessonIndex, linkable, FENCE_RE, readmeText, withDividers, dividerHtml, indexHtml } from './teach-pages.ts';
import type { Brand, DividedIndex, Labs, LessonIndex } from './teach-pages.ts';

// Positions in the imported README_SECTIONS tuple.
const README_HOW_TO_TAKE_INDEX = 2;
const EXPORT_VERSION = 2;
const JSON_INDENT = 2;
const EXECUTABLE_MODE = 0o755;

type ExportPageOptions = { key: string; index: DividedIndex; brand?: Brand | undefined; year?: number | undefined };
type SourceEntry = Pick<ReturnType<typeof buildManifest>['entries'][number], 'id' | 'title' | 'summary' | 'source_url'>;
export type RunnerOptions = Parameters<typeof labRunner>[1];
export type ServedBody = NonNullable<ReturnType<typeof serveFile>['body']>;
type ExportOptions = { vaultPath: string; entries: readonly SourceEntry[]; skipUngated?: boolean | undefined; env?: RunnerOptions['env'] | undefined; now?: Date | undefined };
type ExportResult = { code: typeof EXIT_FAIL; lines: string[]; error: string | null } |
  { code: 0; lines: string[]; files: Map<string, ServedBody>; executable: Set<string>; recheck: () => void };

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
  if (isFormat2(html)) out = out.replaceAll('/assets/reading.html', '/assets/teach-2/reading-copy.html');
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

// D5: one <li id> per cited entry, in id order: its title (linked only to an http: or https: source_url), the
// date its id begins with and its summary, all escaped.
function sourcesHtml(ids: readonly string[], byId: ReadonlyMap<string, SourceEntry>) {
  const li = (id: string) => {
    const entry = byId.get(id);
    if (!entry) throw new Error('sourcesHtml: expected a cited entry');
    const url = typeof entry.source_url === 'string' ? entry.source_url : '';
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
  const target = imageTarget(ws, dirname(join(ws, pagePath)), src);
  if (!target.ok) return match;
  if (target.body === undefined) throw new Error('withCastText: expected the cast body');
  const text = target.body.toString('utf8');
  onCast(target.path, text);
  return `${match} data-cast-text="${escapeHtml(text)}"`;
});

// The files of the export (path under --out to content) and the lines to print, or code 1 and the refusals.
// `entries` is the vault manifest's; nothing is written here.
export function exportWorkspace(ws: string, { vaultPath, entries, skipUngated = false, env = process.env, now = new Date() }: ExportOptions): ExportResult {
  const key = workspaceKey(ws);
  let manifest: Labs | null = null;
  try { ({ labs: manifest } = readLabs(ws, { checkScriptPaths: false })); } catch { /* refused below when a page has a lab section */ }
  const values = manifest === null ? [] : labSecretValues(manifest, env);
  const escapedValues = values.flatMap(([name, value]): [string, string][] => {
    const escaped = escapeHtml(value);
    return escaped === value ? [] : [[name, escaped]];
  });
  const pageValues = [...values, ...escapedValues];
  const safe = (text: string) => secretSafe(text, pageValues);
  const nameOf = (path: string) => screenName(safe(path));
  const refused: string[] = [];
  // Read manifest-named scripts under lessons/files/ through the pin check.
  const scriptPaths = new Set(Object.values(manifest ?? {}).flatMap(labScripts)
    .map(({ script }) => script).filter((script) => script.startsWith('lessons/files/')));
  const paths = STATIC_DIRS.flatMap((folder) => walk(ws, join(ws, folder), folder, refused, scriptPaths));
  for (const name of ['PATH.md', 'README.md', 'GLOSSARY.md']) {
    const file = join(ws, name);
    try {
      if (lstatSync(file, { throwIfNoEntry: false }) && !isInside(ws, file)) refused.push(name);
    } catch { refused.push(name); }
  }
  if (refused.length) return unservableExport(refused, safe);
  const gated = new Set(expandFiles(WORKSPACE_GATES.filter((pattern) => pattern.includes('/')), ws));
  const found = paths.filter((filePath) => serveFile(ws, urlOf(filePath), { bytes: false }).status === HTTP.ok);
  for (const filePath of found) if (gated.has(join(ws, filePath))) {
    try { readFileSync(join(ws, filePath)); } catch { refused.push(filePath); }
  }
  if (refused.length) return unservableExport(refused, safe);
  const lessonChecks = () => found.flatMap(filePath => {
    const page = join(ws, filePath);
    if (!lessonPage(page)) return gated.has(page) && filePath.startsWith('lessons/') && isFormat2(readFileSync(page, 'utf8')) ? [`${nameOf(filePath)} format: invalid lesson identity`] : [];
    const root = ledgerRoot(page, vaultPath, { workspaceDir: ws });
    if (!root) return isFormat2(readFileSync(page, 'utf8')) ? ['lesson gates: no ledger root'] : [];
    const status = lessonGateStatus(root, page, vaultPath);
    // Old publications keep the original claims/fit and skip policy below.
    if (!isFormat2(readFileSync(page, 'utf8')) && !status.gates.some(row => row.gate === 'format')) return [];
    return status.pass ? [] : status.lines.map(line => `${nameOf(filePath)} ${line}`);
  });
  const gateRefusals = lessonChecks();
  if (gateRefusals.length) return { code: EXIT_FAIL, lines: gateRefusals, error: 'teach export: lesson gates refused; nothing written' };
  const snapshots = () => found.flatMap(filePath => {
    const page = join(ws, filePath);
    if (!lessonPage(page)) return [];
    const root = ledgerRoot(page, vaultPath, { workspaceDir: ws });
    return root ? [[filePath, lessonGateStatus(root, page, vaultPath).inputHash]] : [];
  });
  const preparedSnapshot = JSON.stringify(snapshots());
  const recheck = () => {
    try {
      if (!lessonChecks().length && JSON.stringify(snapshots()) === preparedSnapshot) return;
    } catch { /* A vanished or unreadable dependency is a changed snapshot. */ }
    throw Object.assign(new Error('teach export: lesson gates changed; nothing written'), { code: 'LESSON_GATES_CHANGED' });
  };
  const notGated: string[] = [], pages: string[] = [], raw: string[] = [], ungated: string[] = [];
  const misfit = new Set<string>();
  for (const filePath of found) {
    // The plugin's copies go out, under any case of the name (a case-insensitive disk serves Quiz.js as quiz.js).
    if (['assets/quiz.js', 'assets/reading.html'].includes(filePath.toLowerCase())) continue;
    if (!/\.html?$/i.test(filePath)) raw.push(filePath);
    else if (!gated.has(join(ws, filePath))) notGated.push(filePath);
    else {
      const page = join(ws, filePath);
      if (!hasVerdict(page, vaultPath, ws)) ungated.push(filePath);
      else if (fitSubject(page) && !lessonFits(page, vaultPath)) { ungated.push(filePath); misfit.add(filePath); }
      else pages.push(filePath);
    }
  }
  let readme = readmeText(ws);
  if (readme !== null && !hasVerdict(join(ws, 'README.md'), vaultPath, ws)) ungated.push('README.md');
  if (skipUngated && ungated.includes('README.md')) readme = null;
  if (!skipUngated) pages.push(...ungated.filter((ungatedPath) => ungatedPath !== 'README.md')); // checked too, so one run lists every refusal
  const kept = new Set(pages);
  const full = readLessonIndex(ws, (pagePath) => {
    try { return readFileSync(join(ws, pagePath), 'utf8'); } catch { refused.push(pagePath); return undefined; }
  });
  const index = { ...full, lessons: full.lessons.filter((lesson) => kept.has(lesson.path.slice(1))), reference: full.reference.filter((document) => kept.has(document.path.slice(1))) };
  const { brand, problems: brandProblems } = readBrand(ws);
  const ctx = { key, index: withDividers(index, brand), brand, year: now.getFullYear() };
  const titles = Object.fromEntries(entries.map((entry) => [entry.id, entry.title ?? entry.id]));
  const sourceHref = (id: string) => `/sources.html#${encodeURIComponent(id)}`;
  const files = new Map<string, ServedBody>();
  const casts = new Map<string, string>();
  const replayPages = new Map<string, string>();
  const selectedLabs = new Set<Labs[string]>();
  const taskSetups = new Set<string>();
  const standalone = new Map<string, ReturnType<typeof readTaskExport>>();
  const taskLessons: Record<string, { lesson: string; hints: boolean }> = {};
  const taskExportLines: string[] = [];
  let format2 = false;
  let identity: { course: string; exportId: string } | undefined;
  const pinRefusals: string[] = [];
  let invalidManifest = false;
  for (const pagePath of pages) {
    let authored: string;
    try { authored = readFileSync(join(ws, pagePath), 'utf8'); }
    catch { refused.push(pagePath); continue; }
    const modern = isFormat2(authored);
    format2 ||= modern;
    const { body } = serveFile(ws, urlOf(pagePath), {
      titles, sourceHref,
      lab: {
        mode: 'copy', manifest,
        onLab: ({ id, pin }, lab) => {
          if (manifest === null) invalidManifest = true;
          else if (!id || !lab) pinRefusals.push(`lab-pin ${nameOf(pagePath)}: ${safe('lab is not in the manifest')}; run teach lint`);
          else if (!checkLessonLabPin(id, lab, pin).matchesPin) pinRefusals.push(`lab-pin ${nameOf(pagePath)}: ${safe("lesson does not store the lab's current pin")}; run teach lint`);
          else selectedLabs.add(lab);
        },
        onTask: (lessonNumber) => {
          if (!modern) { taskSetups.add(`evidence/${lessonNumber}/setup.sh`); return; }
          const task = readTaskExport(ws, lessonNumber);
          standalone.set(lessonNumber, task);
          taskLessons[lessonNumber] = { lesson: pagePath.slice('lessons/'.length, -'.html'.length), hints: missionPrefs(ws).hints === 'always' };
          taskExportLines.push(...task.problems.map(problem => `task-export evidence/${lessonNumber}/export.json: ${problem}`));
        },
      },
    });
    if (body === undefined) { refused.push(pagePath); continue; }
    const page = body.toString('utf8');
    const inlined = withCastText(ws, pagePath, page, (path, replay) => {
      casts.set(path, replay);
      if (!replayPages.has(pagePath)) replayPages.set(pagePath, exportPage(page, pagePath, ctx));
    });
    files.set(pagePath, exportPage(inlined, pagePath, ctx));
  }
  if (readme !== null) readme = exportReadme(readme, format2 ? `${LESSON_ORDER} On format 2 lessons, use Finalize attempt and Download answers to keep results. Import results for this lesson restores compatible answers and position marks. The Progress page holds format 1 results.` : isReadingCourse(ws) ? LESSON_ORDER : EXPORT_TEXT.howToTake);
  files.set('index.html', exportPage(indexHtml(ws, { index: ctx.index, readme }), 'index.html', ctx));
  // Spec 51 D3, D6: the divider pages, generated, so no verdict is asked; the phrase check below reads them.
  for (let dividerNumber = 1, dividerPage; (dividerPage = dividerHtml(ctx.index, dividerNumber, brand)); dividerNumber++) files.set(`dividers/${dividerNumber}.html`, exportPage(dividerPage, `dividers/${dividerNumber}.html`, ctx));
  files.set('progress.html', exportPage(localProgressHtml(), 'progress.html', ctx));
  files.set('assets/reading.html', exportPage(withNav(readFileSync(join(PLUGIN_ASSETS, 'reading.html'), 'utf8')), 'assets/reading.html', ctx));
  files.set('assets/quiz.js', readFileSync(join(PLUGIN_ASSETS, 'quiz.js'), 'utf8').replace(/^export /gm, ''));
  for (const rawPath of raw) {
    const { body } = serveFile(ws, urlOf(rawPath));
    if (body === undefined) refused.push(rawPath);
    else files.set(rawPath, body);
  }
  if (![...files.keys()].some((exportPath) => exportPath.toLowerCase() === 'assets/lesson.css')) files.set('assets/lesson.css', readFileSync(join(PLUGIN_ASSETS, 'lesson.css')));
  let glossaryBody;
  if (serveFile(ws, '/GLOSSARY.md', { bytes: false }).status === HTTP.ok) {
    glossaryBody = serveFile(ws, '/GLOSSARY.md').body;
    if (glossaryBody === undefined) refused.push('GLOSSARY.md');
    else files.set('GLOSSARY.md', glossaryBody);
  }
  if (refused.length) return unservableExport(refused, safe);

  const byId = new Map<string, SourceEntry>(entries.map((entry) => [entry.id, entry]));
  const html = [...files].filter(([exportPath]) => /\.html?$/i.test(exportPath)).map(([pagePath, body]): [string, string] => {
    if (typeof body !== 'string') throw new Error('exportWorkspace: expected a rendered HTML page');
    return [pagePath, body];
  });
  const executable = new Set<string>();
  if (format2) {
    taskExportLines.push(...teachAssetIssues(ws).map(issue => `${issue.code}: ${issue.message}`));
    for (const task of standalone.values()) {
      for (const [path, bytes] of task.files) files.set(path, bytes);
      for (const path of task.executable) executable.add(path);
    }
    for (const name of STANDALONE_RUNTIME) files.set(`runtime/${name}`, readFileSync(new URL(`./${name}`, import.meta.url)));
    files.set('runtime/package.json', '{"type":"module"}\n');
    files.set('runtime/main.mjs', "import { standaloneTask } from './task-standalone.ts';\nimport { fileURLToPath } from 'node:url';\nprocess.exitCode = await standaloneTask(fileURLToPath(new URL('../', import.meta.url)), process.argv.slice(2), { out: line => process.stdout.write(line + '\\n') });\n");
    for (const action of ['check', 'reset']) {
      files.set(action, `#!/bin/sh\ncd -- "$(dirname -- "$0")" || exit 2\nexec node runtime/main.mjs ${action} "$@"\n`);
      executable.add(action);
    }
    const widget = files.get('assets/teach-2/quiz.js');
    if (widget) files.set('assets/teach-2/quiz-classic.js', widget.toString().replace(/^export /gm, ''));
    const exportId = randomUUID();
    let course = '';
    for (const name of ['quiz.js', 'lesson.css', 'reading.html', 'bundle.json']) {
      try { files.set(`assets/teach-2/${name}`, readFileSync(join(ws, 'assets/teach-2', name), 'utf8')); }
      catch { taskExportLines.push('task-export: bundle could not be read'); }
    }
    const guide = files.get('assets/teach-2/reading.html');
    if (guide) files.set('assets/teach-2/reading-copy.html', exportPage(withNav(guide.toString()), 'assets/teach-2/reading-copy.html', ctx));
    for (const [path, bytes] of files) if (typeof bytes === 'string' && path.endsWith('.html') && isFormat2(bytes)) {
      let initial;
      try { initial = exportLessonState(ws, path.slice('lessons/'.length, -'.html'.length), exportId); }
      catch { taskExportLines.push('task-export: course identity or lesson state definition unavailable; open the lesson once before exporting'); continue; }
      course = initial.course;
      const stateJson = JSON.stringify(initial).replaceAll('<', '\\u003c');
      const embedded = bytes.replace(/<\/body>/i, `<script type="application/json" data-export-state>${stateJson}</script></body>`);
      files.set(path, embedded.replace(/teach-2\/quiz\.js/g, 'teach-2/quiz-classic.js').replace('<body ', `<body data-course="${course}" data-export-id="${exportId}" `));
    }
    identity = { course, exportId };
  }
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
  const ids = uniq(html.flatMap(([, pageHtml]) => extractCites(pageHtml))).filter((id) => byId.has(id)).sort();
  files.set('sources.html', exportPage(sourcesHtml(ids, byId), 'sources.html', ctx));
  if (identity) files.set('export.json', JSON.stringify({ version: EXPORT_VERSION, course: identity.course, export: identity.exportId, tasks: taskLessons,
    derived: Object.fromEntries([...files].filter(([path]) => path.endsWith('.html') ||
      ['assets/quiz.js', 'assets/teach-2/quiz-classic.js', 'check', 'reset', 'runtime/main.mjs', 'runtime/package.json'].includes(path))
      .map(([path, bytes]) => [path, sha256Hex(bytes)])) }, null, JSON_INDENT) + '\n');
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
    const valuesForFile = typeof body === 'string' && /\.html?$/i.test(path) ? pageValues : values;
    for (const { kind } of findSecrets(body, valuesForFile, examples, { shapeText, first: true })) {
      const kinds = hitsByFile.get(path) ?? new Set<string>();
      kinds.add(kind);
      hitsByFile.set(path, kinds);
    }
  }
  const quoteCourse = hitsByFile.size === 0;
  const secrets = [...hitsByFile].flatMap(([path, kinds]) => [...kinds].map((kind) => `secret ${nameOf(path)}: ${safe(kind)}`));
  const unknown = html.flatMap(([pagePath, pageHtml]) => extractCites(pageHtml).filter((id) => !byId.has(id)).map((id) =>
    `unknown-source ${nameOf(pagePath)}: ${quoteCourse ? screenText(safe(id)) : 'citation has no matching vault entry'}`));
  const glossary: [string, string][] = glossaryBody === undefined ? [] : [['GLOSSARY.md', markdownText(glossaryBody.toString('utf8'))]];
  const mention = [...html.map(([pagePath, pageHtml]): [string, string] => [pagePath, pageText(pageHtml)]), ...glossary]
    .flatMap(([scannedPath, prose]) => mentions(prose).map((sentence) =>
      `mention ${nameOf(scannedPath)}: ${quoteCourse ? screenText(safe(sentence), WORKSPACE_TEXT_MAX) : 'mentions the terminal, teach serve or Claude Code'}`));
  // Two paths that differ only by case would be one file on a case-insensitive disk.
  const byCase = new Map<string, string>();
  const collide = [...files.keys()].flatMap((exportPath) => {
    const caseKey = exportPath.toLowerCase();
    const first = byCase.get(caseKey);
    if (first !== undefined) return [`case-collision ${nameOf(first)}: ${nameOf(exportPath)}`];
    byCase.set(caseKey, exportPath);
    return [];
  });
  // Spec 49 D8: a lab page needs a valid manifest. The copy is checked even when the manifest is invalid.
  const scriptLines = [...scriptRefusals].map(([path, problem]) => `lab-script ${nameOf(path)}: ${safe(problem)}; run teach lint`);
  const labLines = invalidManifest ? ['lab-manifest labs/labs.json: invalid; run teach lint'] : [...pinRefusals, ...scriptLines];
  const brandLine = brandProblems.length ? ['brand brand/brand.json: invalid; run teach lint'] : [];
  const commandLines = [...files].flatMap(([file, body]) => typeof body === 'string' && file.endsWith('.html') && isFormat2(body)
    ? commandFindings(body).map(finding => `${finding.code} ${nameOf(file)}: ${finding.message}`) : []);
  const lines = [...taskExportLines, ...commandLines, ...notGated.map((notGatedPath) => `not gated ${nameOf(notGatedPath)}`), ...ungated.map((ungatedPath) => `${skipUngated ? 'skipped' : 'ungated'} ${nameOf(ungatedPath)}${misfit.has(ungatedPath) ? ': needs a current FITS verdict from the fit gate' : ''}`), ...mention, ...unknown, ...collide, ...labLines, ...secrets, ...brandLine];
  const error = !skipUngated && ungated.length
    ? `teach export: ${ungated.length} page(s) have ${misfit.size ? 'a missing claims or fit gate verdict' : 'no PASS or MERIT for their current content'}; nothing written (--skip-ungated leaves them out)` : null;
  if (taskExportLines.length || commandLines.length || error || mention.length || unknown.length || collide.length || labLines.length || secrets.length || brandLine.length) return { code: EXIT_FAIL, lines, error };
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) throw new Error('exportWorkspace: expected a cited entry');
    const url = entry.source_url;
    lines.push(`source ${screenText(safe(id))} ${typeof url === 'string' && url ? screenText(safe(url), WORKSPACE_TEXT_MAX) : '-'}`);
  }
  const changedGates = lessonChecks();
  if (changedGates.length) return { code: EXIT_FAIL, lines: changedGates, error: 'teach export: lesson gates changed; nothing written' };
  return { code: 0, lines, files, executable, recheck };
}

// Writes the export under `dir`, which the caller has checked is absent or an empty directory; never overwrites.
// When a write fails, what this run created is removed (`dir` itself when it was absent) and the error rethrown.
export function writeExport(dir: string, files: Iterable<readonly [string, ServedBody]>, executable: ReadonlySet<string>, recheck: () => void = () => {}): void {
  const prepared = [...files];
  for (const [file, body] of prepared) {
    if (file.endsWith('.html') && typeof body === 'string' && isFormat2(body) && commandFindings(body).length) throw new Error('teach export: invalid command markup; nothing written');
  }
  recheck();
  const existed = lstatSync(dir, { throwIfNoEntry: false }) !== undefined; // a dangling link exists: never removed
  const made = [];
  try {
    mkdirSync(dir, { recursive: true });
    for (const [filePath, body] of prepared) {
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

const STANDALONE_RUNTIME = ['containment.ts', 'escape.ts', 'extract.ts', 'files.ts', 'hash.ts', 'http-status.ts', 'labs.ts', 'lesson-format.ts', 'secrets.ts', 'task-requirements.ts', 'task-runtime.ts', 'task-standalone.ts', 'time.ts', 'units.ts', 'unknowns.ts'];
