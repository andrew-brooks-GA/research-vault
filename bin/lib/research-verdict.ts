// The Codex host payload includes bin/lib/research-verdict.ts.
// Spec 58 part one, plan step 6: the verdict a reviewer hands in on a version-2 run. It decides each entry of the
// candidate: `supported`, `flagged` or `not-reviewed`, and from version 5 a synthesis also `supported-except` (spec
// 60 D1): supported once the units its findings are on and the unsupported entries it names are left out. It is
// stored once, as verdict.json, under the vault's writer lock, after the ticket is checked again there, so a cancel
// or an expiry that arrived while the call waited refuses it. A refusal changes no file. A version-3 run's findings
// also say why (spec 59 D1): a reason, and optionally what evidence the line was set against, a group and a note.
// The correction round's reviewer hands in a verdict on the second candidate, stored as verdict-2.json: it decides
// each entry that was not kept.
import { readdirSync } from 'node:fs';
import { runReviewerHash } from './gate.ts';
import type { Refusal } from './research-contract.ts';
import { DRAFT_KINDS } from './research-contract.ts';
import { sha256Hex } from './hash.ts';
import { boundRunFile, boundSource, checkDestinations, HANDLE, handleBytes, isKept, readHandles, reviewCandidate } from './research-candidate.ts';
import type { Candidate, HandleEntry } from './research-candidate.ts';
import { quotesFile } from './research-pages.ts';
import { isDraftKind } from './research-plan-stage.ts';
import type { EntryKind } from './research-plan-stage.ts';
import { CORRECTION_ROUND, paragraphText } from './research-proposal.ts';
import type { Round } from './research-proposal.ts';
import { FINDING_CODES, fileLines } from './research-review.ts';
import { checkHandInTicket, givesReasons, isPlainObject, readRunJson, replaceRunJson, RESULT_BYTES_MAX, resultTooLarge, runFile, supportsInPart } from './research-run.ts';
import type { RunVersion, TicketOptions } from './research-run.ts';
import { PUBLICATION_FILE, SECOND_VERDICT_FILE, VERDICT_FILE } from './research-state.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { isoDay } from './time.ts';
import { isIntegerInRange } from './unknowns.ts';
import { LOCK_BUSY, withWriterLock } from './writer-lock.ts';
import type { LockWait } from './writer-lock.ts';

// The number of the reviewer's instruction, stored with each verdict: that of a version-2 run, that of a run whose
// findings give reasons, and that of the correction round's reviewer; then those of a version-5 run's two reviewers.
const DECISIONS_INSTRUCTIONS = 1;
const REASONS_INSTRUCTIONS = 3;
const SECOND_INSTRUCTIONS = 4;
const IN_PART_INSTRUCTIONS = 5;
const SECOND_IN_PART_INSTRUCTIONS = 6;
export const DECISIONS: readonly ['supported', 'flagged', 'not-reviewed', 'supported-except'] = ['supported', 'flagged', 'not-reviewed', 'supported-except'];
export const REASONS: readonly string[] = ['no-support', 'dropped-qualification', 'wider-scope', 'single-account', 'wrong-speaker', 'wrong-version',
  'count', 'cause', 'ranking', 'says-otherwise', 'absence', 'unreadable', 'other'];
const FINDINGS_MAX = 50;
const GROUP_MAX = 50; // a group is a number from 1 to 50
const NOTE_MAX = 300; // 300 code points
const COVERAGE_FILE = /^coverage-[0-9a-f-]{36}\.json$/;
const HASH = /^[a-f0-9]{64}$/;

type Decision = { kind: EntryKind; index: number; decision: typeof DECISIONS[number] };
export type Against = { page: number; line: number } | { page: number; claim: number } | { entry: string; line: number };
type Finding = { kind: EntryKind; index: number; line: number; code: string; reason?: string; against?: Against; group?: number; note?: string };
// The file a handle named at the hand-in, stored beside the result: what is in the vault later can differ.
export type NamedEntry = HandleEntry & { handle: string; sha256: string };
type Verdict = { candidate: string; decisions: Decision[]; findings: Finding[] };
type Review = Exclude<ReturnType<typeof reviewCandidate>, string>;
type Ticket = Extract<ReturnType<typeof checkHandInTicket>, { run: string }>;
export type VerdictOptions = TicketOptions & { lockWaitMs?: number; lockPollMs?: number; monotonicNow?: () => number;
  event?: (point: 'waiting-for-writer-lock') => void };

const SHAPE = Symbol('verdict shape');
const bad = (reason: string): never => { throw new Error(reason, { cause: SHAPE }); };
const whole = (value: unknown): value is number => isIntegerInRange(value, 1, Number.MAX_SAFE_INTEGER);

function fields(value: unknown, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isPlainObject(value)) return bad('wrong-type');
  if (Object.keys(value).some(key => !keys.includes(key) && !optional.includes(key))) return bad('unknown-field');
  if (keys.some(key => !Object.hasOwn(value, key))) return bad('missing-field');
  return value;
}

// What a finding was set against, in one of its three forms; `undefined` for anything else.
export function againstShape(value: unknown): Against | undefined {
  if (!isPlainObject(value)) return undefined;
  const { page, line, claim, entry } = value;
  const keys = Object.keys(value).sort().join(' ');
  if (keys === 'entry line' && typeof entry === 'string' && HANDLE.test(entry) && whole(line)) return { entry, line };
  if (!isIntegerInRange(page, 0, Number.MAX_SAFE_INTEGER)) return undefined;
  if (keys === 'line page' && whole(line)) return { page, line };
  if (keys === 'claim page' && isIntegerInRange(claim, 0, Number.MAX_SAFE_INTEGER)) return { page, claim };
  return undefined;
}

// The fields a version-3 finding has beside the first four. A field that was not given is not stored.
function reasonFields(row: Record<string, unknown>, code: string, runKey: string): Pick<Finding, 'reason' | 'against' | 'group' | 'note'> {
  const { reason, group } = row;
  if (typeof reason !== 'string' || !REASONS.includes(reason)) return bad('invalid-value');
  const out: ReturnType<typeof reasonFields> = { reason };
  if (Object.hasOwn(row, 'against')) out.against = againstShape(row.against) ?? bad('bad-against');
  if ((code === 'contradicted-listed' && !(out.against && 'page' in out.against))
      || (code === 'contradicted-vault' && !(out.against && 'entry' in out.against))) return bad('missing-against');
  if (Object.hasOwn(row, 'group')) out.group = isIntegerInRange(group, 1, GROUP_MAX) ? group : bad('bad-group');
  if (Object.hasOwn(row, 'note')) out.note = paragraphText(row.note, runKey, NOTE_MAX) ?? bad('bad-note');
  return out;
}

// The result in one form: decisions in candidate order, each object's fields in a fixed order. Two hand-ins that
// differ only in the order of their fields or decisions are the same verdict.
function verdictShape(input: unknown, runKey: string, version: RunVersion): Verdict {
  const reasons = givesReasons(version);
  const { candidate, decisions, findings } = fields(input, ['candidate', 'decisions', 'findings']);
  if (typeof candidate !== 'string' || !Array.isArray(decisions) || !Array.isArray(findings)) return bad('wrong-type');
  if (!HASH.test(candidate)) return bad('invalid-value');
  if (findings.length > FINDINGS_MAX) return bad('finding-count');
  const rows = Array.from(decisions, (row: unknown): Decision => {
    const { kind, index, decision } = fields(row, ['kind', 'index', 'decision']);
    const known = DECISIONS.find(value => value === decision);
    if (!isDraftKind(kind) || !known) return bad('invalid-value');
    if (known === 'supported-except' && (kind !== 'synthesis' || !supportsInPart(version))) return bad('invalid-value');
    if (!whole(index)) return bad('bad-entry');
    return { kind, index, decision: known };
  });
  const order = (row: Decision) => DRAFT_KINDS.findIndex(kind => kind === row.kind);
  rows.sort((left, right) => order(left) - order(right) || left.index - right.index);
  return { candidate, decisions: rows, findings: Array.from(findings, (row: unknown): Finding => {
    const item = reasons ? fields(row, ['kind', 'index', 'line', 'code', 'reason'], ['against', 'group', 'note']) : fields(row, ['kind', 'index', 'line', 'code']);
    const { kind, index, line, code } = item;
    if (!isDraftKind(kind) || typeof code !== 'string' || !FINDING_CODES.includes(code)) return bad('invalid-value');
    if (!whole(index)) return bad('bad-entry');
    if (!whole(line)) return bad('bad-line');
    return { kind, index, line, code, ...(reasons ? reasonFields(item, code, runKey) : {}) };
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

export const verdictFile = (round: Round): string => round === 1 ? VERDICT_FILE : SECOND_VERDICT_FILE;

function storedVerdict(run: string, round: Round): string | undefined {
  const saved = readRunJson(run, verdictFile(round));
  if (saved === undefined) return undefined;
  if (!isPlainObject(saved) || typeof saved.resultSha256 !== 'string') throw new Error('invalid stored verdict');
  return saved.resultSha256;
}

// Whether a page and the line or claim on it exist: the page did not fail, the line is one the `text` view numbers,
// the claim is the page's and its quote was found. They are read through the candidate's binding, as the views read them.
function namesPage(run: string, vault: string, candidate: Candidate, { pages, rows }: Pick<Review, 'pages' | 'rows'>, against: Extract<Against, { page: number }>): boolean {
  const row = rows[against.page];
  const page = pages[against.page];
  if (!row || !page || row.status === 'failed') return false;
  if ('line' in against) {
    const source = boundSource(vault, candidate, row.sourceId);
    return source !== 'changed' && bodyText(source.body).length >= MIN_BODY_CHARS && against.line <= source.body.split('\n').length;
  }
  const at = page.claims.findIndex(claim => claim.n === against.claim);
  const saved = boundRunFile(run, candidate, quotesFile(against.page));
  if (at === -1 || saved === 'changed' || !Array.isArray(saved.value)) return false;
  const quotes: readonly unknown[] = saved.value;
  const quote = quotes[at];
  return isPlainObject(quote) && quote.found === true;
}

// The entries the findings name by handle, each once, as they are in the vault now; `undefined` when what some finding
// is set against does not exist.
function namedEntries(run: string, vault: string, review: Review, findings: readonly Finding[], round: Round): NamedEntry[] | undefined {
  const named = new Map<string, NamedEntry & { lines: number }>();
  for (const { against } of findings) {
    if (!against) continue;
    if ('page' in against) {
      if (!namesPage(run, vault, review.candidate, review, against)) return undefined;
      continue;
    }
    const { entry: handle, line } = against;
    let entry = named.get(handle);
    if (!entry) {
      const given = readHandles(run, round)[Number(HANDLE.exec(handle)?.[1]) - 1];
      const bytes = given && handleBytes(vault, given);
      if (!bytes) return undefined;
      entry = { handle, ...given, sha256: sha256Hex(bytes), lines: fileLines(bytes.toString('utf8')).length };
      named.set(handle, entry);
    }
    if (line > entry.lines) return undefined;
  }
  return [...named.values()].map(({ handle, folder, name, sha256 }) => ({ handle, folder, name, sha256 }));
}

// Which round's candidate a verdict is on, and what is asked under the lock before a new one is checked: a refusal, or
// `undefined`.
export type VerdictRound = { round: Round; ready: () => Refusal | undefined };
const FIRST_VERDICT: VerdictRound = { round: 1, ready: () => undefined };

// Everything that is decided under the lock, in order. The first refusal ends it.
function store(ticket: string, checked: Ticket, verdict: Verdict, options: VerdictOptions, { round, ready }: VerdictRound): 'accepted' | Refusal {
  const again = checkHandInTicket(ticket, options);
  if (again.reason !== undefined) return again.reason;
  const { run, vault, runKey, record } = checked;
  // A publication record closes the correction round, for the same verdict again too.
  if (round === CORRECTION_ROUND && runFile(run, PUBLICATION_FILE).entry) return 'closed';
  const resultSha256 = sha256Hex(JSON.stringify(verdict));
  const existing = storedVerdict(run, round);
  if (existing !== undefined) return existing === resultSha256 ? 'accepted' : 'already-used';
  const refusal = ready();
  if (refusal !== undefined) return refusal;
  const review = reviewCandidate({ run, vault, runKey, record, now: isoDay(new Date(record.created)) }, round);
  if (typeof review === 'string') return review;
  const { candidate, hash } = review;
  if (verdict.candidate !== hash) return 'bad-verdict other-candidate';
  const entries = candidate.entries;
  const key = (row: { kind: EntryKind; index: number }) => `${row.kind} ${row.index}`;
  const known = new Map(entries.map(entry => [key(entry), entry]));
  if (verdict.decisions.some(row => !known.has(key(row)))) return 'bad-verdict bad-entry';
  if ([...verdict.decisions, ...verdict.findings].some(row => isKept(candidate, row))) return 'bad-verdict kept-entry';
  const total = entries.filter(entry => !isKept(candidate, entry)).length;
  if (verdict.decisions.length !== total || new Set(verdict.decisions.map(key)).size !== total) return 'bad-verdict bad-decision';
  const decided = new Map(verdict.decisions.map(row => [key(row), row.decision]));
  const found = new Set<string>();
  for (const finding of verdict.findings) {
    const entry = known.get(key(finding));
    if (!entry) return 'bad-verdict bad-entry';
    const decision = decided.get(key(finding));
    if (decision !== 'flagged' && decision !== 'supported-except') return 'bad-verdict bad-decision';
    if (finding.line > fileLines(entry.text).length || (decision === 'supported-except' && !review.units.has(finding.line))) return 'bad-verdict bad-line';
    found.add(key(finding));
  }
  // A flagged entry says why; a supported entry was read whole.
  if (verdict.decisions.some(row => row.decision === 'flagged' && !found.has(key(row)))) return 'bad-verdict bad-decision';
  // A synthesis is supported whole only when every note and question it names is, and supported except for something
  // only when something is taken out of it: the unit of a finding, or an entry it names.
  const namesUnsupported = entries.some(entry => entry.kind !== 'synthesis' && candidate.contributing.includes(entry.id)
    && !isKept(candidate, entry) && decided.get(key(entry)) !== 'supported');
  if (supportsInPart(record.schemaVersion) && verdict.decisions.some(row => row.kind === 'synthesis'
    && (row.decision === 'supported' ? namesUnsupported : row.decision === 'supported-except' && !namesUnsupported && !found.has(key(row))))) return 'bad-verdict bad-decision';
  const covered = coveredLines(run, hash);
  for (const row of verdict.decisions.filter(({ decision }) => decision === 'supported' || decision === 'supported-except')) {
    const entry = known.get(key(row));
    const lines = covered.get(key(row));
    const last = entry ? fileLines(entry.text).length : 0;
    for (let line = 1; line <= last; line++) if (!lines?.has(line)) return 'bad-verdict not-covered';
  }
  if (candidate.binding.sources.some(source => boundSource(vault, candidate, source.id) === 'changed')
      || checkDestinations(vault, candidate, new Set()) !== undefined) return 'changed';
  const named = namedEntries(run, vault, review, verdict.findings, round);
  if (!named) return 'bad-verdict bad-against';
  const reviewer = runReviewerHash();
  if (!reviewer) return 'reviewer-missing';
  // Renamed into place: a failed write leaves no verdict.
  const reasons = givesReasons(record.schemaVersion);
  const inPart = supportsInPart(record.schemaVersion);
  const instructions = round === CORRECTION_ROUND ? (inPart ? SECOND_IN_PART_INSTRUCTIONS : SECOND_INSTRUCTIONS)
    : inPart ? IN_PART_INSTRUCTIONS : reasons ? REASONS_INSTRUCTIONS : DECISIONS_INSTRUCTIONS;
  try {
    replaceRunJson(run, verdictFile(round), { candidate: hash, reviewer, instructions, resultSha256, result: verdict,
      ...(reasons ? { entries: named } : {}) });
  }
  catch { return 'error'; }
  return 'accepted';
}

// Runs a hand-in's checks and its write under the vault's writer lock; the lock's owner record names <run key>-<owner>.
export async function handInUnderLock(checked: Ticket, owner: string, options: VerdictOptions, work: () => 'accepted' | Refusal): Promise<'accepted' | Refusal> {
  const wait: LockWait = {
    ...(options.now ? { now: options.now } : {}), ...(options.monotonicNow ? { monotonicNow: options.monotonicNow } : {}),
    ...(options.lockWaitMs === undefined ? {} : { waitMs: options.lockWaitMs }), ...(options.lockPollMs === undefined ? {} : { pollMs: options.lockPollMs }),
    waiting: () => options.event?.('waiting-for-writer-lock'),
  };
  try { return await withWriterLock(checked.vault, `${checked.runKey}-${owner}`, wait, work); }
  catch (error) {
    if (error === LOCK_BUSY) return 'lock-busy';
    throw error;
  }
}

export async function handInCandidateVerdict(ticket: string, checked: Ticket, input: unknown, options: VerdictOptions = {},
  round: VerdictRound = FIRST_VERDICT): Promise<'accepted' | Refusal> {
  if (resultTooLarge(input, RESULT_BYTES_MAX, true)) return 'too-large';
  let verdict: Verdict;
  try { verdict = verdictShape(input, checked.runKey, checked.record.schemaVersion); }
  catch (error) {
    if (error instanceof Error && error.cause === SHAPE) return `bad-verdict ${error.message}`;
    throw error;
  }
  return handInUnderLock(checked, 'verdict', options, () => store(ticket, checked, verdict, options, round));
}
