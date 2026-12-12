// Issue 79 D3, D4: the run of a checked task's checker for `teach check`, the checker's output
// read against the requirements file, and the lines `teach check` prints. The checker is started here, not by labs.mjs's launch,
// which needs a pin (R12). D8: a certification run's start, end and cancel.
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { writeAtomic } from './fsutil.ts';
import { sha256Hex } from './hash.ts';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { parseFrontmatter } from './frontmatter.ts';
import { CHECKER_VERSION, LAB_TEXT_BAD_RE, LAB_OUTPUT_MAX, STOP_GRACE, KILL_WAIT, EXITED_GROUP_PIPE_CLOSE_DELAY_MS, stopGroup } from './labs.ts';
import { isFormat2, LESSON_ID_RE, HTML_EXT, LESSON_NUMBER_DIGITS, lessonIdOf } from './lesson-format.ts';
import { idTimestamp, nextAttemptId, writeAttempt, missionPrefs } from './teach.ts';
import { show } from './escape.ts';
import { assertInsideWorkspaceFolder, isInside, VAULT_PATH_OUTSIDE } from './containment.ts';
import { errorCode, isRecord, isIntegerInRange, parseJson } from './unknowns.ts';
import { EXIT_OK, EXIT_ERROR } from './exit-codes.ts';
import { MS_PER_MINUTE, MS_PER_SECOND } from './time.ts';
import { MIB } from './units.ts';
import { readRequirements, requirementShape, TASK_SCRIPTS } from './task-requirements.ts';
import type { Requirement } from './task-requirements.ts';

const CERTIFICATION_MINUTES_MAX = 1440;
const PERCENT_FULL = 100;

type Problem = { problem: string };
type ParsedCheck = { passed: string[]; failed: { id: string; hint: string; diagnosis?: string }[]; unreached: string[] };
type ChildStatus = number | string | null;
type CheckerOutput = { code: ChildStatus; stdout: string; stderr?: string };
type GroupResult = (CheckerOutput & { stderr: string }) | Problem;
type SetupResult = { code: ChildStatus; problem?: undefined } | { problem: string; code?: undefined };
type TaskSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
type SignalHandler = () => void;
type SignalSource = {
  on: (signal: TaskSignal, handler: SignalHandler) => void;
  off: (signal: TaskSignal, handler: SignalHandler) => void;
};
type RunEnvironment = { env: NodeJS.ProcessEnv; signals: SignalSource };
type Limits = Partial<Parameters<typeof stopGroup>[1] & { OUTPUT_MAX: number }>;
type ProcessOptions = Partial<RunEnvironment> & { limits?: Limits };
type CheckerOptions = ProcessOptions & { timeoutMs: number };
type GroupOptions = RunEnvironment & { limits: Limits; timeoutMs: number | null; inherit?: boolean };
type CheckedTask = { requirements: Requirement[]; parsed: ParsedCheck };
type CheckOptions = {
  err: LineWriter;
  env?: NodeJS.ProcessEnv;
  runner?: (ws: string, lessonNumber: string, options: RunEnvironment & { timeoutMs: number }) =>
    CheckerOutput | Problem | Promise<CheckerOutput | Problem>;
  signals?: SignalSource;
};
type Attempt = { total: number; wrong: number[]; records: string[]; tested: string[] };
type CheckedAttempt = Attempt & { passed: string[]; failed: string[]; unreached: string[]; certification?: string };
type AnsweredAttempt = Attempt & { answered: string[] };
type LessonResult = { lesson: string; problem?: undefined } | { lesson?: undefined; problem: string };
type RunKey = { id: string; started: unknown };
type RunState = { id: string; started: string | null; tasks: string[]; minutes: number | null; pass: number | null; hints: boolean };
type RunResult =
  | { state?: undefined; problem?: undefined }
  | { state: RunState; problem?: undefined }
  | { state?: undefined; problem: string };
type RunOptions = { minutes: unknown; pass: unknown; hints: boolean };
type LineWriter = (line: string) => void;
type RunWriters = { out: LineWriter; err: LineWriter };
type RunIO = RunWriters & Partial<RunEnvironment> & { now: () => Date };
type StartIO = RunIO & {
  setup?: (ws: string, lessonNumber: string, options: RunEnvironment) => SetupResult | Promise<SetupResult>;
};
type EndIO = RunIO & {
  checker?: (ws: string, lessonNumber: string, env: NodeJS.ProcessEnv, signals: SignalSource) =>
    CheckedTask | Problem | Promise<CheckedTask | Problem>;
};
type GradedTask = CheckedTask & { nnnn: string; lesson: string };

// The checker's standard output, its ok and FAIL lines (LF or CRLF), read against the requirements:
// { passed, failed: { id, hint }[], unreached }, each in file order, or { problem } for an exit code other than 0 and 1, an id the file does not hold or printed twice, a hint
// with a LAB_TEXT_BAD_RE character, exit 0 without ok for every id, or exit 1 with no FAIL line. Other lines are ignored.
export function parseChecker(requirements: readonly Pick<Requirement, 'id'>[], { code, stdout }: Pick<CheckerOutput, 'code' | 'stdout'>, checkerVersion = 1): ParsedCheck | Problem {
  if (checkerVersion === CHECKER_VERSION) return parseDiagnosticChecker(requirements, { code, stdout });
  if (code !== 0 && code !== 1) return { problem: `check.sh exited ${code}` };
  const ids = requirements.map((requirement: Pick<Requirement, 'id'>) => requirement.id);
  const seen = new Map<string, string | null>(); // id -> null for ok, the hint for FAIL
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^ok (\S+)$/.exec(line) ?? /^FAIL (\S+?): (.+)$/s.exec(line);
    if (!match) {
      // A line that starts with ok or FAIL, in any case, and a requirement's id, in neither form: a checker bug.
      const [first, second] = line.trim().split(/[\s:]+/);
      if (first !== undefined && second !== undefined && /^(ok|fail)$/i.test(first) && ids.includes(second)) return { problem: `check.sh printed ${show(line.trim())}, which is not of the form ok <id> or FAIL <id>: <hint>` };
      continue;
    }
    const [, id, hint = null] = match;
    if (id === undefined) throw new Error('parseChecker: expected a captured requirement id');
    if (!ids.includes(id)) return { problem: `check.sh printed ${show(id)}, which requirements.json does not hold` };
    if (seen.has(id)) return { problem: `check.sh printed ${id} twice` };
    if (hint !== null && LAB_TEXT_BAD_RE.test(hint)) return { problem: `check.sh printed a hint for ${id} with a control, line-separator or bidi character` };
    seen.set(id, hint);
  }
  const passed = ids.filter((id: string) => seen.get(id) === null);
  const failed = ids.flatMap((id: string) => {
    const hint = seen.get(id);
    return typeof hint === 'string' ? [{ id, hint }] : [];
  });
  if (code === 0 && passed.length !== ids.length) return { problem: 'check.sh exited 0 without ok for every requirement' };
  if (code === 1 && !failed.length) return { problem: 'check.sh exited 1 with no FAIL line' };
  return { passed, failed, unreached: ids.filter((id: string) => !seen.has(id)) };
}

export { CHECKER_VERSION } from './labs.ts';

function parseDiagnosticChecker(requirements: readonly Pick<Requirement, 'id'>[], { code, stdout }: Pick<CheckerOutput, 'code' | 'stdout'>): ParsedCheck | Problem {
  const invalid = (): Problem => ({ problem: 'CHECKER_OUTPUT_INVALID: checker results do not match protocol 2' });
  if (code !== 0 && code !== 1) return invalid();
  const ids = requirements.map(requirement => requirement.id);
  const seen = new Map<string, { diagnosis: string; hint: string } | null>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^ok (\S+)$/.exec(line) ?? /^FAIL (\S+): (.+)$/.exec(line);
    if (!match) {
      if (/^\s*(?:ok|FAIL)\b/i.test(line)) return invalid();
      continue;
    }
    const [, id, failure] = match;
    if (id === undefined || !ids.includes(id) || seen.has(id)) return invalid();
    if (failure === undefined) { seen.set(id, null); continue; }
    let value: unknown;
    try { value = parseJson(failure); } catch { return invalid(); }
    if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'diagnosis,hint' ||
        typeof value.diagnosis !== 'string' || !value.diagnosis.trim() || typeof value.hint !== 'string' ||
        LAB_TEXT_BAD_RE.test(value.diagnosis) || LAB_TEXT_BAD_RE.test(value.hint)) return invalid();
    seen.set(id, { diagnosis: value.diagnosis, hint: value.hint });
  }
  const passed = ids.filter(id => seen.get(id) === null);
  const failed = ids.flatMap(id => { const failure = seen.get(id); return failure ? [{ id, ...failure }] : []; });
  if ((code === 0 && passed.length !== ids.length) || (code === 1 && !failed.length)) return invalid();
  return { passed, failed, unreached: ids.filter(id => !seen.has(id)) };
}

// Captures are authored by running wrong work, never by lint. One file covers all requirements.
export function checkerEvidenceProblem(ws: string, checker: string, requirements: readonly Pick<Requirement, 'id'>[], capture: string): string | null {
  const problem = 'provide current hashed failure captures with a diagnosis for every requirement';
  try {
    if (!isInside(ws, checker) || !isInside(ws, capture) || !lstatSync(checker).isFile() || !lstatSync(capture).isFile()) return problem;
    const doc = parseJson(readFileSync(capture, 'utf8'));
    if (!isRecord(doc) || doc.checkerSha256 !== sha256Hex(readFileSync(checker)) || !Array.isArray(doc.runs)) return problem;
    const failures = new Set<string>();
    for (const run of doc.runs) {
      if (!isRecord(run) || run.code !== 1 || typeof run.stdout !== 'string') return problem;
      const parsed = parseChecker(requirements, { code: run.code, stdout: run.stdout }, CHECKER_VERSION);
      if ('problem' in parsed) return problem;
      for (const failure of parsed.failed) failures.add(failure.id);
    }
    return requirements.length && requirements.every(requirement => failures.has(requirement.id)) ? null : problem;
  } catch { return problem; }
}

export function taskDiagnosisProblem(ws: string, lessonNumber: string): string | null {
  const checker = join(ws, 'evidence', lessonNumber, 'check.sh');
  if (!existsSync(checker)) return null;
  const metadata = readRequirements(ws, lessonNumber);
  return metadata.checkerVersion !== CHECKER_VERSION || metadata.problems.length ? 'declare checkerVersion: 2 with valid requirements and capture diagnostic failures' :
    checkerEvidenceProblem(ws, checker, metadata.requirements.filter(requirementShape), join(ws, 'evidence', lessonNumber, 'checker-failures.json'));
}

// D4: evidence/NNNN/check.sh by its absolute path, no shell, from the workspace root, leading its own process group,
// with `env`. At most OUTPUT_MAX bytes of output are kept. Its group gets the Stop sequence at the timeout, at the
// output cap, when the leader exits, and on SIGINT, SIGTERM or SIGHUP. Resolves after close with { code, stdout,
// stderr } (code is the signal name when a signal ended it), or { problem }.
export const runChecker = (ws: string, lessonNumber: string, options?: CheckerOptions | null): Promise<GroupResult> => {
  if (!options?.signals) throw new Error('runChecker: expected a signal source');
  const { timeoutMs, env = process.env, limits = {}, signals } = options;
  return runGroup(ws, lessonNumber, 'check.sh', { timeoutMs, env, limits, signals });
};

// D8: evidence/NNNN/setup.sh the same way, with no timeout and its output straight to the terminal. Only SIGINT,
// SIGTERM and SIGHUP stop its group: what it leaves running in the background when it exits (a port-forward) stays, as
// when the learner runs it by hand. Resolves with { code } or { problem }.
export const runSetup = (ws: string, lessonNumber: string, options?: ProcessOptions | null): Promise<SetupResult> => {
  if (!options?.signals) throw new Error('runSetup: expected a signal source');
  const { env = process.env, limits = {}, signals } = options;
  return runGroup(ws, lessonNumber, 'setup.sh', { timeoutMs: null, env, limits, signals, inherit: true });
};

function runGroup(ws: string, lessonNumber: string, name: 'check.sh' | 'setup.sh', { timeoutMs, env, limits, signals, inherit = false }: GroupOptions): Promise<GroupResult> {
  const effectiveLimits = { STOP_GRACE, KILL_WAIT, OUTPUT_MAX: LAB_OUTPUT_MAX, ...limits };
  const cannot = (cause: unknown) => ({ problem: `${name} could not start (${errorCode(cause) ?? (isRecord(cause) ? cause.code ?? cause.message : undefined)})` });
  let child: ReturnType<typeof spawn>;
  let group: number | undefined;
  let size = 0, why: string | null = null, code: ChildStatus = null, stopping: Promise<boolean> | null = null;
  const stop = (pgid: number, reason: string | null) => { why ??= reason; return (stopping ??= stopGroup(pgid, effectiveLimits)); };
  const signalNames: TaskSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const onSignal = signalNames.map((sig: TaskSignal): [TaskSignal, SignalHandler] => [sig, () => {
    why ??= `stopped by ${sig}`;
    if (group !== undefined) stop(group, why);
  }]);
  for (const [sig, handler] of onSignal) signals.on(sig, handler);
  try {
    child = spawn(join(ws, 'evidence', lessonNumber, name), [], { cwd: ws, env, shell: false, detached: true, stdio: ['ignore', inherit ? 'inherit' : 'pipe', inherit ? 'inherit' : 'pipe'] });
  } catch (caught) {
    for (const [sig, handler] of onSignal) signals.off(sig, handler);
    return Promise.resolve(cannot(caught));
  }
  // A file that cannot be executed (EACCES, ENOENT) gives no pid and an error event.
  const pgid = child.pid;
  if (pgid === undefined) {
    for (const [sig, handler] of onSignal) signals.off(sig, handler);
    return new Promise((done: (result: Problem) => void) => child.once('error', (spawnError: Error) => done(cannot(spawnError))));
  }
  group = pgid;
  if (why !== null) stop(pgid, why);
  return new Promise((done: (result: GroupResult) => void) => {
    const out: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
    const timer = timeoutMs === null ? null : setTimeout(() => stop(pgid, `ran past ${timeoutMs / MS_PER_SECOND} seconds`), timeoutMs);
    if (!inherit) {
      const streams: ('stdout' | 'stderr')[] = ['stdout', 'stderr'];
      for (const streamName of streams) {
        const stream = child[streamName];
        if (!stream) throw new Error(`runGroup: expected a pipe for ${streamName}`);
        stream.on('data', (chunk: Buffer) => {
          if (why) return;
          if ((size += chunk.length) > effectiveLimits.OUTPUT_MAX) stop(pgid, `output past ${LAB_OUTPUT_MAX / MIB} MiB`);
          else out[streamName].push(chunk);
        });
      }
    }
    child.on('exit', (exitCode: number | null, sig: NodeJS.Signals | null) => {
      if (timer !== null) clearTimeout(timer);
      code = exitCode ?? sig;
      if (inherit) return; // a setup's background processes stay (runSetup)
      // The rest of the group goes too; a process that left the group can hold a pipe open, so stop waiting for close.
      stop(pgid, null).then(() => setTimeout(() => [child.stdout, child.stderr].forEach((pipe: typeof child.stdout) => pipe?.destroy()), EXITED_GROUP_PIPE_CLOSE_DELAY_MS).unref());
    });
    child.on('close', async () => {
      if (timer !== null) clearTimeout(timer);
      await stopping;
      for (const [sig, handler] of onSignal) signals.off(sig, handler);
      done(why ? { problem: why } : { code, stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8') });
    });
  });
}

// D5: the `task` object writeAttempt stores for a check. `tested` holds each record for which the run reached every
// requirement that names it, `records` those of them with such a requirement failed; `wrong` holds the positions not ok.
const recordsOf = (requirements: readonly Pick<Requirement, 'records'>[]) => [...new Set(requirements.flatMap((requirement: Pick<Requirement, 'records'>) => requirement.records))];
export function checkAttempt(requirements: readonly Pick<Requirement, 'id' | 'records' | 'procedures'>[], parsed: ParsedCheck, certification: string | null = null): CheckedAttempt {
  const failed = parsed.failed.map((failure: ParsedCheck['failed'][number]) => failure.id);
  const naming = (rec: string) => requirements.filter((requirement: Pick<Requirement, 'id' | 'records'>) => requirement.records.includes(rec));
  const tested = recordsOf(requirements).filter((rec: string) => naming(rec).every((requirement: Pick<Requirement, 'id'>) => !parsed.unreached.includes(requirement.id)));
  return {
    total: requirements.length,
    wrong: requirements.flatMap((requirement: Pick<Requirement, 'id'>, i: number) => (parsed.passed.includes(requirement.id) ? [] : [i])),
    records: tested.filter((rec: string) => naming(rec).some((requirement: Pick<Requirement, 'id'>) => failed.includes(requirement.id))),
    passed: parsed.passed, failed, unreached: parsed.unreached, tested,
    ...(requirements.some(requirement => requirement.procedures !== undefined) ? {
      procedures: [...new Set(requirements.flatMap(requirement => requirement.procedures ?? []))].filter(procedure =>
        requirements.filter(requirement => requirement.procedures?.includes(procedure)).every(requirement => parsed.passed.includes(requirement.id))),
    } : {}),
    ...(certification ? { certification } : {}),
  };
}

// D5: the `task` object for an answer to `ids` (`['all']` for every id), in file order; every record an answered
// requirement names is tested and failed. Throws on an id the file does not hold.
export function answeredAttempt(requirements: readonly Pick<Requirement, 'id' | 'records'>[], ids: readonly string[]): AnsweredAttempt {
  const all = requirements.map((requirement: Pick<Requirement, 'id'>) => requirement.id);
  const unknown = ids.filter((id: string) => id !== 'all' && !all.includes(id));
  if (unknown.length) throw new Error(`no requirement ${unknown.map(show).join(', ')} in requirements.json`);
  if (!ids.length) throw new Error('no requirement id given');
  const answered = requirements.filter((requirement: Pick<Requirement, 'id'>) => ids.includes('all') || ids.includes(requirement.id));
  const recs = recordsOf(answered);
  return { total: answered.length, wrong: answered.map((_: Pick<Requirement, 'id' | 'records'>, i: number) => i), records: recs, tested: recs, answered: answered.map((requirement: Pick<Requirement, 'id'>) => requirement.id) };
}

// D4's lines, one requirement after another in file order; with `hints` false and a failure, a last line on how to ask,
// unless `ask` is false (D8: hints held back in a certification run).
export function reportLines(requirements: readonly Pick<Requirement, 'id' | 'text' | 'read'>[], parsed: Pick<ParsedCheck, 'passed' | 'failed'>, { hints, n: lessonNumber, ask = true }: { hints: boolean; n: number; ask?: boolean }): string[] {
  const failed = new Map(parsed.failed.map((failure: ParsedCheck['failed'][number]) => [failure.id, failure]));
  const lines = requirements.flatMap((requirement: Pick<Requirement, 'id' | 'text' | 'read'>) => (parsed.passed.includes(requirement.id) ? [`ok ${requirement.id}: ${requirement.text}`]
    : failed.has(requirement.id) ? [`FAIL ${requirement.id}: ${requirement.text}`, ...(failed.get(requirement.id)?.diagnosis ? [`  diagnosis: ${failed.get(requirement.id)?.diagnosis}`] : []), ...(hints && failed.get(requirement.id)?.hint ? [`  hint: ${failed.get(requirement.id)?.hint}`] : []), `  read: ${requirement.read}`]
      : [`not reached ${requirement.id}: ${requirement.text}`]));
  if (!hints && ask && failed.size) lines.push(`hints: ./check --hints ${lessonNumber}`);
  return lines;
}

// The one lessons/NNNN-*.html of a task: { lesson } (its id) or { problem }.
export function taskLesson(ws: string, lessonNumber: string): LessonResult {
  const dir = join(ws, 'lessons');
  const files = existsSync(dir) ? readdirSync(dir).filter((lessonFile: string) => lessonFile.endsWith(HTML_EXT) && lessonFile.startsWith(`${lessonNumber}-`) && LESSON_ID_RE.test(lessonIdOf(lessonFile))) : [];
  const [file, second] = files;
  return file !== undefined && second === undefined ? { lesson: lessonIdOf(file) } : { problem: `${file === undefined ? 'no' : 'more than one'} lessons/${lessonNumber}-*.html` };
}

// One run of a task's checker read against its file: { requirements, parsed } or { problem }; a problem with the
// checker's output carries its last non-empty stderr line.
export async function checkTask(ws: string, lessonNumber: string, options?: CheckOptions | null): Promise<CheckedTask | Problem> {
  if (!options?.signals) throw new Error('checkTask: expected a signal source');
  const { err, env = process.env, runner = runChecker, signals } = options;
  const { timeout, requirements, problems, checkerVersion } = readRequirements(ws, lessonNumber);
  const [problem] = problems;
  if (problem !== undefined) return { problem };
  if (!requirements.every(requirementShape)) throw new Error('checkTask: expected validated requirements');
  try { err(`check: evidence/${lessonNumber}/check.sh`); } catch { /* The announcement is best effort. */ }
  const run = await runner(ws, lessonNumber, { timeoutMs: timeout * MS_PER_SECOND, env, signals });
  if ('problem' in run) return run;
  const lesson = taskLesson(ws, lessonNumber).lesson;
  const format2 = lesson !== undefined && isFormat2(readFileSync(join(ws, 'lessons', `${lesson}.html`), 'utf8'));
  const parsed = parseChecker(requirements, run, format2 ? CHECKER_VERSION : checkerVersion);
  if (!('problem' in parsed)) return { requirements, parsed };
  if (format2 || checkerVersion === CHECKER_VERSION) return parsed;
  const { stderr = '' } = run;
  const last = stderr.split('\n').map((line: string) => line.trim()).filter(Boolean).at(-1)?.replace(new RegExp(LAB_TEXT_BAD_RE, 'gu'), '?');
  return { problem: last ? `${parsed.problem}; stderr: ${last}` : parsed.problem };
}

// Issue 79 D8: an open certification run's state, at the workspace root; its end renames it to ENDING_FILE while it
// writes the attempts, and removes that file after them.
export const RUN_FILE: '.teach-certify.json' = '.teach-certify.json';
export const ENDING_FILE: '.teach-certify.ending.json' = '.teach-certify.ending.json';
const RUN_KEYS = ['id', 'started', 'tasks', 'minutes', 'pass', 'hints'];
// The start's UTC second, with -2, -3, ... when an attempt already holds that id.
const RUN_ID_RE = /^c-\d{8}-\d{6}(?:-[1-9]\d*)?$/;
const RUN_BAD = `${RUN_FILE} is not a certification run; drop it with ./check --cancel`;
const OPEN_TAIL = 'end: ./check --certify; drop: ./check --cancel';
function checkRunFile(ws: string, name: typeof RUN_FILE | typeof ENDING_FILE) {
  const file = join(ws, name);
  try {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if ((!entry || entry.isFile()) && isInside(ws, file)) return entry;
  } catch { /* refuse an unreadable workspace state name */ }
  throw Object.assign(new Error(`${name}: cannot use as a regular workspace state file. Remove it by hand.`), { code: VAULT_PATH_OUTSIDE });
}

const runIdIn = (file: string) => runKeyIn(file)?.id ?? null;
// { id, started } of the run in `file`, or null when it holds no run id: two runs can share an id, not a start time.
const runKeyIn = (file: string): RunKey | null => {
  try {
    const doc = parseJson(readFileSync(file, 'utf8'));
    if (isRecord(doc)) {
      const { id, started } = doc;
      if (typeof id === 'string' && RUN_ID_RE.test(id)) return { id, started };
    }
  } catch { /* a missing or unreadable state file holds no key */ }
  return null;
};
const endingProblem = (id: string | null) => (id ? `an end of certification run ${id} did not finish; ./check --cancel removes it and the attempts it wrote`
  : 'an end of a certification run did not finish; attempts of the run may be recorded; ./check --cancel removes it');
// The attempts/*.md files whose certification is `id`.
const runAttempts = (ws: string, dir: string, id: string) => {
  return (existsSync(dir) ? readdirSync(dir) : []).filter((entry: string) => entry.endsWith('.md')).map((entry: string) => join(dir, entry)).filter((attemptFile: string) => {
    assertInsideWorkspaceFolder(ws, dir, attemptFile);
    try { return parseFrontmatter(readFileSync(attemptFile, 'utf8')).data.certification === id; } catch { return false; }
  });
};
const minutesOf = (runState: Pick<RunState, 'started'>, now: Date) => (runState.started ? Math.max(0, Math.floor((now.getTime() - Date.parse(runState.started)) / MS_PER_MINUTE)) : 0);

const isRun = (state: unknown): state is RunState => isRecord(state) && Object.keys(state).length === RUN_KEYS.length && RUN_KEYS.every((key: string) => Object.hasOwn(state, key)) && typeof state.id === 'string' && RUN_ID_RE.test(state.id)
  && (state.started === null || (typeof state.started === 'string' && !Number.isNaN(Date.parse(state.started))))
  && Array.isArray(state.tasks) && state.tasks.length > 0 && state.tasks.every((lessonNumber: unknown) => typeof lessonNumber === 'string' && /^\d{4}$/.test(lessonNumber)) && new Set<unknown>(state.tasks).size === state.tasks.length
  && (state.minutes === null || isIntegerInRange(state.minutes, 1, CERTIFICATION_MINUTES_MAX)) && (state.pass === null || isIntegerInRange(state.pass, 1, PERCENT_FULL)) && typeof state.hints === 'boolean';

// {} with no run, { state } for an open run, or { problem } (naming --cancel) for an end that did not finish or a
// state file that is not a run.
export function readRun(ws: string): RunResult {
  const open = checkRunFile(ws, RUN_FILE);
  if (checkRunFile(ws, ENDING_FILE)) return { problem: endingProblem(runIdIn(join(ws, ENDING_FILE))) };
  if (!open) return {};
  let state: unknown;
  try { state = parseJson(readFileSync(join(ws, RUN_FILE), 'utf8')); } catch (caught) { return errorCode(caught) === 'ENOENT' ? {} : { problem: RUN_BAD }; }
  return isRun(state) ? { state: state } : { problem: RUN_BAD };
}

// The last line of a check of a task in an open run, and teach next's line for the open run.
export const runLine = (runState: Pick<RunState, 'id' | 'started' | 'minutes'>, now: Date): string => `certification run ${runState.id}: ${minutesOf(runState, now)} minutes${runState.minutes ? ` of ${runState.minutes}` : ''}; ${OPEN_TAIL}`;
export const openLine = (runState: Pick<RunState, 'id' | 'started' | 'minutes' | 'tasks' | 'hints'>, now: Date): string => `certification: open ${runState.id}, tasks ${runState.tasks.join(', ')}, ${minutesOf(runState, now)} minutes${runState.minutes ? ` of ${runState.minutes}` : ''}${runState.hints ? '' : ', hints held back'}`;

// A task can be in a run: its evidence folder, one lesson file, a valid requirements.json and the three scripts, with
// setup.sh and check.sh executable. Null, or the problem.
function taskProblem(ws: string, lessonNumber: string) {
  if (!statSync(join(ws, 'evidence', lessonNumber), { throwIfNoEntry: false })?.isDirectory()) return `no evidence/${lessonNumber}/ folder`;
  const lessonLookup = taskLesson(ws, lessonNumber);
  if (lessonLookup.problem) return lessonLookup.problem;
  const { problems } = readRequirements(ws, lessonNumber);
  const [problem] = problems;
  if (problem !== undefined) return problem;
  for (const name of TASK_SCRIPTS) {
    const scriptFile = join(ws, 'evidence', lessonNumber, name);
    if (!statSync(scriptFile, { throwIfNoEntry: false })?.isFile()) return `evidence/${lessonNumber}/${name} is missing`;
    if (name !== 'solution.sh') try { accessSync(scriptFile, constants.X_OK); } catch { return `evidence/${lessonNumber}/${name} is not executable`; }
  }
  return null;
}

// `teach reset N`, the learner's `./reset N`: the checks a certification start makes of a task (taskProblem), then its
// setup.sh as the start runs it (runSetup). The script's exit code, or EXIT_ERROR after one `teach reset: NNNN: <why>` line.
export async function resetTask(ws: string, lessonNumber: string, io?: Pick<StartIO, 'err' | 'env' | 'setup' | 'signals'> | null): Promise<number> {
  if (!io?.signals) throw new Error('resetTask: expected a signal source');
  const { err, env = process.env, setup = runSetup, signals } = io;
  const problem = taskProblem(ws, lessonNumber);
  const status = problem ? { problem } : await setup(ws, lessonNumber, { env, signals });
  if (typeof status.code === 'number' && !status.problem) return status.code;
  err(`teach reset: ${lessonNumber}: ${status.problem ?? `setup.sh ended with ${status.code}`}`);
  return EXIT_ERROR;
}

// D8's start. `nums` are the lesson numbers as given; `minutes` and `pass` are null when not given, else the value as
// given. Every check runs before the state is written; the state is created with the flag that fails when it exists,
// with started null; each setup.sh runs in order; then started is the clock after the last setup. A setup that does
// not exit 0 removes the state. `io` holds the clock and the two line printers.
export async function startRun(ws: string, nums: readonly string[], { minutes, pass, hints }: RunOptions, io?: StartIO | null): Promise<typeof EXIT_OK | typeof EXIT_ERROR> {
  if (!io?.signals) throw new Error('startRun: expected a signal source');
  const { now, out, err, env = process.env, setup = runSetup, signals } = io;
  const refuse = (why: string): typeof EXIT_ERROR => { err(`teach check: ${why}`); return EXIT_ERROR; };
  const tasks = nums.map((givenNumber: string) => givenNumber.padStart(LESSON_NUMBER_DIGITS, '0'));
  const twice = tasks.find((lessonNumber: string, i: number) => tasks.indexOf(lessonNumber) !== i);
  if (twice) return refuse(`${twice} is given twice`);
  const whole = (input: unknown, lo: number, hi: number) => (input === null ? null : /^\d+$/.test(String(input)) && isIntegerInRange(Number(input), lo, hi) ? Number(input) : undefined);
  const minuteLimit = whole(minutes, 1, CERTIFICATION_MINUTES_MAX), passPercent = whole(pass, 1, PERCENT_FULL);
  if (minuteLimit === undefined) return refuse(`--minutes must be a whole number from 1 to ${CERTIFICATION_MINUTES_MAX}`);
  if (passPercent === undefined) return refuse(`--pass must be a whole number from 1 to ${PERCENT_FULL}`);
  for (const lessonNumber of tasks) {
    const problem = taskProblem(ws, lessonNumber);
    if (problem) return refuse(`${lessonNumber}: ${problem}`);
  }
  const file = join(ws, RUN_FILE);
  const open = readRun(ws);
  if (open.problem) return refuse(open.problem);
  // Two runs within one second get distinct ids, so certificationRuns keeps them apart and a --cancel of one's end
  // removes only its attempts.
  const base = `c-${idTimestamp(now())}`, dir = join(ws, 'attempts');
  assertInsideWorkspaceFolder(ws, dir);
  let id = base;
  for (let suffix = 2; runAttempts(ws, dir, id).length > 0; suffix++) id = `${base}-${suffix}`;
  const state: RunState = { id, started: null, tasks, minutes: minuteLimit, pass: passPercent, hints };
  try {
    checkRunFile(ws, RUN_FILE);
    writeAtomic(file, JSON.stringify(state) + '\n', { vaultPath: ws, exclusive: true });
  } catch (caught) {
    if (errorCode(caught) !== 'EEXIST') throw caught;
    const currentRun = readRun(ws);
    return refuse(currentRun.state ? `certification run ${currentRun.state.id} is open; ${OPEN_TAIL}` : currentRun.problem ?? 'a certification run is open');
  }
  const reset: string[] = [];
  // A --cancel during a setup removed the state, and another start may have written its own: the start leaves it.
  const dropped = () => refuse(`certification run ${state.id} was dropped during its setup; no run started; scopes already reset: ${reset.join(', ') || 'none'}`);
  for (const lessonNumber of tasks) {
    out(`setup: evidence/${lessonNumber}/setup.sh`);
    const setupStatus = await setup(ws, lessonNumber, { env, signals });
    if (setupStatus.problem || setupStatus.code !== 0) {
      checkRunFile(ws, RUN_FILE);
      if (runIdIn(file) !== state.id) return dropped();
      rmSync(file, { force: true });
      return refuse(`${lessonNumber}: ${setupStatus.problem ?? `setup.sh exited ${setupStatus.code}`}; no run started; scopes already reset: ${reset.join(', ') || 'none'}`);
    }
    reset.push(lessonNumber);
  }
  checkRunFile(ws, RUN_FILE);
  if (runIdIn(file) !== state.id) return dropped();
  state.started = now().toISOString();
  checkRunFile(ws, RUN_FILE);
  writeAtomic(file, JSON.stringify(state) + '\n', { vaultPath: ws });
  out(`certification run ${state.id}: started`);
  out(`tasks: ${tasks.map((lessonNumber: string) => taskLesson(ws, lessonNumber).lesson).join(', ')}`);
  out(`requirements: ${tasks.reduce((total: number, lessonNumber: string) => total + readRequirements(ws, lessonNumber).requirements.length, 0)}`);
  if (minuteLimit) out(`time limit: ${minuteLimit} minutes`);
  if (passPercent) out(`pass line: ${passPercent}%`);
  out(`hints: ${hints ? 'not held back' : 'held back'}`);
  out('check a task: ./check <N>');
  out('end and grade: ./check --certify');
  out('drop, recording nothing: ./check --cancel');
  return EXIT_OK;
}

// D8's end. Every task's checker runs first; a problem in any keeps the run open and writes nothing. Then the state is
// renamed to ENDING_FILE, one attempt is written for each task with the run id, the renamed file is removed, and the
// grade is printed. The grade counts each requirement once, an unreached one as not met.
export async function endRun(ws: string, schema: Parameters<typeof writeAttempt>[2], io?: EndIO | null): Promise<typeof EXIT_OK | typeof EXIT_ERROR> {
  if (!io?.signals) throw new Error('endRun: expected a signal source');
  const { now, out, err, env = process.env, checker = (workspace: string, task: string, env: NodeJS.ProcessEnv, signals: SignalSource) => checkTask(workspace, task, { err, env, signals }), signals } = io;
  const refuse = (why: string): typeof EXIT_ERROR => { err(`teach check: ${why}`); return EXIT_ERROR; };
  const none = 'no certification run is open; start one with ./check --start <N>';
  const openRun = readRun(ws);
  if (openRun.problem) return refuse(openRun.problem);
  if (!openRun.state) return refuse(none);
  const runState = openRun.state;
  if (runState.started === null) return refuse(`certification run ${runState.id} has not started: its start did not finish; ./check --cancel removes it`);
  const graded: GradedTask[] = [];
  for (const lessonNumber of runState.tasks) {
    const lessonLookup = taskLesson(ws, lessonNumber);
    const taskRefusal = (problem: string) => refuse(`${lessonNumber}: ${problem}; certification run ${runState.id} is still open; ${OPEN_TAIL}`);
    if (lessonLookup.lesson === undefined) return taskRefusal(lessonLookup.problem);
    const checked = await checker(ws, lessonNumber, env, signals);
    if ('problem' in checked) return taskRefusal(checked.problem);
    graded.push({ nnnn: lessonNumber, lesson: lessonLookup.lesson, ...checked });
  }
  const end = now();
  // Check every attempt destination before changing the run state.
  for (const gradedTask of graded) nextAttemptId(ws, gradedTask.lesson, end);
  const file = join(ws, RUN_FILE), ending = join(ws, ENDING_FILE);
  // A --cancel and another --start during the checks put another run at the state path: the end takes only its own.
  // Its own run has its id and its started: a run cancelled and another started in the same second share the id.
  // ponytail: no lock, so two terminals acting in the same few milliseconds can still cross: between the reread and
  // the rename, and between the check of the state path and the rename back below, which then replaces the file that
  // took that path. startRun has no started while its setups run, so a --cancel and a new --start inside the same
  // second as its start, during its setup, give a state it takes for its own. The upgrade is a workspace lock file
  // created with the exclusive flag.
  const own = (candidateKey: RunKey | null) => candidateKey !== null && candidateKey.id === runState.id && candidateKey.started === runState.started;
  const replaced = `certification run ${runState.id} was dropped or replaced while it was being checked; nothing recorded`;
  try {
    checkRunFile(ws, RUN_FILE);
    const openKey = runKeyIn(file);
    if (openKey && !own(openKey)) return refuse(replaced);
    checkRunFile(ws, ENDING_FILE);
    renameSync(file, ending);
  } catch (caught) {
    if (errorCode(caught) === 'ENOENT') return refuse(none);
    throw caught;
  }
  checkRunFile(ws, ENDING_FILE);
  const key = runKeyIn(ending);
  if (!key || !own(key)) {
    if (checkRunFile(ws, RUN_FILE)) return refuse(`${replaced}; ${ENDING_FILE} was left beside ${RUN_FILE}; ./check --cancel removes it`);
    renameSync(ending, file);
    return refuse(replaced);
  }
  for (const gradedTask of graded) writeAttempt(ws, { lesson: gradedTask.lesson, task: checkAttempt(gradedTask.requirements, gradedTask.parsed, key.id), now: end }, schema);
  checkRunFile(ws, ENDING_FILE);
  rmSync(ending, { force: true });
  const okOf = (gradedTask: GradedTask) => gradedTask.parsed.passed.length;
  const ok = graded.reduce((passedCount: number, gradedTask: GradedTask) => passedCount + okOf(gradedTask), 0), total = graded.reduce((requirementCount: number, gradedTask: GradedTask) => requirementCount + gradedTask.requirements.length, 0);
  for (const gradedTask of graded) out(`${gradedTask.lesson}: ${okOf(gradedTask)} of ${gradedTask.requirements.length}`);
  out(`grade: ${ok} of ${total} requirements`);
  if (runState.pass) out(`pass line ${runState.pass}%: ${ok * PERCENT_FULL >= runState.pass * total ? 'met' : 'not met'}`);
  const elapsedMinutes = minutesOf(runState, end);
  out(`time: ${elapsedMinutes} minutes${!runState.minutes ? '' : elapsedMinutes <= runState.minutes ? ` (limit ${runState.minutes})` : `, ${elapsedMinutes - runState.minutes} over the limit of ${runState.minutes}`}`);
  const hints = missionPrefs(ws).hints === 'always';
  for (const gradedTask of graded) for (const line of [`${gradedTask.lesson}:`, ...reportLines(gradedTask.requirements, gradedTask.parsed, { hints: hints && (runState.hints || !gradedTask.parsed.failed.some(failure => failure.diagnosis !== undefined)), n: Number(gradedTask.nnnn), ask: runState.hints || !gradedTask.parsed.failed.some(failure => failure.diagnosis !== undefined) })]) out(line);
  return EXIT_OK;
}

// D8's cancel: an end that did not finish is removed first, with the attempts it wrote, so a stopped end leaves no
// part of a grade (with no run id in the file, they cannot be found, and it says attempts may be recorded); else the
// state is removed, and nothing was recorded. Exit 2 with neither.
export function cancelRun(ws: string, { out, err }: RunWriters): typeof EXIT_OK | typeof EXIT_ERROR {
  const ending = join(ws, ENDING_FILE), file = join(ws, RUN_FILE);
  const open = checkRunFile(ws, RUN_FILE);
  if (checkRunFile(ws, ENDING_FILE)) {
    const id = runIdIn(ending);
    const dir = join(ws, 'attempts');
    if (id) assertInsideWorkspaceFolder(ws, dir);
    const written = id ? runAttempts(ws, dir, id) : [];
    for (const attemptFile of written) {
      assertInsideWorkspaceFolder(ws, dir, attemptFile);
      rmSync(attemptFile, { force: true });
    }
    checkRunFile(ws, ENDING_FILE);
    rmSync(ending, { force: true });
    out(id ? `removed the end of certification run ${id} that did not finish and the ${written.length} attempt${written.length === 1 ? '' : 's'} it wrote; nothing of the run is recorded`
      : 'removed the end of a certification run that did not finish; attempts of the run may be recorded');
    return EXIT_OK;
  }
  if (!open) { err('teach check: no certification run is open'); return EXIT_ERROR; }
  const id = runIdIn(file);
  checkRunFile(ws, RUN_FILE);
  rmSync(file, { force: true });
  out(id ? `dropped certification run ${id}; nothing was recorded` : `dropped ${RUN_FILE}; nothing was recorded`);
  return EXIT_OK;
}
