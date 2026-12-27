import { appendFileSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { types } from 'node:util';
import { observeGit } from './git.ts';

export type TracePhase = 'load' | 'command' | 'entry-read' | 'git';

type TraceOptions = {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  writeLine?: (line: string) => void;
  appendLine?: (path: string, line: string) => void;
  atExit?: (listener: () => void) => void;
};

type PhaseTime = { ms: number; calls: number };
type Trace = {
  now: () => number;
  phases: Map<TracePhase, PhaseTime>;
  entries: number;
  bytes: number;
};

const STDERR_FD = 2;
const PRIVATE_FILE_MODE = 0o600;
const DECIMAL_PLACES = 1;
const LOG_ERROR_CODE = /^[A-Z0-9_]{1,32}$/;
let activeTrace: Trace | undefined;

function writeSummary(trace: Trace, name: string, ms: number, writeLine: NonNullable<TraceOptions['writeLine']>): void {
  for (const [phase, time] of trace.phases) {
    writeLine(`trace ${name}: ${phase} ${time.ms.toFixed(DECIMAL_PLACES)} ms (${time.calls} ${time.calls === 1 ? 'call' : 'calls'})\n`);
  }
  if (trace.phases.has('entry-read')) writeLine(`trace ${name}: read ${trace.entries} entries, ${trace.bytes} bytes\n`);
  writeLine(`trace ${name}: total ${ms.toFixed(DECIMAL_PLACES)} ms\n`);
}

function logErrorCode(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && LOG_ERROR_CODE.test(code) ? code : 'error';
}

function writeHookLog(
  path: string,
  row: { hook: string; ms: number; entries: number; bytes: number },
  appendLine: NonNullable<TraceOptions['appendLine']>,
  writeLine: NonNullable<TraceOptions['writeLine']>,
): void {
  if (!isAbsolute(path)) {
    writeLine('trace: hook log not written (not an absolute path)\n');
    return;
  }
  try { appendLine(path, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n'); }
  catch (error) { writeLine(`trace: hook log not written (${logErrorCode(error)})\n`); }
}

export function startTrace(name: string, kind: 'command' | 'hook', {
  env = process.env,
  now = () => performance.now(),
  writeLine = (line) => { writeSync(STDERR_FD, line); },
  appendLine = (path, line) => { appendFileSync(path, line, { mode: PRIVATE_FILE_MODE }); },
  atExit = (listener) => { process.once('exit', listener); },
}: TraceOptions = {}): void {
  const show = env.RESEARCH_VAULT_TRACE === '1';
  const log = kind === 'hook' ? env.RESEARCH_VAULT_TRACE_LOG : undefined;
  if (activeTrace || (!show && log === undefined)) return;

  const trace: Trace = { now, phases: new Map(), entries: 0, bytes: 0 };
  activeTrace = trace;
  observeGit((work) => tracePhase('git', work));
  atExit(() => {
    try {
      const ms = now();
      try {
        if (show) writeSummary(trace, name, ms, writeLine);
      } finally {
        if (log !== undefined) writeHookLog(log, { hook: name, ms, entries: trace.entries, bytes: trace.bytes }, appendLine, writeLine);
      }
    } catch { /* Trace output is best effort, including if stderr has been closed. */ }
  });
}

export function tracePhase<Result>(phase: TracePhase, work: () => Result): Result {
  const trace = activeTrace;
  if (!trace) return work();

  const start = trace.now();
  const time = trace.phases.get(phase) ?? { ms: 0, calls: 0 };
  trace.phases.set(phase, time);
  time.calls++;
  const finish = () => { time.ms += trace.now() - start; };

  let result;
  try { result = work(); }
  catch (error) {
    finish();
    throw error;
  }
  if (types.isPromise(result)) void result.then(finish, finish);
  else finish();
  return result;
}

export function traceEntry(bytes: number): void {
  if (!activeTrace) return;
  activeTrace.entries++;
  activeTrace.bytes += bytes;
}
