// What the one reader of a short page is given (teach reader), all of it from files and none of it from the session, and
// the comparison of the page's kept parts before and after the reader's fixes.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { displayPath, escapePathControls } from './containment.ts';
import { contentHash } from './gate-format.ts';
import { lessonIdOf, lessonNumberOf, readPath } from './lesson-format.ts';
import { shortSubject } from './short-checks.ts';
import type { ShortSubject } from './short-checks.ts';
import { MISSION_FILE, SHORT_DIR, shortKeptParts, shortTaught } from './short-lesson.ts';
import { isRecord } from './unknowns.ts';

// Whether the workspace has the file. A link is refused, wherever it leads: the prompt or the course page would hold another file's text.
export function isRegular(workspace: string, name: string): boolean {
  const found = lstatSync(join(workspace, name), { throwIfNoEntry: false });
  if (found && !found.isFile()) throw new Error(`${name} is not a regular file`);
  return found !== undefined;
}

const LEARNER_HEADINGS: readonly string[] = ['Why', 'Known tools', 'Known terms', 'Background'];
const HEADING = /^#{1,6}\s+(.*)$/;

// The lines under one heading of the mission, up to the next heading of any level, each quoted.
function missionPart(mission: string, heading: string): string {
  const lines: string[] = [];
  let inside = false;
  for (const line of mission.split(/\r?\n/)) {
    const title = HEADING.exec(line)?.[1];
    if (title !== undefined) inside = new RegExp(`^${heading}\\b`, 'i').test(title);
    else if (inside && line.trim()) lines.push(`> ${line.trimEnd()}`);
  }
  return lines.join('\n');
}

const idOf = ({ abs }: ShortSubject): string => lessonIdOf(basename(abs));
const numberOf = (page: ShortSubject): number => Number(lessonNumberOf(idOf(page)));

// The lesson pages of short/ with a lower number than this one: the title and tool of the PATH.md line of that number,
// the terms the line or the page names, and the page's idea headings.
function earlierLessons(subject: ShortSubject): string[] {
  const { workspace } = subject;
  const path = isRegular(workspace, 'PATH.md') ? readPath(workspace) ?? [] : [];
  const pages = readdirSync(join(workspace, SHORT_DIR)).sort().map((name: string) => shortSubject(join(workspace, SHORT_DIR, name))).filter((page: ShortSubject | null) => page !== null);
  return pages.filter((page: ShortSubject) => numberOf(page) < numberOf(subject)).flatMap((page: ShortSubject): string[] => {
    const number = numberOf(page);
    const line = path.find(({ n }) => n === number);
    const { ideas, terms } = shortTaught(readFileSync(page.abs, 'utf8'));
    const named = [...new Set([...(line?.terms ?? []), ...terms.map((term: string) => term.toLowerCase())])];
    return [
      `Lesson ${number}:`,
      `> title: ${line?.title ?? idOf(page)}`,
      ...(line?.tool ? [`> tool: ${line.tool}`] : []),
      ...(named.length ? [`> terms: ${named.join(', ')}`] : []),
      ...ideas.map((idea: string) => `> idea: ${idea}`),
    ];
  });
}

// The reader's whole prompt. What comes from the workspace stands on lines that begin with >, so that no text of it can
// pass for the page's path or a heading of the prompt. A control or text-direction character is printed as its number.
export function readerBrief(subject: ShortSubject): string {
  if (displayPath(subject.abs) !== subject.abs) throw new Error('the page\'s path has a character that cannot be printed as it is');
  const mission = isRegular(subject.workspace, MISSION_FILE) ? readFileSync(join(subject.workspace, MISSION_FILE), 'utf8') : '';
  const lessons = earlierLessons(subject);
  return [
    `Page: ${subject.abs}`,
    '',
    `The learner, from ${MISSION_FILE}`,
    ...LEARNER_HEADINGS.flatMap((heading: string) => ['', `${heading}:`, missionPart(mission, heading) || '(nothing written)']),
    '',
    'What the earlier lessons of the course taught',
    '',
    ...(lessons.length ? lessons : ['(no earlier lesson)']),
  ].join('\n').split('\n').map(escapePathControls).join('\n');
}

// The page's kept parts as a ledger row holds them: a hash each, null for a part the page does not have.
export const keptHashes = (source: string): Record<string, string | null> =>
  Object.fromEntries(Object.entries(shortKeptParts(source)).map(([name, text]: [string, string]) => [name, text ? contentHash(text) : null]));

// The parts that differ from `before`, a row's hashes. A part the page did not have may be added; one the row does not
// speak of counts as changed.
export function changedParts(before: unknown, source: string): string[] {
  const held = isRecord(before) ? before : {};
  return Object.entries(keptHashes(source)).filter(([name, hash]: [string, string | null]) => held[name] !== null && held[name] !== hash).map(([name]: [string, string | null]) => name);
}
