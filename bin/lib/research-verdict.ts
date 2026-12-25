// The Codex host payload includes bin/lib/research-verdict.ts.
// Spec 58 part one, plan step 6: the verdict a reviewer hands in on a version-2 run. It decides each entry of the
// candidate: `supported`, `flagged` or `not-reviewed`. It is stored once, as verdict.json, under the vault's writer
// lock, after the ticket is checked again there, so a cancel or an expiry that arrived while the call waited
// refuses it. A refusal changes no file.
import { readdirSync } from 'node:fs';
import { runReviewerHash } from './gate.ts';
import { sha256Hex } from './hash.ts';
import { boundSource, checkDestinations, reviewCandidate } from './research-candidate.ts';
import { DRAFT_KINDS, isDraftKind } from './research-plan-stage.ts';
import type { EntryKind } from './research-plan-stage.ts';
import { FINDING_CODES, fileLines } from './research-review.ts';
import { checkHandInTicket, isPlainObject, readRunJson, replaceRunJson, RESULT_BYTES_MAX, resultTooLarge } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { VERDICT_FILE } from './research-state.ts';
import { isoDay } from './time.ts';
import { isIntegerInRange } from './unknowns.ts';
import { LOCK_BUSY, withWriterLock } from './writer-lock.ts';
import type { LockWait } from './writer-lock.ts';

// The number of the reviewer's instruction this code was written with. It is stored with each verdict.
export const REVIEW_INSTRUCTIONS_VERSION = 1;
export const DECISIONS: readonly ['supported', 'flagged', 'not-reviewed'] = ['supported', 'flagged', 'not-reviewed'];
const FINDINGS_MAX = 50;
const COVERAGE_FILE = /^coverage-[0-9a-f-]{36}\.json$/;
const HASH = /^[a-f0-9]{64}$/;

type Decision = { kind: EntryKind; index: number; decision: typeof DECISIONS[number] };
type Finding = { kind: EntryKind; index: number; line: number; code: string };
type Verdict = { candidate: string; decisions: Decision[]; findings: Finding[] };
type Ticket = Extract<ReturnType<typeof checkHandInTicket>, { run: string }>;
export type VerdictOptions = TicketOptions & { lockWaitMs?: number; lockPollMs?: number; monotonicNow?: () => number;
  event?: (point: 'waiting-for-writer-lock') => void };

const SHAPE = Symbol('verdict shape');
const bad = (reason: string): never => { throw new Error(reason, { cause: SHAPE }); };
const whole = (value: unknown): value is number => isIntegerInRange(value, 1, Number.MAX_SAFE_INTEGER);

function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (!isPlainObject(value)) return bad('wrong-type');
  if (Object.keys(value).some(key => !keys.includes(key))) return bad('unknown-field');
  if (keys.some(key => !Object.hasOwn(value, key))) return bad('missing-field');
  return value;
}

// The result in one form: decisions in candidate order, each object's fields in a fixed order. Two hand-ins that
// differ only in the order of their fields or decisions are the same verdict.
function verdictShape(input: unknown): Verdict {
  const { candidate, decisions, findings } = fields(input, 'candidate', 'decisions', 'findings');
  if (typeof candidate !== 'string' || !Array.isArray(decisions) || !Array.isArray(findings)) return bad('wrong-type');
  if (!HASH.test(candidate)) return bad('invalid-value');
  if (findings.length > FINDINGS_MAX) return bad('finding-count');
  const rows = Array.from(decisions, (row: unknown): Decision => {
    const { kind, index, decision } = fields(row, 'kind', 'index', 'decision');
    const known = DECISIONS.find(value => value === decision);
    if (!isDraftKind(kind) || !known) return bad('invalid-value');
    if (!whole(index)) return bad('bad-entry');
    return { kind, index, decision: known };
  });
  const order = (row: Decision) => DRAFT_KINDS.findIndex(kind => kind === row.kind);
  rows.sort((left, right) => order(left) - order(right) || left.index - right.index);
  return { candidate, decisions: rows, findings: Array.from(findings, (row: unknown): Finding => {
    const { kind, index, line, code } = fields(row, 'kind', 'index', 'line', 'code');
    if (!isDraftKind(kind) || typeof code !== 'string' || !FINDING_CODES.includes(code)) return bad('invalid-value');
    if (!whole(index)) return bad('bad-entry');
    if (!whole(line)) return bad('bad-line');
    return { kind, index, line, code };
  }) };
}

// The lines of each entry that some answer returned whole to the reviewer, for this candidate. A record that cannot
// be read, is for another candidate or has a value of the wrong kind covers nothing.
function coveredLines(run: string, candidate: string): Map<string, Set<number>> {
  const covered = new Map<string, Set<number>>();
  for (const name of readdirSync(run).filter(file => COVERAGE_FILE.test(file))) {
    let record;
    try { record = readRunJson(run, name); } catch { continue; }
    if (!isPlainObject(record) || record.candidate !== candidate || !isDraftKind(record.kind) || !whole(record.index) || !Array.isArray(record.lines)) continue;
    const lines: unknown[] = record.lines;
    if (!lines.every(whole)) continue;
    const key = `${record.kind} ${record.index}`;
    const seen = covered.get(key) ?? new Set<number>();
    for (const line of lines) seen.add(line);
    covered.set(key, seen);
  }
  return covered;
}

function storedVerdict(run: string): string | undefined {
  const saved = readRunJson(run, VERDICT_FILE);
  if (saved === undefined) return undefined;
  if (!isPlainObject(saved) || typeof saved.resultSha256 !== 'string') throw new Error('invalid stored verdict');
  return saved.resultSha256;
}

// Everything that is decided under the lock, in order. The first refusal ends it.
function store(ticket: string, checked: Ticket, verdict: Verdict, options: VerdictOptions): string {
  const again = checkHandInTicket(ticket, options);
  if (again.reason !== undefined) return again.reason;
  const { run, vault, runKey, record } = checked;
  const resultSha256 = sha256Hex(JSON.stringify(verdict));
  const existing = storedVerdict(run);
  if (existing !== undefined) return existing === resultSha256 ? 'accepted' : 'already-used';
  const review = reviewCandidate({ run, vault, runKey, record, now: isoDay(new Date(record.created)) });
  if (typeof review === 'string') return review;
  const { candidate, hash } = review;
  if (verdict.candidate !== hash) return 'bad-verdict other-candidate';
  const entries = candidate.entries;
  const key = (row: { kind: EntryKind; index: number }) => `${row.kind} ${row.index}`;
  const known = new Map(entries.map(entry => [key(entry), entry]));
  if (verdict.decisions.some(row => !known.has(key(row)))) return 'bad-verdict bad-entry';
  if (verdict.decisions.length !== entries.length || new Set(verdict.decisions.map(key)).size !== entries.length) return 'bad-verdict bad-decision';
  const decided = new Map(verdict.decisions.map(row => [key(row), row.decision]));
  const found = new Set<string>();
  for (const finding of verdict.findings) {
    const entry = known.get(key(finding));
    if (!entry) return 'bad-verdict bad-entry';
    if (decided.get(key(finding)) !== 'flagged') return 'bad-verdict bad-decision';
    if (finding.line > fileLines(entry.text).length) return 'bad-verdict bad-line';
    found.add(key(finding));
  }
  // A flagged entry says why; a supported entry was read whole.
  if (verdict.decisions.some(row => row.decision === 'flagged' && !found.has(key(row)))) return 'bad-verdict bad-decision';
  const covered = coveredLines(run, hash);
  for (const row of verdict.decisions.filter(decision => decision.decision === 'supported')) {
    const entry = known.get(key(row));
    const lines = covered.get(key(row));
    const total = entry ? fileLines(entry.text).length : 0;
    for (let line = 1; line <= total; line++) if (!lines?.has(line)) return 'bad-verdict not-covered';
  }
  if (candidate.binding.sources.some(source => boundSource(vault, candidate, source.id) === 'changed')
      || checkDestinations(vault, candidate, new Set()) !== undefined) return 'changed';
  const reviewer = runReviewerHash();
  if (!reviewer) return 'reviewer-missing';
  // Renamed into place: a failed write leaves no verdict.
  try { replaceRunJson(run, VERDICT_FILE, { candidate: hash, reviewer, instructions: REVIEW_INSTRUCTIONS_VERSION, resultSha256, result: verdict }); }
  catch { return 'error'; }
  return 'accepted';
}

export async function handInCandidateVerdict(ticket: string, checked: Ticket, input: unknown, options: VerdictOptions = {}): Promise<string> {
  if (resultTooLarge(input, RESULT_BYTES_MAX, true)) return 'too-large';
  let verdict: Verdict;
  try { verdict = verdictShape(input); }
  catch (error) {
    if (error instanceof Error && error.cause === SHAPE) return `bad-verdict ${error.message}`;
    throw error;
  }
  const wait: LockWait = {
    ...(options.now ? { now: options.now } : {}), ...(options.monotonicNow ? { monotonicNow: options.monotonicNow } : {}),
    ...(options.lockWaitMs === undefined ? {} : { waitMs: options.lockWaitMs }), ...(options.lockPollMs === undefined ? {} : { pollMs: options.lockPollMs }),
    waiting: () => options.event?.('waiting-for-writer-lock'),
  };
  try { return await withWriterLock(checked.vault, checked.runKey + '-verdict', wait, () => store(ticket, checked, verdict, options)); }
  catch (error) {
    if (error === LOCK_BUSY) return 'lock-busy';
    throw error;
  }
}
