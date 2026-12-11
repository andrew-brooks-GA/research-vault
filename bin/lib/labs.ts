// Spec 49: the lab manifest `labs/labs.json`, its reader and the pins (D1, D2), and the runner (D4 to D7). Here
// `launch` is the one function that calls spawn. task.mjs also imports node:child_process: it starts a checked
// task's checker for `teach check` (issue 79 D4), and stops its group with stopGroup.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { isInside, isInsideWorkspaceFolder } from './containment.ts';
import { isFitScratchPath } from './files.ts';
import { HTML_EXT, LESSON_ID_RE, attrOf, lessonIdOf, parseBlocks } from './lesson-format.ts';
import { show } from './escape.ts';
import { sha256Hex } from './hash.ts';
import { HTTP } from './http-status.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { MS_PER_SECOND } from './time.ts';
import { MIB } from './units.ts';
import { findSecrets } from './secrets.ts';

const LAB_ENV_VALUE_MIN = 8;
const SHEBANG = '#!';
export const EXITED_GROUP_PIPE_CLOSE_DELAY_MS = 200;

type Command = { script: string; sha256: string };
type Check = Command & { message: string };
type Lab = { cost: string; timeout: number; env?: string[]; checks?: Check[]; up: Command; down: Command; verify?: Command; shell?: Command };
type Labs = Record<string, Lab>;
type Manifest = { version: 1; labs: Labs };
type LessonLab = { id: string | null; pin: string | null; start: number; html: string };
type LabAction = 'run' | 'stop' | 'reset' | 'verify';
type LabScriptAction = LabAction | 'shell';
type Env = Record<string, unknown>;
type Refusal = [typeof HTTP.notFound | typeof HTTP.conflict | typeof HTTP.internalServerError, string];
type StopLimits = { STOP_GRACE: number; KILL_WAIT: number };
type RunnerLimits = StopLimits & { CHECK_TIMEOUT: number; LAB_OUTPUT_MAX: number; LAB_QUIET: number };
type LineEmitter = (line: string, own: boolean) => void;
type OutputChunk = Parameters<StringDecoder['write']>[0];
type LineRedactor = { write: (chunk: OutputChunk) => void; end: () => void };
type Job = {
  id: string;
  action: Exclude<LabAction, 'stop'>;
  phase: 'checks' | 'up' | 'reset' | 'verify';
  reason: 'stopped' | 'closed' | 'server' | null;
  pgid: number | null;
  halt: (() => Promise<boolean>) | null;
  stopping: Promise<boolean> | null;
};
type LabResponse = Pick<ServerResponse, 'writeHead' | 'write' | 'end' | 'on' | 'destroyed' | 'writableEnded' | 'writableFinished'>;
type RunnerOptions = { env: Env; log: (line: string) => void; limits?: Partial<RunnerLimits> | undefined };
type PostRefusal = Refusal | [typeof HTTP.serviceUnavailable, string];
type LabRunner = {
  post: (action: LabAction, id: string, res: LabResponse) => PostRefusal | undefined;
  stopAll: () => Promise<boolean[]>;
  killAll: () => void;
};
type ScriptStream = NonNullable<ReturnType<typeof spawn>['stdout']>;
type PipedChild = ReturnType<typeof spawn> & { stdout: ScriptStream; stderr: ScriptStream };
type LaunchResult = { child: PipedChild; error?: never } | { child?: never; error: string };
type ScriptExit = { code: number | NodeJS.Signals | null; timedOut: boolean; stopped: boolean };
type ScriptResult = (ScriptExit & { gone: boolean; error?: never }) |
  { error: string; code?: never; timedOut?: never; stopped?: never; gone?: never };

export const LAB_ID_RE: RegExp = /^[a-z][a-z0-9-]{0,39}$/;
export const LAB_ROOTS: string[] = ['labs/', 'evidence/', 'lessons/files/'];
export const LAB_MANIFEST: string = 'labs/labs.json';
export const LAB_COST_MAX: number = 200;
export const LAB_TIMEOUT_MAX: number = 7200;
export const LAB_CHECKS_MAX: number = 10;
const PATH_RE = /^[A-Za-z0-9._/-]+$/;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
const HEX_RE = /^[0-9a-f]{64}$/;
const keysOk = (candidate: Record<string, unknown>, required: string[], optional: string[] = []) => Object.keys(candidate).every((key: string) => required.includes(key) || optional.includes(key)) && required.every((requiredKey: string) => Object.hasOwn(candidate, requiredKey));
// A cost or check message: 1 to max characters, none of them a control, line-separator or bidi character.
export const LAB_TEXT_BAD_RE: RegExp = /[\p{Cc}\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
export const isLabText = (text: unknown, max: number): boolean => typeof text === 'string' && text.length >= 1 && text.length <= max && !LAB_TEXT_BAD_RE.test(text);

function scriptLocation(path: unknown) {
  if (typeof path !== 'string' || !PATH_RE.test(path)) return { problem: 'does not match ^[A-Za-z0-9._/-]+$' };
  if (path.split('/').some((segment: string) => segment === '' || segment.startsWith('.'))) return { problem: 'has an empty segment or one starting with .' };
  const root = LAB_ROOTS.find((rootPrefix: string) => path.startsWith(rootPrefix));
  return root ? { root, path } : { problem: `is not under ${LAB_ROOTS.join(', ')}` };
}

// A script path's problem, or null: the root inside the workspace (a symlinked root leading out is refused),
// the script inside its root and a regular file (lstat).
function scriptProblem(ws: string, name: unknown) {
  const { problem, root, path } = scriptLocation(name);
  if (problem !== undefined) return problem;
  if (!isInside(ws, join(ws, root))) return `has a root, ${root}, that resolves outside the workspace`;
  const target = join(ws, path);
  if (!isInside(join(ws, root), target)) return `resolves outside ${root}`;
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st?.isFile()) return st?.isSymbolicLink() ? 'is a symlink' : 'is not a regular file';
  if (isFitScratchPath(dirname(realpathSync.native(target)))) return 'resolves inside fit scratch';
  return null;
}

// Null for an unreadable or disallowed path. Lint can report both a changed pin and a missing shebang.
export function readLabScript(ws: string, path: string, pin?: string) {
  let bytes: Buffer;
  let ownerExecutable: boolean;
  try {
    if (scriptProblem(ws, path)) return null;
    const fd = openSync(join(ws, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return null;
      ownerExecutable = (st.mode & constants.S_IXUSR) !== 0;
      bytes = readFileSync(fd);
    } finally { closeSync(fd); }
  } catch { return null; }
  const hash = sha256Hex(bytes);
  return { bytes, ownerExecutable, hash, matchesPin: pin === undefined || hash === pin, hasShebang: bytes.subarray(0, SHEBANG.length).toString('latin1') === SHEBANG };
}

export function checkPinnedScript(ws: string, cmd: Command) {
  return readLabScript(ws, cmd.script, cmd.sha256);
}

// D1: the validated manifest, its keys in the order the spec lists them; a missing file is a manifest with no labs.
// Throws with one line per problem. Export defers path checks to checkPinnedScript for the labs it copies.
export function readLabs(ws: string, { checkScriptPaths = true } = {}): Manifest {
  const file = join(ws, LAB_MANIFEST);
  const problems: string[] = [];
  const fail: () => never = () => { throw Object.assign(new Error(problems.join('\n')), { code: 'LAB_MANIFEST_INVALID', problems }); };
  const outside: () => never = () => { problems.push(`${LAB_MANIFEST} is not a regular file inside the workspace`); fail(); };
  if (!isInside(ws, dirname(file))) outside();
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { version: 1, labs: {} };
  if (!st.isFile() || !isInside(ws, file)) outside();
  let raw: string, doc: unknown;
  try { raw = readFileSync(file, 'utf8'); } catch { problems.push(`${LAB_MANIFEST} cannot be read`); fail(); }
  try { doc = parseJson(raw); } catch { problems.push(`${LAB_MANIFEST} is not JSON`); fail(); }
  const top = isRecord(doc) ? doc : undefined;
  if (!top || !keysOk(top, ['version', 'labs'])) problems.push('the top level must have exactly version and labs');
  if (top?.version !== 1) problems.push('version must be 1');
  if (!isRecord(top?.labs)) { problems.push('labs must be an object'); fail(); }
  const labs: Labs = {};
  for (const [id, entry] of Object.entries(top.labs)) {
    const at = LAB_ID_RE.test(id) ? `lab ${id}` : `lab ${show(id)}`;
    const add = (problem: string) => problems.push(`${at}: ${problem}`);
    if (!LAB_ID_RE.test(id)) { add('the id does not match ^[a-z][a-z0-9-]{0,39}$'); continue; }
    if (!isRecord(entry)) { add('must be an object'); continue; }
    if (!keysOk(entry, ['cost', 'timeout', 'up', 'down'], ['env', 'checks', 'verify', 'shell'])) add('must have cost, timeout, up and down, and may have env, checks, verify and shell, and nothing else');
    const { cost, timeout } = entry;
    const costOk = typeof cost === 'string' && isLabText(cost, LAB_COST_MAX);
    if (!costOk) add(`cost must be 1 to ${LAB_COST_MAX} characters, with no control, line-separator or bidi character`);
    const timeoutOk = isIntegerInRange(timeout, 1, LAB_TIMEOUT_MAX);
    if (!timeoutOk) add(`timeout must be whole seconds, 1 to ${LAB_TIMEOUT_MAX}`);
    let env: string[] | undefined;
    if (entry.env !== undefined) {
      const names = entry.env;
      if (Array.isArray(names) && names.every((envName: unknown): envName is string => typeof envName === 'string') && names.every((envName: string) => ENV_RE.test(envName)) && new Set(names).size === names.length) env = names;
      else add('env must be distinct names matching ^[A-Z_][A-Z0-9_]*$');
    }
    const command = (commandEntry: unknown, name: string, extra: string[] = []): Command | undefined => {
      if (!isRecord(commandEntry) || !keysOk(commandEntry, ['script', 'sha256', ...extra])) {
        add(`${name} must have exactly script, sha256${extra.map((key: string) => `, ${key}`).join('')}`);
        return undefined;
      }
      const { script, sha256 } = commandEntry;
      const problem = checkScriptPaths || typeof script !== 'string' ? scriptProblem(ws, script) : null;
      if (problem) add(`${name} ${typeof script === 'string' && PATH_RE.test(script) ? script : 'script'} ${problem}`);
      const hashOk = typeof sha256 === 'string' && HEX_RE.test(sha256);
      if (!hashOk) add(`${name} sha256 must be 64 lowercase hex characters`);
      return !problem && typeof script === 'string' && hashOk ? { script, sha256 } : undefined;
    };
    let checks: Check[] | undefined;
    if (entry.checks !== undefined) {
      if (!Array.isArray(entry.checks) || entry.checks.length > LAB_CHECKS_MAX) add(`checks must be a list of at most ${LAB_CHECKS_MAX}`);
      else {
        const checked: Check[] = [];
        entry.checks.forEach((checkEntry: unknown, i: number) => {
          const cmd = command(checkEntry, `check ${i + 1}`, ['message']);
          if (!isRecord(checkEntry)) return;
          const { message } = checkEntry;
          if (typeof message !== 'string' || !isLabText(message, LAB_COST_MAX)) add(`check ${i + 1} message must be 1 to ${LAB_COST_MAX} characters, with no control, line-separator or bidi character`);
          else if (cmd) checked.push({ ...cmd, message });
        });
        checks = checked;
      }
    }
    const up = command(entry.up, 'up');
    const down = command(entry.down, 'down');
    const verify = entry.verify === undefined ? undefined : command(entry.verify, 'verify');
    const shell = entry.shell === undefined ? undefined : command(entry.shell, 'shell');
    if (!costOk || !timeoutOk || !up || !down) continue;
    labs[id] = {
      cost, timeout,
      ...(env !== undefined ? { env } : {}),
      ...(checks !== undefined ? { checks } : {}),
      up, down,
      ...(verify !== undefined ? { verify } : {}),
      ...(shell !== undefined ? { shell } : {}),
    };
  }
  if (problems.length) fail();
  return { version: 1, labs };
}

// D2: the lab's pin, SHA-256 hex of JSON.stringify([id, lab]) with the entry as readLabs returns it.
export const labPin = (id: string, lab: Lab): string => sha256Hex(JSON.stringify([id, lab]));

export function checkLessonLabPin(id: string, lab: Lab, storedPin: string | null) {
  const pin = labPin(id, lab);
  return { pin, matchesPin: storedPin === pin };
}

export const manifestLab = (labs: Labs, id: string): Lab | undefined => Object.hasOwn(labs, id) ? labs[id] : undefined;

export const labScripts = (lab: Lab): Command[] =>
  [...(lab.checks ?? []), lab.up, lab.down, ...(lab.verify ? [lab.verify] : []), ...(lab.shell ? [lab.shell] : [])];

// The scripts an action hashes before it runs (D2): run, each check then up; reset, down; verify or shell, its script.
export function actionScripts(lab: Lab, action: LabScriptAction): (Command | undefined)[] {
  if (action === 'run') return [...(lab.checks ?? []), lab.up];
  if (action === 'reset') return [lab.down];
  if (action === 'stop') return [];
  return [lab[action]];
}

// D2: the lab block parseBlocks returns, the one the gate hashes: data-lab from its opening tag, and the value of
// the first <data> element of class lab-pin in its inner HTML; nothing else on the page counts. null with no lab block.
export function lessonLab(html: string): LessonLab | null {
  const block = parseBlocks(html).get('lab');
  if (!block) return null;
  const id = attrOf(block.attrs, 'data-lab');
  const tag = [...block.html.matchAll(/<data\b([^>]*)>/gi)].find((match: RegExpMatchArray) => {
    const attrs = match[1];
    if (attrs === undefined) throw new Error('lessonLab: expected data attributes');
    return attrOf(attrs, 'class') === 'lab-pin';
  })?.[1];
  const pin = tag === undefined ? null : attrOf(tag, 'value') ?? '';
  return { id, pin, start: block.start, html: block.html };
}

// D4: the lab routes, the request body cap and the cookie that carries the session value.
export const LAB_ACTIONS: LabAction[] = ['run', 'stop', 'reset', 'verify'];
export const LAB_BODY_MAX: number = 256;
export const labCookie = (port: number): string => `rv-labs-${port}`;

// Check 9: a regular file lessons/<lesson id>.html whose lab block names `id` and stores its current pin.
function lessonStoresPin(ws: string, id: string, lab: Lab) {
  const dir = join(ws, 'lessons');
  if (!isInsideWorkspaceFolder(ws, dir)) return false;
  let names: string[] = [];
  try { names = readdirSync(dir).filter((lessonFile: string) => lessonFile.endsWith(HTML_EXT) && LESSON_ID_RE.test(lessonIdOf(lessonFile))); } catch { return false; }
  return names.some((lessonFile: string) => {
    const file = join(dir, lessonFile);
    try {
      if (!lstatSync(file).isFile() || !isInsideWorkspaceFolder(ws, dir, file)) return false;
      const labBlock = lessonLab(readFileSync(file, 'utf8'));
      return labBlock?.id === id && checkLessonLabPin(id, lab, labBlock.pin).matchesPin;
    } catch { return false; }
  });
}

// D4 checks 6 to 13, in order, for a lab id that passed check 5; every file is read synchronously, so the checks
// happen in one turn, and the caller takes the slot in that same turn. `jobs` are the actions running now (check 12
// and 13). [status, body] of the first that fails, else [200, lab].
// Check 13's set: the lab's running run (any phase) and verify; Reset's down cannot be stopped from the page.
const stoppable = (job: Pick<Job, 'id' | 'action'>, id: string) => job.id === id && job.action !== 'reset';
const stoppedLine = (gone: boolean) => `lab: stopped${gone ? '' : ' (processes remain)'}`;
export function labRefusal(ws: string, action: LabScriptAction, id: string, env: Env, jobs: readonly Pick<Job, 'id' | 'action' | 'phase'>[] = []): [typeof HTTP.ok, Lab] | Refusal {
  let labs: Labs;
  try { ({ labs } = readLabs(ws)); } catch { return [HTTP.internalServerError, 'labs/labs.json is invalid; run teach lint']; }
  const lab = manifestLab(labs, id);
  if (!lab) return [HTTP.notFound, 'no lab'];
  if ((action === 'verify' || action === 'shell') && !lab[action]) return [HTTP.notFound, `no ${action}`];
  if (action === 'stop') return jobs.some((job: Pick<Job, 'id' | 'action' | 'phase'>) => stoppable(job, id)) ? [HTTP.ok, lab] : [HTTP.conflict, 'not running'];
  if (!lessonStoresPin(ws, id, lab)) return [HTTP.conflict, "no lesson stores this lab's current pin"];
  for (const command of actionScripts(lab, action)) {
    if (command === undefined) throw new Error('labRefusal: expected an action script');
    if (!checkPinnedScript(ws, command)?.matchesPin) return [HTTP.conflict, `pin mismatch: ${command.script}`];
  }
  for (const name of lab.env ?? []) {
    const envValue = env[name];
    if (typeof envValue !== 'string' || envValue.length < LAB_ENV_VALUE_MIN || /[\r\n]/.test(envValue)) return [HTTP.conflict, `env ${name} is unset, shorter than ${LAB_ENV_VALUE_MIN} characters or multi-line`];
  }
  if (action === 'shell') return [HTTP.ok, lab];
  // Check 12: verify may run beside this lab's up, and nothing else beside anything.
  const busy = jobs.find((job: Pick<Job, 'id' | 'action' | 'phase'>) => !(action === 'verify' && job.id === id && job.action === 'run' && job.phase === 'up'));
  if (busy) return [HTTP.conflict, `busy: ${busy.id} ${busy.action}`];
  return [HTTP.ok, lab];
}

// D5 limits, in milliseconds and bytes; createServer's `limits` option replaces any of them (tests pass smaller ones).
export const STOP_GRACE: number = 5000;
export const KILL_WAIT: number = 2000;
export const CHECK_TIMEOUT: number = 10000;
export const LAB_OUTPUT_MAX: number = MIB;
export const LAB_QUIET: number = 2000;
export const LAB_LINE_MAX: number = 65536;
const POLL = 20;
// D5: the names a script gets from the server's environment, when set, besides the lab's own `env` names.
export const LAB_ENV_ALLOW: string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL'];
export const labEnv = (env: Env, lab: Pick<Lab, 'env'>): Record<string, string> =>
  Object.fromEntries([...new Set([...LAB_ENV_ALLOW, ...(lab.env ?? [])])].flatMap((envName: string): [string, string][] => {
    const value = env[envName];
    return typeof value === 'string' ? [[envName, value]] : [];
  }));

export function labShell(ws: string, id: string, env: Env) {
  const [status, lab] = labRefusal(ws, 'shell', id, env);
  if (status !== HTTP.ok) return lab;
  const script = lab.shell;
  if (!script) throw new Error('labShell: expected a shell script');
  return scriptStartRefusal(ws, script) ?? { command: [join(ws, script.script)], env: labEnv(env, lab) };
}

// D6: one output stream's lines. write() decodes with a streaming UTF-8 decoder and passes on each complete line;
// end() the final partial one. In a line every character inside any match of any value is marked, and each run of
// marked characters becomes one [redacted], so overlapping or nested values leave nothing of either. The line is
// then cut at \r, and a piece that starts with lab: once its escape sequences and invisible characters are set aside
// gets "> " in front, so a script never writes a line that reads "lab: ". A line over `lineMax` characters is
// dropped, with the rest of it up to the next \n, and one line of the server's own (emit's second argument true)
// said in its place.
export const LONG_LINE: string = `lab: a line over ${LAB_LINE_MAX} characters is not shown`;
// What the "lab:" test sets aside (the output keeps it): ESC sequences (CSI, OSC to BEL or ST, and two-character
// ones), C0 controls but tab, DEL, C1, zero-width, bidi, word-joiner and BOM characters.
const INVISIBLE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[\s\S]?|[\x00-\x08\x0a-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
export function redactLine(line: string, values: Iterable<string>): string {
  const marked = new Uint8Array(line.length);
  for (const value of values) for (let i = line.indexOf(value); i !== -1; i = line.indexOf(value, i + 1)) marked.fill(1, i, i + value.length);
  let out = '';
  for (let i = 0; i < line.length;) {
    let j = i;
    while (j < line.length && marked[j] === marked[i]) j++;
    out += marked[i] ? '[redacted]' : line.slice(i, j);
    i = j;
  }
  return out;
}
export function lineRedactor(values: Iterable<string>, emit: LineEmitter, lineMax: number = LAB_LINE_MAX): LineRedactor {
  const dec = new StringDecoder('utf8');
  let buf = '', skip = false;
  const line = (rawLine: string) => {
    redactLine(rawLine, values).split('\r').forEach((piece: string, i: number) => {
      if (i === 0 || piece !== '') emit(piece.replace(INVISIBLE_RE, '').startsWith('lab:') ? `> ${piece}` : piece, false);
    });
  };
  const take = (text: string) => {
    if (skip) {
      const i = text.indexOf('\n');
      if (i === -1) return;
      skip = false;
      text = text.slice(i + 1);
    }
    const parts = (buf + text).split('\n');
    const last = parts.pop();
    if (last === undefined) throw new Error('lineRedactor: expected a split part');
    buf = last;
    for (const completeLine of parts) (completeLine.length > lineMax ? emit(LONG_LINE, true) : line(completeLine));
    if (buf.length > lineMax) { emit(LONG_LINE, true); skip = true; buf = ''; }
  };
  return {
    write: (chunk: OutputChunk) => take(dec.write(chunk)),
    end: () => {
      take(dec.end());
      if (buf !== '') line(buf);
      buf = '';
    },
  };
}

const sleep = (ms: number) => new Promise<void>((ok: () => void) => setTimeout(ok, ms));
// A process group still has a member: signal 0 to it succeeds (EPERM: it exists, so it counts).
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch (caught) { return errorCode(caught) === 'EPERM'; } };
const signalGroup = (pgid: number, sig: NodeJS.Signals) => { try { process.kill(-pgid, sig); } catch { /* the group is gone */ } };
// D5's Stop sequence on one group: SIGTERM; SIGKILL once STOP_GRACE has passed with the group still there; then at
// most KILL_WAIT for it to go, polled every 20 ms. True when the group is gone. Every signal goes to the group.
export async function stopGroup(pgid: number, effectiveLimits: StopLimits): Promise<boolean> {
  signalGroup(pgid, 'SIGTERM');
  for (const end = Date.now() + effectiveLimits.STOP_GRACE; groupAlive(pgid) && Date.now() < end;) await sleep(POLL);
  if (!groupAlive(pgid)) return true;
  signalGroup(pgid, 'SIGKILL');
  for (const end = Date.now() + effectiveLimits.KILL_WAIT; groupAlive(pgid) && Date.now() < end;) await sleep(POLL);
  return !groupAlive(pgid);
}

// Recheck path and pin immediately before start. A script whose first two bytes are not #! is refused, as in lint.
export function scriptStartRefusal(ws: string, cmd: Command): string | null {
  const script = checkPinnedScript(ws, cmd);
  if (!script?.matchesPin) return `not started, pin mismatch: ${cmd.script}`;
  return script.hasShebang ? null : 'could not start: ENOEXEC';
}

// D5 start: run the script by its absolute path, with no shell or argument, from the workspace root. It leads a
// process group, with only `env` and stdin ignored. Return { child } or { error } with the refusal line.
function launch(ws: string, cmd: Command, env: Record<string, string>): LaunchResult {
  const refusal = scriptStartRefusal(ws, cmd);
  if (refusal !== null) return { error: refusal };
  try {
    return { child: spawn(join(ws, cmd.script), [], { cwd: ws, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (caught) {
    return { error: `could not start: ${errorCode(caught) ?? 'error'}` };
  }
}

// Runs one script of a job to its end. Its output goes line by line through the redactor to `put` (or is read and
// dropped when `put` is null). At `ms`, or when the job is stopped, its group gets the Stop sequence; when the leader
// exits first, the rest of its group gets it. Resolves after close, once both streams' final lines are out:
// { error } or { code, timedOut, stopped (the Stop sequence began before the leader exited), gone }.
function runScript(job: Job, ws: string, cmd: Command, env: Record<string, string>, ms: number, put: LineEmitter | null, values: string[], effectiveLimits: StopLimits): Promise<ScriptResult> {
  const { child, error } = launch(ws, cmd, env);
  if (error !== undefined) return Promise.resolve({ error });
  // A file that cannot be executed (EACCES, ENOENT) gives no pid and an error event.
  const pgid = child.pid;
  if (pgid === undefined) return new Promise((done: (result: ScriptResult) => void) => child.once('error', (spawnError: Error) => done({ error: `could not start: ${errorCode(spawnError) ?? 'error'}` })));
  return new Promise((done: (result: ScriptResult) => void) => {
    job.pgid = pgid;
    let timedOut = false, exited = false, stopped = false, code: ScriptExit['code'] = null, finished = false;
    const halt = () => { if (!exited) stopped = true; return (job.stopping ??= stopGroup(pgid, effectiveLimits)); };
    job.halt = halt;
    const streams = [child.stdout, child.stderr];
    const lines = streams.map((stream: ScriptStream) => {
      if (!put) { stream.resume(); return null; }
      const redactor = lineRedactor(values, put);
      stream.on('data', redactor.write);
      return redactor;
    });
    const timer = setTimeout(() => { timedOut = true; halt(); }, ms);
    const finish = async (result: ScriptExit) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const redactor of lines) redactor?.end();
      const gone = job.stopping ? await job.stopping : true;
      job.pgid = null;
      job.halt = null;
      job.stopping = null;
      done({ ...result, gone });
    };
    child.on('exit', (exitCode: number | null, sig: NodeJS.Signals | null) => {
      clearTimeout(timer);
      exited = true; // from here halt() runs the sequence on the rest of the group, and does not count as a stop
      code = exitCode ?? sig;
      // A process that left the group can hold a pipe open; once the group is gone, stop waiting for close.
      halt().then(() => setTimeout(() => streams.forEach((stream: ScriptStream) => stream.destroy()), EXITED_GROUP_PIPE_CLOSE_DELAY_MS).unref());
    });
    child.on('close', () => finish({ code, timedOut, stopped }));
  });
}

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

// A value shorter than LAB_ENV_VALUE_MIN would match too much, and check 11 refuses it for a run.
export function labSecretValues(labs: Record<string, Pick<Lab, 'env'>>, env: Env): [string, string][] {
  return [...new Set(Object.values(labs).flatMap((lab: Pick<Lab, 'env'>) => lab.env ?? []))].flatMap((envName: string): [string, string][] => {
    const value = env[envName];
    return typeof value === 'string' && value.length >= LAB_ENV_VALUE_MIN ? [[envName, value]] : [];
  });
}

// D6: one [path, name] per file and declared value for the start warning of teach serve --labs.
export function secretHits(files: readonly (readonly [string, unknown])[], labs: Record<string, Pick<Lab, 'env'>>, env: Env): [string, string][] {
  const values = labSecretValues(labs, env);
  return files.flatMap(([filePath, body]: readonly [string, unknown]) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    return findSecrets(bytes, values, undefined, { shapeText: null, first: true })
      .map(({ kind }): [string, string] => [filePath, kind]);
  });
}
