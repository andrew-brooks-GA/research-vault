// research-teach workspace store: learning records, attempts and the derived index.
// Pure logic over a workspace directory; the verbs live in bin/commands/teach.ts.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, lstatSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.ts';
import { writeEntry } from './fsutil.ts';
import { loadTeachSchema } from './schema.ts';
import { isAllowedValue } from './validate.ts';
import { slugify } from './ids.ts';
import { assertInsideWorkspaceFolder, isInside, isInsideWorkspaceFolder } from './containment.ts';
import { grade } from '../../skills/research-teach/assets/quiz.js';
import { LESSON_ID_RE, LESSONS_DIR, DRAFTS_DIR, builtLessonPath, RECORD_ID_RE, extractCites, lessonItems, uniq, HTML_EXT, LESSON_NUMBER_DIGITS, lessonIdOf, lessonNumberOf } from './lesson-format.ts';
import { show } from './escape.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { EXIT_OK, EXIT_FAIL } from './exit-codes.ts';
import { ISO_DAY_LENGTH, isoDay } from './time.ts';
import { MIB } from './units.ts';

const MARKDOWN_EXT_LENGTH = '.md'.length;
const LESSON_SLUG_START = LESSON_NUMBER_DIGITS + 1;

export type TeachSchema = ReturnType<typeof loadTeachSchema>;
type Frontmatter = Record<string, unknown>;
type ControlledField = 'status' | 'kind' | 'type';
type Finding = { code: string | undefined; message: string };
type StoredRow = Frontmatter & { id: string };
type TaskAttempt = Frontmatter & { tested: unknown[] };
type Dated = Pick<Date, 'toISOString'>;
type Now = { now: Date };
type RecordOptions = {
  title?: unknown;
  kind?: unknown;
  lesson?: unknown;
  body?: { trimEnd(): string } | null | undefined;
  now: Dated;
};
type PathResult = { path: string };
type WriteResult = PathResult & { id: string };
type QuizItem = Frontmatter & { options: unknown[] };
type AttemptFields = {
  total: number;
  wrong: number[];
  records: unknown[];
  result?: 'pass' | 'fail' | undefined;
};
type AttemptOptions = {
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
type MissionPrefs = { hints: string; unset: boolean; invalid: string[] };
type IndexedLesson = { id: string; number: string; class: 'review' | 'lesson'; title: string; cites: string[]; records: unknown[] };
type IndexedRecord = StoredRow & {
  evidence: string[];
  lastAttempt: { id: string; date: unknown; score: number; total: unknown; wrongHere: boolean; kind: 'answered' | 'task' | 'quiz' } | null;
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
type ScoredAttempt = { id: string; date: string; score: number; total: number; wrong: number[]; result?: string; summary?: never };
type SummarizedAttempt = { id: string; date: string; summary: string; result?: never; score?: never; total?: never; wrong?: never };
type ProgressLesson = { id: unknown; title: unknown; class: IndexedLesson['class'] };
type ScoredLesson = ProgressLesson & { kind?: never; attempts: ScoredAttempt[] };
type TaskLesson = ProgressLesson & { kind: 'task'; attempts: SummarizedAttempt[] };
export type Progress = {
  lessons: (
    (ScoredLesson & { first: ScoredAttempt | null; latest: ScoredAttempt | null; best: ScoredAttempt | null }) |
    (TaskLesson & { first: null; latest: SummarizedAttempt | undefined; best: null })
  )[];
  attempts: number;
  records: { active: number; byKind: Record<string, number> };
  reviewFailed: string[];
};

export { LESSON_ID_RE, RECORD_ID_RE, extractCites };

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

export const LONG_LESSONS_NOTICE: string = 'the long lesson format was removed: teach no longer checks, serves or exports these pages, and the gate no longer adds them. Move pages that a learning record names to parked/ under the same file name; you can delete the others';

export function retiredLessonFolders(ws: string): string[] {
  return [LESSONS_DIR, DRAFTS_DIR].filter((folder) => {
    try { return listedPages(ws, join(ws, folder), (name) => /\.html$/i.test(name)).length > 0; }
    catch { return false; }
  });
}

export function listedLessons(ws: string): string[] {
  const dir = join(ws, LESSONS_DIR);
  return pageNames(ws, dir).filter((filename) => filename.endsWith(HTML_EXT) &&
    LESSON_ID_RE.test(lessonIdOf(filename)) && builtLessonPath(ws, { lesson: lessonIdOf(filename) }) !== null);
}

function lessonFile(ws: string, id: string) {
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

export function writeRecord(workspaceDir: string, { title, kind, lesson, body, now }: RecordOptions, schema: TeachSchema): WriteResult {
  const dir = join(workspaceDir, 'learning-records');
  const id = nextRecordId(workspaceDir, slugify(title ?? ''));
  if (!RECORD_ID_RE.test(id)) throw new Error(`title gives no valid record id: ${id} (the slug must start with a letter)`);
  const data = { title, type: 'learning-record', date: isoDay(now), status: 'active', ...(lesson ? { lesson } : {}), kind };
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

function nextAttemptId(workspaceDir: string, lesson: string, now: Dated): string {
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
export function writeAttempt(workspaceDir: string, { lesson, answers, result, task, now }: AttemptOptions, schema: TeachSchema): AttemptResult {
  if (!LESSON_ID_RE.test(String(lesson))) throw Object.assign(new Error(`invalid lesson id: ${lesson}`), { code: 'INVALID_LESSON_ID' });
  const file = lessonFile(workspaceDir, lesson);
  if (!file || !existsSync(file)) throw Object.assign(new Error(`no lesson: ${lesson}`), { code: 'LESSON_NOT_FOUND' });
  const data = { type: 'attempt', date: isoDay(now), lesson, ...(task ?? gradeAttempt(workspaceDir, lesson, answers, result)) };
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

export function* missionLines(source: string) {
  let fence = '';
  let inComment = false;
  let blankBefore = false;
  for (const [lineIndex, written] of source.split(/\r?\n/).entries()) {
    if (fence) {
      const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(written)?.[1];
      if (closing?.startsWith(fence)) fence = '';
      continue;
    }
    const opening = !inComment && /^\s*(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(written)?.[1];
    if (opening) {
      fence = opening;
      continue;
    }
    if (!written.trim()) {
      blankBefore = true;
      continue;
    }
    // Comments inside a fence are literal. Mask only those outside, preserving indentation.
    let visible = written;
    let start = inComment ? 0 : written.indexOf('<!--');
    while (start >= 0) {
      const end = written.indexOf('-->', inComment ? start : start + '<!--'.length);
      inComment = end < 0;
      const after = inComment ? written.length : end + '-->'.length;
      visible = visible.slice(0, start) + ' '.repeat(after - start) + written.slice(after);
      start = written.indexOf('<!--', after);
    }
    if (!visible.trim()) continue;
    // Markdown reads a heading with up to three spaces before it.
    const line = visible.replace(/^ {1,3}(?=#{1,6}\s)/, '');
    yield { line, lineIndex, blankBefore };
    blankBefore = false;
  }
}

export function* missionBullets(workspaceDir: string, heading: RegExp, { continuations = false, stopAtParagraph = false } = {}): Generator<{ text: string; lineNumber: number }> {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!isInside(workspaceDir, missionFile) || !existsSync(missionFile)) return;
  let inSection = false;
  let bullet: { text: string; lineNumber: number } | undefined;
  let indent = 0;
  for (const { line, lineIndex, blankBefore } of missionLines(readFileSync(missionFile, 'utf8'))) {
    const isHeading = /^#{1,6}\s/.test(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.+?)\s*$/.exec(line);
    const [, padding = '', marker = '', content] = item ?? [];
    const spaces = padding.length;
    if (continuations && bullet && !isHeading && (item ? spaces > indent : !stopAtParagraph || !blankBefore || /^\s/.test(line))) {
      bullet.text += ` ${line.trim()}`;
      continue;
    }
    if (bullet) yield bullet;
    indent = spaces;
    // Keep unfamiliar markers visible to readers checking for ambiguous answers.
    const text = inSection && (/[+)]$/.test(marker) ? continuations && line.trim() : content);
    bullet = text ? { text, lineNumber: lineIndex + 1 } : undefined;
    if (isHeading) inSection = heading.test(line);
  }
  if (bullet) yield bullet;
}

export function missionCriteria(workspaceDir: string) {
  return Array.from(missionBullets(workspaceDir, /^#{1,6}\s+success looks like\b/i), ({ text }) => text);
}

export const CONSTRAINTS_HEADING = /^#{1,6}\s+constraints\b/i;

// Older missions may combine session length and preference in one bullet.
export function diagramFirst(workspaceDir: string): boolean {
  let found = false;
  for (const { text } of missionBullets(workspaceDir, CONSTRAINTS_HEADING, { continuations: true, stopAtParagraph: true })) {
    const content = text.replace(/^(?:\+|\d+\))\s+/, '');
    const last = content.replace(/[*`"'“”‘’]/g, '').split(/[:,;]/).at(-1) ?? '';
    const answer = last.trim().replace(/\.$/, '').toLowerCase();
    if (answer === 'diagram first') {
      if (found) return false;
      found = true;
    } else if (/^(example first|try and predict|read)$/.test(answer)) return false;
  }
  return found;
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

// Issue 79 D1: the Hints: bullet under the Constraints heading. A bullet is one when its text before the colon is
// `hints` in any letter case; it is read only when spelled as below (any spaces after the colon), and a second one is
// never read. `invalid` holds one message per bullet not read; `unset` is true when none is read.
export function missionPrefs(workspaceDir: string): MissionPrefs {
  let seen = false;
  let hints: string | undefined;
  const invalid: string[] = [];
  for (const { text, lineNumber } of missionBullets(workspaceDir, CONSTRAINTS_HEADING)) {
    if (missionBulletKey(text) !== 'hints') continue;
    const choice = valueAfterLabel(text, 'Hints:');
    if (seen) invalid.push(`line ${lineNumber}: a second Hints: bullet is not read`);
    else if (choice === 'always' || choice === 'on request') hints = choice;
    else invalid.push(`line ${lineNumber}: ${show(text)} is not "Hints: always" or "Hints: on request"`);
    seen = true;
  }
  return { hints: hints ?? 'always', unset: hints === undefined, invalid };
}

export const KNOWN_TOOLS_HEADING: RegExp = /^#{1,6}\s+known tools\b/i;

// Read lowercased terms from matching MISSION.md sections. An absent file or heading returns null.
export function readMissionList(workspaceDir: string, heading: RegExp, termMode: 'whole term' | 'first word'): Set<string> | null {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!existsSync(missionFile)) return null;
  const keepWholeTerm = termMode === 'whole term';
  const bulletPattern = keepWholeTerm
    ? /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/
    : /^\s*(?:[-*]|\d+\.)\s+`?([^\s`]+)/;
  let found = false;
  let inSection = false;
  const terms = new Set<string>();
  for (const line of readFileSync(missionFile, 'utf8').split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = heading.test(line);
      if (inSection) found = true;
      continue;
    }
    if (!inSection) continue;
    const term = bulletPattern.exec(line)?.[1];
    if (term !== undefined) terms.add((keepWholeTerm ? term.replace(/`/g, '') : term).toLowerCase());
  }
  return found ? terms : null;
}

// Tools listed under MISSION.md's "Known tools" heading: the first word of each bullet, lowercased.
export function missionKnownTools(workspaceDir: string): Set<string> | null {
  return readMissionList(workspaceDir, KNOWN_TOOLS_HEADING, 'first word');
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
  const lists: [string, unknown[]][] = [['ok', passed], ['failed', failed], ['not reached', unreached]];
  return lists.filter(([, ids]) => ids.length).map(([label, ids]) => `${label} ${ids.join(', ')}`).join('; ');
}

export function teachIndex(workspaceDir: string): TeachIndex {
  const lessonsDir = join(workspaceDir, 'lessons');
  const lessons = listedLessons(workspaceDir)
    .map((lessonFilename): IndexedLesson => {
      const id = lessonIdOf(lessonFilename);
      const html = readFileSync(join(lessonsDir, lessonFilename), 'utf8');
      let records: unknown[] = [];
      try { records = uniq(lessonItems(html).items?.filter(quizItem).map((it) => it.record).filter(Boolean) ?? []); } catch { /* malformed quiz */ }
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

  const prefs = missionPrefs(workspaceDir);
  const records = parsedRows(workspaceDir, 'learning-records').map((record): IndexedRecord => {
    const wrongIn = (attempt: StoredRow) => Array.isArray(attempt.records) && attempt.records.includes(record.id);
    // A task attempt counts for a record only when its `tested` list names it, never through the lesson's quiz.
    const testedIn = (lesson: unknown) => {
      const key = typeof lesson === 'symbol' ? lesson : `${lesson}`;
      return typeof key === 'string' && tests.get(key)?.includes(record.id);
    };
    const last = attempts.filter((attempt) => (isTaskAttempt(attempt) ? attempt.tested.includes(record.id) : wrongIn(attempt) || testedIn(attempt.lesson))).at(-1);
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
// chronological order with first, latest and best, plus record counts and the records
// whose review failed. Issue 79 D6: a lesson's task attempts make a second row,
// `kind: 'task'`, right after the lesson's own, each attempt with its summary and no score; its first and best are null.
// S-18: an attempt file whose total, wrong or task lists are not what writeAttempt stores (wrong: indexes below total;
// passed, failed, unreached, tested, answered: lists of ids) is left out of the attempt rows, the timeline and the count;
// the record review state (review-failed) still reads every attempt, through teachIndex. teach lint does not
// check these types.
const idList = (value: unknown) => value === undefined || (Array.isArray(value) && value.every((id: unknown) => typeof id === 'string'));
const wellFormed = (attempt: StoredRow): attempt is WellFormedAttempt => {
  const { total, wrong } = attempt;
  return typeof total === 'number' && Number.isInteger(total) && total >= 0 && Array.isArray(wrong) &&
    wrong.every((i: unknown) => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < total) &&
    ['passed', 'failed', 'unreached', 'tested', 'answered'].every((key) => idList(attempt[key]));
};
export function progress(workspaceDir: string): Progress {
  const idx = teachIndex(workspaceDir);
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
    } else scoredLesson.attempts.push({ id: attempt.id, date: String(attempt.date), score: total - wrong.length, total, wrong, ...(attempt.result ? { result: String(attempt.result) } : {}) });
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
    reviewFailed: idx.records.filter((record) => record.reviewFailed).map((record) => record.id),
  };
}
