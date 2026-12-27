import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ID_RE } from './citations.ts';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { writeAtomic } from './fsutil.ts';
import { RUN_KEY as PLAIN_RUN_KEY } from './packet.ts';
import { sha256Hex } from './hash.ts';
import { cleanHiddenCharacters } from './hidden-characters.ts';
import type { Refusal, TicketRefusal } from './research-contract.ts';
import { realVaultPath, resolveVault } from './resolve.ts';
import type { VaultRoot } from './resolve.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { LOCK_BUSY, withWriterLock } from './writer-lock.ts';
import type { LockWait } from './writer-lock.ts';

export const RUN_FOLDER = '.research-tasks';
export const RUN_RECORD = 'run.json';
// The step ticket refusals include `wrong-tool`, `cancelled`, `expired` and `bad-arguments`.
const RUN_CANCELLED = 'cancelled'; // research cancel writes an empty `cancelled` marker.
export const RUN_KEY = /^run-[a-z0-9]{12}$/;
const TICKET_SHAPE = /(run-[a-z0-9]{12})\.(s|j2?|v2?|r([1-8]))\.[A-Za-z0-9_-]{43}/;
const TICKET = new RegExp('^' + TICKET_SHAPE.source + '$');
const HASH = /^[a-fA-F0-9]{64}$/;
// Version 1 writes its entries before the review. Version 2 (spec 58 part one) reviews a candidate first.
const WRITE_FIRST_VERSION = 1;
// Version 3 (spec 59 stage 1) does the same, and its reviewer gives a reason with each finding.
const REVIEW_FIRST_VERSION = 2;
const REASONS_VERSION = 3;
// Version 4 (spec 59 stage 3) also has a ticket for a second judge and one for a second reviewer.
const CORRECTION_VERSION = 4;
// Version 5 (spec 60) also has a decision for a synthesis that is supported except for parts of it.
const IN_PART_VERSION = 5;
export type RunVersion = typeof WRITE_FIRST_VERSION | typeof REVIEW_FIRST_VERSION | typeof REASONS_VERSION | typeof CORRECTION_VERSION | typeof IN_PART_VERSION;
const SCHEMA_VERSIONS: readonly RunVersion[] = [WRITE_FIRST_VERSION, REVIEW_FIRST_VERSION, REASONS_VERSION, CORRECTION_VERSION, IN_PART_VERSION];
const DEFAULT_VERSION: RunVersion = IN_PART_VERSION;
export const isReviewFirst = (version: RunVersion): boolean => version >= REVIEW_FIRST_VERSION;
export const givesReasons = (version: RunVersion): boolean => version >= REASONS_VERSION;
export const hasCorrectionRound = (version: RunVersion): boolean => version >= CORRECTION_VERSION;
export const supportsInPart = (version: RunVersion): boolean => version >= IN_PART_VERSION;
const RECORD_KEYS = ['schemaVersion', 'vault', 'created', 'expires', 'question', 'storeText', 'liveCheck', 'slots', 'step', 'judge', 'reviewer'];
const CORRECTION_KEYS = ['judge2', 'reviewer2'];
const RUN_KEY_BYTES = 6;
const TICKET_BYTES = 32;
const QUESTION_LENGTH_MAX = 2000;
export const SLOTS_MAX = 8; // At most 8 reader slots.
const PAGES_MAX = 8;
const CLAIMS_MAX = 8;
export const RESULT_BYTES_MAX = 262144;
const RUN_MINUTES = 360;
const MS_PER_MINUTE = 60_000;
export const PRIVATE_MODE = 0o600;
export const SINGLE_LINE_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u;
export const MULTILINE_FORBIDDEN = /[\p{Cc}--[\t\n\r]]/v;
export const FRONTMATTER_START = /^[-?:,\[\]{}#&*!|>'"%@`]/u;
// YAML words: null, ~, true, false, yes, no, on, off, y, n, .inf, -.inf, +.inf, .nan.
// The whole values `<<` and `=` also have YAML tags.
// The number alphabet includes digits and a-f A-F x X o O b B _ . , : + -.
const YAML_SCALAR = /^(?:null|~|true|false|yes|no|on|off|y|n|[+-]?\.inf|\.nan|<<|=|[0-9a-fxob_.,:+-]+)$/i;
// A list value is at most 64 code points.
const LIST_VALUE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;
// YAML excludes U+FFFE and U+FFFF entirely.
export const YAML_NONCHARACTER = /[\uFFFE\uFFFF]/u;
// The emitter does not escape U+FEFF as YAML requires.
const YAML_BOM = /\uFEFF/u;
// A subject version can be decimal components such as 22.6.0.
const DECIMAL_VERSION = /^\d+(?:\.\d+)*$/;
const LOOKALIKE_IGNORABLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const PROSE = {
  forbiddenText: /<[\p{L}/!?]|!\[|\]\(|\[\[|:\/\//u, // <letter, </, <!, <?, ![, ](, [[, ://
  inlineMarkup: /[`]|\]:|<.*>|%%/u,
  webAddress: /[wW][wW][wW]\./,
  // A sentence-ending dot can follow the host.
  mailAddress: /\S@[\p{L}\p{Nd}.-]+\.\p{L}{2,}(?!\.*[\p{L}\p{Nd}-])/u,
  blockMarker: /^(?:[#>|]|[-+*](?: |$)|\d{1,9}[.)] |[-*_=~]{3})/u,
  idLookalike: /\d{4}-\d{2}-\d{2}-[\p{L}\p{N}]/u,
};
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS']);

export const RESULT_TEXT_LIMITS = Object.freeze({
  // The limit is 2048 URL characters.
  url: 2048, title: 300, domain: 200, topics: 300, authorityTier: 64, authorityBasis: 64,
  summary: 1000, subjectName: 100, subjectVersion: 64, claim: 600, quote: 1200,
});

type WriteRunBytes = (fd: number, bytes: string) => void;
type RunChoices = { question: string; slots: number; storeText: boolean; liveCheck: boolean };
type TicketHash = { ticketSha256: string };
export type RunRecord = Omit<RunChoices, 'slots'> & {
  schemaVersion: RunVersion; vault: string; created: string; expires: string;
  slots: TicketHash[]; step: TicketHash; judge: TicketHash; reviewer: TicketHash;
  judge2?: TicketHash; reviewer2?: TicketHash;
};
export type TicketOptions = { flag?: string; cwd?: string; env?: NodeJS.ProcessEnv; now?: Date };
export type RunLockOptions = TicketOptions & { lockWaitMs?: number; lockPollMs?: number; monotonicNow?: () => number;
  event?: (point: 'waiting-for-writer-lock') => void };
type ResultReason = 'unknown-field' | 'missing-field' | 'wrong-type' | 'too-long' | 'empty'
  | 'too-many-pages' | 'too-many-claims' | 'bad-text';

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH.test(value);
}

function hasKeys(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export const codePointLength = (value: string) => [...value].length;
export const isWellFormedText = (value: string) => value.isWellFormed() && !value.includes('\0');

export function hasYamlScalarForm(value: string): boolean {
  return YAML_SCALAR.test(value.trim()) || YAML_BOM.test(value) || YAML_NONCHARACTER.test(value);
}

export function isSafeListValue(value: string): boolean {
  // Capture trims trailing spaces before writing list values.
  return LIST_VALUE.test(value) && !hasYamlScalarForm(value);
}

export function hasProhibitedFrontmatter(value: string): boolean {
  const clean = cleanHiddenCharacters(value);
  return FRONTMATTER_START.test(clean.trim()) || hasYamlScalarForm(clean);
}

export const containsTicket = (value: string) => TICKET_SHAPE.test(value);

export function hasProhibitedProse(value: string, runKey: string): boolean {
  const folded = value.replace(LOOKALIKE_IGNORABLE, '').toLowerCase();
  return PROSE.forbiddenText.test(value) || (runKey !== '' && folded.includes(runKey))
    || !value.matchAll(ID_RE).next().done || PROSE.inlineMarkup.test(value)
    || PROSE.webAddress.test(value) || PROSE.mailAddress.test(value) || PROSE.blockMarker.test(value.trim())
    || PROSE.idLookalike.test(folded);
}

function isQuestion(value: unknown): value is string {
  if (typeof value !== 'string' || !value.isWellFormed() || SINGLE_LINE_FORBIDDEN.test(value)) return false;
  return isIntegerInRange([...value.trim()].length, 1, QUESTION_LENGTH_MAX);
}

function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

function isTicketHash(value: unknown): value is TicketHash {
  return isRecord(value) && hasKeys(value, 'ticketSha256') && isHash(value.ticketSha256);
}

export function runFolder(vault: string, runKey: string): string {
  if (!RUN_KEY.test(runKey)) throw new Error('invalid research run key');
  const tasks = join(vault, RUN_FOLDER);
  const run = join(tasks, runKey);
  assertInsideWorkspaceFolder(vault, tasks, run);
  return run;
}

// The run folder of an unprotected run, which the skill's workflow script fills with its quote and
// plan files. It is made here, at its own place under the vault, or refused: a `.research-tasks` or
// a run folder that a link takes elsewhere would move those files out of the vault.
export function ensurePlainRunFolder(vault: string, runKey: string): string {
  if (!PLAIN_RUN_KEY.test(runKey)) throw new Error('research folder takes a run key: run- and six or more letters or digits');
  if (!statSync(vault, { throwIfNoEntry: false })?.isDirectory()) throw new Error('research folder: vault must be an existing directory');
  const realVault = realpathSync.native(vault);
  const tasks = join(realVault, RUN_FOLDER);
  const run = join(tasks, runKey);
  assertInsideWorkspaceFolder(realVault, tasks, run);
  mkdirSync(run, { recursive: true });
  assertInsideWorkspaceFolder(realVault, tasks, run);
  // The workflow writes quote and plan files by name into this folder. A link or a folder planted
  // under one of those names would take the write elsewhere, so only regular files may be here.
  for (const entry of readdirSync(run, { withFileTypes: true })) {
    if (!entry.isFile()) throw new Error('research folder: the run folder holds an entry that is not a regular file. Use a new run key.');
  }
  return run;
}

export function runFile(run: string, name: string) {
  assertInsideWorkspaceFolder(dirname(run), run);
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) throw new Error('invalid research run file name');
  const path = join(run, name);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  // A marker link cancels the run regardless of its target.
  if (entry && !entry.isFile() && !(name === RUN_CANCELLED && entry.isSymbolicLink())) {
    throw new Error('research run file must be a regular file');
  }
  return { path, entry };
}

function writeRunFile(fd: number, bytes: string, write: WriteRunBytes): void {
  try { write(fd, bytes); }
  finally { closeSync(fd); }
}

export function createRunFile(run: string, name: string, data: unknown, write: WriteRunBytes = writeFileSync): boolean {
  const temporaryName = `.desk-${randomUUID()}.tmp`;
  const bytes = JSON.stringify(data) + '\n';
  const temporary = openSync(runFile(run, temporaryName).path, 'wx', PRIVATE_MODE);
  try {
    writeRunFile(temporary, bytes, write);
    const { path } = runFile(run, name);
    const source = runFile(run, temporaryName).path;
    try { linkSync(source, path); }
    catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      if (!LINK_UNSUPPORTED.has(errorCode(error) ?? '')) throw error;
      // On a filesystem without hard links, a killed writer can leave the destination incomplete.
      let fd: number;
      try { fd = openSync(runFile(run, name).path, 'wx', PRIVATE_MODE); }
      catch (openError) { if (errorCode(openError) === 'EEXIST') return false; throw openError; }
      writeRunFile(fd, bytes, write);
    }
    return true;
  } finally {
    // A killed process can leave a .desk-<id>.tmp file in the run folder, and later calls ignore it.
    try { unlinkSync(runFile(run, temporaryName).path); }
    catch { /* Cleanup cannot change the publication result. */ }
  }
}

function readRunFile(vault: string, run: string): RunRecord {
  const { path } = runFile(run, RUN_RECORD);
  const data = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(data)) throw new Error('invalid research run');
  const { schemaVersion, created, expires, question, storeText, liveCheck, slots, step, judge, reviewer, judge2, reviewer2 } = data;
  const version = SCHEMA_VERSIONS.find(known => known === schemaVersion);
  if (version === undefined || !hasKeys(data, ...RECORD_KEYS, ...(hasCorrectionRound(version) ? CORRECTION_KEYS : []))
      || data.vault !== vault || !isIsoTime(created) || !isIsoTime(expires)
      || Date.parse(expires) - Date.parse(created) !== RUN_MINUTES * MS_PER_MINUTE
      || !isQuestion(question) || typeof storeText !== 'boolean' || typeof liveCheck !== 'boolean'
      || !Array.isArray(slots) || !isIntegerInRange(slots.length, 1, SLOTS_MAX)
      || !slots.every(isTicketHash) || !isTicketHash(step) || !isTicketHash(judge) || !isTicketHash(reviewer)) throw new Error('invalid research run');
  const record = { schemaVersion: version, vault, created, expires, question, storeText, liveCheck, slots, step, judge, reviewer };
  if (!hasCorrectionRound(version)) return record;
  if (!isTicketHash(judge2) || !isTicketHash(reviewer2)) throw new Error('invalid research run');
  return { ...record, judge2, reviewer2 };
}

export function readRun(vault: string, runKey: string): RunRecord {
  const realVault = realpathSync.native(vault);
  return readRunFile(realVault, runFolder(realVault, runKey));
}

export function loadRun(runKey: string, options: TicketOptions): { vault: VaultRoot; run: string; record: RunRecord } | undefined {
  try {
    const vault = realVaultPath(resolveVault(options).path);
    const run = runFolder(vault, runKey);
    const record = readRun(vault, runKey);
    return { vault, run, record };
  } catch { return undefined; }
}

export function issueRunTickets(runKey: string, version: RunVersion, slots: number) {
  const issue = (suffix: string) => `${runKey}.${suffix}.${randomBytes(TICKET_BYTES).toString('base64url')}`;
  const readers = Array.from({ length: slots }, (_, i) => issue(`r${i + 1}`));
  const tickets = { readers, step: issue('s'), judge: issue('j'), reviewer: issue('v'),
    ...(hasCorrectionRound(version) ? { judge2: issue('j2'), reviewer2: issue('v2') } : {}) };
  const hash = (ticket: string): TicketHash => ({ ticketSha256: sha256Hex(ticket) });
  const hashes = { slots: readers.map(hash), step: hash(tickets.step), judge: hash(tickets.judge), reviewer: hash(tickets.reviewer),
    ...(tickets.judge2 !== undefined && tickets.reviewer2 !== undefined
      ? { judge2: hash(tickets.judge2), reviewer2: hash(tickets.reviewer2) } : {}) };
  return { tickets, hashes };
}

export function createRun(vault: string, choices: RunChoices, now = new Date(), runKeyBytes = randomBytes(RUN_KEY_BYTES),
  { writeRecord, version = DEFAULT_VERSION }: { writeRecord?: WriteRunBytes; version?: RunVersion } = {}) {
  const { question, slots, storeText, liveCheck } = choices;
  if (!isQuestion(question)) throw new Error('--question must be 1 to 2000 characters without control characters');
  if (hasProhibitedFrontmatter(question)) throw new Error('--question contains a prohibited frontmatter form');
  if (!isIntegerInRange(slots, 1, SLOTS_MAX)) throw new Error('--slots must be an integer from 1 to 8');
  if (typeof storeText !== 'boolean' || typeof liveCheck !== 'boolean') throw new Error('research run choices must be booleans');
  if (!statSync(vault, { throwIfNoEntry: false })?.isDirectory()) throw new Error('research start: vault must be an existing directory');
  const realVault = realpathSync.native(vault);
  const runKey = 'run-' + runKeyBytes.toString('hex');
  const run = runFolder(realVault, runKey);
  runFile(run, RUN_RECORD);
  const created = now.toISOString();
  const expires = new Date(now.getTime() + RUN_MINUTES * MS_PER_MINUTE).toISOString();
  const { tickets, hashes } = issueRunTickets(runKey, version, slots);
  const record: RunRecord = {
    schemaVersion: version, vault: realVault, created, expires, question: question.trim(), storeText, liveCheck, ...hashes,
  };
  const tasks = dirname(run);
  let madeTasks = false;
  let madeRun = false;
  try {
    try {
      mkdirSync(tasks);
      madeTasks = true;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    mkdirSync(run);
    madeRun = true;
    if (!createRunFile(run, RUN_RECORD, record, writeRecord)) throw new Error('research run record already exists');
  } catch (error) {
    if (madeRun) {
      try { rmSync(runFolder(realVault, runKey), { recursive: true }); }
      catch { /* Keep the original start error. */ }
    }
    if (madeTasks) {
      try {
        assertInsideWorkspaceFolder(realVault, tasks);
        rmdirSync(tasks);
      } catch { /* Keep the original start error and any other runs. */ }
    }
    throw error;
  }
  return { runKey, tickets, expires, version };
}

// The marker is made under the vault's writer lock (spec 58 part one, plan step 3), so that a cancel and a section
// that checks for the marker under the same lock happen one after the other. A lock held past the wait throws
// the writer lock's LOCK_BUSY and makes no marker. The lock's owner record names <run key>-cancel.
// With `unlessVerdict` (spec 58 D4) no marker is made when a verdict is stored, and the answer says so: a cancel made
// on a report that showed no verdict must not strand one that was accepted meanwhile.
export async function cancelRun(vault: string, runKey: string, wait: LockWait = {}, { unlessVerdict = false } = {}): Promise<'verdict-stored' | undefined> {
  const realVault = realpathSync.native(vault);
  const run = runFolder(realVault, runKey);
  readRunFile(realVault, run);
  return withWriterLock(realVault, runKey + '-cancel', wait, () => {
    if (unlessVerdict && runFile(run, 'verdict.json').entry) return 'verdict-stored';
    const { path, entry } = runFile(run, RUN_CANCELLED);
    if (entry) return undefined;
    let fd: number;
    try { fd = openSync(path, 'wx', PRIVATE_MODE); }
    catch (error) { if (errorCode(error) === 'EEXIST') return undefined; throw error; }
    closeSync(fd);
    return undefined;
  });
}

export function checkHandInTicket(ticket: string, options: TicketOptions = {}) {
  const checked = checkRunTicket(ticket, 'hand_in', options);
  if (checked.reason !== undefined) return { reason: checked.reason };
  return { ...checked, judge: checked.kind === 'j' };
}

export function checkRunTicket(ticket: string, tool: 'hand_in' | 'run_step' | 'read_evidence',
  options: TicketOptions & { expectedRunKey?: string } = {}):
  { reason: TicketRefusal } | { reason?: never; run: string; slot: number; runKey: string; record: RunRecord; vault: VaultRoot; kind: string; ticketHash: string } {
  if (!ticket) return { reason: 'no-ticket' };
  const [, runKey, kind, digit] = TICKET.exec(ticket) ?? [];
  if (!runKey || !kind || (options.expectedRunKey !== undefined && options.expectedRunKey !== runKey)) return { reason: 'bad-ticket' };
  const slot = Number(digit);
  const judgesOrReviews = kind !== 's' && digit === undefined; // j, j2, v and v2
  let run: string | undefined;
  let record: RunRecord;
  let vault: VaultRoot;
  try {
    vault = realVaultPath(resolveVault(options).path);
    run = runFolder(vault, runKey);
    record = readRunFile(vault, run);
  } catch (error) {
    // Evidence and judge hand-ins treat incomplete run JSON as a missing record.
    const hideIncompleteRun = run !== undefined && (tool === 'read_evidence' || (tool === 'hand_in' && judgesOrReviews));
    if (error instanceof SyntaxError && !hideIncompleteRun) throw error;
    return { reason: 'bad-ticket' };
  }
  let issued = record.slots[slot - 1];
  if (kind === 's') issued = record.step;
  if (kind === 'j') issued = record.judge;
  if (kind === 'v') issued = record.reviewer;
  if (kind === 'j2') issued = record.judge2;
  if (kind === 'v2') issued = record.reviewer2;
  if (!issued || !timingSafeEqual(Buffer.from(sha256Hex(ticket), 'hex'), Buffer.from(issued.ticketSha256, 'hex'))) {
    return { reason: 'bad-ticket' };
  }
  if ((tool === 'run_step' && kind !== 's') || (tool === 'read_evidence' && !judgesOrReviews)
      || (tool === 'hand_in' && kind === 's')) return { reason: 'wrong-tool' };
  const closed = runClosure(run, record, options.now ?? new Date());
  if (closed) return { reason: closed };
  return { run, slot, runKey, record, vault, kind, ticketHash: issued.ticketSha256 };
}

export function runClosure(run: string, record: RunRecord, now: Date): 'cancelled' | 'expired' | undefined {
  if (runFile(run, RUN_CANCELLED).entry) return 'cancelled';
  if (now.getTime() >= Date.parse(record.expires)) return 'expired';
  return undefined;
}

export function runLockWait(options: RunLockOptions): LockWait {
  return {
    ...(options.now ? { now: options.now } : {}), ...(options.monotonicNow ? { monotonicNow: options.monotonicNow } : {}),
    ...(options.lockWaitMs === undefined ? {} : { waitMs: options.lockWaitMs }), ...(options.lockPollMs === undefined ? {} : { pollMs: options.lockPollMs }),
    waiting: () => options.event?.('waiting-for-writer-lock'),
  };
}

type HandInTicket = Extract<ReturnType<typeof checkHandInTicket>, { run: string }>;

// Recheck the ticket under the same lock that protects the hand-in's write.
export async function handInUnderLock(ticket: string, checked: HandInTicket, owner: string, options: RunLockOptions,
  work: (current: HandInTicket) => 'accepted' | Refusal): Promise<'accepted' | Refusal> {
  try {
    return await withWriterLock(checked.vault, `${checked.runKey}-${owner}`, runLockWait(options), () => {
      const current = checkHandInTicket(ticket, { ...options, flag: checked.vault });
      return current.reason ?? work(current);
    });
  } catch (error) {
    if (error === LOCK_BUSY) return 'lock-busy';
    throw error;
  }
}

const RESULT_SHAPE = Symbol('hand-in result shape');

function badResult(reason: ResultReason): never {
  throw new Error(reason, { cause: RESULT_SHAPE });
}

function fields(input: unknown, ...allowed: string[]): Record<string, unknown> {
  if (!isPlainObject(input)) return badResult('wrong-type');
  if (Object.keys(input).some(key => !allowed.includes(key))) return badResult('unknown-field');
  return input;
}

function required(input: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(input, key)) return badResult('missing-field');
  return input[key];
}

function readText(input: Record<string, unknown>, key: keyof typeof RESULT_TEXT_LIMITS, runKey: string | undefined): string {
  const value = required(input, key);
  if (typeof value !== 'string') return badResult('wrong-type');
  const frontmatter = key === 'title' || key === 'summary' || key === 'subjectName' || key === 'subjectVersion';
  const singleLine = key !== 'claim' && key !== 'quote' && (runKey !== undefined || key !== 'summary');
  if ((singleLine ? SINGLE_LINE_FORBIDDEN : MULTILINE_FORBIDDEN).test(value)) return badResult('bad-text');
  if ((key === 'topics' || key === 'domain') && value.split(',').some(item => !isSafeListValue(item.trim()))) {
    return badResult('bad-text');
  }
  if (codePointLength(value) > RESULT_TEXT_LIMITS[key]) return badResult('too-long');
  if (!value.trim()) return badResult('empty');
  if (!isWellFormedText(value) || YAML_NONCHARACTER.test(value)) return badResult('bad-text');
  if (runKey !== undefined) {
    if (containsTicket(value)) return badResult('bad-text');
    if ((frontmatter || !singleLine) && cleanHiddenCharacters(value) !== value) return badResult('bad-text');
    if (frontmatter && (hasProhibitedProse(value, runKey)
        || (hasProhibitedFrontmatter(value) && !(key === 'subjectVersion' && DECIMAL_VERSION.test(value.trim()))))) {
      return badResult('bad-text');
    }
  }
  return value;
}

function readArray(input: unknown, limit: number, excess: ResultReason): unknown[] {
  if (!Array.isArray(input)) return badResult('wrong-type');
  if (input.length > limit) return badResult(excess);
  return input;
}

function readClaim(input: unknown, runKey: string | undefined) {
  const claim = fields(input, 'claim', 'quote');
  return { claim: readText(claim, 'claim', runKey), quote: readText(claim, 'quote', runKey) };
}

function readPage(input: unknown, runKey: string | undefined) {
  const page = fields(input, 'url', 'title', 'domain', 'topics', 'authorityTier', 'authorityBasis',
    'summary', 'claims', 'subjectName', 'subjectVersion');
  return {
    url: readText(page, 'url', runKey), title: readText(page, 'title', runKey), domain: readText(page, 'domain', runKey),
    topics: readText(page, 'topics', runKey), authorityTier: readText(page, 'authorityTier', runKey),
    authorityBasis: readText(page, 'authorityBasis', runKey), summary: readText(page, 'summary', runKey),
    claims: Array.from(readArray(required(page, 'claims'), CLAIMS_MAX, 'too-many-claims'), claim => readClaim(claim, runKey)),
    ...(Object.hasOwn(page, 'subjectName') ? { subjectName: readText(page, 'subjectName', runKey) } : {}),
    ...(Object.hasOwn(page, 'subjectVersion') ? { subjectVersion: readText(page, 'subjectVersion', runKey) } : {}),
  };
}

// The wire input is JSON. When it is too deep for JSON.stringify, count its
// compact encoding without recursion or assembling a second copy of the input.
function deepJsonTooLarge(input: unknown, limit: number): boolean {
  const pending = [input];
  let bytes = 0;
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      const items: readonly unknown[] = value;
      bytes += '[]'.length + Math.max(0, items.length - 1);
      for (const item of items) pending.push(item);
    } else if (isPlainObject(value)) {
      bytes += '{}'.length;
      let separator = '';
      for (const key of Object.keys(value)) {
        if (value[key] === undefined) continue;
        bytes += Buffer.byteLength(JSON.stringify(key)) + ':'.length + separator.length;
        separator = ',';
        pending.push(value[key]);
      }
    } else {
      bytes += Buffer.byteLength(JSON.stringify(value) ?? 'null');
    }
    if (bytes > limit) return true;
  }
  return false;
}

export function resultTooLarge(input: unknown, limit: number, countDeep = false): boolean {
  try { return Buffer.byteLength(JSON.stringify(input) ?? '') > limit; }
  catch {
    // Readers keep their existing shape refusal for inputs too deep to stringify.
    return countDeep && deepJsonTooLarge(input, limit);
  }
}

// A run key selects the current hand-in rules. Saved slots can predate those rules.
export function checkResult(input: unknown, runKey?: string):
  { reason: Refusal; result?: never } | { reason?: never; result: { pages: ReturnType<typeof readPage>[] } } {
  if (resultTooLarge(input, RESULT_BYTES_MAX)) return { reason: 'too-large' };
  try {
    // An extra top-level key gives bad-result unknown-field.
    // Walk only the expected levels. Unexpected values are refused without traversing them.
    const result = fields(input, 'pages');
    return { result: { pages: Array.from(readArray(required(result, 'pages'), PAGES_MAX, 'too-many-pages'), page => readPage(page, runKey)) } };
  } catch (error) {
    if (error instanceof Error && error.cause === RESULT_SHAPE) return { reason: `bad-result ${error.message}` };
    throw error;
  }
}

export function slotFileName(slot: number): string {
  if (!isIntegerInRange(slot, 1, SLOTS_MAX)) throw new Error('invalid research slot number');
  return `slot-${slot}.json`;
}

// Reads JSON by name from one run folder. The candidate stage hands in a reader that reads each file once and
// answers from those bytes; the ordinary reader reads the file on each call.
export type RunJsonReader = (name: string) => unknown;

export function readSlot(run: string, slot: number, read: RunJsonReader = runJsonReader(run)) {
  const data = read(slotFileName(slot));
  if (data === undefined) return;
  if (isRecord(data)) {
    if (data.kind === 'given-up' && hasKeys(data, 'kind')) return { kind: 'given-up' };
    if (data.kind === 'hand-in' && hasKeys(data, 'kind', 'resultSha256', 'result') && isHash(data.resultSha256)) {
      const { result } = checkResult(data.result);
      if (result && sha256Hex(JSON.stringify(result)) === data.resultSha256.toLowerCase()) {
        return { kind: 'hand-in', resultSha256: data.resultSha256.toLowerCase(), result };
      }
    }
  }
  throw new Error('invalid research slot file');
}

export function storeHandIn(run: string, slot: number, result: NonNullable<ReturnType<typeof checkResult>['result']>): 'accepted' | Refusal {
  const resultSha256 = sha256Hex(JSON.stringify(result));
  let existing = readSlot(run, slot);
  if (!existing) {
    if (createRunFile(run, slotFileName(slot), { kind: 'hand-in', resultSha256, result })) return 'accepted';
    existing = readSlot(run, slot);
    if (!existing) throw new Error('missing research slot file after publication race');
  }
  if (existing.kind === 'given-up') return 'slot-closed';
  return existing.resultSha256 === resultSha256 ? 'accepted' : 'already-used';
}

export function readRunJson(run: string, name: string): unknown {
  const { path, entry } = runFile(run, name);
  return entry ? parseJson(readFileSync(path, 'utf8')) : undefined;
}

export function runJsonReader(run: string): RunJsonReader {
  return name => readRunJson(run, name);
}

export function replaceRunJson(run: string, name: string, data: unknown): void {
  writeAtomic(runFile(run, name).path, JSON.stringify(data) + '\n', { vaultPath: run, mode: PRIVATE_MODE });
}
