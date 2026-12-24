// Issue 79 D3, D4: the run of a checked task's checker for `teach check`, the checker's output
// read against the requirements file, and the lines `teach check` prints. The checker is started here, not by labs.mjs's launch,
// which needs a pin (R12).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { LAB_TEXT_BAD_RE, LAB_OUTPUT_MAX, STOP_GRACE, KILL_WAIT, EXITED_GROUP_PIPE_CLOSE_DELAY_MS, stopGroup } from './labs.ts';
import { LESSON_ID_RE, HTML_EXT, lessonIdOf } from './lesson-format.ts';
import { show } from './escape.ts';
import { errorCode, isRecord } from './unknowns.ts';
import { MS_PER_SECOND } from './time.ts';
import { MIB } from './units.ts';
import { readRequirements, requirementShape } from './task-requirements.ts';
import type { Requirement } from './task-requirements.ts';

type Problem = { problem: string };
type ParsedCheck = { passed: string[]; failed: { id: string; hint: string }[]; unreached: string[] };
type ChildStatus = number | string | null;
type CheckerOutput = { code: ChildStatus; stdout: string; stderr?: string };
type GroupResult = (CheckerOutput & { stderr: string }) | Problem;
type TaskSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
type SignalHandler = () => void;
type SignalSource = {
  on: (signal: TaskSignal, handler: SignalHandler) => void;
  off: (signal: TaskSignal, handler: SignalHandler) => void;
};
type RunEnvironment = { env: NodeJS.ProcessEnv; signals: SignalSource };
type Limits = Partial<Parameters<typeof stopGroup>[1] & { OUTPUT_MAX: number }>;
type CheckerOptions = Partial<RunEnvironment> & { limits?: Limits; timeoutMs: number };
type CheckedTask = { requirements: Requirement[]; parsed: ParsedCheck };
type CheckOptions = {
  err: LineWriter;
  env?: NodeJS.ProcessEnv;
  runner?: (ws: string, lessonNumber: string, options: RunEnvironment & { timeoutMs: number }) =>
    CheckerOutput | Problem | Promise<CheckerOutput | Problem>;
  signals?: SignalSource;
};
type Attempt = { total: number; wrong: number[]; records: string[]; tested: string[] };
type CheckedAttempt = Attempt & { passed: string[]; failed: string[]; unreached: string[] };
type AnsweredAttempt = Attempt & { answered: string[] };
type LessonResult = { lesson: string; problem?: undefined } | { lesson?: undefined; problem: string };
type LineWriter = (line: string) => void;

// The checker's standard output, its ok and FAIL lines (LF or CRLF), read against the requirements:
// { passed, failed: { id, hint }[], unreached }, each in file order, or { problem } for an exit code other than 0 and 1, an id the file does not hold or printed twice, a hint
// with a LAB_TEXT_BAD_RE character, exit 0 without ok for every id, or exit 1 with no FAIL line. Other lines are ignored.
export function parseChecker(requirements: readonly Pick<Requirement, 'id'>[], { code, stdout }: Pick<CheckerOutput, 'code' | 'stdout'>): ParsedCheck | Problem {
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

// D4: evidence/NNNN/check.sh by its absolute path, no shell, from the workspace root, leading its own process group,
// with `env`. At most OUTPUT_MAX bytes of output are kept. Its group gets the Stop sequence at the timeout, at the
// output cap, when the leader exits, and on SIGINT, SIGTERM or SIGHUP. Resolves after close with { code, stdout,
// stderr } (code is the signal name when a signal ended it), or { problem }.
export const runChecker = (ws: string, lessonNumber: string, options?: CheckerOptions | null): Promise<GroupResult> => {
  if (!options?.signals) throw new Error('runChecker: expected a signal source');
  const { timeoutMs, env = process.env, limits = {}, signals } = options;
  const effectiveLimits = { STOP_GRACE, KILL_WAIT, OUTPUT_MAX: LAB_OUTPUT_MAX, ...limits };
  const cannot = (cause: unknown) => ({ problem: `check.sh could not start (${errorCode(cause) ?? (isRecord(cause) ? cause.code ?? cause.message : undefined)})` });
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
    child = spawn(join(ws, 'evidence', lessonNumber, 'check.sh'), [], { cwd: ws, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
    const timer = setTimeout(() => stop(pgid, `ran past ${timeoutMs / MS_PER_SECOND} seconds`), timeoutMs);
    const streams: ('stdout' | 'stderr')[] = ['stdout', 'stderr'];
    for (const streamName of streams) {
      const stream = child[streamName];
      if (!stream) throw new Error(`runChecker: expected a pipe for ${streamName}`);
      stream.on('data', (chunk: Buffer) => {
        if (why) return;
        if ((size += chunk.length) > effectiveLimits.OUTPUT_MAX) stop(pgid, `output past ${LAB_OUTPUT_MAX / MIB} MiB`);
        else out[streamName].push(chunk);
      });
    }
    child.on('exit', (exitCode: number | null, sig: NodeJS.Signals | null) => {
      clearTimeout(timer);
      code = exitCode ?? sig;
      // The rest of the group goes too; a process that left the group can hold a pipe open, so stop waiting for close.
      stop(pgid, null).then(() => setTimeout(() => [child.stdout, child.stderr].forEach((pipe: typeof child.stdout) => pipe?.destroy()), EXITED_GROUP_PIPE_CLOSE_DELAY_MS).unref());
    });
    child.on('close', async () => {
      clearTimeout(timer);
      await stopping;
      for (const [sig, handler] of onSignal) signals.off(sig, handler);
      done(why ? { problem: why } : { code, stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8') });
    });
  });
};

// D5: the `task` object writeAttempt stores for a check. `tested` holds each record for which the run reached every
// requirement that names it, `records` those of them with such a requirement failed; `wrong` holds the positions not ok.
const recordsOf = (requirements: readonly Pick<Requirement, 'records'>[]) => [...new Set(requirements.flatMap((requirement: Pick<Requirement, 'records'>) => requirement.records))];
export function checkAttempt(requirements: readonly Pick<Requirement, 'id' | 'records'>[], parsed: ParsedCheck): CheckedAttempt {
  const failed = parsed.failed.map((failure: ParsedCheck['failed'][number]) => failure.id);
  const naming = (rec: string) => requirements.filter((requirement: Pick<Requirement, 'id' | 'records'>) => requirement.records.includes(rec));
  const tested = recordsOf(requirements).filter((rec: string) => naming(rec).every((requirement: Pick<Requirement, 'id'>) => !parsed.unreached.includes(requirement.id)));
  return {
    total: requirements.length,
    wrong: requirements.flatMap((requirement: Pick<Requirement, 'id'>, i: number) => (parsed.passed.includes(requirement.id) ? [] : [i])),
    records: tested.filter((rec: string) => naming(rec).some((requirement: Pick<Requirement, 'id'>) => failed.includes(requirement.id))),
    passed: parsed.passed, failed, unreached: parsed.unreached, tested,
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

// D4's lines, one requirement after another in file order; with `hints` false and a failure, a last line on how to ask.
export function reportLines(requirements: readonly Pick<Requirement, 'id' | 'text' | 'read'>[], parsed: Pick<ParsedCheck, 'passed' | 'failed'>, { hints, n: lessonNumber }: { hints: boolean; n: number }): string[] {
  const failed = new Map(parsed.failed.map((failure: ParsedCheck['failed'][number]) => [failure.id, failure.hint]));
  const lines = requirements.flatMap((requirement: Pick<Requirement, 'id' | 'text' | 'read'>) => (parsed.passed.includes(requirement.id) ? [`ok ${requirement.id}: ${requirement.text}`]
    : failed.has(requirement.id) ? [`FAIL ${requirement.id}: ${requirement.text}`, ...(hints ? [`  hint: ${failed.get(requirement.id)}`] : []), `  read: ${requirement.read}`]
      : [`not reached ${requirement.id}: ${requirement.text}`]));
  if (!hints && failed.size) lines.push(`hints: ./check --hints ${lessonNumber}`);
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
  const { timeout, requirements, problems } = readRequirements(ws, lessonNumber);
  const [problem] = problems;
  if (problem !== undefined) return { problem };
  if (!requirements.every(requirementShape)) throw new Error('checkTask: expected validated requirements');
  try { err(`check: evidence/${lessonNumber}/check.sh`); } catch { /* The announcement is best effort. */ }
  const run = await runner(ws, lessonNumber, { timeoutMs: timeout * MS_PER_SECOND, env, signals });
  if ('problem' in run) return run;
  const parsed = parseChecker(requirements, run);
  if (!('problem' in parsed)) return { requirements, parsed };
  const { stderr = '' } = run;
  const last = stderr.split('\n').map((line: string) => line.trim()).filter(Boolean).at(-1)?.replace(new RegExp(LAB_TEXT_BAD_RE, 'gu'), '?');
  return { problem: last ? `${parsed.problem}; stderr: ${last}` : parsed.problem };
}
