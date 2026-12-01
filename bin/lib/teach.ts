// research-teach workspace store: learning records, attempts and the derived index.
// Pure logic over a workspace directory; the verbs live in bin/commands/teach.ts.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, lstatSync, realpathSync, rmSync, openSync, closeSync } from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.ts';
import { writeEntry } from './fsutil.ts';
import { loadTeachSchema } from './schema.ts';
import { isAllowedValue } from './validate.ts';
import { slugify } from './ids.ts';
import { assertInsideWorkspaceFolder, escapePathControls, isInside, isInsideWorkspaceFolder } from './containment.ts';
import { expandFiles } from './files.ts';
import type { buildManifest } from './manifest.ts';
import { grade } from '../../skills/research-teach/assets/quiz.js';
import { CONTENT_TYPES, STATIC_DIRS, imageTarget, navHtml, serveFile, withNav } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { LESSON_ID_RE, RECORD_ID_RE, extractCites, lessonItems, readPath, isProject, lessonClass, lessonShape, README_SECTIONS, FOLLOWUP, CONNECT_LEAD, uniq, HTML_EXT, LESSON_NUMBER_DIGITS, lessonIdOf, lessonNumberOf } from './lesson-format.ts';
import { HEADING_RE, TABLE_SEP_RE, WORKSPACE_GATES, hasVerdict } from './gate.ts';
import { readLabs, lessonLab, labRunner, secretHits, labCookie, LAB_ACTIONS, LAB_BODY_MAX, LAB_ID_RE } from './labs.ts';
import { readBrand, withBrand, brandUrl } from './brand.ts';
import { shellTerminal } from './terminal.ts';
import { screenName, screenText } from './screen.ts';
import { escapeHtml, escapeRegExp, show } from './escape.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { EXIT_OK, EXIT_FAIL } from './exit-codes.ts';
import { ISO_DAY_LENGTH, isoDay, MS_PER_DAY } from './time.ts';
import { MIB } from './units.ts';

// Positions in the imported README_SECTIONS tuple.
const README_HOW_TO_TAKE_INDEX = 2;
const README_LESSON_MAP_INDEX = 3;
const README_LABS_INDEX = 4;

const MARKDOWN_EXT_LENGTH = '.md'.length;
const LESSON_SLUG_START = LESSON_NUMBER_DIGITS + 1;
const REMINDER_INTERVAL_MAX_DAYS = 3650;
const LAB_SESSION_BYTES = 32;
const TERMINAL_ROWS_MAX = 500;
const TERMINAL_COLS_MAX = 1000;

type TeachSchema = ReturnType<typeof loadTeachSchema>;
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
type ScoredAttempt = { id: string; date: string; score: number; total: number; wrong: number[]; result?: string; summary?: never };
type SummarizedAttempt = { id: string; date: string; summary: string; result?: never; score?: never; total?: never; wrong?: never };
type ProgressLesson = { id: unknown; title: unknown; class: IndexedLesson['class'] };
type ScoredLesson = ProgressLesson & { kind?: never; attempts: ScoredAttempt[] };
type TaskLesson = ProgressLesson & { kind: 'task'; attempts: SummarizedAttempt[] };
type Progress = {
  lessons: (
    (ScoredLesson & { first: ScoredAttempt | null; latest: ScoredAttempt | null; best: ScoredAttempt | null }) |
    (TaskLesson & { first: null; latest: SummarizedAttempt | undefined; best: null })
  )[];
  attempts: number;
  records: { active: number; byKind: Record<string, number> };
  reviewDue: string[] | null;
  reviewFailed: string[];
};
type ScoreView = { date: unknown; summary?: unknown; result?: unknown; score?: unknown; total?: unknown };
type ProgressView<Attempt extends ScoreView> = Omit<Progress, 'lessons'> & {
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
type LessonIndex = { lines: number | null; lessons: LessonPage[]; reference: PageRow[] };
type LessonRun = { project: string | null; lessons: LessonPage[] };
type DividerPage = PageRow & { line?: never; shape?: never; project?: never };
type DividedIndex = LessonIndex & { pages?: (LessonPage | DividerPage)[] };
type IndexOptions = { index?: DividedIndex | undefined; readme?: string | null | undefined };
type Brand = ReturnType<typeof readBrand>['brand'];
type ExportPageOptions = { key: string; index: DividedIndex; brand?: Brand | undefined; year?: number | undefined };
type SourceEntry = Pick<ReturnType<typeof buildManifest>['entries'][number], 'id' | 'title' | 'summary' | 'source_url'>;
type Labs = ReturnType<typeof readLabs>['labs'];
type Runner = ReturnType<typeof labRunner>;
type RunnerOptions = Parameters<typeof labRunner>[1];
type Terminal = ReturnType<typeof shellTerminal>;
type ShellOptions = Parameters<typeof shellTerminal>[1];
type ServedBody = NonNullable<ReturnType<typeof serveFile>['body']>;
type ExportOptions = { vaultPath: string; entries: readonly SourceEntry[]; skipUngated?: boolean | undefined; env?: RunnerOptions['env'] | undefined; now?: Date | undefined };
type ExportResult = { code: typeof EXIT_FAIL; lines: string[]; error: string | null } | { code: 0; lines: string[]; files: Map<string, ServedBody> };
type ServeOptions = {
  schema?: TeachSchema | undefined;
  now?: Date | (() => Date) | undefined;
  titles?: NonNullable<Parameters<typeof serveFile>[2]>['titles'];
  labs?: boolean | undefined;
  terminal?: boolean | undefined;
  openToken?: string | undefined;
  env?: ShellOptions['env'];
  log?: RunnerOptions['log'] | undefined;
  limits?: RunnerOptions['limits'];
  shell?: ShellOptions['shell'] | undefined;
  python?: ShellOptions['python'];
};
type ServeResult = {
  server: Server;
  stopLabs: Runner['stopAll'] | undefined;
  killLabs: Runner['killAll'] | undefined;
  stopShell: Terminal['stopShell'] | undefined;
  killShell: Terminal['killShell'] | undefined;
};

export { LESSON_ID_RE, RECORD_ID_RE, extractCites };
export { serveFile, navHtml, footnoteCitations, labStepsHtml } from './serve-file.ts';

export const ATTEMPT_BODY_MAX: number = 4096;
// Keep sentences and longer workspace text readable after screening.
const WORKSPACE_TEXT_MAX = 4096;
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

function listedPages(ws: string, dir: string, nameMatches: (name: string) => boolean) {
  if (!isInsideWorkspaceFolder(ws, dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir).sort().filter((filename) => {
    if (!nameMatches(filename)) return false;
    const file = join(dir, filename);
    return isInside(dir, file) && statSync(file, { throwIfNoEntry: false })?.isFile();
  });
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
const keysAre = (candidate: unknown, keys: readonly string[]): candidate is Frontmatter => isRecord(candidate) &&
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

function missionCriteria(workspaceDir: string) {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!isInside(workspaceDir, missionFile) || !existsSync(missionFile)) return [];
  const out = [];
  let inSection = false;
  for (const line of readFileSync(missionFile, 'utf8').split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) { inSection = /^#{1,6}\s+success looks like\b/i.test(line); continue; }
    const match = inSection && /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/.exec(line);
    if (match) {
      const [, criterion] = match;
      if (criterion === undefined) throw new Error('missionCriteria: expected a criterion capture');
      out.push(criterion);
    }
  }
  return out;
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
  const missionFile = join(workspaceDir, 'MISSION.md');
  const seen = new Set<PreferenceName>();
  const got: Partial<Record<PreferenceName, ReturnType<Preference[2]>>> = {};
  const invalid: string[] = [];
  let inSection = false;
  (isInside(workspaceDir, missionFile) && existsSync(missionFile) ? readFileSync(missionFile, 'utf8').split(/\r?\n/) : []).forEach((line, lineIndex) => {
    if (/^#{1,6}\s/.test(line)) { inSection = /^#{1,6}\s+constraints\b/i.test(line); return; }
    const text = inSection && /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/.exec(line)?.[1];
    if (!text) return;
    const colon = text.indexOf(':');
    const key = (colon === -1 ? text : text.slice(0, colon)).trim().toLowerCase();
    const pref = PREFS.find(([name]) => key === name);
    if (!pref) return;
    const [name, label, read, forms] = pref;
    const value = text.startsWith(`${label}:`) ? read(text.slice(label.length + 1).trim()) : undefined;
    if (seen.has(name)) invalid.push(`line ${lineIndex + 1}: a second ${label}: bullet is not read`);
    else if (value === undefined) invalid.push(`line ${lineIndex + 1}: ${show(text)} is not ${forms}`);
    else got[name] = value;
    seen.add(name);
  });
  const { hints, 'path reviews': pathReviews, reminders } = got;
  return {
    hints: typeof hints === 'string' ? hints : 'always',
    pathReviews: typeof pathReviews === 'boolean' ? pathReviews : false,
    reminders: typeof reminders === 'number' ? reminders : null,
    unset: PREFS.map(([name]) => name).filter((name) => !(name in got)),
    invalid,
  };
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
  const lessons = listedPages(workspaceDir, lessonsDir, (lessonFilename) => lessonFilename.endsWith(HTML_EXT) && LESSON_ID_RE.test(lessonIdOf(lessonFilename)))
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
    reviewDue: idx.prefs.reminders ? idx.records.filter((record) => record.reviewDue).map((record) => record.id) : null,
    reviewFailed: idx.records.filter((record) => record.reviewFailed).map((record) => record.id),
  };
}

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

// S-18: every workspace value goes through screenText, uncut, as progressHtml escapes it: none can add a line or hide text.
export function progressText(view: ProgressView<ScoreView>): string {
  const showText = (value: unknown) => screenText(value, Infinity);
  const lines = ['| lesson | attempts | first | latest | best |', '|---|---|---|---|---|'];
  for (const lesson of view.lessons) lines.push(`| ${showText(lesson.id)} | ${lesson.attempts.length} | ${showText(fmtCell(lesson, lesson.first))} | ${showText(fmtCell(lesson, lesson.latest))} | ${showText(fmtCell(lesson, lesson.best))} |`);
  lines.push('', `attempts: ${view.attempts}`, `records: ${view.records.active} active (${showText(Object.entries(view.records.byKind).map(([kind, count]) => `${kind} ${count}`).join(', ')) || 'none'})`,
    ...(view.reviewDue ? [`review-due: ${showText(view.reviewDue.join(', ')) || 'none'}`] : []), `review-failed: ${showText(view.reviewFailed.join(', ')) || 'none'}`);
  return lines.join('\n') + '\n';
}

export function progressHtml(view: ProgressView<TimelineAttempt>): string {
  const cell = (lesson: { kind?: 'task' | undefined }, attempt: ScoreView | null | undefined) => (attempt ? `<td><b>${escapeHtml(String(scoreOf(attempt)))}</b> <small>${escapeHtml(String(attempt.date))}</small></td>` : lesson.kind === 'task' ? '<td></td>' : '<td>none</td>');
  const rows = view.lessons.map((lesson) => `<tr><td><a href="/lessons/${escapeHtml(String(lesson.id))}.html">${escapeHtml(String(lesson.title))}</a></td><td>${lesson.attempts.length}</td>${cell(lesson, lesson.first)}${cell(lesson, lesson.latest)}${cell(lesson, lesson.best)}</tr>`).join('');
  const timeline = view.lessons.flatMap((lesson) => lesson.attempts.map((attempt) => ({ ...attempt, lesson: lesson.title, lid: lesson.id })))
    .sort((left, right) => timelineOrder(left.id, right.id))
    .map((timelineAttempt) => `<li><small>${escapeHtml(String(timelineAttempt.date))}</small> <a href="/lessons/${escapeHtml(String(timelineAttempt.lid))}.html">${escapeHtml(String(timelineAttempt.lesson))}</a>: <b>${escapeHtml(String(scoreOf(timelineAttempt)))}</b>${timelineAttempt.summary === undefined && timelineAttempt.wrong.length && !timelineAttempt.result ? ` <small>(missed item${timelineAttempt.wrong.length > 1 ? 's' : ''} ${escapeHtml(String(timelineAttempt.wrong.map(itemNumber).join(', ')))})</small>` : ''}</li>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Progress</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml()}<h1>Progress</h1>
<section data-block="progress"><table class="progress"><thead><tr><th>lesson</th><th>attempts</th><th>first</th><th>latest</th><th>best</th></tr></thead><tbody>${rows}</tbody></table>
<p>${view.attempts} attempt${view.attempts === 1 ? '' : 's'}; ${view.records.active} active learning record${view.records.active === 1 ? '' : 's'}${Object.keys(view.records.byKind).length ? ` (${escapeHtml(String(Object.entries(view.records.byKind).map(([kind, count]) => `${kind} ${count}`).join(', ')))})` : ''}.${view.reviewDue ? ` Review due: ${escapeHtml(String(view.reviewDue.join(', ') || 'none'))}.` : ''} Review failed: ${escapeHtml(String(view.reviewFailed.join(', ') || 'none'))}.</p></section>
<section data-block="timeline"><ol class="timeline">${timeline || '<li>No attempts yet.</li>'}</ol></section>
</body></html>
`;
}

function send(req: IncomingMessage, res: ServerResponse, status: number, body: ServedBody = '', type: string = 'text/plain; charset=utf-8', close: boolean = false) {
  const headers: OutgoingHttpHeaders = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' };
  if (close) {
    headers.Connection = 'close';
    res.on('finish', () => req.destroy()); // the body is never read, so drop the connection
  }
  res.writeHead(status, headers);
  res.end(body);
}

// The workspace's lessons and reference docs for navigation: id, title and served path, lessons in id
// order. GET / renders it as an HTML index; GET /lessons.json returns it so a lesson page can link to
// its neighbours. Spec 22 D6.6: `lines` is the PATH.md line count (null without PATH.md) and each lesson
// carries its PATH.md `line` number, its `shape` (data-shape) and the `project` that closes its group:
// the title of the first line at or after its own whose title starts `Project:` (each null when absent).
export function lessonIndex(ws: string): LessonIndex {
  return readLessonIndex(ws, (path) => readFileSync(join(ws, path), 'utf8'));
}

function readLessonIndex(ws: string, readPage: (path: string) => string | undefined): LessonIndex {
  const path = readPath(ws);
  const read = (dir: string, isLesson: boolean) => {
    const pagesDir = join(ws, dir);
    return listedPages(ws, pagesDir, (filename) => filename.endsWith(HTML_EXT) && (!isLesson || LESSON_ID_RE.test(lessonIdOf(filename))))
      .flatMap((filename) => {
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

// Issue 66: the workspace README.md as HTML for GET /: headings, paragraphs, - lists, pipe tables, fenced code,
// inline code and inline links. All source text goes through escapeHtml, so raw HTML shows as text. A link
// becomes an <a> only when its target is http:, https: or has no scheme (relative or #) and holds no control
// character (a browser drops a leading one, so \x01javascript: would run); any other stays text.
const INLINE_RE = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
const linkable = (href: string) => !/[\x00-\x1f\x7f]/.test(href) && (/^https?:/i.test(href) || !/^[a-z][a-z0-9+.-]*:/i.test(href));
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
const FENCE_RE = /^\s*```/;
const ITEM_RE = /^\s*-\s/;
const cells = (row: string, tag: 'th' | 'td') => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => `<${tag}>${mdInline(cell.trim())}</${tag}>`).join('');
export function markdownHtml(md: string): string {
  const lines = md.split(/\r?\n/);
  const out = [];
  let para: string[] = [];
  for (let lineIndex = 0, line; (line = lines[lineIndex]) !== undefined; lineIndex++) {
    const headingMatch = HEADING_RE.exec(line);
    const table = /^\s*\|/.test(line) && TABLE_SEP_RE.test(lines[lineIndex + 1] ?? '');
    if (line.trim() && !FENCE_RE.test(line) && !headingMatch && !ITEM_RE.test(line) && !table) { para.push(line.trim()); continue; }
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
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
    } else if (headingMatch) {
      const marks = /^#+/.exec(line)?.[0];
      const [, heading] = headingMatch;
      if (marks === undefined || heading === undefined) throw new Error('markdownHtml: expected heading marks and text');
      out.push(`<h${marks.length}>${mdInline(heading)}</h${marks.length}>`);
    } else if (ITEM_RE.test(line)) {
      out.push(`<ul>${run(ITEM_RE).map((itemLine) => `<li>${mdInline(itemLine.replace(ITEM_RE, '').trim())}</li>`).join('')}</ul>`);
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
function readmeText(ws: string) {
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
const indexItem = (entry: PageRow & { shape?: string | null }) => `<li><a href="${escapeHtml(entry.path)}">${escapeHtml(entry.title)}</a>${entry.shape ? ` <span class="lesson-shape">${escapeHtml(entry.shape)}</span>` : ''} <small>${escapeHtml(entry.id)}</small></li>`;
// D2: divider dividerNumber's page over withDividers' index, or null when there is none: the bar, the image, the group's title, its lessons.
export function dividerHtml(index: DividedIndex, dividerNumber: number, brand: Brand): string | null {
  const run = index.pages && lessonRuns(index.lessons).filter((group): group is LessonRun & { project: string } => group.project !== null)[dividerNumber - 1];
  if (!run) return null;
  if (!brand?.dividers) throw new Error('dividerHtml: expected brand dividers for a divider page');
  const title = escapeHtml(run.project);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml(index, `divider-${dividerNumber}`)}<figure class="brand-divider"><img src="${escapeHtml(brandUrl(brand.dividers.image))}" alt="${escapeHtml(brand.dividers.alt ?? '')}"></figure><h1>${title}</h1>
<section data-block="index"><ol class="lesson-index">${run.lessons.map(indexItem).join('')}</ol></section>
</body></html>
`;
}
// Spec 51 D5: with index.pages, each heading links to its divider page.
export function indexHtml(ws: string, { index = lessonIndex(ws), readme = readmeText(ws) }: IndexOptions = {}): string {
  const { lessons, reference } = index;
  const readmeHtml = readme === null ? '' : `<section data-block="readme">${markdownHtml(readme)}</section>\n`;
  let dividerNumber = 0;
  const heading = (project: string) => (index.pages ? `<h2><a href="/dividers/${++dividerNumber}.html">${escapeHtml(project)}</a></h2>` : `<h2>${escapeHtml(project)}</h2>`);
  const lessonHtml = lessonRuns(lessons).map((run) => `${run.project ? heading(run.project) : ''}<ol class="lesson-index">${run.lessons.map(indexItem).join('')}</ol>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Lessons</title><link rel="stylesheet" href="/assets/lesson.css"></head>
<body>${navHtml()}${readmeHtml}<h1>Lessons</h1>
<p class="reading-link"><a href="/assets/reading.html">How to read a lesson</a></p>
<section data-block="index">${lessonHtml || '<ol class="lesson-index"></ol>'}</section>
${reference.length ? `<section data-block="reference-index"><ul class="lesson-index">${reference.map(indexItem).join('')}</ul></section>` : ''}
</body></html>
`;
}

// Spec 48: `teach export`, a static copy of the workspace that works from file://. An exported page is the
// served page (serveFile, indexHtml) passed through exportPage; everything is built in memory and checked before
// the command writes a byte.
const PLUGIN_ASSETS = fileURLToPath(new URL('../../skills/research-teach/assets/', import.meta.url));
// D7: what an exported page says in place of FOLLOWUP and CONNECT_LEAD, and the README's How to take it body.
export const EXPORT_TEXT: { followup: string; connect: string; howToTake: string } = {
  followup: 'You can ask your instructor follow-up questions.',
  connect: 'Write your answer down, or send it to your instructor, in a few sentences:',
  howToTake: 'Open the lessons below in order. Your quiz answers are kept in this browser; use Export my results on the Progress page and send the file to your instructor.',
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
  if (/<script[^>]*quiz\.js/i.test(out)) out = out.replace(/<body\b[^>]*>/i, (bodyTag) => bodyTag + navHtml(index, id));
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
function exportReadme(text: string) {
  const lines = text.split(/\r?\n/);
  let start = -1, end = lines.length, fence = false;
  for (let i = 0, line; (line = lines[i]) !== undefined; i++) {
    if (FENCE_RE.test(line)) fence = !fence;
    if (fence || !/^#{1,2}\s/.test(line)) continue;
    if (start !== -1) { end = i; break; }
    if (/^##\s+(.+?)\s*#*\s*$/.exec(line)?.[1]?.toLowerCase() === README_SECTIONS[README_HOW_TO_TAKE_INDEX].toLowerCase()) start = i;
  }
  return start === -1 ? text : [...lines.slice(0, start + 1), '', EXPORT_TEXT.howToTake, '', ...lines.slice(end)].join('\n');
}

// Only descend into contained directories. A nested link is listed for serveFile to check as a file.
function walk(ws: string, root: string, rel: string, refused: string[]): string[] {
  const path = join(ws, rel);
  if (!isInsideWorkspaceFolder(ws, root, path)) { refused.push(rel); return []; }
  let ents;
  try { ents = readdirSync(path, { withFileTypes: true }); } catch { return []; }
  return ents.sort((left, right) => (left.name < right.name ? -1 : 1)).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return walk(ws, root, child, refused);
    if (!isInside(root, join(ws, child))) { refused.push(child); return []; }
    return [child];
  });
}
const urlOf = (relativePath: string) => '/' + relativePath.split('/').map(encodeURIComponent).join('/');
export function unservableLine(path: string): string {
  return `unservable ${escapePathControls(JSON.stringify(path))}`;
}

function unservableExport(paths: readonly string[]): Extract<ExportResult, { code: typeof EXIT_FAIL }> {
  return {
    code: EXIT_FAIL,
    lines: [...new Set(paths)].map(unservableLine),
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
const withCastText = (ws: string, pagePath: string, html: string) => html.replace(/<[a-z][a-z0-9]*\b[^>]*?\sdata-cast\s*=\s*(["'])(.*?)\1/gi, (match: string, _q: string, src: string) => {
  const target = imageTarget(ws, dirname(join(ws, pagePath)), src);
  if (!target.ok) return match;
  if (target.body === undefined) throw new Error('withCastText: expected the cast body');
  return `${match} data-cast-text="${escapeHtml(target.body.toString('utf8'))}"`;
});

// The files of the export (path under --out to content) and the lines to print, or code 1 and the refusals.
// `entries` is the vault manifest's; nothing is written here.
export function exportWorkspace(ws: string, { vaultPath, entries, skipUngated = false, env = process.env, now = new Date() }: ExportOptions): ExportResult {
  const key = workspaceKey(ws);
  const refused: string[] = [];
  const paths = STATIC_DIRS.flatMap((folder) => walk(ws, join(ws, folder), folder, refused));
  for (const name of ['PATH.md', 'README.md', 'GLOSSARY.md']) {
    const file = join(ws, name);
    try {
      if (lstatSync(file, { throwIfNoEntry: false }) && !isInside(ws, file)) refused.push(name);
    } catch { refused.push(name); }
  }
  if (refused.length) return unservableExport(refused);
  const gated = new Set(expandFiles(WORKSPACE_GATES.filter((pattern) => pattern.includes('/')), ws));
  const found = paths.filter((filePath) => serveFile(ws, urlOf(filePath), { bytes: false }).status === HTTP.ok);
  const notGated: string[] = [], pages: string[] = [], raw: string[] = [], ungated: string[] = [];
  for (const filePath of found) {
    // The plugin's copies go out, under any case of the name (a case-insensitive disk serves Quiz.js as quiz.js).
    if (['assets/quiz.js', 'assets/reading.html'].includes(filePath.toLowerCase())) continue;
    if (!/\.html?$/i.test(filePath)) raw.push(filePath);
    else if (!gated.has(join(ws, filePath))) notGated.push(filePath);
    else (hasVerdict(join(ws, filePath), vaultPath, ws) ? pages : ungated).push(filePath);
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
  for (const pagePath of pages) {
    const { body } = serveFile(ws, urlOf(pagePath), { titles, sourceHref });
    if (body === undefined) refused.push(pagePath);
    else files.set(pagePath, exportPage(withCastText(ws, pagePath, body.toString('utf8')), pagePath, ctx));
  }
  files.set('index.html', exportPage(indexHtml(ws, { index: ctx.index, readme: readme === null ? null : exportReadme(readme) }), 'index.html', ctx));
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
  if (refused.length) return unservableExport(refused);

  const byId = new Map<string, SourceEntry>(entries.map((entry) => [entry.id, entry]));
  const html = [...files].filter(([exportPath]) => /\.html?$/i.test(exportPath)).map(([pagePath, body]): [string, string] => {
    if (typeof body !== 'string') throw new Error('exportWorkspace: expected a rendered HTML page');
    return [pagePath, body];
  });
  const unknown = html.flatMap(([pagePath, pageHtml]) => extractCites(pageHtml).filter((id) => !byId.has(id)).map((id) => `unknown-source ${screenName(pagePath)}: ${screenText(id)}`));
  const ids = uniq(html.flatMap(([, pageHtml]) => extractCites(pageHtml))).filter((id) => byId.has(id)).sort();
  files.set('sources.html', exportPage(sourcesHtml(ids, byId), 'sources.html', ctx));
  const glossary: [string, string][] = glossaryBody === undefined ? [] : [['GLOSSARY.md', markdownText(glossaryBody.toString('utf8'))]];
  const mention = [...html.map(([pagePath, pageHtml]): [string, string] => [pagePath, pageText(pageHtml)]), ...glossary].flatMap(([scannedPath, prose]) => mentions(prose).map((sentence) => `mention ${screenName(scannedPath)}: ${screenText(sentence, WORKSPACE_TEXT_MAX)}`));
  // Two paths that differ only by case would be one file on a case-insensitive disk.
  const byCase = new Map<string, string>();
  const collide = [...files.keys()].flatMap((exportPath) => {
    const caseKey = exportPath.toLowerCase();
    const first = byCase.get(caseKey);
    if (first !== undefined) return [`case-collision ${screenName(first)}: ${screenName(exportPath)}`];
    byCase.set(caseKey, exportPath);
    return [];
  });
  // Spec 49 D8: a lab page needs a valid manifest, and no file of the copy may hold a declared env value.
  let manifest: Labs | null = null;
  try { ({ labs: manifest } = readLabs(ws)); } catch { /* refused below when a page has a lab section */ }
  const lab = manifest === null
    ? (html.some(([pagePath, pageHtml]) => pagePath.startsWith('lessons/') && lessonLab(pageHtml)) ? ['lab-manifest labs/labs.json: invalid; run teach lint'] : [])
    : secretHits([...files], manifest, env).map(([filePath, name]) => `secret ${screenName(filePath)}: ${name}`);
  const brandLine = brandProblems.length ? ['brand brand/brand.json: invalid; run teach lint'] : [];
  const lines = [...notGated.map((notGatedPath) => `not gated ${screenName(notGatedPath)}`), ...ungated.map((ungatedPath) => `${skipUngated ? 'skipped' : 'ungated'} ${screenName(ungatedPath)}`), ...mention, ...unknown, ...collide, ...lab, ...brandLine];
  const error = !skipUngated && ungated.length
    ? `teach export: ${ungated.length} page(s) have no PASS or MERIT for their current content; nothing written (--skip-ungated leaves them out)` : null;
  if (error || mention.length || unknown.length || collide.length || lab.length || brandLine.length) return { code: EXIT_FAIL, lines, error };
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) throw new Error('exportWorkspace: expected a cited entry');
    const url = entry.source_url;
    lines.push(`source ${screenText(id)} ${typeof url === 'string' && url ? screenText(url, WORKSPACE_TEXT_MAX) : '-'}`);
  }
  return { code: 0, lines, files };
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

// The body as text once it has all arrived; past `max` bytes, counted as they arrive, 403 and the connection dropped.
function readBody(req: IncomingMessage, res: ServerResponse, max: number, done: (text: string) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > max) {
      req.removeAllListeners('data').removeAllListeners('end').pause();
      return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
    }
    chunks.push(chunk);
  });
  req.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
}

function realWorkspaceLocation(workspaceDir: string) {
  try { return realpathSync.native(workspaceDir); } catch { return null; }
}

function postAttempt(req: IncomingMessage, res: ServerResponse, workspaceDir: string, workspaceRoot: string | null, origin: string, schema: TeachSchema | undefined, now: () => Date) {
  const type = req.headers['content-type'];
  const length = req.headers['content-length'];
  if (req.headers.origin !== origin || !/^application\/json(;\s*charset=utf-8)?$/i.test(String(type ?? '')) ||
      (length !== undefined && !(Number(length) <= ATTEMPT_BODY_MAX))) {
    return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
  }
  readBody(req, res, ATTEMPT_BODY_MAX, (text) => {
    let body;
    try { body = parseJson(text); } catch { return send(req, res, HTTP.badRequest, 'malformed JSON\n'); }
    if (!isRecord(body) || typeof body.lesson !== 'string' || !Array.isArray(body.answers)) {
      return send(req, res, HTTP.badRequest, 'body must be {"lesson": "<id>", "answers": [integers]}\n');
    }
    try {
      const at = now();
      if (!workspaceRoot || realWorkspaceLocation(workspaceDir) !== workspaceRoot) {
        return send(req, res, HTTP.internalServerError, '.: workspace location changed or cannot be resolved\n');
      }
      if (schema === undefined) throw new Error('postAttempt: expected a teach schema');
      const { id, score, total, wrong } = writeAttempt(workspaceDir, { lesson: body.lesson, answers: body.answers, now: at }, schema);
      send(req, res, HTTP.ok, JSON.stringify({ id, score, total, wrong }), 'application/json');
    } catch (caught) {
      // A malformed quiz or a failed write is the server's problem; nothing was written on a 400.
      const code = errorCode(caught);
      const clientError = code === 'INVALID_LESSON_ID' || code === 'LESSON_NOT_FOUND' || code === 'INVALID_ANSWERS';
      const message = isRecord(caught) ? caught.message : undefined;
      send(req, res, clientError ? HTTP.badRequest : HTTP.internalServerError, `${message}\n`);
    }
  });
}

// Plan 2026-11-18 browser terminal D3: the largest /term/ POST body, and the refusal without the cookie.
const TERM_BODY_MAX = 65536;
const NO_TERM_COOKIE = 'no terminal cookie; open the address teach serve printed\n';
// D5: GET /terminal/<file> sends these files of the plugin's terminal folder, with their types, and nothing else.
const TERMINAL_DIR = fileURLToPath(new URL('../../skills/research-teach/terminal/', import.meta.url));
const TERMINAL_FILES: Record<string, string | undefined> = {
  'terminal.mjs': CONTENT_TYPES['.js'], 'xterm.mjs': CONTENT_TYPES['.js'], 'addon-fit.mjs': CONTENT_TYPES['.js'],
  'terminal.css': CONTENT_TYPES['.css'], 'xterm.css': CONTENT_TYPES['.css'],
  'LICENSE-xterm': 'text/plain; charset=utf-8', 'LICENSE-addon-fit': 'text/plain; charset=utf-8',
};
// D4: the terminal page: the lesson in a frame on the left, the terminal on the right under the workspace folder's name.
const termPage = (ws: string, id: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${id}: terminal</title>
<link rel="stylesheet" href="/terminal/xterm.css">
<link rel="stylesheet" href="/terminal/terminal.css">
<script type="module" src="/terminal/terminal.mjs"></script>
</head><body>
<div class="term-lesson"><iframe src="/lessons/${id}.html" title="Lesson ${id}"></iframe></div>
<section class="term-pane" aria-label="Terminal"><p class="term-folder">${escapeHtml(basename(ws))}</p><div class="term-screen"></div></section>
</body></html>
`;

export function terminalLessonPage(ws: string, id: string | undefined): string | null {
  if (!id || !LESSON_ID_RE.test(id)) return null;
  try {
    const file = lessonFile(ws, id);
    if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    closeSync(openSync(file, 'r'));
    return termPage(ws, id);
  } catch { return null; }
}

// Spec 49 D4: equal strings, compared in constant time once their byte lengths match.
const same = (left: unknown, right: unknown) => {
  const leftBytes = Buffer.from(String(left)), rightBytes = Buffer.from(String(right));
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

function serverPort(server: Server) {
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('serverPort: expected a TCP listener address');
  return address.port;
}

// `teach serve` (spec 12 "Serving and recording"). Order matters: Host before anything;
// for POST, Origin, Content-Type and Content-Length before a byte of the body is read.
// Spec 49 D4, under teach serve --labs only (`labs`). `openToken` is the lab address value, 64 hex characters, which the
// caller prints; every GET /labs/open?t=<openToken> for the life of the server sets the lab cookie to one session value, made at
// the first. Under labs every response forbids framing. `env` is the
// environment check 11 reads, the scripts' environment comes from and redaction takes its values from; `log` gets one
// line per lab request that passes check 5; `limits` replaces labs.mjs's STOP_GRACE, KILL_WAIT, CHECK_TIMEOUT or
// LAB_OUTPUT_MAX. openToken and the session value are never written to a page, a response body or a log line. Under labs
// the result includes stopLabs (the Stop sequence on every running group) and killLabs (SIGKILL to each) for the
// caller's signal and exit handlers.
// Plan 2026-11-18 browser terminal D1 to D3, under teach serve --terminal only (`terminal`): openToken, the lab address and the
// cookie as under labs; the three /term/ routes on one shell (terminal.mjs), started as `python` running `shell` from
// the workspace root; framing only by a page of this server. The result includes stopShell and killShell.
export function createServer(workspaceDir: string, { schema, now = () => new Date(), titles = {}, labs = false, terminal = false, openToken, env = process.env, log = () => {}, limits,
  shell = env.SHELL ? [env.SHELL, '-l'] : ['/bin/bash', '-l'], python = 'python3' }: ServeOptions = {}): ServeResult {
  const ws = resolve(workspaceDir);
  const workspaceRoot = realWorkspaceLocation(ws);
  const clock = typeof now === 'function' ? now : () => now;
  if ((labs || terminal) && !/^[0-9a-f]{64}$/.test(openToken ?? '')) throw new Error('teach serve --labs or --terminal needs a lab address value of 64 hex characters');
  let session: string | null = null;
  const runner = labs ? labRunner(ws, { env, log, limits }) : null;
  const term = terminal ? shellTerminal(ws, { shell, python, env }) : null;
  const hasCookie = (req: IncomingMessage, port: number) => session !== null && String(req.headers.cookie ?? '').split(';').some((cookiePair) => {
    const i = cookiePair.indexOf('=');
    return i !== -1 && cookiePair.slice(0, i).trim() === labCookie(port) && same(cookiePair.slice(i + 1).trim(), session);
  });
  // A wrong or missing t is 403 and sets no cookie; next is used only when it is /lessons/<lesson id>.html, or under
  // terminal /term/lessons/<lesson id>.html.
  const openLabs = (req: IncomingMessage, res: ServerResponse, port: number) => {
    if (req.method !== 'GET') return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n');
    const url = req.url;
    if (url === undefined) throw new Error('openLabs: expected the HTTP request URL');
    const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
    const ts = query.getAll('t');
    if (ts.length !== 1 || !same(ts[0], openToken)) return send(req, res, HTTP.forbidden, 'forbidden\n');
    session ??= randomBytes(LAB_SESSION_BYTES).toString('hex');
    const next = query.get('next') ?? '';
    const [, termPage, lesson] = /^(\/term)?\/lessons\/([^/]+)\.html$/.exec(next) ?? [];
    res.writeHead(HTTP.seeOther, {
      Location: lesson && LESSON_ID_RE.test(lesson) && (terminal || !termPage) ? next : '/',
      'Set-Cookie': `${labCookie(port)}=${session}; HttpOnly; SameSite=Strict; Path=/`,
      'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    });
    res.end();
  };
  // Checks 3 and 4 of a lab POST, in order, before a byte of the body is read: true when it was refused.
  const refusePost = (req: IncomingMessage, res: ServerResponse, port: number, max: number, noCookie: string) => {
    const type = req.headers['content-type'];
    const length = req.headers['content-length'];
    if (req.headers.origin !== `http://127.0.0.1:${port}` || !/^application\/json(;\s*charset=utf-8)?$/i.test(String(type ?? '')) ||
        (length !== undefined && !(Number(length) <= max))) {
      send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
      return true;
    }
    if (!hasCookie(req, port)) {
      send(req, res, HTTP.forbidden, noCookie, undefined, true);
      return true;
    }
    return false;
  };
  // Checks 3 to 5 of a lab POST (1 and 2 are the caller's); then the runner's checks 6 to 13 and the action.
  const postLab = (runner: Runner, req: IncomingMessage, res: ServerResponse, action: Parameters<Runner['post']>[0], port: number) => {
    if (refusePost(req, res, port, LAB_BODY_MAX, 'no lab cookie; open the lab address teach serve printed\n')) return;
    readBody(req, res, LAB_BODY_MAX, (text) => {
      let body = null;
      try { body = parseJson(text); } catch { /* the 400 below */ }
      if (!keysAre(body, ['lab']) || typeof body.lab !== 'string' || !LAB_ID_RE.test(body.lab)) return send(req, res, HTTP.badRequest, 'body must be {"lab": "<id>"}\n');
      const refused = runner.post(action, body.lab, res);
      if (!refused) return;
      log(`lab ${body.lab} ${action}: ${refused[0]} ${refused[1]}`);
      send(req, res, refused[0], `${refused[1]}\n`);
    });
  };
  // D3: POST /term/input and /term/resize, with the lab POST checks, then their body.
  const postTerm = (term: Terminal, req: IncomingMessage, res: ServerResponse, route: unknown, port: number) => {
    if (refusePost(req, res, port, TERM_BODY_MAX, NO_TERM_COOKIE)) return;
    readBody(req, res, TERM_BODY_MAX, (text) => {
      let body = null;
      try { body = parseJson(text); } catch { /* the 400 below */ }
      if (route === 'input') {
        if (!keysAre(body, ['data']) || typeof body.data !== 'string') return send(req, res, HTTP.badRequest, 'body must be {"data": "<text>"}\n');
        const accepted = term.input(body.data);
        if (accepted === 'full') return send(req, res, HTTP.serviceUnavailable, 'terminal input not accepted: the shell is not reading\n');
        return accepted ? send(req, res, HTTP.ok, 'ok\n') : send(req, res, HTTP.conflict, 'terminal not running\n');
      }
      if (!keysAre(body, ['rows', 'cols']) || !isIntegerInRange(body.rows, 1, TERMINAL_ROWS_MAX) || !isIntegerInRange(body.cols, 1, TERMINAL_COLS_MAX)) {
        return send(req, res, HTTP.badRequest, `body must be {"rows": <1 to ${TERMINAL_ROWS_MAX}>, "cols": <1 to ${TERMINAL_COLS_MAX}>}\n`);
      }
      term.resize(body.rows, body.cols);
      send(req, res, HTTP.ok, 'ok\n');
    });
  };
  // requireHostHeader off: a missing Host gets our 403, not node:http's own 400.
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    const port = serverPort(server);
    const base = `127.0.0.1:${port}`;
    if (terminal) { // plan 2026-11-18 D1: only a page of this server may frame one, for the terminal page
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    } else if (labs) { // spec 49 D4: no page of a --labs server can be framed, so none can be clicked through a frame
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    }
    const isBodyless = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host !== base) return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, !isBodyless);
    const url = req.url;
    if (url === undefined) throw new Error('createServer: expected the HTTP request URL');
    const query = url.indexOf('?');
    const path = query === -1 ? url : url.slice(0, query);
    if (req.method === 'POST') {
      if (path === '/attempt') return postAttempt(req, res, ws, workspaceRoot, `http://${base}`, schema, clock);
      const name = /^\/lab\/([a-z]+)$/.exec(path)?.[1];
      const action = LAB_ACTIONS.find((labAction) => labAction === name);
      if (runner && action) return postLab(runner, req, res, action, port);
      const routes: Record<string, unknown> = { '/term/input': 'input', '/term/resize': 'resize' };
      const route = routes[path];
      if (term && route) return postTerm(term, req, res, route, port);
      return send(req, res, HTTP.notFound, 'not found\n', undefined, true);
    }
    if (!isBodyless) return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n', undefined, true);
    if ((labs || terminal) && path === '/labs/open') return openLabs(req, res, port);
    if (term && path === '/term/stream') {
      if (req.method !== 'GET') return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n');
      return hasCookie(req, port) ? term.stream(res) : send(req, res, HTTP.forbidden, NO_TERM_COOKIE);
    }
    if (terminal && path.startsWith('/term/lessons/')) {
      if (!hasCookie(req, port)) return send(req, res, HTTP.forbidden, NO_TERM_COOKIE);
      const id = /^\/term\/lessons\/([^/]+)\.html$/.exec(path)?.[1];
      const page = terminalLessonPage(ws, id);
      return page === null ? send(req, res, HTTP.notFound, 'not found\n') : send(req, res, HTTP.ok, page, 'text/html; charset=utf-8');
    }
    if (terminal && path.startsWith('/terminal/')) {
      const name = path.slice('/terminal/'.length);
      return Object.hasOwn(TERMINAL_FILES, name) ? send(req, res, HTTP.ok, readFileSync(join(TERMINAL_DIR, name)), TERMINAL_FILES[name]) : send(req, res, HTTP.notFound, 'not found\n');
    }
    // Spec 50 D4: every HTML reply carries the brand, read on each request; with none, or an invalid one, the page as it is.
    const branded = (html: string) => {
      const { brand } = readBrand(ws);
      return withBrand(html, brand, { position: brand && lessonPosition(lessonIndex(ws), path), year: clock().getFullYear() });
    };
    // Spec 51 D4: with the brand's dividers, /lessons.json's lessons is the reading order, divider pages included.
    const divided = () => { const { brand } = readBrand(ws); return { brand, index: withDividers(lessonIndex(ws), brand) }; };
    if (path === '/') return send(req, res, HTTP.ok, branded(indexHtml(ws, { index: divided().index })), 'text/html; charset=utf-8');
    if (path === '/lessons.json') {
      const { pages, ...index } = divided().index;
      return send(req, res, HTTP.ok, JSON.stringify(pages ? { ...index, lessons: pages } : index), 'application/json');
    }
    if (path === '/progress') return send(req, res, HTTP.ok, branded(progressHtml(progress(ws, { now: clock() }))), 'text/html; charset=utf-8');
    if (path === '/progress.json') return send(req, res, HTTP.ok, JSON.stringify(progress(ws, { now: clock() })), 'application/json');
    const dividerNumber = /^\/dividers\/([1-9]\d*)\.html$/.exec(path)?.[1];
    const brandedIndex = dividerNumber && divided();
    const divider = brandedIndex && dividerHtml(brandedIndex.index, Number(dividerNumber), brandedIndex.brand);
    if (divider) return send(req, res, HTTP.ok, branded(divider), 'text/html; charset=utf-8');
    const served = serveFile(ws, path, { titles, lab: labs ? (hasCookie(req, port) ? 'live' : 'open') : undefined });
    if (served.status !== HTTP.ok) return send(req, res, served.status, served.status === HTTP.badRequest ? 'bad request\n' : 'not found\n');
    if (served.type === undefined) throw new Error('createServer: expected the type of a served file');
    const body = served.body;
    send(req, res, HTTP.ok, served.type.startsWith('text/html') ? branded(body.toString('utf8')) : body, served.type); // HEAD: node:http drops the body itself
  });
  return { server, stopLabs: runner?.stopAll, killLabs: runner?.killAll, stopShell: term?.stopShell, killShell: term?.killShell };
}
