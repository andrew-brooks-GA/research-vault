// research-teach pages: progress views, lesson navigation and the workspace README.

import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isInside } from './containment.ts';
import { navHtml } from './serve-file.ts';
import { readPath, isProject, lessonClass, lessonShape, README_SECTIONS, HTML_EXT, lessonIdOf, lessonNumberOf } from './lesson-format.ts';
import { HEADING_RE, TABLE_SEP_RE } from './gate.ts';
import { readLabs, lessonLab } from './labs.ts';
import { brandUrl } from './brand.ts';
import type { readBrand } from './brand.ts';
import { screenName, screenText } from './screen.ts';
import { escapeHtml } from './escape.ts';
import { listedLessons, listedPages, lessonTitle } from './teach.ts';
import type { Progress, SuccessLine } from './teach.ts';

const README_LESSON_MAP_INDEX = 3;
const README_LABS_INDEX = 4;

type ScoreView = { date: unknown; summary?: unknown; result?: unknown; score?: unknown; total?: unknown };
type ProgressView<Attempt extends ScoreView> = Omit<Progress, 'lessons' | 'success'> & {
  success?: readonly SuccessLine[] | undefined;
  lessons: readonly {
    id: unknown;
    title: unknown;
    class: string;
    kind?: 'task' | undefined;
    attempts: readonly Attempt[];
    first: Attempt | null | undefined;
    latest: Attempt | null | undefined;
    best: Attempt | null | undefined;
  }[];
};
type TimelineAttempt = (ScoreView & { id: unknown }) & ({ summary: string } | { summary?: undefined; wrong: readonly unknown[] });
type PageRow = { id: string; title: string; path: string };
type LessonPage = PageRow & { line: number | null; shape: string | null; project: string | null };
export type LessonIndex = { lines: number | null; lessons: LessonPage[]; reference: PageRow[] };
type LessonRun = { project: string | null; lessons: LessonPage[] };
type DividerPage = PageRow & { line?: never; shape?: never; project?: never };
export type DividedIndex = LessonIndex & { pages?: (LessonPage | DividerPage)[] };
type IndexOptions = { index?: DividedIndex | undefined; readme?: string | null | undefined; progress?: ProgressView<ScoreView> | undefined };
export type Brand = ReturnType<typeof readBrand>['brand'];
export type Labs = ReturnType<typeof readLabs>['labs'];

// Keep sentences and longer workspace text readable after screening.
export const WORKSPACE_TEXT_MAX = 4096;

// A project run shows pass or fail, a task attempt its summary (issue 79 D6); a task row's first and best are empty.
const scoreOf = (attempt: ScoreView) => attempt.summary ?? attempt.result ?? `${attempt.score}/${attempt.total}`;
const fmtScore = (attempt: ScoreView | null | undefined) => (attempt ? `${scoreOf(attempt)} on ${attempt.date}` : 'none');
const fmtCell = (lesson: { kind?: 'task' | undefined }, attempt: ScoreView | null | undefined) => (lesson.kind === 'task' && !attempt ? '' : fmtScore(attempt));
// Plain frontmatter objects and lists use their string primitive in these operations.
const storedPrimitive = (value: unknown) => value !== null && typeof value === 'object' ? `${value}` : value;
const timelineOrder = (left: unknown, right: unknown) => {
  const leftId = storedPrimitive(left), rightId = storedPrimitive(right);
  return (typeof leftId === 'string' && typeof rightId === 'string' ? leftId < rightId : Number(leftId) < Number(rightId)) ? -1 : 1;
};
const itemNumber = (i: unknown) => {
  const value = storedPrimitive(i);
  return typeof value === 'string' ? value + 1 : Number(value) + 1;
};

// Stage D (P19): the line `teach next` and `teach progress` print: each success line by its number, proved or not yet, with its Proof level.
export const proofText = (success: readonly SuccessLine[]): string => `proof: ${success.map(({ n, level, proved }) => `${n} ${proved ? 'proved' : 'not yet'} (${level ?? 'no level'})`).join(', ')}`;

// S-18: every workspace value goes through screenText, uncut, as progressHtml escapes it: none can add a line or hide text.
export function progressText(view: ProgressView<ScoreView>): string {
  const showText = (value: unknown) => screenText(value, Infinity);
  const lines = ['| lesson | attempts | first | latest | best |', '|---|---|---|---|---|'];
  for (const lesson of view.lessons) lines.push(`| ${showText(lesson.id)} | ${lesson.attempts.length} | ${showText(fmtCell(lesson, lesson.first))} | ${showText(fmtCell(lesson, lesson.latest))} | ${showText(fmtCell(lesson, lesson.best))} |`);
  lines.push('', `attempts: ${view.attempts}`, `records: ${view.records.active} active (${showText(Object.entries(view.records.byKind).map(([kind, count]) => `${kind} ${count}`).join(', ')) || 'none'})`,
    ...(view.reviewDue ? [`review-due: ${showText(view.reviewDue.join(', ')) || 'none'}`] : []), `review-failed: ${showText(view.reviewFailed.join(', ')) || 'none'}`,
    ...(view.success?.length ? [proofText(view.success)] : []));
  return lines.join('\n') + '\n';
}

export function progressHtml(view: ProgressView<TimelineAttempt>): string {
  const cell = (lesson: { kind?: 'task' | undefined }, attempt: ScoreView | null | undefined) => (attempt ? `<td><b>${escapeHtml(String(scoreOf(attempt)))}</b> <small>${escapeHtml(String(attempt.date))}</small></td>` : lesson.kind === 'task' ? '<td></td>' : '<td>none</td>');
  const rows = view.lessons.map((lesson) => `<tr><td><a href="/lessons/${escapeHtml(String(lesson.id))}.html">${escapeHtml(String(lesson.title))}</a></td><td>${lesson.attempts.length}</td>${cell(lesson, lesson.first)}${cell(lesson, lesson.latest)}${cell(lesson, lesson.best)}</tr>`).join('');
  const timeline = view.lessons.flatMap((lesson) => lesson.attempts.map((attempt) => ({ ...attempt, lesson: lesson.title, lid: lesson.id })))
    .sort((left, right) => timelineOrder(left.id, right.id))
    .map((timelineAttempt) => `<li><small>${escapeHtml(String(timelineAttempt.date))}</small> <a href="/lessons/${escapeHtml(String(timelineAttempt.lid))}.html">${escapeHtml(String(timelineAttempt.lesson))}</a>: <b>${escapeHtml(String(scoreOf(timelineAttempt)))}</b>${timelineAttempt.summary === undefined && timelineAttempt.wrong.length && !timelineAttempt.result ? ` <small>(missed item${timelineAttempt.wrong.length > 1 ? 's' : ''} ${escapeHtml(String(timelineAttempt.wrong.map(itemNumber).join(', ')))})</small>` : ''}</li>`).join('');
  // Stage D (P19): each success line of the mission, proved or not yet, with its Proof level.
  const proof = view.success?.length ? `\n<ol class="proof">${view.success.map(({ text, level, proved }) => `<li>${escapeHtml(text)}: <b>${proved ? 'proved' : 'not yet'}</b> <small>${level ?? 'no level'}</small></li>`).join('')}</ol>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Progress</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml()}<h1>Progress</h1>
<section data-block="progress"><table class="progress"><thead><tr><th>lesson</th><th>attempts</th><th>first</th><th>latest</th><th>best</th></tr></thead><tbody>${rows}</tbody></table>${proof}
<p>${view.attempts} attempt${view.attempts === 1 ? '' : 's'}; ${view.records.active} active learning record${view.records.active === 1 ? '' : 's'}${Object.keys(view.records.byKind).length ? ` (${escapeHtml(String(Object.entries(view.records.byKind).map(([kind, count]) => `${kind} ${count}`).join(', ')))})` : ''}.${view.reviewDue ? ` Review due: ${escapeHtml(String(view.reviewDue.join(', ') || 'none'))}.` : ''} Review failed: ${escapeHtml(String(view.reviewFailed.join(', ') || 'none'))}.</p></section>
<section data-block="timeline"><ol class="timeline">${timeline || '<li>No attempts yet.</li>'}</ol></section>
</body></html>
`;
}

// The workspace's lessons and reference docs for navigation: id, title and served path, lessons in id
// order. GET / renders it as an HTML index; GET /lessons.json returns it so a lesson page can link to
// its neighbours. Spec 22 D6.6: `lines` is the PATH.md line count (null without PATH.md) and each lesson
// carries its PATH.md `line` number, its `shape` (data-shape) and the `project` that closes its group:
// the title of the first line at or after its own whose title starts `Project:` (each null when absent).
export function lessonIndex(ws: string): LessonIndex {
  return readLessonIndex(ws, (path) => readFileSync(join(ws, path), 'utf8'));
}

export function readLessonIndex(ws: string, readPage: (path: string) => string | undefined): LessonIndex {
  const path = readPath(ws);
  const read = (dir: string, isLesson: boolean) => {
    const pagesDir = join(ws, dir);
    const files = isLesson ? listedLessons(ws) : listedPages(ws, pagesDir, (filename) => filename.endsWith(HTML_EXT));
    return files.flatMap((filename) => {
        const id = lessonIdOf(filename);
        const html = readPage(`${dir}/${filename}`);
        return html === undefined ? [] : [{ html, entry: { id, title: lessonTitle(html, id), path: `/${dir}/${filename}` } }];
      });
  };
  const lessons = read('lessons', true).map(({ html, entry }) => {
    const shape = lessonShape(html) || null;
    const i = path?.findIndex((line) => line.lesson === entry.id) ?? -1;
    if (!path || i === -1) return { ...entry, line: null, shape, project: null };
    const start = path[i];
    if (!start) throw new Error('lessonIndex: expected a matched PATH line');
    return { ...entry, line: start.n, shape, project: path.slice(i).find(isProject)?.title ?? null };
  });
  return { lines: path ? path.length : null, lessons, reference: read('reference', false).map(({ entry }) => entry) };
}

// Issue 66: `teach readme`, the README's lesson map and lab list as Markdown for the author to write the prose around.
// One map row per lessonIndex project of the built lessons (none: after the last Project: line or off the path), each
// review lesson marked (review); one lab row per directory under lessons/files/, named for the built lesson whose number begins it,
// then (spec 49 D9) one per lab of a valid labs/labs.json, named for the built lessons whose lab section names it.
export function readmeDraft(ws: string): string {
  const { lessons } = lessonIndex(ws);
  const groups = new Map<string | null, LessonPage[]>();
  for (const lesson of lessons) {
    let group = groups.get(lesson.project);
    if (!group) groups.set(lesson.project, group = []);
    group.push(lesson);
  }
  const map = [...groups].map(([project, ls]) => `| ${project === null ? '(no Project: line)' : screenText(project, WORKSPACE_TEXT_MAX)} | ${ls.map((lesson) => lesson.id + (lessonClass(`lessons/${lesson.id}.html`) === 'review' ? ' (review)' : '')).join(', ')} |  |`);
  const files = join(ws, 'lessons', 'files');
  const dirs = existsSync(files) ? readdirSync(files, { withFileTypes: true }).filter((fileEntry) => fileEntry.isDirectory()).map((fileEntry) => fileEntry.name).sort() : [];
  let manifest: Labs = {};
  try { ({ labs: manifest } = readLabs(ws)); } catch { /* teach lint reports it */ }
  const naming = (id: string) => lessons.filter((lesson) => lessonLab(readFileSync(join(ws, 'lessons', `${lesson.id}.html`), 'utf8'))?.id === id).map((lesson) => lesson.id).join(', ');
  const labs = [...dirs.map((folder) => `| ${lessons.find((lesson) => lessonNumberOf(lesson.id) === lessonNumberOf(folder))?.id ?? ''} | lessons/files/${screenName(folder)}/ |  |  |`),
    ...Object.entries(manifest).map(([id, lab]) => `| ${naming(id)} | labs/labs.json: ${id} | ${screenText(lab.cost, WORKSPACE_TEXT_MAX).replaceAll('|', '\\|')}; env: ${lab.env?.length ? lab.env.join(', ') : 'none'} |  |`)];
  return [`## ${README_SECTIONS[README_LESSON_MAP_INDEX]}`, '', '| Group | Lessons | What it builds |', '|---|---|---|', ...map, '', `## ${README_SECTIONS[README_LABS_INDEX]}`, '',
    ...(labs.length ? ["| Lesson | Files | Needs on the learner's machine | Fallback |", '|---|---|---|---|', ...labs] : ['No lesson ships files under `lessons/files/`.'])].join('\n') + '\n';
}

// Issue 66: the workspace README.md as HTML for GET /: headings, paragraphs, - lists, 1. lists, pipe tables, fenced code,
// inline code and inline links. All source text goes through escapeHtml, so raw HTML shows as text. A link
// becomes an <a> only when its target is http:, https: or has no scheme (relative or #) and holds no control
// character (a browser drops a leading one, so \x01javascript: would run); any other stays text.
const INLINE_RE = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
export const linkable = (href: string) => !/[\x00-\x1f\x7f]/.test(href) && (/^https?:/i.test(href) || !/^[a-z][a-z0-9+.-]*:/i.test(href));
function mdInline(source: string): string {
  let out = '', offset = 0;
  for (const inlineMatch of source.matchAll(INLINE_RE)) {
    const { index } = inlineMatch;
    const [match, code, text, href] = inlineMatch;
    if (index === undefined || match === undefined) throw new Error('mdInline: expected a match and its index');
    out += escapeHtml(source.slice(offset, index));
    if (code !== undefined) out += `<code>${escapeHtml(code)}</code>`;
    else {
      if (href === undefined || text === undefined) throw new Error('mdInline: expected link text and href');
      out += linkable(href) ? `<a href="${escapeHtml(href)}">${mdInline(text)}</a>` : escapeHtml(match);
    }
    offset = index + match.length;
  }
  return out + escapeHtml(source.slice(offset));
}
export const FENCE_RE = /^\s*```/;
const ITEM_RE = /^\s*-\s/;
const NUMBERED_RE = /^\s*\d+\.\s/;
const cells = (row: string, tag: 'th' | 'td') => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => `<${tag}>${mdInline(cell.trim())}</${tag}>`).join('');
export function markdownHtml(md: string): string {
  const lines = md.split(/\r?\n/);
  const out = [];
  let para: string[] = [];
  for (let lineIndex = 0, line; (line = lines[lineIndex]) !== undefined; lineIndex++) {
    const headingMatch = HEADING_RE.exec(line);
    const table = /^\s*\|/.test(line) && TABLE_SEP_RE.test(lines[lineIndex + 1] ?? '');
    if (line.trim() && !FENCE_RE.test(line) && !headingMatch && !ITEM_RE.test(line) && !NUMBERED_RE.test(line) && !table) { para.push(line.trim()); continue; }
    if (para.length) out.push(`<p>${mdInline(para.join(' '))}</p>`);
    para = [];
    const run = (re: RegExp) => {
      const rows = [];
      for (let row; (row = lines[lineIndex]) !== undefined && re.test(row); lineIndex++) rows.push(row);
      lineIndex--;
      return rows;
    };
    if (FENCE_RE.test(line)) {
      const body = [];
      for (let row; (row = lines[++lineIndex]) !== undefined && !FENCE_RE.test(row);) body.push(row);
      const metadata = line.replace(FENCE_RE, '').trim().split(/\s+/);
      const command = metadata.find(token => token.startsWith('command='))?.slice('command='.length);
      const expected = metadata.find(token => token.startsWith('expect='))?.slice('expect='.length);
      const content = escapeHtml(body.join('\n'));
      if (command !== undefined) out.push(`<pre><code id="${escapeHtml(command)}" data-command${metadata.includes('incomplete') ? '="incomplete"' : ''} aria-describedby="expect-${escapeHtml(command)}">${content}</code></pre>`);
      else if (expected !== undefined) out.push(`<pre id="expect-${escapeHtml(expected)}" data-expect="${escapeHtml(expected)}">${content}</pre>`);
      else out.push(`<pre${metadata.includes('code') ? ' data-code' : metadata.includes('output') ? ' data-output' : ''}><code>${content}</code></pre>`);
    } else if (headingMatch) {
      const marks = /^#+/.exec(line)?.[0];
      const [, heading] = headingMatch;
      if (marks === undefined || heading === undefined) throw new Error('markdownHtml: expected heading marks and text');
      out.push(`<h${marks.length}>${mdInline(heading)}</h${marks.length}>`);
    } else if (ITEM_RE.test(line)) {
      out.push(`<ul>${run(ITEM_RE).map((itemLine) => `<li>${mdInline(itemLine.replace(ITEM_RE, '').trim())}</li>`).join('')}</ul>`);
    } else if (NUMBERED_RE.test(line)) {
      out.push(`<ol>${run(NUMBERED_RE).map((itemLine) => `<li>${mdInline(itemLine.replace(NUMBERED_RE, '').trim())}</li>`).join('')}</ol>`);
    } else if (table) {
      const [head, , ...rows] = run(/^\s*\|/);
      if (head === undefined) throw new Error('markdownHtml: expected a table header');
      out.push(`<table><thead><tr>${cells(head, 'th')}</tr></thead><tbody>${rows.map((row) => `<tr>${cells(row, 'td')}</tr>`).join('')}</tbody></table>`);
    }
  }
  if (para.length) out.push(`<p>${mdInline(para.join(' '))}</p>`);
  return out.join('\n');
}

// Lessons in id order, each consecutive run under the project that closes its group as an h2; a README.md
// that is a regular file (lstat: a symlink is not followed) and reads goes above them, rendered by markdownHtml.
// Spec 48 D2: `index` (default lessonIndex) and `readme` (the README's text, null for none; default read
// from the workspace) let `teach export` pass its filtered index and its README text.
export function readmeText(ws: string) {
  const readme = join(ws, 'README.md');
  try {
    if (lstatSync(readme).isFile() && isInside(ws, readme)) return readFileSync(readme, 'utf8');
  } catch { /* absent or unreadable: the page has no README */ }
  return null;
}
// Spec 51 D1: the index's groups, each run of consecutive lessons with the same project.
export function lessonRuns(lessons: readonly LessonPage[]): LessonRun[] {
  const runs: LessonRun[] = [];
  let current: LessonRun | undefined;
  for (const lesson of lessons) {
    if (!current || current.project !== lesson.project) runs.push(current = { project: lesson.project, lessons: [] });
    current.lessons.push(lesson);
  }
  return runs;
}
// D4: with the brand's dividers, the index plus `pages`, the reading order: each run with a project after its divider
// entry, dividerNumber counted from 1 over those runs. index.lessons is untouched. Without dividers, the index itself.
export function withDividers(index: DividedIndex, brand: Brand): DividedIndex {
  if (!brand?.dividers) return index;
  let dividerNumber = 0;
  const pages = lessonRuns(index.lessons).flatMap<LessonPage | DividerPage>((run) => (run.project === null ? run.lessons
    : [{ id: `divider-${++dividerNumber}`, title: run.project, path: `/dividers/${dividerNumber}.html` }, ...run.lessons]));
  return { ...index, pages };
}
// Stage C P14: `latest`, the lesson's latest recorded attempt, is given on the served index only.
const indexItem = (entry: PageRow & { shape?: string | null }, latest?: ScoreView | null) => `<li><a href="${escapeHtml(entry.path)}">${escapeHtml(entry.title)}</a>${entry.shape ? ` <span class="lesson-shape">${escapeHtml(entry.shape)}</span>` : ''} <small>${escapeHtml(entry.id)}</small>${latest ? ` <span class="lesson-latest">latest: ${escapeHtml(fmtScore(latest))}</span>` : ''}</li>`;
// D2: divider dividerNumber's page over withDividers' index, or null when there is none: the bar, the image, the group's title, its lessons.
export function dividerHtml(index: DividedIndex, dividerNumber: number, brand: Brand): string | null {
  const run = index.pages && lessonRuns(index.lessons).filter((group): group is LessonRun & { project: string } => group.project !== null)[dividerNumber - 1];
  if (!run) return null;
  if (!brand?.dividers) throw new Error('dividerHtml: expected brand dividers for a divider page');
  const title = escapeHtml(run.project);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml(index, `divider-${dividerNumber}`)}<figure class="brand-divider"><img src="${escapeHtml(brandUrl(brand.dividers.image))}" alt="${escapeHtml(brand.dividers.alt ?? '')}"></figure><h1>${title}</h1>
<section data-block="index"><ol class="lesson-index">${run.lessons.map((lesson) => indexItem(lesson)).join('')}</ol></section>
</body></html>
`;
}
// Spec 51 D5: with index.pages, each heading links to its divider page.
// Stage C P16: the page has one h1, the README's title when it has one, with Lessons an h2 under it; else Lessons.
// P14: with `progress` (teach serve passes it, teach export does not), each lesson's latest attempt follows its link.
export function indexHtml(ws: string, { index = lessonIndex(ws), readme = readmeText(ws), progress }: IndexOptions = {}): string {
  const { lessons, reference } = index;
  const readmeHtml = readme === null ? '' : `<section data-block="readme">${markdownHtml(readme)}</section>\n`;
  const title = readmeHtml.includes('<h1>') ? 'h2' : 'h1';
  const projectHeading = title === 'h2' ? 'h3' : 'h2';
  let dividerNumber = 0;
  const heading = (project: string) => (index.pages ? `<${projectHeading}><a href="/dividers/${++dividerNumber}.html">${escapeHtml(project)}</a></${projectHeading}>` : `<${projectHeading}>${escapeHtml(project)}</${projectHeading}>`);
  const latest = new Map(progress?.lessons.map((lesson) => [lesson.id, lesson.latest]));
  const lessonHtml = lessonRuns(lessons).map((run) => `${run.project ? heading(run.project) : ''}<ol class="lesson-index">${run.lessons.map((lesson) => indexItem(lesson, latest.get(lesson.id))).join('')}</ol>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Lessons</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml()}${readmeHtml}<${title}>Lessons</${title}>
<p class="reading-link"><a href="/assets/reading.html">How to read a lesson</a></p>
<section data-block="index">${lessonHtml || '<ol class="lesson-index"></ol>'}</section>
${reference.length ? `<section data-block="reference-index"><ul class="lesson-index">${reference.map((entry) => indexItem(entry)).join('')}</ul></section>` : ''}
</body></html>
`;
}
