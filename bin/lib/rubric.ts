import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isInside } from './containment.ts';
import { attrOf, isProject, isReviewLesson, lessonNumberOf, lessonShape, openingTags, parseBlocks } from './lesson-format.ts';
import type { readPath } from './lesson-format.ts';
import { CONSTRAINTS_HEADING, KNOWN_TOOLS_HEADING, courseKind, missionBulletKey, missionBullets, missionCriteria, missionKnownTools, missionPrefs, newProcedures } from './teach.ts';
import { isRecord } from './unknowns.ts';
import { missingTaskFiles, parseRequirementsDocument, TASK_EVIDENCE_FILES, TASK_REQUIREMENTS_FILE } from './task-requirements.ts';

type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
export type RubricLine = { id: string; from: string; text: string; by: 'code' | 'reader'; absence: boolean; shape?: 'task' };

const bullets = (answers: readonly string[]) => answers.map((answer) => `- ${answer}`).join('\n');
type Rule<Args extends unknown[]> = { absence: boolean; by?: RubricLine['by']; text: (...args: Args) => string };
const codeRule = (text: string): Rule<[]> => ({ absence: false, by: 'code', text: () => text });

const RUBRIC = {
  taskChecked: codeRule('The lesson is a checked task: evidence/NNNN/ holds setup.sh, check.sh, solution.sh and requirements.json.'),
  taskResult: { absence: false, text: () => 'The page gives the learner a task: it states a result to reach, and it does not print the commands that reach that result where the learner sees them before trying. Commands inside a hint or a solution that the learner must open do not count.' },
  legacyTaskFirst: { absence: true, text: () => "The task comes before the page shows what the task's commands print. The page does not show the output of the task's commands, or of the same commands on another object, before the task." },
  legacyExampleFirst: { absence: false, text: () => "The page shows a worked example before the task: the procedure's commands run on another object, with what they print. The task asks for a different result than the example reached, and the commands that reach the task's own result are not printed where the learner sees them before trying." },
  hints: codeRule('The page holds one closed hint for each requirement id of requirements.json: an element <details data-hint="<id>"> without the attribute open.'),
  legacyKnownTools: { absence: true, text: (tools: ReadonlySet<string>) => `The page does not teach these tools: ${[...tools].join(', ')}. It does not explain what one of their commands or options does, and it does not walk the learner through one of their commands with its output. Stating a limit, an exception or a behaviour of one of these tools that the lesson's subject depends on is not teaching the tool.` },
  exampleFirst: { absence: false, text: (procedures: readonly string[]) => "The page shows a worked example before each procedure that is new to the learner. The required procedures are named in this rubric. Each example uses another object than the learner's task and shows the actions and their results. It does not give the task's answer. A visible link skips each example without hiding it." + `\nRequired procedures: ${procedures.join(', ')}.` },
  knownTools: { absence: true, text: (tools: ReadonlySet<string>) => `The page does not teach these tools: ${[...tools].join(', ')}. A worked example of a new procedure with one of these tools is not teaching the tool. Explaining a command or option needed for that procedure is allowed. Stating a limit, an exception or a behaviour that the lesson's subject depends on is also allowed.` },
  pathTool: { absence: false, text: (tool: string, reading: boolean) => reading ? `${tool} is the tool the page teaches.` : `${tool} is the tool the page teaches, and what the page asks the learner to do makes the learner use it.` },
  pathTerms: { absence: false, text: (terms: readonly string[]) => `The page teaches these terms: ${terms.join(', ')}.` },
  success: { absence: false, text: (answers: readonly string[], reading: boolean) => {
    const proof = reading ? '' : ' What the page asks the learner to do proves a part of that line.';
    return `The page names the line of the list below that the lesson serves: it gives that line's own words, whole or in part, and says that the lesson serves it. A sentence that only has the same subject as a line does not count.${proof}\n${bullets(answers)}`;
  } },
  outOfScope: { absence: true, text: (answers: readonly string[]) => `The page does not teach a subject of this list:\n${bullets(answers)}` },
  constraint: { absence: false, text: (answer: string) => `The page respects this, in the learner's words: ${answer}` },
};

// 'learns best': the interview no longer asks it (issue 158); a bullet an older mission holds is not a requirement.
const SKIP_CONSTRAINTS = new Set(['depth', 'hints', 'path reviews', 'reminders', 'draft', 'task environment', 'learns best']);
export const OUT_OF_SCOPE_HEADING: RegExp = /^#{1,6}\s+out of scope\b/i;

export function rubricEvidence(ws: string, id: string): Map<string, Buffer | null> {
  return new Map(TASK_EVIDENCE_FILES.map((name) => {
    const path = join(ws, 'evidence', lessonNumberOf(id), name);
    return [name, isInside(ws, path) && statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path) : null];
  }));
}

const missingEvidence = (files: ReadonlyMap<string, Buffer | null>) => missingTaskFiles((name) => files.get(name) != null);
const answers = (ws: string, heading: RegExp) => Array.from(missionBullets(ws, heading), ({ text }) => text);

export function buildRubric(ws: string, line: PathLine, files = line.lesson ? rubricEvidence(ws, line.lesson) : new Map<string, Buffer | null>(), legacy = false): RubricLine[] {
  const result: RubricLine[] = [];
  const add = <Args extends unknown[]>(id: string, from: string, { absence, by = 'reader', text }: Rule<Args>, ...args: Args) =>
    result.push({ id, from, text: text(...args), by, absence });
  const { kind, answer } = courseKind(ws, true);
  const constraints = answers(ws, CONSTRAINTS_HEADING);
  const review = isReviewLesson(line.lesson ?? '');
  if (kind === 'tasks' && !review) {
    const needsTaskShape = !isProject(line) && !isReviewLesson(line.lesson ?? '') &&
      constraints.some((bullet) => /^task environment\s*:\s*\S/i.test(bullet));
    const { absence, text } = RUBRIC.taskChecked;
    result.push({ id: 'task-checked', from: answer, by: 'code', absence,
      ...(needsTaskShape ? { shape: 'task', text: `${text()} The lesson uses data-shape="task".` } : { text: text() }) });
    add('task-result', answer, RUBRIC.taskResult);
    // D9: these frozen branches are used only to verify an existing old publication's receipt.
    if (legacy) {
      if ((line.tool || line.terms.length) && !isProject(line)) add('example-first', answer, RUBRIC.legacyExampleFirst);
      else add('task-first', answer, RUBRIC.legacyTaskFirst);
    }
  }
  const procedures = legacy || review ? [] : newProcedures(ws, line.procedures ?? []);
  if (procedures.length) add('example-first', `procedures: ${procedures.join(', ')}`, RUBRIC.exampleFirst, procedures);
  const prefs = missionPrefs(ws);
  if (!review && prefs.hints === 'always' && !prefs.unset.includes('hints') && missingEvidence(files).length === 0) {
    const hint = constraints.find((bullet) => missionBulletKey(bullet) === 'hints');
    if (hint !== undefined) add('hints', hint, RUBRIC.hints);
  }
  const storedTools = answers(ws, KNOWN_TOOLS_HEADING);
  const tools = storedTools.length ? missionKnownTools(ws) : null;
  if (!review && tools?.size) add('known-tools', storedTools.join(', '), legacy ? RUBRIC.legacyKnownTools : RUBRIC.knownTools, tools);
  if (!review && line.tool) add('path-tool', line.toolAnswer ?? `tool: ${line.tool}`, RUBRIC.pathTool, line.tool, kind === 'reading');
  else if (line.terms.length) add('path-terms', line.termsAnswer ?? `terms: ${line.terms.join(', ')}`, RUBRIC.pathTerms, line.terms);
  const success = missionCriteria(ws);
  if (success.length) add('success', success.join(' / '), RUBRIC.success, success, review || kind === 'reading');
  const scope = answers(ws, OUT_OF_SCOPE_HEADING);
  if (scope.length) add('out-of-scope', scope.join(' / '), RUBRIC.outOfScope, scope);
  const other = constraints.filter((bullet) => !SKIP_CONSTRAINTS.has(missionBulletKey(bullet)));
  for (const [index, bullet] of other.entries()) add(`constraint-${index + 1}`, bullet, RUBRIC.constraint, bullet);
  return result;
}

export function taskHints(html: string) {
  const closed = new Set<string>();
  const invalid = new Set<string>();
  for (const { name, attrs, complete } of openingTags(html)) {
    if (!complete || name !== 'details') continue;
    const id = attrOf(attrs, 'data-hint');
    if (id === null) continue;
    if (closed.has(id) || attrOf(attrs, 'open') !== null) invalid.add(id);
    else closed.add(id);
  }
  return { closed, invalid };
}

function closedHints(html: string, requirementsFile: Buffer | null | undefined): boolean {
  if (!requirementsFile) return false;
  const data = parseRequirementsDocument(requirementsFile.toString('utf8'));
  if ('problem' in data || !data.requirements.length) return false;
  const hintHtml = lessonShape(html) === 'task' ? parseBlocks(html).get('task')?.html ?? '' : html;
  const { closed, invalid } = taskHints(hintHtml);
  return data.requirements.every((req) => isRecord(req) && typeof req.id === 'string' && closed.has(req.id) && !invalid.has(req.id));
}

export function decideCodeLines(lines: readonly RubricLine[], html: string, files: ReadonlyMap<string, Buffer | null>) {
  return lines.filter(({ by }) => by === 'code').map(({ id, shape }) => ({
    id, met: id === 'task-checked' ? missingEvidence(files).length === 0 && (!shape || lessonShape(html) === shape)
      : id === 'hints' && closedHints(html, files.get(TASK_REQUIREMENTS_FILE)),
  }));
}
