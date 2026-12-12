// Lab job orchestration depends on the shared lab primitives and task feedback, never the reverse.
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { HTTP } from './http-status.ts';
import { MS_PER_SECOND } from './time.ts';
import { MIB } from './units.ts';
import { CHECKER_VERSION, STOP_GRACE, KILL_WAIT, CHECK_TIMEOUT, LAB_OUTPUT_MAX, LAB_QUIET, LAB_LINE_MAX,
  labRefusal, labEnv, lessonStoresPin, scriptProblem, runScript, stoppable, signalGroup, redactLine } from './labs.ts';
import type { Lab, LabAction, Env, Refusal, StopLimits, LineEmitter, Job, ScriptResult } from './labs.ts';
import { parseChecker, reportLines, readRun } from './task.ts';
import { readRequirementsFile, requirementShape } from './task-requirements.ts';
import { missionPrefs } from './teach.ts';

type RunnerLimits = StopLimits & { CHECK_TIMEOUT: number; LAB_OUTPUT_MAX: number; LAB_QUIET: number };

type LabResponse = Pick<ServerResponse, 'writeHead' | 'write' | 'end' | 'on' | 'destroyed' | 'writableEnded' | 'writableFinished'>;

const stoppedLine = (gone: boolean) => `lab: stopped${gone ? '' : ' (processes remain)'}`;

type RunnerOptions = { env: Env; log: (line: string) => void; limits?: Partial<RunnerLimits> | undefined };
type PostRefusal = Refusal | [typeof HTTP.serviceUnavailable, string];
type LabRunner = {
  post: (action: LabAction, id: string, res: LabResponse) => PostRefusal | undefined;
  stopAll: () => Promise<boolean[]>;
  killAll: () => void;
};

// The runner of one `teach serve --labs` server: `post` answers a lab POST that passed checks 1 to 5, `stopAll`
// runs the Stop sequence on every running group (SIGINT, SIGTERM, SIGHUP), and `killAll` sends SIGKILL to each (exit).
export function labRunner(ws: string, { env, log, limits = {} }: RunnerOptions): LabRunner {
  const effectiveLimits = { STOP_GRACE, KILL_WAIT, CHECK_TIMEOUT, LAB_OUTPUT_MAX, LAB_QUIET, ...limits };
  const jobs: Job[] = [];
  let closing = false;
  const reply = (res: LabResponse) => {
    res.writeHead(HTTP.ok, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    const opened = performance.now();
    const out = (text: string) => {
      if (res.destroyed || res.writableEnded) return;
      res.write(`${text}\n`);
      timer.refresh();
    };
    const timer = setTimeout(() => out(`lab: still running, ${Math.floor((performance.now() - opened) / MS_PER_SECOND)} s`), effectiveLimits.LAB_QUIET).unref();
    res.on('close', () => clearTimeout(timer));
    return out;
  };
  // At most LAB_OUTPUT_MAX bytes of script output per reply, then one line; the rest is read and dropped.
  const capped = (out: (line: string) => void) => {
    let sent = 0, over = false;
    return (line: string, own: boolean) => {
      if (over) return;
      if (!own && (sent += Buffer.byteLength(line) + 1) > effectiveLimits.LAB_OUTPUT_MAX) { over = true; line = `lab: output over ${LAB_OUTPUT_MAX / MIB} MiB not shown`; }
      out(line);
    };
  };
  const stopJob = (job: Job, reason: NonNullable<Job['reason']>) => {
    job.reason ??= reason;
    return job.halt ? job.halt() : Promise.resolve(true);
  };

  async function steps(job: Job, lab: Lab, out: (line: string) => void, put: LineEmitter, values: string[], runEnv: Record<string, string>) {
    const ms = lab.timeout * MS_PER_SECOND;
    const ending = (outcome: ScriptResult, verify?: boolean) => {
      if (outcome.error) return `lab: ${outcome.error}`;
      if (verify) return outcome.timedOut ? 'lab: verify fail (timed out)' : outcome.stopped ? 'lab: verify fail (stopped)' : outcome.code === 0 ? 'lab: verify pass' : `lab: verify fail (exit ${outcome.code})`;
      return outcome.timedOut ? `lab: timed out after ${lab.timeout} s` : outcome.stopped ? stoppedLine(outcome.gone) : `lab: exit ${outcome.code}`;
    };
    if (job.action === 'reset') return ending(await runScript(job, ws, lab.down, runEnv, ms, put, values, effectiveLimits));
    if (job.action === 'verify') {
      if (!lab.verify) throw new Error('steps: expected a verify script');
      if (lessonStoresPin(ws, job.id, lab, true) && lab.verify.checkerVersion !== CHECKER_VERSION) return 'lab: verify fail (CHECKER_OUTPUT_INVALID)';
      if (lab.verify.checkerVersion === CHECKER_VERSION && lab.verify.requirements) {
        if (scriptProblem(ws, lab.verify.requirements)) return 'lab: verify fail (CHECKER_OUTPUT_INVALID)';
        const definition = readRequirementsFile(ws, join(ws, lab.verify.requirements));
        if (definition.problems.length || definition.checkerVersion !== CHECKER_VERSION || !definition.requirements.every(requirementShape)) return 'lab: verify fail (CHECKER_OUTPUT_INVALID)';
        const machine = { stdout: '', overflow: false, max: effectiveLimits.LAB_OUTPUT_MAX };
        const outcome = await runScript(job, ws, lab.verify, runEnv, ms, put, values, effectiveLimits, machine);
        if (outcome.error || outcome.timedOut || outcome.stopped) return ending(outcome, true);
        if (machine.overflow || machine.stdout.split(/\r?\n/).some(line => line.length > LAB_LINE_MAX)) return 'lab: verify fail (CHECKER_OUTPUT_INVALID: output limit)';
        const parsed = parseChecker(definition.requirements, { code: outcome.code ?? null, stdout: machine.stdout }, CHECKER_VERSION);
        if ('problem' in parsed) return 'lab: verify fail (CHECKER_OUTPUT_INVALID)';
        const held = readRun(ws).state?.hints === false;
        const lessonNumber = /^evidence\/(\d{4})\/requirements\.json$/.exec(lab.verify.requirements)?.[1];
        for (const line of reportLines(definition.requirements, parsed, { hints: missionPrefs(ws).hints === 'always' && !held, n: Number(lessonNumber ?? 0), ask: lessonNumber !== undefined && !held })) put(redactLine(line, values), false);
        return parsed.failed.length ? 'lab: verify fail (requirements)' : 'lab: verify pass';
      }
      return ending(await runScript(job, ws, lab.verify, runEnv, ms, put, values, effectiveLimits), true);
    }
    let failed = 0;
    for (const [i, check] of (lab.checks ?? []).entries()) {
      if (job.reason) return 'lab: stopped';
      const checkOutcome = await runScript(job, ws, check, runEnv, effectiveLimits.CHECK_TIMEOUT, null, values, effectiveLimits);
      if (checkOutcome.error?.startsWith('not started')) return `lab: ${checkOutcome.error}`;
      if (checkOutcome.stopped && !checkOutcome.timedOut) return stoppedLine(checkOutcome.gone);
      const ok = !checkOutcome.error && !checkOutcome.timedOut && checkOutcome.code === 0;
      if (!ok) failed++;
      out(ok ? `lab: check ${i + 1} ok` : `lab: check ${i + 1} failed: ${check.message}`);
    }
    if (failed) return `lab: not started, ${failed} check(s) failed`;
    if (job.reason) return 'lab: stopped';
    job.phase = 'up';
    return ending(await runScript(job, ws, lab.up, runEnv, ms, put, values, effectiveLimits));
  }

  // Checks 6 to 13 and taking the slot, in one turn (nothing here awaits before the slot is taken and the first script
  // spawned). [status, body] of a refusal, or undefined when this function has taken the reply.
  function post(action: LabAction, id: string, res: LabResponse): PostRefusal | undefined {
    if (closing) return [HTTP.serviceUnavailable, 'the server is stopping'];
    const [status, lab] = labRefusal(ws, action, id, env, jobs);
    if (status !== HTTP.ok) return [status, lab];
    const out = reply(res);
    if (action === 'stop') {
      Promise.all(jobs.filter((runningJob: Job) => stoppable(runningJob, id)).map((runningJob: Job) => stopJob(runningJob, 'stopped'))).then((gone: boolean[]) => {
        const line = stoppedLine(gone.every(Boolean));
        log(`lab ${id} stop: 200 ${line}`);
        res.end(`${line}\n`);
      });
      return undefined;
    }
    const job: Job = { id, action, phase: action === 'run' ? 'checks' : action, reason: null, pgid: null, halt: null, stopping: null };
    jobs.push(job);
    // The page closing stops its action, except down, which runs to its end.
    if (action !== 'reset') res.on('close', () => { if (!res.writableFinished) stopJob(job, 'closed'); });
    const values = (lab.env ?? []).map((envName: string) => {
      const value = env[envName];
      if (typeof value !== 'string') throw new Error('post: expected a checked environment value');
      return value;
    });
    steps(job, lab, out, capped(out), values, labEnv(env, lab)).then((line: string) => {
      jobs.splice(jobs.indexOf(job), 1);
      log(`lab ${id} ${action}: 200 ${line}`);
      if (!res.destroyed && !res.writableEnded) res.end(`${line}\n`);
    });
    return undefined;
  }

  return {
    post,
    stopAll: () => { closing = true; return Promise.all(jobs.map((job: Job) => stopJob(job, 'server'))); },
    killAll: () => { for (const job of jobs) if (job.pgid) signalGroup(job.pgid, 'SIGKILL'); },
  };
}

