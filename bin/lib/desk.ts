import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { sha256Hex } from './hash.ts';
import { resolveVault } from './resolve.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';

const LINE_BYTES_MAX = 65536;
const LINE_FEED = 0x0a;
const VALUE_LENGTH_MAX = 256;
const ID_LENGTH_MAX = 128;
const LOG_NAME_LENGTH_MAX = 64;
const DEFAULT_PROTOCOL = '2025-06-18';
const RUN_FOLDER = '.research-tasks';
const RUN_RECORD = 'desk-run.json';
const RUN_RECEIPT = 'receipt-hand_in.json';
const RUN_CANCELLED = 'cancelled';
const RUN_KEY = /^run-[a-z0-9]{12}$/;
const TICKET = /^(run-[a-z0-9]{12})\.([hes])\.[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const RUN_KEY_BYTES = 6;
const TICKET_BYTES = 32;
const MAX_MINUTES = 120;
const MS_PER_MINUTE = 60_000;
const PRIVATE_MODE = 0o600;
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS']);
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
const TOOL_LETTERS = { hand_in: 'h', read_evidence: 'e', run_step: 's' };
const TOOL_NAMES = Object.keys(TOOL_LETTERS).filter(isTool);
const TOOLS = TOOL_NAMES.map((name: Tool) => ({
  name,
  inputSchema: {
    type: 'object', properties: { ticket: { type: 'string' }, value: { type: 'string' } },
    required: ['ticket'], additionalProperties: false,
  },
}));

type Tool = keyof typeof TOOL_LETTERS;
type RunRecord = { hashes: Record<Tool, string>; expires: string };
type DeskOptions = { cwd?: string; env?: NodeJS.ProcessEnv; now?: Date; onLogError?: () => void };
type ToolResult = { content: [{ type: 'text'; text: string }]; isError?: true };

function isTool(name: unknown): name is Tool {
  return typeof name === 'string' && Object.hasOwn(TOOL_LETTERS, name);
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH.test(value);
}

function runFolder(vault: string, runKey: string): string {
  if (!RUN_KEY.test(runKey)) throw new Error('invalid desk run key');
  const tasks = join(vault, RUN_FOLDER);
  const run = join(tasks, runKey);
  assertInsideWorkspaceFolder(vault, tasks, run);
  return run;
}

function runFile(run: string, name: string) {
  assertInsideWorkspaceFolder(dirname(run), run);
  const path = join(run, name);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  // A marker link cancels the run regardless of its target.
  if (entry && !entry.isFile() && !(name === RUN_CANCELLED && entry.isSymbolicLink())) {
    throw new Error('desk run file must be a regular file');
  }
  return { path, entry };
}

function readRun(run: string): RunRecord {
  const { path } = runFile(run, RUN_RECORD);
  const data = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(data) || !isRecord(data.hashes)) throw new Error('invalid desk run');
  const { hand_in: handIn, read_evidence: readEvidence, run_step: runStep } = data.hashes;
  const { expires } = data;
  if (!isHash(handIn) || !isHash(readEvidence) || !isHash(runStep)
      || typeof expires !== 'string' || !Number.isFinite(Date.parse(expires))) {
    throw new Error('invalid desk run');
  }
  return { hashes: { hand_in: handIn, read_evidence: readEvidence, run_step: runStep }, expires };
}

function writeRunFile(fd: number, bytes: string): void {
  try { writeFileSync(fd, bytes); }
  finally { closeSync(fd); }
}

function createRunFile(run: string, name: string, data: unknown): boolean {
  const temporaryName = `.desk-${randomUUID()}.tmp`;
  const bytes = JSON.stringify(data) + '\n';
  const temporary = openSync(runFile(run, temporaryName).path, 'wx', PRIVATE_MODE);
  try {
    writeRunFile(temporary, bytes);
    const { path } = runFile(run, name);
    const source = runFile(run, temporaryName).path;
    try { linkSync(source, path); }
    catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      if (!LINK_UNSUPPORTED.has(errorCode(error) ?? '')) throw error;
      // On a filesystem without hard links, a process killed during a receipt write leaves the run unusable.
      let fd: number;
      try { fd = openSync(runFile(run, name).path, 'wx', PRIVATE_MODE); }
      catch (openError) { if (errorCode(openError) === 'EEXIST') return false; throw openError; }
      writeRunFile(fd, bytes);
    }
    return true;
  } finally {
    // A killed process can leave a .desk-<id>.tmp file in the run folder, and later calls ignore it.
    try { unlinkSync(runFile(run, temporaryName).path); }
    catch { /* Cleanup cannot change the publication result. */ }
  }
}

export function createProbeRun(vault: string, minutes: number, now = new Date(), runKeyBytes = randomBytes(RUN_KEY_BYTES)) {
  if (!isIntegerInRange(minutes, 1, MAX_MINUTES)) throw new Error('--minutes must be an integer from 1 to 120');
  if (!statSync(vault, { throwIfNoEntry: false })?.isDirectory()) throw new Error('desk probe-run: vault must be an existing directory');
  const runKey = 'run-' + runKeyBytes.toString('hex');
  const run = runFolder(vault, runKey);
  runFile(run, RUN_RECORD);
  try { mkdirSync(dirname(run)); }
  catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
  mkdirSync(run);
  const issue = (tool: Tool) => `${runKey}.${TOOL_LETTERS[tool]}.${randomBytes(TICKET_BYTES).toString('base64url')}`;
  const tickets = { hand_in: issue('hand_in'), read_evidence: issue('read_evidence'), run_step: issue('run_step') };
  const hashes = {
    hand_in: sha256Hex(tickets.hand_in),
    read_evidence: sha256Hex(tickets.read_evidence),
    run_step: sha256Hex(tickets.run_step),
  };
  const expires = new Date(now.getTime() + minutes * MS_PER_MINUTE).toISOString();
  if (!createRunFile(run, RUN_RECORD, { hashes, expires })) throw new Error('desk run record already exists');
  return { runKey, tickets, expires };
}

export function cancelRun(vault: string, runKey: string): void {
  const run = runFolder(vault, runKey);
  readRun(run);
  const { path, entry } = runFile(run, RUN_CANCELLED);
  if (entry) return;
  let fd: number;
  try { fd = openSync(path, 'wx', PRIVATE_MODE); }
  catch (error) { if (errorCode(error) === 'EEXIST') return; throw error; }
  closeSync(fd);
}

function readReceipt(run: string): string | undefined {
  const { path, entry } = runFile(run, RUN_RECEIPT);
  if (!entry) return;
  const data = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(data) || !isHash(data.valueSha256)) throw new Error('invalid desk receipt');
  return data.valueSha256;
}

function accepted(text: string): ToolResult {
  return { content: [{ type: 'text', text: 'accepted: ' + text }] };
}

function refused(reason: string): ToolResult {
  return { content: [{ type: 'text', text: 'refused: ' + reason }], isError: true };
}

function callTool(name: unknown, args: unknown, options: DeskOptions): ToolResult {
  if (!isTool(name)) return refused('unknown-tool');
  if (!isRecord(args) || typeof args.ticket !== 'string'
      || (Object.hasOwn(args, 'value') && (typeof args.value !== 'string' || !args.value.isWellFormed()
        || [...args.value].length > VALUE_LENGTH_MAX))
      || Object.keys(args).some((key: string) => key !== 'ticket' && key !== 'value')) return refused('bad-arguments');
  if (!args.ticket) return refused('no-ticket');
  const [, runKey, letter] = TICKET.exec(args.ticket) ?? [];
  if (!runKey || !letter) return refused('bad-ticket');
  const ticketHash = Buffer.from(sha256Hex(args.ticket), 'hex');
  let run: string;
  let record: RunRecord;
  try {
    const { path: vault } = resolveVault(options);
    run = runFolder(vault, runKey);
    record = readRun(run);
  } catch {
    return refused('bad-ticket');
  }
  const issuedTool = TOOL_NAMES.find((tool: Tool) => TOOL_LETTERS[tool] === letter);
  if (!issuedTool || !timingSafeEqual(ticketHash, Buffer.from(record.hashes[issuedTool], 'hex'))) return refused('bad-ticket');
  if (issuedTool !== name) return refused('wrong-tool');
  // A cancel cannot stop a hand_in that passed its check before the marker was made.
  if (runFile(run, RUN_CANCELLED).entry) return refused('cancelled');
  if ((options.now?.getTime() ?? Date.now()) >= Date.parse(record.expires)) return refused('expired');
  if (name === 'read_evidence') return accepted(`read_evidence run ${runKey}`);
  if (name === 'run_step') return accepted('run_step');
  const valueSha256 = sha256Hex(typeof args.value === 'string' ? args.value : '');
  const existing = readReceipt(run);
  if (existing === valueSha256) return accepted('hand_in');
  if (existing !== undefined) return refused('already-used');
  if (createRunFile(run, RUN_RECEIPT, { valueSha256 })) return accepted('hand_in');
  const published = readReceipt(run);
  if (published === undefined) throw new Error('missing desk receipt after publication race');
  return published === valueSha256 ? accepted('hand_in') : refused('already-used');
}

function logCall(path: string, tool: string, acceptedCall: boolean): void {
  const parent = dirname(path);
  if (resolve(parent).split(sep).includes(RUN_FOLDER) || realpathSync.native(parent).split(sep).includes(RUN_FOLDER)) {
    throw new Error('desk log must be outside run state');
  }
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error('desk log must be a regular file');
  const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY
    | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags, PRIVATE_MODE);
  try {
    const log = fstatSync(fd, { bigint: true });
    if (!log.isFile()) throw new Error('desk log must be a regular file');
    const stdout = fstatSync(1, { bigint: true });
    if (log.dev === stdout.dev && log.ino === stdout.ino) return;
    writeFileSync(fd, JSON.stringify({ tool, accepted: acceptedCall }) + '\n');
  } finally {
    closeSync(fd);
  }
}

function answerDeskMessage<Result>(message: unknown, options: DeskOptions, encode: (answer: unknown) => Result): Result | undefined {
  let id: string | number | undefined;
  try {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
    const { id: candidate, method } = message;
    if (!Object.hasOwn(message, 'id') || !(typeof candidate === 'string' && [...candidate].length <= ID_LENGTH_MAX
        || typeof candidate === 'number' && Number.isFinite(candidate))) return;
    id = candidate;
    const params = isRecord(message.params) ? message.params : {};
    let result: unknown;
    switch (method) {
      case 'notifications/initialized': return;
      case 'tools/call': {
        const logPath = (options.env ?? process.env).RESEARCH_VAULT_DESK_LOG;
        let tool = '';
        let acceptedCall = false;
        try {
          if (logPath && typeof params.name === 'string') tool = [...params.name].slice(0, LOG_NAME_LENGTH_MAX).join('');
          const call = callTool(params.name, params.arguments, options);
          const answer = encode({ jsonrpc: '2.0', id, result: call });
          acceptedCall = !call.isError;
          return answer;
        } finally {
          if (logPath) {
            try { logCall(logPath, tool, acceptedCall); }
            catch { options.onLogError?.(); }
          }
        }
      }
      case 'tools/list': result = { tools: TOOLS }; break;
      case 'ping': result = {}; break;
      case 'initialize': {
        const pkg = parseJson(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
        result = {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'desk', version: isRecord(pkg) && typeof pkg.version === 'string' ? pkg.version : undefined },
        };
        break;
      }
      default: return encode({ jsonrpc: '2.0', id, error: { code: METHOD_NOT_FOUND, message: 'Method not found' } });
    }
    return encode({ jsonrpc: '2.0', id, result });
  } catch {
    if (id === undefined) return;
    try { return encode({ jsonrpc: '2.0', id, error: { code: INTERNAL_ERROR, message: 'internal error' } }); }
    catch { return undefined; }
  }
}

export async function handleDeskMessage(message: unknown, options: DeskOptions = {}): Promise<unknown> {
  return answerDeskMessage(message, options, answer => answer);
}

export async function handleDeskLine(line: string, options: DeskOptions = {}): Promise<string | undefined> {
  let message: unknown;
  try { message = parseJson(line); } catch { return; }
  return answerDeskMessage(message, options, JSON.stringify);
}

export async function* deskLines(chunks: AsyncIterable<Buffer>, observeRetainedBytes?: (bytes: number) => void): AsyncGenerator<string> {
  const line = Buffer.alloc(LINE_BYTES_MAX);
  let size = 0;
  let dropping = false;
  // Let tests inspect the retained line bytes before each pull from the source.
  observeRetainedBytes?.(size);
  for await (const chunk of chunks) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(LINE_FEED, start);
      const stop = end === -1 ? chunk.length : end;
      const length = stop - start;
      if (!dropping && size + length <= line.length) {
        chunk.copy(line, size, start, stop);
        size += length;
      } else {
        size = 0;
        dropping = true;
      }
      if (end === -1) break;
      if (!dropping) yield line.toString('utf8', 0, size);
      size = 0;
      dropping = false;
      start = end + 1;
    }
    observeRetainedBytes?.(size);
  }
  if (!dropping && size) yield line.toString('utf8', 0, size);
}
