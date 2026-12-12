// Shared checker protocol, reporting, grading and bounded process runner for live and copied tasks.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { CHECKER_VERSION, LAB_TEXT_BAD_RE, LAB_OUTPUT_MAX, STOP_GRACE, KILL_WAIT, EXITED_GROUP_PIPE_CLOSE_DELAY_MS, stopGroup } from './labs.ts';
import { show } from './escape.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { MS_PER_SECOND } from './time.ts';
import { MIB } from './units.ts';
import type { Requirement } from './task-requirements.ts';
export type Problem = { problem: string };
export type ParsedCheck = { passed: string[]; failed: { id: string; hint: string; diagnosis?: string }[]; unreached: string[] };
export type ChildStatus = number | string | null;
export type CheckerOutput = { code: ChildStatus; stdout: string; stderr?: string };
export type GroupResult = (CheckerOutput & { stderr: string }) | Problem;
export type SetupResult = { code: ChildStatus; problem?: undefined } | { problem: string; code?: undefined };
export type TaskSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
export type SignalHandler = () => void;
export type SignalSource = {
  on: (signal: TaskSignal, handler: SignalHandler) => void;
  off: (signal: TaskSignal, handler: SignalHandler) => void;
};
export type RunEnvironment = { env: NodeJS.ProcessEnv; signals: SignalSource };
export type Limits = Partial<Parameters<typeof stopGroup>[1] & { OUTPUT_MAX: number }>;
export type ProcessOptions = Partial<RunEnvironment> & { limits?: Limits };
export type CheckerOptions = ProcessOptions & { timeoutMs: number };
export type GroupOptions = RunEnvironment & { limits: Limits; timeoutMs: number | null; inherit?: boolean };
export type CheckedTask = { requirements: Requirement[]; parsed: ParsedCheck };
export type Attempt = { total: number; wrong: number[]; records: string[]; tested: string[] };
export type CheckedAttempt = Attempt & { passed: string[]; failed: string[]; unreached: string[]; certification?: string };
export type AnsweredAttempt = Attempt & { answered: string[] };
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


// Protocol output for lab wrappers; both installed and standalone entry points use this formatter.
export function machineLines(requirements: readonly Pick<Requirement, 'id'>[], parsed: ParsedCheck): string[] {
  if (parsed.failed.some(failure => failure.diagnosis === undefined)) throw new Error('CHECKER_OUTPUT_INVALID: machine output requires protocol 2');
  return requirements.flatMap(requirement => {
    if (parsed.passed.includes(requirement.id)) return [`ok ${requirement.id}`];
    const failure = parsed.failed.find(item => item.id === requirement.id);
    return failure ? [`FAIL ${requirement.id}: ${JSON.stringify({ diagnosis: failure.diagnosis, hint: failure.hint })}`] : [];
  });
}
