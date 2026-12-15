import { checkAttempt } from './task-runtime.ts';
// research-teach workspace store: learning records, attempts and the derived index.
// Pure logic over a workspace directory; the verbs live in bin/commands/teach.ts.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './hash.ts';
import { takeWriterLock } from './writer-lock.ts';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.ts';
import { writeEntry, writeAtomic } from './fsutil.ts';
import { loadTeachSchema } from './schema.ts';
import { isAllowedValue } from './validate.ts';
import { slugify } from './ids.ts';
import { assertInsideWorkspaceFolder, isInside, isInsideWorkspaceFolder } from './containment.ts';
import { grade } from '../../skills/research-teach/assets/quiz.js';
import { LESSON_ID_RE, LESSONS_DIR, builtLessonPath, RECORD_ID_RE, extractCites, lessonItems, readPath, uniq, HTML_EXT, LESSON_NUMBER_DIGITS, lessonIdOf, lessonNumberOf, isFormat2, lessonElements, parseSegments, attrOf, LOCAL_ID_RE } from './lesson-format.ts';
import { checkRevision, procedureIds, readRequirements, requirementShape, TASK_REQUIREMENTS_FILE } from './task-requirements.ts';
import { show } from './escape.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { EXIT_OK, EXIT_FAIL } from './exit-codes.ts';
import { ISO_DAY_LENGTH, isoDay, MS_PER_DAY } from './time.ts';
import { MIB } from './units.ts';

const MARKDOWN_EXT_LENGTH = '.md'.length;
const LESSON_SLUG_START = LESSON_NUMBER_DIGITS + 1;
const REMINDER_INTERVAL_MAX_DAYS = 3650;

export type TeachSchema = ReturnType<typeof loadTeachSchema>;
type Frontmatter = Record<string, unknown>;
type ControlledField = 'status' | 'kind' | 'type';
type Finding = { code: string | undefined; message: string };
type StoredRow = Frontmatter & { id: string };
type TaskAttempt = Frontmatter & { tested: unknown[] };
type Dated = Pick<Date, 'toISOString'>;
type Now = { now: Date };
type RecordOptions = {
  procedures?: unknown;
  checkAttempt?: unknown;
  checkDigest?: unknown;
  title?: unknown;
  kind?: unknown;
  lesson?: unknown;
  body?: { trimEnd(): string } | null | undefined;
  now: Dated;
};
type PathResult = { path: string };
type WriteResult = PathResult & { id: string };
type QuizItem = Frontmatter & { options: unknown[] };
type AttemptFields = Frontmatter & {
  total: number;
  wrong: number[];
  records: unknown[];
  result?: 'pass' | 'fail' | undefined;
};
type AttemptOptions = {
  conversation?: unknown;
  lesson: string;
  answers?: unknown;
  result?: unknown;
  task?: (AttemptFields & Frontmatter) | null | undefined;
  now: Dated;
};
type AttemptResult = WriteResult & {
  score: number;
  total: number;
  wrong: number[];
  result: AttemptFields['result'];
};
type ImportAttempt = { lesson: string; answers: number[]; at: string; total: unknown; wrong: unknown };
type ImportResult = { code: typeof EXIT_OK | typeof EXIT_FAIL; lines: string[] };
type PreferenceName = 'hints' | 'path reviews' | 'reminders';
type Preference = [PreferenceName, string, (value: string) => string | boolean | number | null | undefined, string];
type MissionPrefs = { hints: string; pathReviews: boolean; reminders: number | null; unset: PreferenceName[]; invalid: string[] };
type CertificationTask = { lesson: unknown; ok: number; total: number };
type CertificationRun = { id: string; date: string; ok: number; total: number; tasks: CertificationTask[] };
type IndexedLesson = { id: string; number: string; class: 'review' | 'lesson'; title: string; cites: string[]; records: unknown[] };
type IndexedRecord = StoredRow & {
  evidence: string[];
  lastAttempt: { id: string; date: unknown; score: number; total: unknown; wrongHere: boolean; kind: 'answered' | 'task' | 'quiz' } | null;
  reviewDue: boolean;
  reviewFailed: boolean;
  answered: boolean;
};
type TeachIndex = {
  criteria: string[];
  prefs: MissionPrefs;
  lessons: IndexedLesson[];
  reference: { slug: string; file: string; cites: string[] }[];
  records: IndexedRecord[];
  attempts: StoredRow[];
  backlinks: Record<string, string[]>;
};
type WellFormedAttempt = StoredRow & {
  total: number;
  wrong: number[];
  passed?: string[] | undefined;
  failed?: string[] | undefined;
  unreached?: string[] | undefined;
  tested?: string[] | undefined;
  answered?: string[] | undefined;
};
type ScoredAttempt = { id: string; date: string; score: number; total: number; wrong: number[]; result?: string; summary?: string };
type SummarizedAttempt = { id: string; date: string; summary: string; result?: never; score?: never; total?: never; wrong?: never };
type ProgressLesson = { id: unknown; title: unknown; class: IndexedLesson['class'] };
type ScoredLesson = ProgressLesson & { kind?: never; attempts: ScoredAttempt[] };
type TaskLesson = ProgressLesson & { kind: 'task'; attempts: SummarizedAttempt[] };
export type SuccessLine = { n: number; text: string; level: string | null; served: boolean; provable: boolean; proved: boolean };
export type Progress = {
  lessons: (
    (ScoredLesson & { first: ScoredAttempt | null; latest: ScoredAttempt | null; best: ScoredAttempt | null }) |
    (TaskLesson & { first: null; latest: SummarizedAttempt | undefined; best: null })
  )[];
  attempts: number;
  records: { active: number; byKind: Record<string, number> };
  reviewDue: string[] | null;
  reviewFailed: string[];
  success: SuccessLine[];
};

export { LESSON_ID_RE, RECORD_ID_RE, extractCites };
export { serveFile, navHtml, footnoteCitations, labStepsHtml } from './serve-file.ts';

export const ATTEMPT_BODY_MAX: number = 4096;

export const ATTEMPT_ID_RE: RegExp = /^a-\d{8}-\d{6}-\d{4}(?:-\d+)?$/;
const TEACH_SCHEMA = loadTeachSchema(fileURLToPath(new URL('../..', import.meta.url)));
export const STORED_DERIVED: TeachSchema['derived_forbidden'] = TEACH_SCHEMA.derived_forbidden;

// The controlled fields and their lint codes, as CONTROLLED_FIELDS is for the vault.
export const TEACH_CONTROLLED_FIELDS: Record<ControlledField, ControlledField> = { status: 'status', kind: 'kind', type: 'type' };
export const ENUM_CODES: Record<ControlledField, string> & Partial<Record<string, string>> = { status: 'ENUM_STATUS', kind: 'ENUM_KIND', type: 'ENUM_TYPE' };

const empty = (value: unknown) => value === undefined || value === null || value === '';
const order = (schema: TeachSchema, type: string) => {
  const fields = Object.hasOwn(schema.by_type, type) ? schema.by_type[type] : [];
  if (fields === undefined) throw new Error('order: expected an own field list');
  return [...schema.common, ...fields];
};
const mdFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((filename) => filename.endsWith('.md')).sort() : []);

function pageNames(ws: string, dir: string): string[] {
  return isInsideWorkspaceFolder(ws, dir) && statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir).sort() : [];
}

export function listedPages(ws: string, dir: string, nameMatches: (name: string) => boolean) {
  return pageNames(ws, dir).filter((filename) => {
    if (!nameMatches(filename)) return false;
    const file = join(dir, filename);
    return isInside(dir, file) && statSync(file, { throwIfNoEntry: false })?.isFile();
  });
}

export function listedLessons(ws: string): string[] {
  const dir = join(ws, LESSONS_DIR);
  return pageNames(ws, dir).filter((filename) => filename.endsWith(HTML_EXT) &&
    LESSON_ID_RE.test(lessonIdOf(filename)) && builtLessonPath(ws, { lesson: lessonIdOf(filename) }) !== null);
}

export function lessonFile(ws: string, id: string) {
  const dir = join(ws, 'lessons');
  const file = join(dir, `${id}.html`);
  return isInsideWorkspaceFolder(ws, dir, file) ? file : null;
}

export function validateEntry(data: Frontmatter, schema: TeachSchema & { required_by_type: Record<PropertyKey, string[]> }): Finding[] {
  const findings = [];
  // Keep property-key coercion for older records. `constructor` needs an own field list (S-13).
  const type = typeof data.type === 'symbol' ? data.type : `${data.type}`;
  const required = Object.hasOwn(schema.required_by_type, type) ? schema.required_by_type[type] : ['type'];
  if (required === undefined) throw new Error('validateEntry: expected an own required field list');
  for (const requiredField of required) {
    if (empty(data[requiredField])) findings.push({ code: 'MISSING_REQUIRED', message: `missing required field: ${requiredField}` });
  }
  for (const [field, key] of Object.entries(TEACH_CONTROLLED_FIELDS)) {
    if (!empty(data[field]) && !isAllowedValue(schema, key, data[field])) findings.push({ code: ENUM_CODES[field], message: `unknown ${field}: ${data[field]}` });
  }
  for (const forbiddenField of schema.derived_forbidden) if (forbiddenField in data) findings.push({ code: 'STORED_DERIVED', message: `stored derived field: ${forbiddenField}` });
  return findings;
}

function assertValid(data: Frontmatter, schema: TeachSchema) {
  const findings = validateEntry(data, schema);
  if (findings.length) throw new Error(findings.map(({ message }) => message).join('; '));
}

const textOf = (html: string) => html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

export function lessonTitle(html: string, id: string): string {
  for (const re of [/<title[^>]*>([\s\S]*?)<\/title>/i, /<h1\b[^>]*>([\s\S]*?)<\/h1>/i]) {
    const match = re.exec(html);
    if (!match) continue;
    const [, captured] = match;
    if (captured === undefined) throw new Error('lessonTitle: expected a title capture');
    const title = textOf(captured);
    if (title) return title;
  }
  return id;
}

export function nextRecordId(workspaceDir: string, slug: string): string {
  const dir = join(workspaceDir, 'learning-records');
  assertInsideWorkspaceFolder(workspaceDir, dir);
  const nums = mdFiles(dir).map((filename) => /^(\d{4})-/.exec(filename)).filter((match) => match !== null).map((match) => Number(match[1]));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `${String(next).padStart(LESSON_NUMBER_DIGITS, '0')}-${slug}`;
}

export function writeRecord(workspaceDir: string, { title, kind, lesson, body, now, procedures, checkAttempt, checkDigest }: RecordOptions, schema: TeachSchema): WriteResult {
  const dir = join(workspaceDir, 'learning-records');
  const id = nextRecordId(workspaceDir, slugify(title ?? ''));
  if (!RECORD_ID_RE.test(id)) throw new Error(`title gives no valid record id: ${id} (the slug must start with a letter)`);
  const evidence = procedures === undefined && checkAttempt === undefined && checkDigest === undefined ? {}
    : validateProcedureCheck(workspaceDir, lesson, procedures, checkAttempt, checkDigest);
  const data = { ...evidence, title, type: 'learning-record', date: isoDay(now), status: 'active', ...(lesson ? { lesson } : {}), kind };
  assertValid(data, schema);
  assertInsideWorkspaceFolder(workspaceDir, dir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  const text = `# ${title}\n` + (body ? `\n${body.trimEnd()}\n` : '');
  const record = serializeFrontmatter(data, text, order(schema, 'learning-record'));
  assertInsideWorkspaceFolder(workspaceDir, dir, path);
  writeFileSync(path, record, { flag: 'wx' });
  return { id, path };
}

function conversationCheck(ws: string, lesson: string, value: unknown) {
  const keys = ['procedures', 'check_prompt', 'observed_response', 'pass_decision'];
  if (!isRecord(value) || Object.keys(value).some(key => !keys.includes(key)) ||
    !procedureIds(value.procedures) || !value.procedures.length || value.pass_decision !== 'pass' ||
    typeof value.check_prompt !== 'string' || !value.check_prompt.trim() ||
    typeof value.observed_response !== 'string' || !value.observed_response.trim()) throw new Error('conversation check needs procedures, check_prompt, observed_response and an explicit pass_decision of pass');
  const listed = readPath(ws)?.find(line => line.lesson === lesson)?.procedures ?? [];
  if (!value.procedures.every(id => listed.includes(id))) throw new Error('conversation check procedures must be on the lesson path line');
  return { procedures: value.procedures, check_prompt: value.check_prompt, observed_response: value.observed_response,
    pass_decision: 'pass', check_digest: sha256Hex(JSON.stringify(['conversation-check-v1', value.procedures, value.check_prompt])) };
}

// Hash the definition and executable check together; a changed mapping is a changed check.
export function procedureCheckDigest(ws: string, lesson: string): string {
  const dir = join(ws, 'evidence', lessonNumberOf(lesson));
  try {
    return sha256Hex(JSON.stringify(['procedure-check-v1', ...[TASK_REQUIREMENTS_FILE, 'check.sh'].map(name => {
      const file = join(dir, name);
      assertInsideWorkspaceFolder(ws, join(ws, 'evidence'), file, { regular: true });
      return readFileSync(file, 'utf8');
    })]));
  } catch { throw new Error('procedure check definition could not be read'); }
}

function validateProcedureCheck(ws: string, lesson: unknown, procedures: unknown, attemptId: unknown, digest: unknown) {
  const refuse = () => new Error('procedure check must name a passed attempt, its procedure mapping and current digest');
  if (typeof lesson !== 'string' || !LESSON_ID_RE.test(lesson) || !procedureIds(procedures) || !procedures.length ||
    typeof attemptId !== 'string' || !ATTEMPT_ID_RE.test(attemptId) || typeof digest !== 'string') throw refuse();
  try {
    const path = join(ws, 'attempts', `${attemptId}.md`);
    assertInsideWorkspaceFolder(ws, join(ws, 'attempts'), path, { regular: true });
    const { data } = parseFrontmatter(readFileSync(path, 'utf8'));
    if (data.check_prompt !== undefined) {
      const checked = conversationCheck(ws, lesson, { procedures: data.procedures, check_prompt: data.check_prompt, observed_response: data.observed_response, pass_decision: data.pass_decision });
      if (data.lesson !== lesson || checked.check_digest !== digest || data.check_digest !== digest || !procedures.every(id => checked.procedures.includes(id))) throw refuse();
      return { ...checked, procedures, check_attempt: attemptId };
    }
    const definitions = readRequirements(ws, lessonNumberOf(lesson));
    const requirements = definitions.requirements.filter(requirementShape);
    const listed = readPath(ws)?.find(line => line.lesson === lesson)?.procedures ?? [];
    if (definitions.problems.length || data.lesson !== lesson || data.check_digest !== digest || procedureCheckDigest(ws, lesson) !== digest ||
      !Array.isArray(data.passed) || !procedureIds(data.procedures)) throw refuse();
    const passed = data.passed;
    const recorded = data.procedures;
    if (!procedures.every(procedure => listed.includes(procedure) && recorded.includes(procedure) &&
      requirements.some(requirement => requirement.procedures?.includes(procedure)) &&
      requirements.filter(requirement => requirement.procedures?.includes(procedure)).every(requirement => passed.includes(requirement.id)))) throw refuse();
    return { procedures, check_attempt: attemptId, check_digest: digest };
  } catch { throw refuse(); }
}

// Only the records actually used to omit examples are inputs to the fit snapshot.
export function procedureEvidence(ws: string, procedures: readonly string[]): Map<string, Buffer> {
  const evidence = new Map<string, Buffer>();
  const dir = join(ws, 'learning-records');
  for (const name of pageNames(ws, dir)) {
    if (!name.endsWith('.md')) continue;
    const path = join(dir, name);
    if (!isInsideWorkspaceFolder(ws, dir, path)) continue;
    const bytes = readFileSync(path);
    try {
      const { data } = parseFrontmatter(bytes.toString('utf8'));
      if (data.status !== 'active' || !procedureIds(data.procedures) || !data.procedures.some(id => procedures.includes(id))) continue;
      const checked = validateProcedureCheck(ws, data.lesson, data.procedures, data.check_attempt, data.check_digest);
      evidence.set(`learning-records/${name}`, bytes);
      const attemptName = `attempts/${checked.check_attempt}.md`;
      evidence.set(attemptName, readFileSync(join(ws, attemptName)));
      if (typeof data.lesson === 'string' && data.check_prompt === undefined) for (const name of [TASK_REQUIREMENTS_FILE, 'check.sh']) {
        const relative = `evidence/${lessonNumberOf(data.lesson)}/${name}`;
        evidence.set(relative, readFileSync(join(ws, relative)));
      }
    } catch { /* An invalid record is not evidence of a passed procedure. */ }
  }
  return evidence;
}

export function newProcedures(ws: string, procedures: readonly string[]): string[] {
  const known = new Set<string>();
  for (const [name, bytes] of procedureEvidence(ws, procedures)) if (name.startsWith('learning-records/')) {
    const { data } = parseFrontmatter(bytes.toString('utf8'));
    if (procedureIds(data.procedures)) for (const id of data.procedures) known.add(id);
  }
  return procedures.filter(id => id !== 'none' && !known.has(id));
}

function assertRecordWrite(workspaceDir: string, dir: string, path: string) {
  assertInsideWorkspaceFolder(workspaceDir, dir, path, { regular: true });
}

export function supersedeRecord(workspaceDir: string, id: string, byId: string, reason: unknown, schema: TeachSchema): PathResult {
  const dir = join(workspaceDir, 'learning-records');
  assertInsideWorkspaceFolder(workspaceDir, dir);
  for (const recordId of [id, byId]) {
    if (!RECORD_ID_RE.test(String(recordId))) throw new Error(`no learning record: ${recordId}`);
    const entry = join(dir, `${recordId}.md`);
    assertInsideWorkspaceFolder(workspaceDir, dir, entry, { regular: true });
    if (!existsSync(entry)) throw new Error(`no learning record: ${recordId}`);
  }
  if (id === byId) throw new Error(`a record cannot supersede itself: ${id}`);
  const path = join(dir, `${id}.md`);
  const { data, body }: { data: Frontmatter; body: string } = parseFrontmatter(readFileSync(path, 'utf8'));
  if (data.status === 'superseded') throw new Error(`already superseded: ${id} (by ${data.superseded_by})`);
  data.status = 'superseded';
  data.superseded_by = byId;
  assertValid(data, schema);
  const line = reason ? `Superseded by ${byId}: ${reason}` : `Superseded by ${byId}.`;
  assertRecordWrite(workspaceDir, dir, path);
  writeEntry(path, data, `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n${line}\n`, order(schema, 'learning-record'), workspaceDir);
  return { path };
}

// The predict item (when the lesson has one) is item 0 of the one attempt, then the quiz items.
export function readQuiz(workspaceDir: string, lessonId: string): { items: QuizItem[] } {
  const file = lessonFile(workspaceDir, lessonId);
  if (!file) throw Object.assign(new Error(`no lesson: ${lessonId}`), { code: 'LESSON_NOT_FOUND' });
  const { items } = lessonItems(readFileSync(file, 'utf8'));
  if (!items) throw new Error(`quiz JSON invalid in ${lessonId}`);
  if (!items.every(quizItem)) throw new Error('readQuiz: expected items with options');
  return { items };
}

// lessonItems requires options, but it leaves correct and record as authored.
const quizItem = (it: unknown): it is QuizItem => isRecord(it) && Array.isArray(it.options);

// The HH:mm:ss portion of an ISO timestamp starts after the T that follows the day.
const ISO_TIME_START = ISO_DAY_LENGTH + 1;
const ISO_TIME_END = ISO_TIME_START + 'HH:mm:ss'.length;

export function idTimestamp(now: Dated): string {
  const timestamp = now.toISOString();
  return `${timestamp.slice(0, ISO_DAY_LENGTH).replaceAll('-', '')}-${timestamp.slice(ISO_TIME_START, ISO_TIME_END).replaceAll(':', '')}`;
}

export function attemptId(now: Dated, lessonNumber: string, exists: (id: string) => boolean): string {
  const base = `a-${idTimestamp(now)}-${lessonNumber}`;
  let id = base;
  for (let suffix = 2; exists(id); suffix++) id = `${base}-${suffix}`;
  return id;
}

function attemptExists(workspaceDir: string, dir: string, id: string) {
  const path = join(dir, `${id}.md`);
  assertInsideWorkspaceFolder(workspaceDir, dir, path);
  return existsSync(path);
}

export function nextAttemptId(workspaceDir: string, lesson: string, now: Dated): string {
  const dir = join(workspaceDir, 'attempts');
  return attemptId(now, lessonNumberOf(lesson), (id) => attemptExists(workspaceDir, dir, id));
}

// One in-range integer per quiz item: what gradeAttempt accepts, and the import's test of a changed lesson.
const fits = (items: QuizItem[], answers: unknown): answers is (number | undefined)[] => Array.isArray(answers) && answers.length === items.length &&
  answers.every((answer: unknown, i: number) => {
    const item = items[i];
    if (!item) throw new Error('fits: expected a quiz item for each answer');
    return isIntegerInRange(answer, 0, item.options.length - 1);
  });

// grade compares with strict equality. An authored non-number cannot match a non-negative
// answer. A missing correct value still matches a hole in a sparse answers array.
function gradeQuiz(items: QuizItem[], answers: readonly (number | undefined)[]) {
  const keys = items.map(({ correct }) => ({ correct: typeof correct === 'number' && correct >= 0 ? correct : correct === undefined ? -1 : NaN }));
  return grade(keys, Array.from(answers, (answer) => answer === undefined ? -1 : answer));
}

// Spec 22 D3: `result` (pass|fail) records a project run in place of answers, stored as one item, 1/1 or 0/1.
function gradeAttempt(workspaceDir: string, lesson: string, answers: unknown, result: unknown): AttemptFields {
  if (result !== undefined) {
    if (result !== 'pass' && result !== 'fail') throw new Error(`result must be pass or fail: ${result}`);
    return { result, total: 1, wrong: result === 'pass' ? [] : [0], records: [] };
  }
  const { items } = readQuiz(workspaceDir, lesson);
  const page = lessonFile(workspaceDir, lesson);
  if (page && isFormat2(readFileSync(page, 'utf8'))) return gradeStableAttempt(items, answers);
  if (!fits(items, answers)) {
    throw Object.assign(new Error(`answers must be one in-range integer per quiz item (${items.length} items)`), { code: 'INVALID_ANSWERS' });
  }
  const { total, wrong } = gradeQuiz(items, answers);
  return { total, wrong, records: uniq(wrong.map((i) => {
    const item = items[i];
    if (!item) throw new Error('gradeAttempt: expected a quiz item for each wrong answer');
    return item.record;
  }).filter(Boolean)) };
}

// Issue 79 D5: `task` holds a task attempt's fields ready-made (task.mjs's checkAttempt or answeredAttempt).
export function writeAttempt(workspaceDir: string, { lesson, answers, result, task, now, conversation }: AttemptOptions, schema: TeachSchema): AttemptResult {
  if (!LESSON_ID_RE.test(String(lesson))) throw Object.assign(new Error(`invalid lesson id: ${lesson}`), { code: 'INVALID_LESSON_ID' });
  const file = lessonFile(workspaceDir, lesson);
  if (!file || !existsSync(file)) throw Object.assign(new Error(`no lesson: ${lesson}`), { code: 'LESSON_NOT_FOUND' });
  if (conversation !== undefined) {
    if (answers !== undefined || result !== undefined || task != null) throw new Error('conversation check cannot be combined with another attempt kind');
    task = { ...conversationCheck(workspaceDir, lesson, conversation), total: 1, wrong: [], records: [] };
  }
  const data = { type: 'attempt', date: isoDay(now), lesson, ...(task ?? gradeAttempt(workspaceDir, lesson, answers, result)),
    ...(task?.procedures !== undefined && conversation === undefined ? { check_digest: procedureCheckDigest(workspaceDir, lesson) } : {}) };
  const { total, wrong } = data;
  assertValid(data, schema);
  const dir = join(workspaceDir, 'attempts');
  assertInsideWorkspaceFolder(workspaceDir, dir);
  mkdirSync(dir, { recursive: true });
  const text = serializeFrontmatter(data, '', order(schema, 'attempt'));
  for (;;) {
    const id = nextAttemptId(workspaceDir, lesson, now);
    const path = join(dir, `${id}.md`);
    try {
      assertInsideWorkspaceFolder(workspaceDir, dir, path);
      writeFileSync(path, text, { flag: 'wx' });
    } catch (caught) {
      if (errorCode(caught) === 'EEXIST') continue; // lost a race to another writer; the next id is free
      throw caught;
    }
    return { id, path, score: total - wrong.length, total, wrong, result: data.result };
  }
}

// Spec 48 D4: `teach attempt import` of the results file quiz.js's resultsFile builds in an exported copy.
export const RESULTS_MAX: number = MIB;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const keysAre = (candidate: unknown, keys: readonly string[]): candidate is Frontmatter => isRecord(candidate) &&
  Object.keys(candidate).length === keys.length && keys.every((key) => Object.hasOwn(candidate, key));
const sameList = (xs: readonly unknown[], ys: unknown) => Array.isArray(ys) && ys.length === xs.length && xs.every((value, i) => value === ys[i]);
// The storage key and `workspace` field of an exported copy: the workspace directory's name through slugify.
export const workspaceKey = (workspaceDir: string): string => slugify(basename(resolve(workspaceDir)), { hashEmpty: false });

function attemptProblems(workspaceDir: string, attempt: unknown, now: Date, checked: ImportAttempt[]) {
  if (!keysAre(attempt, ['lesson', 'answers', 'at', 'total', 'wrong'])) return ['keys must be exactly lesson, answers, at, total, wrong'];
  const { lesson, answers, at, total, wrong } = attempt;
  const out = [];
  const lessonId = typeof lesson === 'string' && LESSON_ID_RE.test(lesson);
  if (!lessonId) out.push(`lesson ${show(lesson)} is not a lesson id`);
  else if (!existsSync(join(workspaceDir, 'lessons', `${lesson}.html`))) out.push(`no lesson ${show(lesson)}`);
  const numbers = Array.isArray(answers) && answers.every((answer: unknown) => isIntegerInRange(answer, 0, Infinity));
  if (!numbers) out.push('answers is not an array of non-negative integers');
  const timestamp = typeof at === 'string' && ISO_RE.test(at) && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString() === at;
  if (!timestamp) out.push(`at ${show(at)} is not a toISOString time`);
  else if (new Date(at) > now) out.push(`at ${show(at)} is later than this machine's clock`);
  if (lessonId && numbers && timestamp && !out.length) checked.push({ lesson, answers, at, total, wrong });
  return out;
}

// A non-task at the base id, or at any collision suffix when a task holds the base id, counts as already recorded.
function recordedImportAttempt(workspaceDir: string, dir: string, base: string) {
  if (!attemptExists(workspaceDir, dir, base)) return false;
  const taskAttempt = (file: string) => {
    const path = join(dir, file);
    if (!isInsideWorkspaceFolder(workspaceDir, dir, path)) return false;
    try { return statSync(path).isFile() && isTaskAttempt(parseFrontmatter(readFileSync(path, 'utf8')).data); }
    catch { return false; }
  };
  if (!taskAttempt(`${base}.md`)) return true;
  const suffix = new RegExp(`^${base}-\\d+\\.md$`);
  return readdirSync(dir).some((file) => suffix.test(file) && !taskAttempt(file));
}

// Structural problems refuse the whole file (code 1, nothing written). Otherwise each attempt is skipped when
// already recorded on disk or earlier in the file, reported `changed` when its lesson has
// no quiz that parses, its answers no longer fit the lesson or its regrade differs from the file's total and wrong
// (code 1), else written by writeAttempt with `at` as now. Every attempt is decided before the first is written.
// Every file value a problem line or a changed line prints goes through show; a changed line names the lesson,
// which has passed its checks.
export function importAttempts(workspaceDir: string, text: string, { schema, now }: Now & { schema: TeachSchema }): ImportResult {
  let value;
  try { value = parseJson(text); } catch { return { code: EXIT_FAIL, lines: ['file: not JSON'] }; }
  if (isRecord(value) && value.version === LESSON_STATE_VERSION) return importStableResults(workspaceDir, value, { schema, now });
  const file = isRecord(value) ? value : undefined;
  const key = workspaceKey(workspaceDir);
  const problems = [];
  if (!keysAre(file, ['format', 'version', 'workspace', 'attempts'])) problems.push('file: keys must be exactly format, version, workspace, attempts');
  if (file?.format !== 'research-vault-attempts') problems.push(`file: format ${show(file?.format)} is not "research-vault-attempts"`);
  if (file?.version !== 1) problems.push(`file: version ${show(file?.version)} is not 1`);
  if (file?.workspace !== key) problems.push(`file: workspace ${show(file?.workspace)} is not this workspace's ${show(key)}`);
  const list = file?.attempts;
  const checked: ImportAttempt[] = [];
  if (!Array.isArray(list) || !list.length) problems.push('file: attempts is not a non-empty array');
  else list.forEach((candidateAttempt: unknown, i: number) => { for (const problem of attemptProblems(workspaceDir, candidateAttempt, now, checked)) problems.push(`attempt ${i + 1}: ${problem}`); });
  if (problems.length) return { code: EXIT_FAIL, lines: problems };
  const dir = join(workspaceDir, 'attempts');
  assertInsideWorkspaceFolder(workspaceDir, dir);
  const planned = new Set<string>();
  const plan = checked.map((attempt) => {
    const base = attemptId(new Date(attempt.at), lessonNumberOf(attempt.lesson), () => false);
    if (planned.has(base) || recordedImportAttempt(workspaceDir, dir, base)) return { line: `skipped ${base}: already recorded` };
    const page = lessonFile(workspaceDir, attempt.lesson);
    if (page && isFormat2(readFileSync(page, 'utf8'))) return { changed: true, line: `changed ${attempt.lesson}: positional results cannot be applied to format 2` };
    let items: QuizItem[] = [];
    try { ({ items } = readQuiz(workspaceDir, attempt.lesson)); } catch { items = []; } // no quiz that parses: now -/0
    const regrade = items.length && fits(items, attempt.answers) ? gradeQuiz(items, attempt.answers) : null;
    if (!regrade || regrade.total !== attempt.total || !sameList(regrade.wrong, attempt.wrong)) {
      const was = typeof attempt.total === 'number' && Number.isInteger(attempt.total) && Array.isArray(attempt.wrong) ? attempt.total - attempt.wrong.length : null;
      return { changed: true, line: `changed ${attempt.lesson}: browser ${show(was)}/${show(attempt.total)}, now ${regrade ? regrade.total - regrade.wrong.length : '-'}/${items.length}` };
    }
    planned.add(base);
    return { a: attempt };
  });
  const lines = plan.map(({ a: attempt, line }) => {
    if (!attempt) return line;
    const recordedAttempt = writeAttempt(workspaceDir, { lesson: attempt.lesson, answers: attempt.answers, now: new Date(attempt.at) }, schema);
    return `recorded ${recordedAttempt.id}: ${recordedAttempt.score}/${recordedAttempt.total}`;
  });
  return { code: plan.some((decision) => decision.changed) ? EXIT_FAIL : EXIT_OK, lines };
}

// `teach lint --fix` upgrade for a legacy record: no frontmatter, or frontmatter without `type`
// (the old `Status:` line). Malformed frontmatter is left alone (the lint reports PARSE) and a
// record that carries `type` is untouched. `now` is unused, the date is the mtime.
function recordFrontmatterFix(workspaceDir: string, file: string) {
  const dir = join(workspaceDir, 'learning-records');
  const path = resolve(dir, file);
  assertInsideWorkspaceFolder(workspaceDir, dir, path, { regular: true });
  let text = readFileSync(path, 'utf8');
  let old: Frontmatter = {};
  if (/^\uFEFF?---\r?\n/.test(text)) {
    try { ({ data: old, body: text } = parseFrontmatter(text)); } catch { return false; }
    if (!empty(old.type)) return false;
  }
  const slug = basename(path, '.md').replace(/^\d{4}-/, '');
  const data: Frontmatter = {
    title: empty(old.title) ? (/^#\s+(.+?)\s*$/m.exec(text)?.[1] ?? slug) : old.title,
    type: 'learning-record',
    date: isoDay(lstatSync(path).mtime),
    status: 'active',
    kind: 'understanding',
  };
  const lr = /superseded by LR-(\d{4})/i.exec(String(old.Status ?? old.status ?? '')) ?? /Status:\s*superseded by LR-(\d{4})/.exec(text);
  const target = lr && mdFiles(dir).find((filename) => filename.startsWith(`${lr[1]}-`));
  if (target) {
    data.status = 'superseded';
    data.superseded_by = target.slice(0, -MARKDOWN_EXT_LENGTH);
  }
  assertRecordWrite(workspaceDir, dir, path);
  return () => {
    assertRecordWrite(workspaceDir, dir, path);
    writeEntry(path, data, text, order(TEACH_SCHEMA, 'learning-record'), workspaceDir);
    return true;
  };
}

export function fixRecordFrontmatter(workspaceDir: string, file: string): boolean {
  const fix = recordFrontmatterFix(workspaceDir, file);
  return fix ? fix() : false;
}

export function fixRecordFrontmatters(workspaceDir: string, files: readonly string[]): number {
  const fixes = files.map((file) => recordFrontmatterFix(workspaceDir, file)).filter((fix) => fix !== false);
  for (const fix of fixes) fix();
  return fixes.length;
}

export function* missionBullets(workspaceDir: string, heading: RegExp): Generator<{ text: string; lineNumber: number }> {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!isInside(workspaceDir, missionFile) || !existsSync(missionFile)) return;
  let inSection = false;
  for (const [lineIndex, line] of readFileSync(missionFile, 'utf8').split(/\r?\n/).entries()) {
    if (/^#{1,6}\s/.test(line)) { inSection = heading.test(line); continue; }
    const text = inSection && /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/.exec(line)?.[1];
    if (text) yield { text, lineNumber: lineIndex + 1 };
  }
}

export function missionLearner(workspaceDir: string): string | null {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!isInside(workspaceDir, missionFile) || !existsSync(missionFile)) return null;
  let inWhy = false;
  const paragraph: string[] = [];
  for (const line of [...readFileSync(missionFile, 'utf8').split(/\r?\n/), '']) {
    if (/^#{1,6}\s/.test(line) || !line.trim()) {
      if (paragraph[0]?.startsWith('The learner:')) return paragraph.join(' ').slice('The learner:'.length).trim() || null;
      paragraph.length = 0;
      if (/^#{1,6}\s/.test(line)) inWhy = /^##\s+Why\s*$/i.test(line);
    } else if (inWhy) {
      paragraph.push(line.trim());
    }
  }
  return null;
}

export function missionCriteria(workspaceDir: string) {
  return Array.from(missionBullets(workspaceDir, /^#{1,6}\s+success looks like\b/i), ({ text }) => text);
}

export const CONSTRAINTS_HEADING = /^#{1,6}\s+constraints\b/i;

// Stage D (P19): MISSION.md's `## Proof` section, one bullet `- <n>: <level>` for success line n as `teach next` numbers
// it. `levels` holds each line's level, null where its bullet is not read; `invalid` one message per bullet not read;
// `section` is false when the mission has no such heading. No rubric line reads this section (rubric.ts), so it changes no fit hash.
const PROOF_HEADING = /^#{1,6}\s+proof\b/i;
export const PROOF_LEVELS: readonly string[] = ['explain', 'apply', 'do'];

export function missionProof(workspaceDir: string, criteria: number = missionCriteria(workspaceDir).length): { section: boolean; levels: Map<number, string | null>; invalid: string[] } {
  const missionFile = join(workspaceDir, 'MISSION.md');
  const section = isInside(workspaceDir, missionFile) && existsSync(missionFile) && readFileSync(missionFile, 'utf8').split(/\r?\n/).some((line) => PROOF_HEADING.test(line));
  const levels = new Map<number, string | null>();
  const invalid: string[] = [];
  for (const { text, lineNumber } of missionBullets(workspaceDir, PROOF_HEADING)) {
    const [, number, level] = /^(\d+):\s*(.*)$/.exec(text) ?? [];
    const line = Number(number);
    const read = level !== undefined && PROOF_LEVELS.includes(level);
    if (line >= 1 && line <= criteria && levels.has(line)) invalid.push(`line ${lineNumber}: a second bullet for success line ${line} is not read`);
    else if (!read || line < 1 || line > criteria) invalid.push(`line ${lineNumber}: ${show(text)} is not "<n>: <level>" with the number of a success line and one of: ${PROOF_LEVELS.join(', ')}`);
    if (line >= 1 && line <= criteria && !levels.has(line)) levels.set(line, read ? level : null);
  }
  return { section, levels, invalid };
}

function valueAfterLabel(text: string, label: string): string | undefined {
  return text.startsWith(label) ? text.slice(label.length).trim() : undefined;
}

type CourseKind = 'tasks' | 'quizzes' | 'reading' | null;
const COURSE_KINDS = new Map<string, CourseKind>([
  ['tasks first', 'tasks'], ['do it unaided', 'tasks'], ['quizzes', 'quizzes'],
  ['explain it with a diagram', 'quizzes'], ['apply it to a case', 'quizzes'], ['reading', 'reading'],
]);

export function courseKind(workspaceDir: string): CourseKind;
export function courseKind(workspaceDir: string, withAnswer: true): { kind: CourseKind; answer: string };
export function courseKind(workspaceDir: string, withAnswer = false) {
  let kind: CourseKind = null;
  let answer = '';
  for (const { text } of missionBullets(workspaceDir, CONSTRAINTS_HEADING)) {
    const value = valueAfterLabel(text, 'Depth:');
    if (value === undefined) continue;
    kind = COURSE_KINDS.get(value) ?? null;
    answer = text;
    break;
  }
  return withAnswer ? { kind, answer } : kind;
}

export const isReadingCourse = (workspaceDir: string): boolean => courseKind(workspaceDir) === 'reading';

export function missionBulletKey(text: string): string {
  const colon = text.indexOf(':');
  return (colon === -1 ? text : text.slice(0, colon)).trim().toLowerCase();
}

// Issue 79 D1: the three preference bullets under the Constraints heading. A bullet is one of them when its text
// before the colon is a name in any letter case; it is read only when spelled as below (any spaces after the colon),
// and a second bullet of one name is never read. `invalid` holds one message per bullet not read.
const everyDays = (interval: string) => { const days = Number(/^every ([1-9]\d{0,3}) days$/.exec(interval)?.[1]); return days <= REMINDER_INTERVAL_MAX_DAYS ? days : undefined; };
const PREFS: Preference[] = [
  ['hints', 'Hints', (choice) => (choice === 'always' || choice === 'on request' ? choice : undefined), '"Hints: always" or "Hints: on request"'],
  ['path reviews', 'Path reviews', (choice) => (choice === 'yes' ? true : choice === 'no' ? false : undefined), '"Path reviews: yes" or "Path reviews: no"'],
  ['reminders', 'Reminders', (choice) => (choice === 'none' ? null : choice === 'every 1 day' ? 1 : everyDays(choice)),
    `"Reminders: none" or "Reminders: every <N> days", N from 1 to ${REMINDER_INTERVAL_MAX_DAYS}`],
];

export function missionPrefs(workspaceDir: string): MissionPrefs {
  const seen = new Set<PreferenceName>();
  const got: Partial<Record<PreferenceName, ReturnType<Preference[2]>>> = {};
  const invalid: string[] = [];
  for (const { text, lineNumber } of missionBullets(workspaceDir, CONSTRAINTS_HEADING)) {
    const key = missionBulletKey(text);
    // A depth bullet courseKind does not read: another spelling of the key, or a value outside COURSE_KINDS.
    if (key === 'depth' && !COURSE_KINDS.has(valueAfterLabel(text, 'Depth:') ?? '')) {
      invalid.push(`line ${lineNumber}: ${show(text)} is not "Depth: <value>" with one of: ${[...COURSE_KINDS.keys()].join(', ')}`);
    }
    const pref = PREFS.find(([name]) => key === name);
    if (!pref) continue;
    const [name, label, read, forms] = pref;
    const choice = valueAfterLabel(text, `${label}:`);
    const value = choice === undefined ? undefined : read(choice);
    if (seen.has(name)) invalid.push(`line ${lineNumber}: a second ${label}: bullet is not read`);
    else if (value === undefined) invalid.push(`line ${lineNumber}: ${show(text)} is not ${forms}`);
    else got[name] = value;
    seen.add(name);
  }
  const { hints, 'path reviews': pathReviews, reminders } = got;
  return {
    hints: typeof hints === 'string' ? hints : 'always',
    pathReviews: typeof pathReviews === 'boolean' ? pathReviews : false,
    reminders: typeof reminders === 'number' ? reminders : null,
    unset: PREFS.map(([name]) => name).filter((name) => !(name in got)),
    invalid,
  };
}

export const KNOWN_TOOLS_HEADING: RegExp = /^#{1,6}\s+known tools\b/i;

// Tools listed under MISSION.md's "Known tools" heading: the first word of each bullet, lowercased.
// null when the section is absent, so the caller can tell "no tools" from "no section".
export function missionKnownTools(workspaceDir: string): Set<string> | null {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!existsSync(missionFile)) return null;
  let found = false;
  let inSection = false;
  const out = new Set<string>();
  for (const line of readFileSync(missionFile, 'utf8').split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) { inSection = KNOWN_TOOLS_HEADING.test(line); if (inSection) found = true; continue; }
    const match = inSection && /^\s*(?:[-*]|\d+\.)\s+`?([^\s`]+)/.exec(line);
    if (match) out.add((match[1] ?? '').toLowerCase());
  }
  return found ? out : null;
}

function parsedRows(ws: string, folder: string, nameRe?: RegExp): StoredRow[] {
  const dir = join(ws, folder);
  if (!isInside(ws, dir)) return [];
  const rows = [];
  for (const filename of mdFiles(dir)) {
    const id = filename.slice(0, -MARKDOWN_EXT_LENGTH);
    if (nameRe && !nameRe.test(id)) continue;
    const file = join(dir, filename);
    if (!isInside(ws, file)) continue;
    try {
      const row = { id, ...parseFrontmatter(readFileSync(file, 'utf8')).data };
      row.id = id;
      rows.push(row);
    } catch { /* the lint reports it */ }
  }
  return rows;
}

const ATTEMPT_SUFFIX_GROUP = 2;

// Chronological attempt order: the base id, then the collision suffix as a number (none = 1).
export function attemptOrder(leftId: unknown, rightId: unknown): number {
  const key = (id: unknown): [string, number] => {
    const match = /^(.*-\d{4})(?:-(\d+))?$/.exec(`${id}`);
    const base = match?.[1];
    if (!match || base === undefined) throw new Error('attemptOrder: expected an id with a four-digit lesson number');
    return [base, Number(match[ATTEMPT_SUFFIX_GROUP] ?? 1)];
  };
  const [ab, an] = key(leftId), [bb, bn] = key(rightId);
  return ab < bb ? -1 : ab > bb ? 1 : an - bn;
}

export function previousTaskAttempt(ws: string, lesson: unknown): (StoredRow & TaskAttempt) | undefined {
  assertInsideWorkspaceFolder(ws, join(ws, 'attempts'));
  return parsedRows(ws, 'attempts', ATTEMPT_ID_RE).filter((attempt): attempt is StoredRow & TaskAttempt => attempt.lesson === lesson && isTaskAttempt(attempt))
    .sort((left, right) => attemptOrder(left.id, right.id)).at(-1);
}

// Issue 79 D5, D6: an attempt with a `tested` list is a task attempt, and every view prints it as this text.
const listOf = (attempt: Frontmatter, key: string): unknown[] => (Array.isArray(attempt[key]) ? attempt[key] : []);
export const isTaskAttempt = (attempt: Frontmatter): attempt is TaskAttempt => Array.isArray(attempt.tested);
export function taskSummary(attempt: Frontmatter): string {
  if (Array.isArray(attempt.answered)) return `answered ${attempt.answered.join(', ')}`;
  const passed = listOf(attempt, 'passed'), failed = listOf(attempt, 'failed'), unreached = listOf(attempt, 'unreached');
  if (attempt.certification) return `certification ${passed.length} of ${passed.length + failed.length + unreached.length}`;
  const lists: [string, unknown[]][] = [['ok', passed], ['failed', failed], ['not reached', unreached]];
  return lists.filter(([, ids]) => ids.length).map(([label, ids]) => `${label} ${ids.join(', ')}`).join('; ');
}

// Issue 79 D8: the grade of each certification run, derived and never stored, from attempts in chronological order:
// the last attempt of each lesson with the run id; `ok` counts passed ids, `total` the three lists. Oldest run first.
export function certificationRuns(attempts: readonly Frontmatter[]): CertificationRun[] {
  const runs = new Map<string, Map<unknown, TaskAttempt>>();
  for (const attempt of attempts) {
    if (!isTaskAttempt(attempt) || typeof attempt.certification !== 'string') continue;
    let lessons = runs.get(attempt.certification);
    if (!lessons) runs.set(attempt.certification, lessons = new Map<unknown, TaskAttempt>());
    lessons.set(attempt.lesson, attempt);
  }
  return [...runs].map(([id, byLesson]) => {
    const last = [...byLesson.values()];
    const tasks = last.map((latestAttempt) => ({ lesson: latestAttempt.lesson, ok: listOf(latestAttempt, 'passed').length, total: ['passed', 'failed', 'unreached'].reduce((taskTotal, listKey) => taskTotal + listOf(latestAttempt, listKey).length, 0) }));
    return { id, date: String(last.map((latestAttempt) => latestAttempt.date).sort().at(-1)), ok: tasks.reduce((passed, task) => passed + task.ok, 0), total: tasks.reduce((total, task) => total + task.total, 0), tasks };
  });
}

export function teachIndex(workspaceDir: string, { now }: Now): TeachIndex {
  const lessonsDir = join(workspaceDir, 'lessons');
  const lessons = listedLessons(workspaceDir)
    .map((lessonFilename): IndexedLesson => {
      const id = lessonIdOf(lessonFilename);
      const html = readFileSync(join(lessonsDir, lessonFilename), 'utf8');
      let records: unknown[] = [];
      try { records = uniq(lessonItems(html).items?.filter(quizItem).map((it) => it.role === 'opening' && isFormat2(html) ? undefined : it.record).filter(Boolean) ?? []); } catch { /* malformed quiz */ }
      return { id, number: lessonNumberOf(id), class: id.slice(LESSON_SLUG_START).startsWith('review-') ? 'review' : 'lesson', title: lessonTitle(html, id), cites: extractCites(html), records };
    });
  const tests = new Map<string, unknown[]>(lessons.map((lesson) => [lesson.id, lesson.records]));
  const attempts = parsedRows(workspaceDir, 'attempts', ATTEMPT_ID_RE).sort((left, right) => attemptOrder(left.id, right.id));
  // Lessons, record ids and kinds are strings from the workspace's files: own keys or Maps only (S-13).
  const backlinkMap = new Map<string, string[]>();
  for (const attempt of attempts) for (const recordId of (Array.isArray(attempt.records) ? attempt.records : [])) {
    const recordKey = String(recordId);
    let ids = backlinkMap.get(recordKey);
    if (!ids) backlinkMap.set(recordKey, ids = []);
    ids.push(attempt.id);
  }
  const backlinks = Object.fromEntries(backlinkMap);

  // Issue 79 D2: review-due only when the mission asks for reminders, every N days.
  const prefs = missionPrefs(workspaceDir);
  const cutoff = prefs.reminders ? isoDay(new Date(now.getTime() - prefs.reminders * MS_PER_DAY)) : null;
  const records = parsedRows(workspaceDir, 'learning-records').map((record): IndexedRecord => {
    const wrongIn = (attempt: StoredRow) => Array.isArray(attempt.records) && attempt.records.includes(record.id);
    // A task attempt counts for a record only when its `tested` list names it, never through the lesson's quiz.
    const testedIn = (lesson: unknown) => {
      const key = typeof lesson === 'symbol' ? lesson : `${lesson}`;
      return typeof key === 'string' && tests.get(key)?.includes(record.id);
    };
    const last = attempts.filter((attempt) => (isTaskAttempt(attempt) ? attempt.tested.includes(record.id) : attempt.format === LESSON_STATE_VERSION ? listOf(attempt, 'retrieved').includes(record.id) : wrongIn(attempt) || testedIn(attempt.lesson))).at(-1);
    const wrong = last?.wrong;
    const length = typeof wrong === 'string' || Array.isArray(wrong) || isRecord(wrong) ? wrong.length : undefined;
    const lastAttempt: IndexedRecord['lastAttempt'] = last
      ? { id: last.id, date: last.date, score: Number(last.total) - Number(length ?? 0), total: last.total, wrongHere: wrongIn(last),
        kind: Array.isArray(last.answered) ? 'answered' : isTaskAttempt(last) ? 'task' : 'quiz' }
      : null;
    const active = record.status === 'active';
    return {
      ...record,
      evidence: (typeof record.id === 'string' ? backlinkMap.get(record.id) : undefined) ?? [],
      lastAttempt,
      // Due when written before the spacing cutoff and not attempted since that cutoff.
      reviewDue: cutoff !== null && active && String(record.date) < cutoff && !(lastAttempt && String(lastAttempt.date) >= cutoff),
      reviewFailed: active && lastAttempt?.wrongHere === true,
      answered: active && lastAttempt?.kind === 'answered',
    };
  });
  const refDir = join(workspaceDir, 'reference');
  const reference = listedPages(workspaceDir, refDir, (referenceFilename) => referenceFilename.endsWith(HTML_EXT))
    .map((referenceFilename) => ({ slug: lessonIdOf(referenceFilename), file: `reference/${referenceFilename}`, cites: extractCites(readFileSync(join(refDir, referenceFilename), 'utf8')) }));
  return { criteria: missionCriteria(workspaceDir), prefs, lessons, reference, records, attempts, backlinks };
}

// Learner performance over time, from the attempts on disk: every attempt per lesson in
// chronological order with first, latest and best, plus record counts and what is due for review
// (null when the mission asks for no reminders, issue 79 D2). Issue 79 D6: a lesson's task attempts make a second row,
// `kind: 'task'`, right after the lesson's own, each attempt with its summary and no score; its first and best are null.
// S-18: an attempt file whose total, wrong or task lists are not what writeAttempt stores (wrong: indexes below total;
// passed, failed, unreached, tested, answered: lists of ids) is left out of the attempt rows, the timeline and the count;
// the record review state (review-failed, review-due) still reads every attempt, through teachIndex. teach lint does not
// check these types.
const idList = (value: unknown) => value === undefined || (Array.isArray(value) && value.every((id: unknown) => typeof id === 'string'));
const wellFormed = (attempt: StoredRow): attempt is WellFormedAttempt => {
  const { total, wrong } = attempt;
  return typeof total === 'number' && Number.isInteger(total) && total >= 0 && Array.isArray(wrong) &&
    wrong.every((i: unknown) => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < total) &&
    ['passed', 'failed', 'unreached', 'tested', 'answered'].every((key) => idList(attempt[key]));
};
// Stage D (P7, P19): each success line of the mission, numbered as `teach next` prints it, with its Proof level.
// `served`: a path line names it in serves:. `provable`: a built lesson of such a line holds an activity for the level
// or a higher one: for explain and apply a quiz (code cannot judge whether an item uses an object the lesson did not
// show), for every level a checked task, a lesson with evidence/NNNN/requirements.json. `proved`: that lesson's latest
// attempt of the kind has every item right or every requirement ok. `attempts` in chronological order, as teachIndex gives them.
export function successProof(workspaceDir: string, attempts: readonly StoredRow[]): SuccessLine[] {
  const criteria = missionCriteria(workspaceDir);
  const { levels } = missionProof(workspaceDir, criteria.length);
  const path = readPath(workspaceDir) ?? [];
  const allRight = (lesson: string, task: boolean) => {
    const latest = attempts.filter((attempt) => attempt.lesson === lesson && isTaskAttempt(attempt) === task && attempt.result === undefined).at(-1);
    return latest !== undefined && wellFormed(latest) && latest.total > 0 && latest.wrong.length === 0 && (latest.format !== LESSON_STATE_VERSION || latest.total === latest.coverage);
  };
  return criteria.map((text, i) => {
    const number = i + 1;
    const level = levels.get(number) ?? null;
    const serving = path.filter((line) => line.serves?.includes(String(number)));
    let provable = false, proved = false;
    for (const line of level === null ? [] : serving) {
      const page = builtLessonPath(workspaceDir, line);
      if (page === null || line.lesson === null) continue;
      const html = readFileSync(page, 'utf8');
      const quiz = level !== 'do' && (lessonItems(html).items?.some(item => !isFormat2(html) || (isRecord(item) && item.role !== 'opening')) ?? false);
      const requirements = join(workspaceDir, 'evidence', lessonNumberOf(line.lesson), TASK_REQUIREMENTS_FILE);
      const checked = isInside(workspaceDir, requirements) && existsSync(requirements);
      provable ||= quiz || checked;
      proved ||= (quiz && allRight(line.lesson, false)) || (checked && allRight(line.lesson, true));
    }
    return { n: number, text, level, served: serving.length > 0, provable, proved };
  });
}

export function progress(workspaceDir: string, { now }: Now): Progress {
  const idx = teachIndex(workspaceDir, { now });
  const byLesson = new Map<unknown, ScoredLesson>(idx.lessons.map((lesson) => [lesson.id, { id: lesson.id, title: lesson.title, class: lesson.class, attempts: [] }]));
  const tasks = new Map<unknown, TaskLesson>();
  const shown = idx.attempts.filter(wellFormed);
  for (const attempt of shown) {
    const { total, wrong } = attempt;
    let scoredLesson = byLesson.get(attempt.lesson);
    if (!scoredLesson) byLesson.set(attempt.lesson, scoredLesson = { id: attempt.lesson, title: attempt.lesson, class: 'lesson', attempts: [] });
    if (isTaskAttempt(attempt)) {
      let task = tasks.get(attempt.lesson);
      if (!task) tasks.set(attempt.lesson, task = { id: scoredLesson.id, title: scoredLesson.title, class: scoredLesson.class, kind: 'task', attempts: [] });
      task.attempts.push({ id: attempt.id, date: String(attempt.date), summary: taskSummary(attempt) });
    } else scoredLesson.attempts.push({ id: attempt.id, date: String(attempt.date), score: total - wrong.length, total, wrong, ...(attempt.format === LESSON_STATE_VERSION ? { summary: total ? `Answered: ${total} of ${attempt.coverage}. Correct: ${total - wrong.length} of ${total} answered. Skipped: ${listOf(attempt, 'skipped_roles').filter(role => role !== 'opening').length}` : 'No graded answers.' } : {}), ...(attempt.result ? { result: String(attempt.result) } : {}) });
  }
  const ratio = (scoredAttempt: ScoredAttempt) => (scoredAttempt.total ? scoredAttempt.score / scoredAttempt.total : 0);
  const lessons = [...byLesson.values()].flatMap<Progress['lessons'][number]>((scoredLesson) => {
    const task = tasks.get(scoredLesson.id);
    return [{
      ...scoredLesson,
      first: scoredLesson.attempts[0] ?? null,
      latest: scoredLesson.attempts.at(-1) ?? null,
      best: scoredLesson.attempts.reduce<ScoredAttempt | null>((best, scoredAttempt) => (best === null || ratio(scoredAttempt) > ratio(best) ? scoredAttempt : best), null),
    }, ...(task ? [{ ...task, first: null, latest: task.attempts.at(-1), best: null }] : [])];
  });
  const kinds = new Map<string, number>();
  for (const record of idx.records) if (record.status === 'active') kinds.set(String(record.kind), (kinds.get(String(record.kind)) ?? 0) + 1);
  const byKind = Object.fromEntries(kinds);
  return {
    lessons,
    attempts: shown.length,
    records: { active: idx.records.filter((record) => record.status === 'active').length, byKind },
    reviewDue: idx.prefs.reminders ? idx.records.filter((record) => record.reviewDue).map((record) => record.id) : null,
    reviewFailed: idx.records.filter((record) => record.reviewFailed).map((record) => record.id),
    success: successProof(workspaceDir, idx.attempts),
  };
}

// Format 2 resume state is mutable; attempts above remain append-only.
const LESSON_STATE_VERSION = 2;
const HASH_RE = /^[a-f0-9]{64}$/;
const COURSE_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type QuestionState = { revision: string; state: 'skipped'; answer?: never } | { revision: string; state: 'answered'; answer: number };
type StepState = { revision: string; completed: boolean; by: 'learner' | 'check' };
type LessonState = {
  version: number; course: string; lesson: string; revision: number;
  position: { segment: string; step?: string };
  questions: Record<string, QuestionState>; steps: Record<string, StepState>;
};
type LessonStateView = LessonState & { contentRevision: string; questionRevisions: Record<string, string>; stepRevisions: Record<string, string>; changedQuestions: string[] };

export function questionRevision(item: Frontmatter): string {
  return sha256Hex(JSON.stringify(['question-v2', item.id, item.role, item.q, item.options, item.correct, item.why, item.tests ?? null, item.record ?? null]));
}

export function stepRevision(id: string, procedure: string | null, authoredHtml: string, expectedHtml: string, checkDigest: string | null): string {
  return sha256Hex(JSON.stringify(['step-v2', id, procedure, authoredHtml, expectedHtml, checkDigest]));
}

function stateInvalid(message: string): never { throw Object.assign(new Error(message), { code: 'INVALID_STATE' }); }
const ownKeys = (value: Frontmatter, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const fullElement = (html: string, element: ReturnType<typeof lessonElements>[number]) => {
  const closing = new RegExp(`^</${element.name}\\s*>`, 'i').exec(html.slice(element.end))?.[0] ?? '';
  return html.slice(element.offset, element.end) + closing;
};

function stateDefinition(ws: string, lesson: string) {
  if (!LESSON_ID_RE.test(lesson)) throw Object.assign(new Error('invalid lesson id'), { code: 'INVALID_LESSON_ID' });
  const file = lessonFile(ws, lesson);
  if (!file || !existsSync(file)) throw Object.assign(new Error('lesson not found'), { code: 'LESSON_NOT_FOUND' });
  const html = readFileSync(file, 'utf8');
  if (!isFormat2(html)) stateInvalid('state requires lesson format 2');
  const { items } = readQuiz(ws, lesson);
  const questions: Record<string, QuizItem> = {};
  for (const item of items) {
    if (typeof item.id !== 'string' || !LOCAL_ID_RE.test(item.id) || Object.hasOwn(questions, item.id) || !['opening', 'retrieval', 'final'].includes(String(item.role))) throw new Error('invalid question identity');
    questions[item.id] = item;
  }
  const segments = parseSegments(html);
  if (!segments.length) throw new Error('lesson has no segments');
  const procedures = lessonElements(html, 'data-procedure');
  const expected = lessonElements(html, 'data-expect');
  const stepRevisions: Record<string, string> = {};
  const stepSegments: Record<string, string> = {};
  for (const step of lessonElements(html, 'data-step')) {
    if (!LOCAL_ID_RE.test(step.id) || Object.hasOwn(stepRevisions, step.id)) throw new Error('invalid step identity');
    const procedure = procedures.filter(node => node.offset <= step.offset && node.end >= step.end).at(-1);
    const commandIds = lessonElements(step.html, 'data-command').map(node => node.id);
    const results = expected.filter(node => [step.id, ...commandIds].includes(attrOf(node.attrs, 'data-expect') ?? ''));
    const check = attrOf(step.attrs, 'data-check');
    let checkDigest = null;
    if (check !== null) {
      const evidence = join(ws, 'evidence');
      const requirements = join(evidence, lessonNumberOf(lesson), TASK_REQUIREMENTS_FILE);
      const checker = join(evidence, lessonNumberOf(lesson), 'check.sh');
      assertInsideWorkspaceFolder(ws, evidence, requirements, { regular: true });
      let requirementsText: string | null = null;
      try { requirementsText = readFileSync(requirements, 'utf8'); }
      catch (caught) { if (errorCode(caught) !== 'ENOENT') throw caught; }
      if (requirementsText !== null) {
        const definitions = parseJson(requirementsText);
        if (!isRecord(definitions) || !Array.isArray(definitions.requirements)) throw new Error('invalid linked check definitions');
        if (definitions.requirements.some((entry: unknown) => isRecord(entry) && entry.id === check)) {
          assertInsideWorkspaceFolder(ws, evidence, checker, { regular: true });
          checkDigest = sha256Hex(JSON.stringify([check, requirementsText, readFileSync(checker, 'utf8')]));
        }
      }
    }
    // Source bytes contain neither restored state nor generated widget controls.
    stepRevisions[step.id] = stepRevision(step.id, procedure ? attrOf(procedure.attrs, 'data-procedure') : null, fullElement(html, step), results.map(node => fullElement(html, node)).join(''), checkDigest);
    const segment = segments.find(node => node.offset < step.offset && node.end >= step.end);
    if (segment) stepSegments[step.id] = segment.id;
  }
  return { questions, segments: segments.map(node => node.id), stepSegments, stepRevisions,
    questionRevisions: Object.fromEntries(Object.entries(questions).map(([id, item]) => [id, questionRevision(item)])),
    contentRevision: sha256Hex(JSON.stringify([html, stepRevisions])) };
}

function statePaths(ws: string, lesson: string) {
  const dir = join(ws, '.teach-state'), lessons = join(dir, 'lessons');
  const course = join(dir, 'course.json'), file = join(lessons, `${lesson}.json`);
  assertInsideWorkspaceFolder(ws, dir);
  assertInsideWorkspaceFolder(dir, lessons);
  assertInsideWorkspaceFolder(ws, dir, course, { regular: true });
  assertInsideWorkspaceFolder(dir, lessons, file, { regular: true });
  return { dir, lessons, course, file };
}

function questionState(value: unknown): value is QuestionState {
  return isRecord(value) && typeof value.revision === 'string' && HASH_RE.test(value.revision) &&
    ((value.state === 'skipped' && ownKeys(value, ['state', 'revision'])) ||
     (value.state === 'answered' && isIntegerInRange(value.answer, 0, Number.MAX_SAFE_INTEGER) && ownKeys(value, ['state', 'revision', 'answer'])));
}
function stepState(value: unknown): value is StepState {
  return isRecord(value) && typeof value.revision === 'string' && HASH_RE.test(value.revision) && typeof value.completed === 'boolean' &&
    (value.by === 'learner' || value.by === 'check') && ownKeys(value, ['revision', 'completed', 'by']);
}

function storedState(ws: string, lesson: string, definition: ReturnType<typeof stateDefinition>): LessonStateView {
  const paths = statePaths(ws, lesson);
  const courseData = existsSync(paths.course) ? parseJson(readFileSync(paths.course, 'utf8')) : null;
  if (existsSync(paths.course) && (!isRecord(courseData) || typeof courseData.course !== 'string' || !COURSE_UUID_RE.test(courseData.course))) throw new Error('invalid course state');
  const course = isRecord(courseData) && typeof courseData.course === 'string' ? courseData.course : '';
  const raw = existsSync(paths.file) ? parseJson(readFileSync(paths.file, 'utf8')) : null;
  const first = definition.segments[0];
  if (first === undefined) throw new Error('missing first segment');
  const state: LessonStateView = { version: LESSON_STATE_VERSION, course, lesson, revision: 0, position: { segment: first }, questions: {}, steps: {},
    contentRevision: definition.contentRevision, questionRevisions: definition.questionRevisions, stepRevisions: definition.stepRevisions, changedQuestions: [] };
  if (!existsSync(paths.file)) return state;
  if (!isRecord(raw) || raw.version !== LESSON_STATE_VERSION || !course || raw.course !== course || raw.lesson !== lesson || !isIntegerInRange(raw.revision, 0, Number.MAX_SAFE_INTEGER) ||
      !isRecord(raw.questions) || !isRecord(raw.steps) || !isRecord(raw.position) || typeof raw.position.segment !== 'string' || (raw.position.step !== undefined && typeof raw.position.step !== 'string')) throw new Error('invalid lesson state');
  state.revision = raw.revision;
  if (definition.segments.includes(raw.position.segment)) {
    state.position = { segment: raw.position.segment };
    if (typeof raw.position.step === 'string' && definition.stepSegments[raw.position.step] === raw.position.segment) state.position.step = raw.position.step;
  }
  for (const [id, entry] of Object.entries(raw.questions)) {
    if (!LOCAL_ID_RE.test(id) || !questionState(entry)) throw new Error('invalid saved question');
    if (entry.revision !== definition.questionRevisions[id]) { if (Object.hasOwn(definition.questions, id)) state.changedQuestions.push(id); continue; }
    const item = definition.questions[id];
    if (!item || (entry.state === 'answered' && entry.answer >= item.options.length)) throw new Error('invalid saved answer');
    state.questions[id] = entry;
  }
  for (const [id, entry] of Object.entries(raw.steps)) {
    if (!LOCAL_ID_RE.test(id) || !stepState(entry)) throw new Error('invalid saved step');
    if (entry.revision === definition.stepRevisions[id]) state.steps[id] = entry;
  }
  return state;
}

function withStateWriter<Result>(ws: string, work: () => Result): Result {
  const lock = takeWriterLock(ws, 'teach-state', new Date());
  if (lock.stage !== undefined) throw new Error(`cannot lock lesson state: ${lock.stage}`);
  try { return work(); } finally { lock.release(); }
}

// Explicit state reads may create the course identity. Preflight never calls this function.
export function readLessonState(ws: string, lesson: string): LessonStateView {
  const definition = stateDefinition(ws, lesson);
  const state = storedState(ws, lesson, definition);
  if (state.course) return state;
  return withStateWriter(ws, () => {
    const current = storedState(ws, lesson, definition);
    if (current.course) return current;
    const paths = statePaths(ws, lesson);
    mkdirSync(paths.lessons, { recursive: true });
    current.course = randomUUID();
    writeAtomic(paths.course, JSON.stringify({ version: LESSON_STATE_VERSION, course: current.course }) + '\n', { vaultPath: ws, exclusive: true });
    return current;
  });
}

export function writeLessonState(ws: string, request: unknown): LessonStateView {
  if (!isRecord(request) || typeof request.lesson !== 'string' || !isRecord(request.operation)) stateInvalid('invalid state operation');
  const lesson = request.lesson, operation = request.operation;
  const definition = stateDefinition(ws, lesson);
  // Validate stored bytes and operation before taking a lock or creating anything.
  const checked = storedState(ws, lesson, definition);
  if (!checked.course) stateInvalid('load lesson state first');
  const apply = (state: LessonStateView) => {
    if (request.revision !== state.revision || request.contentRevision !== state.contentRevision) throw Object.assign(new Error('lesson state changed'), { code: 'STATE_CONFLICT', state });
    const { kind, id, entry } = operation;
    if (!isRecord(entry)) stateInvalid('invalid state entry');
    if (kind === 'clear-question' && typeof id === 'string' && Object.hasOwn(definition.questions, id) && ownKeys(entry, [])) {
      delete state.questions[id];
    } else if (kind === 'questions' && typeof id === 'string' && Object.hasOwn(definition.questions, id)) {
      const item = definition.questions[id], revision = definition.questionRevisions[id];
      if (!item || revision === undefined) stateInvalid('unknown question');
      const value = { ...entry, revision };
      if (!questionState(value) || (value.state === 'answered' && value.answer >= item.options.length)) stateInvalid('invalid answer or skip');
      state.questions[id] = value;
    } else if (kind === 'steps' && typeof id === 'string' && Object.hasOwn(definition.stepRevisions, id)) {
      const value = { ...entry, revision: definition.stepRevisions[id] };
      if (!stepState(value) || value.by !== 'learner') stateInvalid('invalid completed mark');
      state.steps[id] = value;
    } else if (kind === 'position' && typeof entry.segment === 'string' && definition.segments.includes(entry.segment) && ownKeys(entry, ['segment', 'step']) &&
        (entry.step === undefined || (typeof entry.step === 'string' && definition.stepSegments[entry.step] === entry.segment))) {
      state.position = { segment: entry.segment, ...(typeof entry.step === 'string' ? { step: entry.step } : {}) };
    } else stateInvalid('unknown state id or operation');
    return state;
  };
  apply(checked);
  return withStateWriter(ws, () => {
    const state = apply(storedState(ws, lesson, stateDefinition(ws, lesson)));
    state.revision++;
    const { contentRevision, questionRevisions, stepRevisions, changedQuestions, ...stored } = state;
    const paths = statePaths(ws, lesson);
    writeAtomic(paths.file, JSON.stringify(stored) + '\n', { vaultPath: ws });
    return { ...state, changedQuestions: [] };
  });
}

function gradeStableAttempt(items: QuizItem[], answers: unknown): AttemptFields {
  if (!isRecord(answers)) throw Object.assign(new Error('format 2 answers must be an id map'), { code: 'INVALID_ANSWERS' });
  const ids = new Set(items.map(item => item.id));
  if (Object.keys(answers).some(id => !ids.has(id))) throw Object.assign(new Error('unknown question id'), { code: 'INVALID_ANSWERS' });
  const selected = [], roles = [], revisions = [], questionIds = [], skipped = [], skippedRevisions = [], skippedRoles = [], wrong = [], records = [], retrieved = [];
  let total = 0;
  for (const item of items) {
    const id = item.id;
    if (typeof id !== 'string' || !Object.hasOwn(answers, id)) continue;
    const value = answers[id], revision = questionRevision(item);
    if (!isRecord(value) || (value.revision !== undefined && value.revision !== revision) || !questionState({ ...value, revision }) || (value.state === 'answered' && !isIntegerInRange(value.answer, 0, item.options.length - 1))) {
      throw Object.assign(new Error('invalid or stale question answer'), { code: 'INVALID_ANSWERS' });
    }
    if (value.state === 'skipped') { skipped.push(id); skippedRevisions.push(revision); skippedRoles.push(item.role); continue; }
    questionIds.push(id); selected.push(value.answer); roles.push(item.role); revisions.push(revision);
    if (item.role === 'opening') continue;
    if (item.record) retrieved.push(item.record);
    if (value.answer !== item.correct) { wrong.push(total); if (item.record) records.push(item.record); }
    total++;
  }
  return { format: LESSON_STATE_VERSION, question_ids: questionIds, question_revisions: revisions, answers: selected, roles, skipped, skipped_revisions: skippedRevisions, skipped_roles: skippedRoles,
    coverage: items.filter(item => item.role !== 'opening').length, total, wrong, records: uniq(records), retrieved: uniq(retrieved) };
}

// Read-only export metadata: no answers or completed marks are copied.
export function exportLessonState(ws: string, lesson: string, exportId: string) {
  const definition = stateDefinition(ws, lesson);
  const paths = statePaths(ws, lesson);
  const identity = parseJson(readFileSync(paths.course, 'utf8'));
  if (!isRecord(identity) || typeof identity.course !== 'string' || !COURSE_UUID_RE.test(identity.course)) throw new Error('course identity unavailable');
  return { version: LESSON_STATE_VERSION, course: identity.course, export: exportId, lesson,
    position: { segment: definition.segments[0] }, questions: {}, steps: {},
    questionRevisions: definition.questionRevisions, stepRevisions: definition.stepRevisions,
    questionOptions: Object.fromEntries(Object.entries(definition.questions).map(([id, question]) => [id, question.options.length])),
    segments: definition.segments,
    ...(existsSync(join(ws, 'evidence', lessonNumberOf(lesson), 'check.sh')) ? {
      checkRevision: checkRevision(ws, lessonNumberOf(lesson)),
      checkIds: readRequirements(ws, lessonNumberOf(lesson)).requirements.filter(requirementShape).map(requirement => requirement.id),
    } : {}) };
}

function importStableResults(ws: string, file: Frontmatter, { schema, now }: Now & { schema: TeachSchema }): ImportResult {
  const invalid = (): ImportResult => ({ code: EXIT_FAIL, lines: ['file: invalid or changed format 2 results'] });
  const planned: { lesson: string; answers: Frontmatter; at: string; task?: AttemptFields }[] = [];
  try {
    if (file.format !== 'research-vault-attempts' || typeof file.course !== 'string' || !COURSE_UUID_RE.test(file.course) ||
        typeof file.export !== 'string' || !COURSE_UUID_RE.test(file.export) || !Array.isArray(file.attempts) || !file.attempts.length) return invalid();
    for (const attempt of file.attempts) {
      if (!isRecord(attempt) || typeof attempt.lesson !== 'string' || !LESSON_ID_RE.test(attempt.lesson) || typeof attempt.at !== 'string' ||
          !Number.isFinite(Date.parse(attempt.at)) || new Date(attempt.at).toISOString() !== attempt.at || Date.parse(attempt.at) > now.getTime() ||
          !isRecord(attempt.answers) || !Array.isArray(attempt.skipped)) return invalid();
      const current = exportLessonState(ws, attempt.lesson, file.export);
      if (current.course !== file.course) return invalid();
      for (const [id, answer] of Object.entries(attempt.answers)) if (!isRecord(answer) || answer.revision !== current.questionRevisions[id]) return invalid();
      gradeAttempt(ws, attempt.lesson, attempt.answers, undefined);
      const skipped = Object.entries(attempt.answers).filter(([, entry]) => isRecord(entry) && entry.state === 'skipped').map(([id]) => id).sort();
      if (JSON.stringify(skipped) !== JSON.stringify(attempt.skipped.filter((id: unknown): id is string => typeof id === 'string').sort())) return invalid();
      let task: AttemptFields | undefined;
      if (attempt.checks !== null) {
        const checks = attempt.checks;
        const changed = (): ImportResult => ({ code: EXIT_FAIL, lines: ['file: invalid or changed check revision'] });
        if (!isRecord(checks) || checks.revision !== checkRevision(ws, lessonNumberOf(attempt.lesson))) return changed();
        const metadata = readRequirements(ws, lessonNumberOf(attempt.lesson));
        if (metadata.problems.length || metadata.checkerVersion !== LESSON_STATE_VERSION) return changed();
        const requirements = metadata.requirements.filter(requirementShape);
        const ids = requirements.map(requirement => requirement.id).sort();
        const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((id: unknown) => typeof id === 'string');
        if (!stringList(checks.passed) || !stringList(checks.failed) || !stringList(checks.unreached)) return changed();
        const supplied = [...checks.passed, ...checks.failed, ...checks.unreached];
        if (new Set(supplied).size !== supplied.length || JSON.stringify(supplied.sort()) !== JSON.stringify(ids)) return changed();
        // Derive procedure coverage from current requirements, never from a supplied procedure flag.
        const graded = checkAttempt(requirements,
          { passed: checks.passed, failed: checks.failed.map(id => ({ id, hint: '' })), unreached: checks.unreached });
        task = { ...graded, check_revision: checks.revision };
      }
      planned.push({ lesson: attempt.lesson, answers: attempt.answers, at: attempt.at, ...(task ? { task } : {}) });
    }
    const dir = join(ws, 'attempts');
    assertInsideWorkspaceFolder(ws, dir);
    for (const attempt of planned) assertInsideWorkspaceFolder(ws, dir, join(dir, `${nextAttemptId(ws, attempt.lesson, new Date(attempt.at))}.md`));
  } catch { return invalid(); }
  const lines = planned.map(attempt => {
    const written = writeAttempt(ws, { lesson: attempt.lesson, answers: attempt.answers, task: attempt.task, now: new Date(attempt.at) }, schema);
    return `recorded ${written.id}: ${written.score}/${written.total}`;
  });
  return { code: EXIT_OK, lines };
}
