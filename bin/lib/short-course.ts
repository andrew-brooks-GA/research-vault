// The course page of a short course, short/index.html (SHORT-FORMAT.md, Files): written by teach course and teach
// publish from MISSION.md, PATH.md and the published lesson pages of short/.
import { ledgerReader } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertInsideWorkspaceFolder, displayPath, isInsideWorkspaceFolder } from './containment.ts';
import { escapeHtml } from './escape.ts';
import { HTTP } from './http-status.ts';
import { CONTENT_TYPES } from './serve-file.ts';
import { writeAtomic } from './fsutil.ts';
import { attrOf, lessonIdOf, lessonNumberOf, openingTags, readPath } from './lesson-format.ts';
import { findSecrets } from './secrets.ts';
import { publication, shortRefusal, shortSubject } from './short-checks.ts';
import type { Publication, ShortSubject } from './short-checks.ts';
import { screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { hasShortCoursePage, isDockerPlace, overShortMax, retiredShortLinks, shortSections, shortTerms, taskEnvironments, MISSION_FILE, SHORT_COURSE_PAGE, SHORT_DIR, SHORT_SCRIPT, SHORT_STYLE } from './short-lesson.ts';
import type { ShortTerm, TextPart } from './short-lesson.ts';
import { isRegular } from './short-reader.ts';
import { KNOWN_TOOLS_HEADING, missionBullets, missionCriteria } from './teach.ts';
import { errorCode } from './unknowns.ts';

const COURSE_FILE = `${SHORT_DIR}/${SHORT_COURSE_PAGE}`;
const PATH_FILE = 'PATH.md';
export const TERMS_FILE = 'terms.json';
const NO_FOLDER = new Set<unknown>(['ENOENT', 'ENOTDIR']);
// The mark of a page this module wrote. A course page without it was written by hand and is never written over.
const GENERATOR = 'research-vault teach course';

type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
type CourseState = { state: 'none' | 'by hand' | 'current' | 'stale'; problem: string | null; terms: CourseTerm[] };
type VaultPath = string | null | undefined;
export type CourseTerm = ShortTerm & { page: string };
type Publishing = { file: string; content: Buffer };
type BuiltPage = { page: string; state: Publication; terms: ShortTerm[] };
type CourseFinding = { code: string; file: string; message: string; warning: boolean };

// The lesson pages of short/ by file name: regular files named NNNN-slug.html.
export function builtPages(workspace: string): string[] {
  let names: string[] = [];
  // A short/ that leads out of the workspace is not read: none of its pages would count.
  if (!isInsideWorkspaceFolder(workspace, join(workspace, SHORT_DIR))) return names;
  // With no folder short/, no lesson is built. A folder that cannot be listed is not an empty one.
  try { names = readdirSync(join(workspace, SHORT_DIR)).sort(); } catch (caught) { if (!NO_FOLDER.has(errorCode(caught))) throw caught; }
  return names.filter((name: string) => shortSubject(join(workspace, SHORT_DIR, name)) !== null);
}

// For a Docker task place, which no lesson teaches. The page has no claims check: only instructions, a link, and a "may"
// that explains the instruction beside it stand here; nothing of an image, a version, an output or a time.
const DOCKER_HELP = `  <p>To install Docker, follow <a href="https://docs.docker.com/get-docker/">Docker's own instructions</a>.</p>
  <p>To run a lesson's commands, open your computer's terminal app. For each command block, copy the whole block, paste it into that window and press Enter. The first time you run a lesson's <code>docker run</code> line, Docker may download files and print lines that the lesson does not show. Paste the next block only when this has ended without an error.</p>
`;

// Text of the mission or the path as HTML, with `code` as <code>.
const inline = (text: string): string => escapeHtml(text).replace(/`([^`]+)`/g, '<code>$1</code>');

// The mission's task environment, then its known tools, but for one the environment already names.
function needs(workspace: string): string {
  const bullets = (heading: RegExp): string[] => Array.from(missionBullets(workspace, heading), ({ text }) => text.replace(/\.$/, ''));
  const environment = taskEnvironments(workspace).find((text) => text.length > 0);
  const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_.+-]+/gu) ?? [];
  const named = new Set(words(environment ?? ''));
  const tools = bullets(KNOWN_TOOLS_HEADING).filter((tool: string) => !words(tool).slice(0, 1).some((word: string) => named.has(word)));
  return [...(environment === undefined ? [] : [environment]), ...tools].join(', ');
}

// The additional checks for quoting a definition or copying a lesson into an export.
export function courseRefusal(subject: ShortSubject, vaultPath: string, content: Buffer, options?: { ledger?: ReadLedger }): string | null {
  const retired = overShortMax(content) ? [] : retiredShortLinks(content.toString('utf8'));
  return retired.length ? retired.map(({ code, message }) => `${code}: ${screenText(message, WORKSPACE_TEXT_MAX)}`).join('; ') : shortRefusal(subject, vaultPath, content, options);
}

// Links follow publication. Terms come from the same bytes used to check publication and course eligibility.
function publications(workspace: string, vaultPath: VaultPath, publishing: Publishing | undefined, ledger: ReadLedger): BuiltPage[] {
  return builtPages(workspace).map((page: string) => {
    const subject = shortSubject(join(workspace, SHORT_DIR, page));
    if (!subject) return { page, state: 'never', terms: [] };
    if (subject.file === publishing?.file) return { page, state: 'current', terms: shortTerms(publishing.content.toString('utf8')) };
    const content = readFileSync(subject.abs);
    const state = publication(subject, vaultPath, content, { ledger });
    const quoted = state === 'current' && vaultPath && courseRefusal(subject, vaultPath, content, { ledger }) === null;
    return { page, state, terms: quoted ? shortTerms(content.toString('utf8')) : [] };
  });
}

// Lessons are in file name order. The earliest definition of each term counts.
function termsOf(pages: readonly BuiltPage[]): CourseTerm[] {
  const byName = new Map<string, CourseTerm>();
  for (const { page, terms } of pages) {
    for (const term of terms) {
      const name = term.term.toLowerCase();
      if (!byName.has(name)) byName.set(name, { ...term, page });
    }
  }
  return [...byName].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, term]) => term);
}

function termsHtml(terms: readonly CourseTerm[]): string {
  const textHtml = ({ text, code }: TextPart): string => (code ? `<code>${escapeHtml(text)}</code>` : escapeHtml(text));
  const rows = terms.map(({ term, page, step, definition }) =>
    `    <dt>${escapeHtml(term)}</dt><dd>${definition.map(textHtml).join('')} <a href="${escapeHtml(page)}#${step}">Lesson ${pageNumber(page)}, step ${step}</a></dd>\n`).join('');
  return rows && `  <h2>Terms</h2>\n  <dl class="terms">\n${rows}  </dl>\n`;
}

function entry(line: PathLine, built: BuiltPage | undefined): string {
  // As the path writes them; `terms` holds them in lower case.
  const terms = (line.termsAnswer ?? '').replace(/^[a-z]+:/i, '').split(',').map((term: string) => term.trim()).filter(Boolean);
  const label = `<span class="n">${line.n}</span><span>${inline(line.title)}${terms.length ? `<small>${inline(terms.join(', '))}</small>` : ''}</span>`;
  // The page script writes the state of a linked lesson.
  return built?.state !== 'current' ? `<li><div class="soon">${label}<span class="state">${built?.state === 'changed' ? 'not current' : 'not built yet'}</span></div></li>`
    : `<li><a href="${escapeHtml(built.page)}">${label}<span class="state"></span></a></li>`;
}

// The lesson pages whose steps cite vault entries, with the ids.
export const citingPages = (workspace: string): { page: string; cites: string[] }[] => builtPages(workspace)
  .map((page) => ({ page, cites: shortSections(readFileSync(join(workspace, SHORT_DIR, page), 'utf8')).flatMap(({ cites }) => cites) }))
  .filter(({ cites }) => cites.length > 0);

export const pageNumber = (page: string): number => Number(lessonNumberOf(lessonIdOf(page)));

// The whole course page, with `pages` as the lessons that are built. Throws when the files do not hold one.
function courseHtml(workspace: string, pages: readonly BuiltPage[]): { html: string; terms: CourseTerm[] } {
  const mission = isRegular(workspace, MISSION_FILE) ? readFileSync(join(workspace, MISSION_FILE), 'utf8') : '';
  const topic = /^#\s+mission:[ \t]*(\S.*?)\s*$/im.exec(mission)?.[1];
  if (topic === undefined) throw new Error(`${MISSION_FILE} has no "# Mission: <topic>" heading`);
  const goals = missionCriteria(workspace);
  if (goals.length === 0) throw new Error(`${MISSION_FILE} has no line under "Success looks like"`);
  const lines = isRegular(workspace, PATH_FILE) ? readPath(workspace, { answers: true }) ?? [] : [];
  if (lines.length === 0) throw new Error(`${PATH_FILE} has no lesson line`);
  const numbers = lines.map(({ n }: PathLine) => n);
  const twice = numbers.find((number: number, index: number) => numbers.indexOf(number) !== index);
  if (twice !== undefined) throw new Error(`${PATH_FILE} has two lines numbered ${twice}`);
  const byNumber = new Map<number, BuiltPage>();
  for (const built of pages) {
    const { page } = built;
    const number = pageNumber(page);
    const other = byNumber.get(number);
    if (other !== undefined) throw new Error(`${SHORT_DIR}/${other.page} and ${SHORT_DIR}/${page} have one number`);
    if (!numbers.includes(number)) throw new Error(`${SHORT_DIR}/${page} has no line ${number} in ${PATH_FILE}`);
    byNumber.set(number, built);
  }
  const need = needs(workspace);
  const terms = termsOf(pages);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="${GENERATOR}">
<title>${escapeHtml(topic.replaceAll('`', ''))}</title>
<link rel="stylesheet" href="${SHORT_STYLE}">
</head>
<body>
<main>
  <div class="where">Course</div>
  <h1>${inline(topic)}</h1>
  <p>What you will be able to do:</p>
  <ul>
${goals.map((goal: string) => `    <li>${inline(goal)}</li>`).join('\n')}
  </ul>
${need ? `  <p>What you need: ${inline(need)}.</p>\n` : ''}${isDockerPlace(taskEnvironments(workspace)) ? DOCKER_HELP : ''}  <p>${lines.length} short lesson${lines.length === 1 ? '' : 's'}.</p>
  <p id="progress" class="where"></p>
  <ol class="lessons">
${lines.map((line: PathLine) => `    ${entry(line, byNumber.get(line.n))}`).join('\n')}
  </ol>
${termsHtml(terms)}</main>
<script type="module" src="${SHORT_SCRIPT}"></script>
</body>
</html>
`;
  if (findSecrets(html, { first: true }).length) throw new Error('the page would hold what looks like a secret; teach lint names the file and line it comes from');
  return { html, terms };
}

const messageOf = (caught: unknown): string => (caught instanceof Error ? caught.message : String(caught));

function readCourse(workspace: string) {
  if (!hasShortCoursePage(workspace)) return null;
  const source = readFileSync(join(workspace, COURSE_FILE));
  const tags = [...openingTags(source.toString('utf8'))];
  const generated = tags.some(({ name, attrs, complete }) => complete && name === 'meta' && attrOf(attrs, 'name') === 'generator' && attrOf(attrs, 'content') === GENERATOR);
  return { source, tags, generated };
}

// A generated page does not answer for a lesson it does not link and that was never published.
function courseNow(workspace: string, vaultPath: VaultPath, course: NonNullable<ReturnType<typeof readCourse>>, publishing: Publishing | undefined, ledger: ReadLedger) {
  const linked = new Set(course.tags.filter(({ name }) => name === 'a').map(({ attrs }) => attrOf(attrs, 'href')));
  try {
    const pages = publications(workspace, vaultPath, publishing, ledger);
    const selected = course.generated ? pages.filter(({ page, state }) => state !== 'never' || linked.has(page)) : pages;
    const { html, terms } = courseHtml(workspace, selected);
    return { html, problem: null, terms: course.generated ? terms : [] };
  } catch (caught) { return { html: null, problem: messageOf(caught), terms: [] }; }
}

// The workspace's course page against its files and the publish rows of its lessons.
export function courseState(workspace: string, vaultPath: VaultPath, publishing?: Publishing, { ledger = ledgerReader() }: { ledger?: ReadLedger } = {}): CourseState {
  const course = readCourse(workspace);
  if (!course) return { state: 'none', problem: null, terms: [] };
  const { html, problem, terms } = courseNow(workspace, vaultPath, course, publishing, ledger);
  const state = !course.generated ? 'by hand' : html === course.source.toString('utf8').replaceAll('\r\n', '\n') ? 'current' : 'stale';
  return { state, problem, terms };
}

// What teach serve sends for a course page or its terms. Null when there is no course page.
export function serveCourse(workspace: string, name: typeof SHORT_COURSE_PAGE | typeof TERMS_FILE, vaultPath: VaultPath): { status: number; body: Buffer | string; type?: string } | null {
  const course = readCourse(workspace);
  if (!course) return null;
  const current = course.generated ? courseNow(workspace, vaultPath, course, undefined, ledgerReader()) : null;
  if (name === TERMS_FILE) return { status: HTTP.ok, body: JSON.stringify(current?.terms ?? []), type: CONTENT_TYPES['.json'] ?? '' };
  const body = current === null ? course.source : current.html;
  return body === null
    ? { status: HTTP.forbidden, body: `${COURSE_FILE} is not shown: it cannot be made from ${MISSION_FILE}, ${PATH_FILE} and the lessons; run teach lint\n` }
    : { status: HTTP.ok, body, type: CONTENT_TYPES['.html'] ?? '' };
}

// Writes the course page, unless one written by hand stands there. Says what it did.
export function writeCourse(workspace: string, vaultPath: VaultPath, publishing?: Publishing, { ledger = ledgerReader() }: { ledger?: ReadLedger } = {}): 'by hand' | 'unchanged' | 'wrote' {
  const folder = join(workspace, SHORT_DIR);
  const file = join(workspace, COURSE_FILE);
  assertInsideWorkspaceFolder(workspace, folder, file, { regular: true });
  const { state } = courseState(workspace, vaultPath, publishing, { ledger });
  if (state === 'by hand') return state;
  // Before the answer 'unchanged', since every built lesson counts here.
  const { html } = courseHtml(workspace, publications(workspace, vaultPath, publishing, ledger));
  if (state === 'current') return 'unchanged';
  mkdirSync(folder, { recursive: true });
  writeAtomic(file, html, { vaultPath: workspace });
  return 'wrote';
}

// teach lint on the course page. A stale generated page is a finding: the comparison is exact and one command ends it. One
// written by hand is a warning, and only where teach course could write another.
export function courseFindings(workspace: string, vaultPath: VaultPath, options?: { ledger?: ReadLedger }): CourseFinding[] {
  let course: CourseState;
  try { course = courseState(workspace, vaultPath, undefined, options); } catch { return []; /* the secret check names an unreadable file */ }
  const { state, problem } = course;
  if (state === 'stale') return [{ code: 'SHORT_COURSE_STALE', file: COURSE_FILE, message: `the page is not what teach course writes now from ${MISSION_FILE}, ${PATH_FILE} and the published lessons${problem === null ? '; run teach course' : `: ${displayPath(problem)}`}`, warning: false }];
  if (state === 'by hand' && problem === null) return [{ code: 'WARN_SHORT_COURSE', file: COURSE_FILE, message: `the page is written by hand, so nothing keeps it in step with ${MISSION_FILE} and ${PATH_FILE}; to have it generated, move it out of ${SHORT_DIR}/ and run teach course`, warning: true }];
  return [];
}
