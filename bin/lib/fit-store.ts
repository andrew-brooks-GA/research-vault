import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { assertInsideWorkspaceFolder, isInside } from './containment.ts';
import { FIT_SCRATCH_DIR } from './files.ts';
import { sha256Hex } from './hash.ts';
import { fitStorePath } from './resolve.ts';
import { MS_PER_MINUTE } from './time.ts';
import { KIB, MIB } from './units.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';

const FIT_TEXT_MAX_KIB = 64;
const FIT_TEXT_BYTES = FIT_TEXT_MAX_KIB * KIB;
const FIT_RUBRIC_MAX_BYTES = MIB;
const FIT_REPLY_WAIT_MINUTES = 30;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const AGENT_ID = /^[a-zA-Z0-9_-]+$/;
const FIT_HASH = '[a-f0-9]{64}';
export const FIT_PATH_LINE_BREAK_RE = /[\r\n\u2028\u2029]/;
const PROMPT = new RegExp(`^Rubric: ([^\\r\\n]+)\\r?\\nPage: ([^\\r\\n]+)\\r?\\nFit hash: (${FIT_HASH})$`);
const REPLY_NAME = /^([a-zA-Z0-9_-]+)\.reply-([1-9]\d*)\.json$/;
const PROMPT_SUFFIX = '.prompt.json';

type Route = 'SubagentStop' | 'SubagentHandback';

function fitStore(): string {
  return fitStorePath({ platform: process.platform, home: homedir(), env: process.env });
}

export function rubricPath(workspace: string, hash: string): string {
  if (!new RegExp(`^${FIT_HASH}$`).test(hash)) throw new Error('invalid fit hash');
  return join(workspace, FIT_SCRATCH_DIR, hash, 'rubric.md');
}

function parsePrompt(prompt: string) {
  const [whole, rubric, page, hash] = PROMPT.exec(prompt) ?? [];
  return whole === prompt && rubric && page && hash && isAbsolute(rubric) && isAbsolute(page) &&
    !FIT_PATH_LINE_BREAK_RE.test(rubric) && !FIT_PATH_LINE_BREAK_RE.test(page) ? { rubric, page, hash } : null;
}

export const isFitReader = (name: unknown): boolean => name === 'research-vault:fit-reader';

function promptMatches(prompt: string, hash: string, workspace: string, page: string): boolean {
  const parsed = parsePrompt(prompt);
  if (parsed?.hash !== hash) return false;
  const expected = rubricPath(workspace, hash);
  if (!isInside(workspace, parsed.rubric) || !isInside(workspace, parsed.page)) return false;
  try {
    return realpathSync.native(parsed.rubric) === realpathSync.native(expected) && realpathSync.native(parsed.page) === page;
  } catch { return false; }
}

function limited(text: string) {
  const bytes = Buffer.from(text);
  const cut = bytes.length > FIT_TEXT_BYTES;
  return { text: cut ? new TextDecoder().decode(bytes.subarray(0, FIT_TEXT_BYTES), { stream: true }) : text, cut };
}

// Publish a complete record in one filesystem operation so the CLI never sees a partial write.
function completeFile(dir: string, body: string, publish: (temp: string) => void): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
  const temp = join(dir, `.${randomUUID()}.tmp`);
  writeFileSync(temp, body, { flag: 'wx', mode: PRIVATE_FILE });
  try { publish(temp); } finally {
    try { unlinkSync(temp); } catch (err) { if (errorCode(err) !== 'ENOENT') throw err; }
  }
}

function checkedRubricFolder(workspace: string, path: string, { checkFile = false } = {}) {
  const folder = dirname(path);
  const scratch = dirname(folder);
  assertInsideWorkspaceFolder(workspace, scratch);
  assertInsideWorkspaceFolder(scratch, folder, checkFile ? path : folder, { regular: true });
  return { folder, scratch };
}

function readRubric(path: string): Buffer | 'unreadable' | 'not a regular file' | 'too large' {
  try {
    if (!lstatSync(path).isFile()) return 'not a regular file';
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return 'not a regular file';
      if (stat.size > FIT_RUBRIC_MAX_BYTES) return 'too large';
      const bytes = Buffer.allocUnsafe(FIT_RUBRIC_MAX_BYTES);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) return bytes.subarray(0, length);
        length += count;
      }
      // A file can grow after it is opened. Check without reading past the limit.
      return fstatSync(fd).size > FIT_RUBRIC_MAX_BYTES ? 'too large' : bytes;
    } finally { closeSync(fd); }
  } catch { return 'unreadable'; }
}

function rubricDigest(path: string): string {
  const bytes = readRubric(path);
  return typeof bytes === 'string' ? bytes : sha256Hex(bytes);
}

export function rubricMatches(workspace: string, path: string, expected: Buffer): boolean {
  try { checkedRubricFolder(workspace, path); } catch { return false; }
  const bytes = readRubric(path);
  return typeof bytes !== 'string' && bytes.equals(expected);
}

export function storeRubric(workspace: string, path: string, text: string): void {
  const { folder } = checkedRubricFolder(workspace, path, { checkFile: true });
  completeFile(folder, text, (temp) => renameSync(temp, path));
}

export function removeRubric(workspace: string, path: string): void {
  const { folder, scratch } = checkedRubricFolder(workspace, path);
  rmSync(folder, { recursive: true, force: true });
  assertInsideWorkspaceFolder(workspace, scratch);
  try { rmdirSync(scratch); }
  catch (err) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(err) ?? '')) throw err; }
}

export function storeFitPrompt(agent: unknown, prompt: unknown): void {
  if (typeof agent !== 'string' || !AGENT_ID.test(agent) || typeof prompt !== 'string') return;
  const dir = join(fitStore(), 'agents');
  const { text, cut } = limited(prompt);
  const parsed = cut ? null : parsePrompt(text);
  const record = { prompt: text, exact: parsed !== null, cut, recordedAt: Date.now(), rubricSha256: parsed ? rubricDigest(parsed.rubric) : undefined };
  completeFile(dir, JSON.stringify(record), (temp) => renameSync(temp, join(dir, agent + PROMPT_SUFFIX)));
}

function readFitRecord(dir: string, name: string) {
  return parseJson(readFileSync(join(dir, name), 'utf8'));
}

function replyRubricDigest(dir: string, agent: string): string | undefined {
  let record;
  try { record = readFitRecord(dir, agent + PROMPT_SUFFIX); }
  catch (err) { if (errorCode(err) === 'ENOENT') return undefined; throw err; }
  const parsed = isRecord(record) && typeof record.prompt === 'string' ? parsePrompt(record.prompt) : null;
  return parsed ? rubricDigest(parsed.rubric) : undefined;
}

export function storeFitReply(agent: unknown, reply: unknown, route: Route): void {
  if (typeof agent !== 'string' || !AGENT_ID.test(agent) || typeof reply !== 'string' || !reply) return;
  const dir = join(fitStore(), 'agents');
  const record = { ...limited(reply), route, rubricSha256: replyRubricDigest(dir, agent) };
  completeFile(dir, JSON.stringify(record), (temp) => {
    for (let index = 1; ; index++) {
      try { linkSync(temp, join(dir, `${agent}.reply-${index}.json`)); return; }
      catch (err) { if (errorCode(err) !== 'EEXIST') throw err; }
    }
  });
}

export type FitReply = { agent: string; text: string; cut: boolean };

function recordNames(dir: string): string[] {
  try { return readdirSync(dir).sort(); }
  catch (err) { if (errorCode(err) === 'ENOENT') return []; throw err; }
}

function fitReaderRecords(hash: string, workspace: string, page: string, expectedDigest: string, now?: number) {
  const state = fitStore();
  const dir = join(state, 'agents');
  const names = recordNames(dir);
  if (!names.length) return null;
  const realPage = realpathSync.native(page);
  const scope = sha256Hex(JSON.stringify([hash, realpathSync.native(workspace), realPage]));
  const superseded = join(state, 'superseded', scope);
  const oldRecords = new Set(recordNames(superseded).filter((name) => name.endsWith('.txt'))
    .flatMap((name) => readFileSync(join(superseded, name), 'utf8').split('\n')));
  const accepted = new Map<string, unknown>();
  const pending = new Set<string>();
  for (const name of names) {
    if (!name.endsWith(PROMPT_SUFFIX)) continue;
    const agent = name.slice(0, -PROMPT_SUFFIX.length);
    if (!AGENT_ID.test(agent) || oldRecords.has(agent) || oldRecords.has(name)) continue;
    const prompt = readFitRecord(dir, name);
    if (isRecord(prompt) && prompt.exact === true && prompt.cut === false &&
        typeof prompt.prompt === 'string' && promptMatches(prompt.prompt, hash, workspace, realPage)) {
      accepted.set(agent, prompt.rubricSha256);
      if (now !== undefined && prompt.rubricSha256 === expectedDigest) {
        // Prompt records from before recordedAt use the file's write time.
        const recordedAt = typeof prompt.recordedAt === 'number' ? prompt.recordedAt
          : lstatSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs;
        if (recordedAt !== undefined && now - recordedAt < FIT_REPLY_WAIT_MINUTES * MS_PER_MINUTE) pending.add(agent);
      }
    }
  }
  const replies: FitReply[] = [];
  const mismatched = new Set<string>();
  for (const name of names) {
    const agent = REPLY_NAME.exec(name)?.[1];
    if (!agent || !accepted.has(agent)) continue;
    pending.delete(agent);
    if (oldRecords.has(name)) continue;
    const reply = readFitRecord(dir, name);
    if (!isRecord(reply) || typeof reply.text !== 'string' || typeof reply.cut !== 'boolean') throw new Error(`cannot read fit reply ${name}`);
    if (accepted.get(agent) !== expectedDigest) mismatched.add(agent + PROMPT_SUFFIX);
    else if (Object.hasOwn(reply, 'rubricSha256') && reply.rubricSha256 !== expectedDigest) mismatched.add(name);
    else replies.push({ agent, text: reply.text, cut: reply.cut });
  }
  return { replies, mismatched, superseded, pending: pending.size > 0 };
}

export function fitReplies(hash: string, workspace: string, page: string, expectedDigest: string, now: number) {
  const records = fitReaderRecords(hash, workspace, page, expectedDigest, now);
  return { replies: records?.replies ?? [], pending: records?.pending ?? false, rubricChanged: Boolean(records?.mismatched.size) };
}

// Regeneration sets aside mismatched records and keeps every reply backed by the expected rubric.
export function restartFitReaders(hash: string, workspace: string, page: string, expectedDigest: string): void {
  const records = fitReaderRecords(hash, workspace, page, expectedDigest);
  if (!records?.mismatched.size) return;
  const { mismatched, superseded } = records;
  completeFile(superseded, [...mismatched].join('\n'), (temp) => renameSync(temp, join(superseded, `${randomUUID()}.txt`)));
}

export function runFitHook(handle: (event: unknown) => void): void {
  try { handle(parseJson(readFileSync(0, 'utf8'))); }
  catch { process.stderr.write('research-vault: could not store fit reader event\n'); }
}

// Other reader kinds have workspace-local namespaces. The legacy fit prompt and store stay unchanged.
export type ReaderKind = 'lesson' | 'design' | 'depth' | 'fixes';
function readerFolder(workspace: string, kind: ReaderKind | 'lint'): string {
  let folder = workspace;
  for (const part of [FIT_SCRATCH_DIR, 'readers', kind]) {
    folder = join(folder, part);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('reader capture: invalid store folder');
  }
  return folder;
}

function readerFile(workspace: string, kind: ReaderKind | 'lint', reader: string, suffix: string): string {
  if (!AGENT_ID.test(reader)) throw new Error('reader capture: invalid reader id');
  const file = join(readerFolder(workspace, kind), reader + suffix);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('reader capture: invalid stored file');
  return file;
}

export function storeReaderPrompt(workspace: string, kind: ReaderKind, capture: Record<string, unknown>): string {
  const reader = randomUUID();
  const file = readerFile(workspace, kind, reader, PROMPT_SUFFIX);
  completeFile(dirname(file), JSON.stringify({ ...capture, agentKind: kind, reader }), temp => renameSync(temp, file));
  return reader;
}

export function readReaderPrompt(workspace: string, kind: ReaderKind, reader: string) {
  try {
    const doc = parseJson(readFileSync(readerFile(workspace, kind, reader, PROMPT_SUFFIX), 'utf8'));
    if (isRecord(doc) && doc.agentKind === kind && doc.reader === reader) return doc;
  } catch { /* Refuse without exposing system errors or paths. */ }
  throw new Error('reader capture: prompt is missing or invalid');
}

export function storeReaderReply(workspace: string, kind: ReaderKind, reader: string, reply: unknown, publish: () => void): void {
  const file = readerFile(workspace, kind, reader, '.reply.json');
  if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('reader capture: reply already recorded');
  completeFile(dirname(file), JSON.stringify({ agentKind: kind, reader, reply }), temp => {
    linkSync(temp, file);
    try { publish(); } catch {
      unlinkSync(file);
      throw new Error('reader capture: verdict could not be recorded');
    }
  });
}

// Lint captures machine findings, without inventing a reader or a reader verdict.
export function storeLintReceipt(workspace: string, hash: string, evidence: unknown, publish: () => void): void {
  const file = readerFile(workspace, 'lint', hash, '.reply.json');
  const previous = lstatSync(file, { throwIfNoEntry: false }) ? readFileSync(file) : null;
  completeFile(dirname(file), JSON.stringify({ agentKind: 'lint', reply: evidence }), temp => {
    renameSync(temp, file);
    try { publish(); } catch {
      if (previous) writeFileSync(file, previous); else unlinkSync(file);
      throw new Error('lint capture: verdict could not be recorded');
    }
  });
}
