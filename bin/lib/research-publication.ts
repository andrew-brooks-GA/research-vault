// The Codex host payload includes bin/lib/research-publication.ts.
// Spec 58 part one, plan step 7: what follows a verdict on a version-2 run. The selection is computed from the
// candidate and the verdict: a supported note or question is selected, and a synthesis when it is supported and
// every note and question it names is selected. From version 5 a synthesis can also be selected in part (spec 60): without
// what the review disputed, with a hash of its own in its row. The selection is saved as publication.json before anything is written, under
// the writer lock and after a check there that the run is neither cancelled nor expired. An empty selection ends
// the run `nothing-selected`. Publishing a selection that has rows comes with the capture's step.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureOperation } from './capture-operation.ts';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { ENTRY_FOLDERS, TYPE_FOLDER } from './fsutil.ts';
import { coreGate } from './gate.ts';
import { ledgerRoot } from './gate-ledger.ts';
import { sha256Hex } from './hash.ts';
import { ID_RE } from './citations.ts';
import { boundSource, candidatePlanState, checkDestinations, handleBytes, isKept, renderInPart, reviewCandidate } from './research-candidate.ts';
import type { Candidate, CandidateRun, ReviewedCandidate } from './research-candidate.ts';
import { isDraftKind, lintCreated } from './research-plan-stage.ts';
import type { EntryKind, LintRow, PlanAnswer } from './research-plan-stage.ts';
import { CORRECTION_ROUND, roundSlots } from './research-proposal.ts';
import type { EntryRef, Round } from './research-proposal.ts';
import { CLAIM_LENGTH_MS, createLease, holdsLease, nextClaim, releaseLease } from './research-claim.ts';
import type { ClaimSlot, RecoveryLease } from './research-claim.ts';
import { createRunFile, givesReasons, hasCorrectionRound, isPlainObject, isReviewFirst, loadRun, readRunJson, replaceRunJson, runFile, supportsInPart } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { isoDay, MS_PER_MINUTE } from './time.ts';
import { boundedLockWait, LOCK_BUSY, withWriterLock } from './writer-lock.ts';
import type { HeldVault, LockWait, LockWaitOptions } from './writer-lock.ts';
import { publicationOperationId, PUBLICATION_FILE, PUBLICATION_RESULT_FILE } from './research-state.ts';
import { FINDING_CODES } from './research-review.ts';
import { againstShape, DECISIONS, REASONS, verdictFile } from './research-verdict.ts';
import type { Against, NamedEntry } from './research-verdict.ts';
import { errorCode, isIntegerInRange, parseJson } from './unknowns.ts';

type Decision = { kind: EntryKind; index: number; decision: typeof DECISIONS[number] };
// A selected entry. Three coordinates are kept apart: `position` among all the candidate's entries (zero-based),
// `kind` and `index` as the reviewer names it (one-based within the kind), and `captureIndex` among the selected
// rows (zero-based), which is its place in the capture's receipt. The row of a synthesis selected in part has `part`, and
// its hash and contributing ids are those of the file that is written, not of the reviewed draft.
export type SelectedRow = { position: number; kind: EntryKind; index: number; captureIndex: number; id: string; path: string; sha256: string;
  contributing?: string[]; part?: true };
export type Counts = { supported: number; flagged: number; notReviewed: number; withheld: number; supportedExcept?: number };
// What a synthesis published in part lost: the disputed statements, and the entries of the run it named.
type Removed = { statements: number; entries: number };
// What becomes of a round's synthesis (spec 60 D4). `units` are the units taken out, by the numbers of
// `reviewCandidate`'s `units`, and `left` the notes and questions it named that are not selected.
type SynthesisInPart = { state: 'partial'; units: ReadonlySet<number>; left: EntryRef[]; removed: Removed } & NonNullable<ReturnType<typeof renderInPart>>;
export type SynthesisState = { state: 'whole' } | SynthesisInPart | { state: 'withheld' };
export const REVIEW_STATES: readonly ['none', 'pending', 'decided', 'needs-repair'] = ['none', 'pending', 'decided', 'needs-repair'];
export const PUBLICATION_STATES: readonly ['none', 'unselected', 'nothing-selected', 'pending', 'complete', 'needs-repair'] =
  ['none', 'unselected', 'nothing-selected', 'pending', 'complete', 'needs-repair'];
export const PUBLICATION_CODES: readonly ['state-io', 'input-changed', 'destination-changed', 'receipt-io', 'artifact-io', 'manifest-io', 'ledger-io'] =
  ['state-io', 'input-changed', 'destination-changed', 'receipt-io', 'artifact-io', 'manifest-io', 'ledger-io'];
export const OUTCOMES: readonly ['answered', 'answered-in-part', 'notes', 'questions-only', 'nothing-selected'] =
  ['answered', 'answered-in-part', 'notes', 'questions-only', 'nothing-selected'];
// Why a finished publication has no outcome now: what was written then is not all there in its reviewed form.
export const DEGRADED: readonly ['ledger-missing', 'named-entry-changed', 'source-changed', 'no-entry-left'] =
  ['ledger-missing', 'named-entry-changed', 'source-changed', 'no-entry-left'];
// Where a version-4 run's correction round stands (spec 59 D7).
export const CORRECTIONS: readonly ['none', 'skipped-late', 'due', 'pending', 'refused', 'candidate', 'decided', 'stopped'] =
  ['none', 'skipped-late', 'due', 'pending', 'refused', 'candidate', 'decided', 'stopped'];
export type Correction = typeof CORRECTIONS[number];
const CORRECTION_MINUTES_MIN = 120; // what a run must have left for a round to start (spec 59 D5)
const PLAN_FILE = 'publication-plan.json'; // the selected specs, as the capture operation reads them
// A whole file name that is a dated entry id. A looser name can be a sentence, and the report goes to the session.
const DATED_ENTRY_ID = new RegExp(`^${ID_RE.source}$`);
type PublicationCode = typeof PUBLICATION_CODES[number];
export type PublicationAnswer = {
  review: { status: typeof REVIEW_STATES[number]; findings: [] };
  publication: { status: typeof PUBLICATION_STATES[number]; code?: PublicationCode };
  outcome?: typeof OUTCOMES[number];
  degraded?: typeof DEGRADED[number];
  // How the reviewer decided the entries: supported, flagged, not reviewed, and supported but withheld for what they name.
  // Of a version-5 run also `supportedExcept`; a synthesis decided so and not written is counted in `withheld`.
  decisions?: Counts;
  // Of a finished publication whose synthesis was written in part: a record, whatever is in the vault now.
  removed?: Removed;
  correction?: Correction;
  // Of a version-4 run with a publication record: the number of verdicts the publication rests on.
  rounds?: Round;
};

const key = (row: { kind: EntryKind; index: number }) => `${row.kind} ${row.index}`;

// `inPart` derives a synthesis decided `supported-except` from the ids of the selected notes and questions; a run before
// version 5 has none.
export function selection(candidate: Candidate, decisions: readonly Decision[],
  inPart?: (kept: ReadonlySet<string>) => SynthesisInPart | undefined): { rows: SelectedRow[]; counts: Counts; synthesis: SynthesisState } {
  const decided = new Map(decisions.map(row => [key(row), row.decision]));
  // An entry a correction kept has no second decision: the first reviewer supported it.
  const isSupported = (entry: EntryRef) => isKept(candidate, entry) || decided.get(key(entry)) === 'supported';
  const supported = candidate.entries.filter(isSupported);
  const kept = new Set(supported.filter(entry => entry.kind !== 'synthesis').map(entry => entry.id));
  // A source in the contributing list needs no decision: only the run's own notes and questions are looked for.
  const own = new Set(candidate.entries.map(entry => entry.id));
  const whole = supported.some(entry => entry.kind === 'synthesis') && candidate.contributing.every(id => !own.has(id) || kept.has(id));
  const count = (decision: Decision['decision']) => decisions.filter(row => row.decision === decision).length;
  const except = count('supported-except');
  const synthesis: SynthesisState = whole ? { state: 'whole' } : (except ? inPart?.(kept) : undefined) ?? { state: 'withheld' };
  const rows: SelectedRow[] = [];
  for (const [position, entry] of candidate.entries.entries()) {
    if (entry.kind === 'synthesis' ? synthesis.state === 'withheld' : !isSupported(entry)) continue;
    const row = { position, kind: entry.kind, index: entry.index, captureIndex: rows.length, id: entry.id, path: entry.path, sha256: entry.sha256 };
    rows.push(entry.kind === 'synthesis' && synthesis.state === 'partial' ? { ...row, sha256: synthesis.sha256, contributing: synthesis.contributing, part: true } : row);
  }
  return { rows, synthesis, counts: { supported: supported.length, flagged: count('flagged'), notReviewed: count('not-reviewed'),
    withheld: supported.length + except - rows.length, ...(inPart ? { supportedExcept: except } : {}) } };
}

// The statements some findings are about: each group is one, and so is each finding with no group.
const statementsOf = (findings: readonly Finding[]): number =>
  new Set(findings.flatMap(({ group }) => group ?? [])).size + findings.filter(({ group }) => group === undefined).length;

const hasUnit = (unit: number | undefined): unit is number => unit !== undefined;

// The synthesis of a round without what its review disputed: the units its findings are on and the entries it names that
// are not selected. It is a function of the candidate, the verdict and the run's stored files, so every reader of
// the run derives the same file. Its last section gives counts and reason codes, and no text of the draft.
function synthesisInPart(ctx: CandidateRun, review: ReviewedCandidate, verdict: StoredVerdict, kept: ReadonlySet<string>): SynthesisInPart | undefined {
  if (verdict.unreadableFindings) return undefined;
  const { candidate } = review;
  const findings = verdict.findings.filter(finding => finding.kind === 'synthesis');
  const foundUnits = findings.map(({ line }) => review.units.get(line));
  if (!foundUnits.every(hasUnit)) return undefined;
  const units = new Set(foundUnits);
  const left = candidate.entries.filter(entry => entry.kind !== 'synthesis' && candidate.contributing.includes(entry.id) && !kept.has(entry.id))
    .map(({ kind, index }) => ({ kind, index }));
  const removed = { statements: statementsOf(findings), entries: left.length };
  const reasons = [...new Set(findings.flatMap(({ reason }) => reason ?? []))].sort();
  const section = ['## Removed by review', '', ...(removed.statements ? [`- Disputed statements taken out: ${removed.statements} (${reasons.join(', ')})`] : []),
    ...(removed.entries ? [`- Entries of this run left out: ${removed.entries}`] : [])].join('\n');
  const rendered = renderInPart(ctx, review, units, left, section);
  return rendered && { state: 'partial', units, left, removed, ...rendered };
}

// The stored verdict of a round, read once: its decisions when the file is the verdict of this candidate, with one
// decision for each entry that was not kept, and the SHA-256 of the file's bytes. The first round has no kept entry. `undefined` when there is none; `invalid` otherwise.
// The reviewer's note is not read here: no answer of this file carries it. An unknown reason is omitted. If the
// stored findings are unreadable in whole or in part, the verdict keeps the findings it could read and a synthesis
// decided `supported-except` is withheld. It is also withheld if any finding on it has no unit to remove.
type Finding = { kind: EntryKind; index: number; line: number; code: string; reason?: string; against?: Against; group?: number };
export function storedFinding(row: unknown): Finding | undefined {
  if (!isPlainObject(row) || !isDraftKind(row.kind) || typeof row.index !== 'number' || typeof row.line !== 'number' || typeof row.code !== 'string'
      || !FINDING_CODES.includes(row.code)) return undefined;
  const against = againstShape(row.against);
  return { kind: row.kind, index: row.index, line: row.line, code: row.code, ...(typeof row.reason === 'string' && REASONS.includes(row.reason) ? { reason: row.reason } : {}),
    ...(against ? { against } : {}), ...(typeof row.group === 'number' ? { group: row.group } : {}) };
}
export type StoredVerdict = { decisions: Decision[]; findings: Finding[]; unreadableFindings?: true;
  entries: NamedEntry[]; sha256: string; reviewer: string; instructions: number };
export function storedVerdict(run: string, candidate: Candidate, hash: string, round: Round = 1): StoredVerdict | 'invalid' | undefined {
  let bytes;
  try {
    const { path, entry } = runFile(run, verdictFile(round));
    if (!entry) return undefined;
    bytes = readFileSync(path);
  } catch { return 'invalid'; }
  let saved;
  try { saved = parseJson(bytes.toString('utf8')); } catch { return 'invalid'; }
  if (!isPlainObject(saved) || saved.candidate !== hash || !isPlainObject(saved.result) || !Array.isArray(saved.result.decisions)
      || saved.resultSha256 !== sha256Hex(JSON.stringify(saved.result)) || typeof saved.reviewer !== 'string'
      || !isIntegerInRange(saved.instructions, 1, Number.MAX_SAFE_INTEGER)) return 'invalid';
  const decisions: Decision[] = [];
  for (const row of Array.from<unknown>(saved.result.decisions)) {
    const decision = isPlainObject(row) ? DECISIONS.find(value => value === row.decision) : undefined;
    if (!isPlainObject(row) || !isDraftKind(row.kind) || !isIntegerInRange(row.index, 1, Number.MAX_SAFE_INTEGER) || !decision) return 'invalid';
    decisions.push({ kind: row.kind, index: row.index, decision });
  }
  const entries = new Set(candidate.entries.filter(entry => !isKept(candidate, entry)).map(key));
  if (decisions.length !== entries.size || new Set(decisions.map(key)).size !== entries.size || decisions.some(row => !entries.has(key(row)))) return 'invalid';
  const storedFindings = saved.result.findings;
  const findingRows = Array.isArray(storedFindings) ? Array.from<unknown>(storedFindings) : [];
  const findings = findingRows.map(storedFinding).filter(finding => finding !== undefined);
  const unreadableFindings = findings.length !== findingRows.length || ('findings' in saved.result && !Array.isArray(storedFindings));
  const named = (Array.isArray(saved.entries) ? Array.from<unknown>(saved.entries) : []).flatMap((row): NamedEntry[] =>
    isPlainObject(row) && typeof row.handle === 'string' && typeof row.folder === 'string' && typeof row.name === 'string' && typeof row.sha256 === 'string'
      ? [{ handle: row.handle, folder: row.folder, name: row.name, sha256: row.sha256 }] : []);
  return { decisions, findings, ...(unreadableFindings ? { unreadableFindings: true } : {}),
    entries: named, sha256: sha256Hex(bytes), reviewer: saved.reviewer, instructions: saved.instructions };
}

// Whether a selected entry is in the vault now with the bytes that were reviewed.
function isWritten(vault: string, row: SelectedRow): boolean {
  const folder = join(vault, TYPE_FOLDER[row.kind]);
  const path = join(vault, row.path);
  try {
    assertInsideWorkspaceFolder(vault, folder, path, { regular: true });
    return lstatSync(path).isFile() && sha256Hex(readFileSync(path)) === row.sha256;
  } catch { return false; }
}

const ledgerNote = (runKey: string, instructions: number) => `research run ${runKey}, review instructions ${instructions}`;

// What a finished publication delivers now, from what is in the vault now. `complete` is a record of what happened
// and is never taken back; an entry deleted or edited since lowers the outcome or leaves none.
function outcomeOf(ctx: CandidateRun, { candidate, rows, verdict }: RoundSelection): Pick<PublicationAnswer, 'outcome' | 'degraded'> {
  const present = rows.filter(row => isWritten(ctx.vault, row));
  const synthesis = present.find(row => row.kind === 'synthesis');
  if (!synthesis) {
    if (present.some(row => row.kind === 'note')) return { outcome: 'notes' };
    return present.length ? { outcome: 'questions-only' } : { degraded: 'no-entry-left' };
  }
  const own = new Set(candidate.entries.map(entry => entry.id));
  const contributing = synthesis.contributing ?? candidate.contributing;
  const named = contributing.filter(id => own.has(id));
  if (named.some(id => !present.some(row => row.id === id))) return { degraded: 'named-entry-changed' };
  if (contributing.some(id => !own.has(id) && boundSource(ctx.vault, candidate, id) === 'changed')) return { degraded: 'source-changed' };
  // No reviewer read the bytes of a synthesis written in part, so it has no ledger row to look for.
  if (synthesis.part) return { outcome: 'answered-in-part' };
  const path = join(ctx.vault, synthesis.path);
  // A ledger that cannot be read gives no row.
  try {
    const root = ledgerRoot(path, ctx.vault);
    if (root && coreGate.hasRecordedPass(root, path, synthesis.sha256, ctx.runKey, verdict.reviewer)) return { outcome: 'answered' };
  } catch { /* no readable row */ }
  return { degraded: 'ledger-missing' };
}

// The record of a round-2 publication names the second candidate and the second verdict, and beside them the first
// verdict. `round` stands in the records of version-4 runs; a record without it is a round-1 record.
type PublicationRecord = { operationId: string; candidate: string; verdict: string; rows: SelectedRow[]; correction?: Correction; round?: Round; firstVerdict?: string };
export function recordRound(saved: unknown): Round | undefined {
  if (!isPlainObject(saved)) return undefined;
  if (saved.round === CORRECTION_ROUND) return CORRECTION_ROUND;
  return saved.round === undefined || saved.round === 1 ? 1 : undefined;
}

// A round's candidate and its verdict, with the selection they give. Without one: the candidate is not ready or does not
// check out, or the verdict is not there or does not.
// `specs` are what the selected rows are written from, by `position`: a synthesis selected in part has its own.
export type RoundSelection = { candidate: Candidate; hash: string; verdict: StoredVerdict; rows: SelectedRow[]; counts: Counts; synthesis: SynthesisState;
  specs: ReviewedCandidate['specs']; pages: ReviewedCandidate['rows'] };
export function roundSelection(ctx: CandidateRun, round: Round): RoundSelection | 'not-ready' | 'changed' | 'pending' | 'invalid' {
  const review = reviewCandidate(ctx, round);
  if (typeof review === 'string') return review;
  const { candidate, hash, specs, rows: pages } = review;
  const verdict = storedVerdict(ctx.run, candidate, hash, round);
  if (verdict === undefined) return 'pending';
  if (verdict === 'invalid') return verdict;
  const selected = selection(candidate, verdict.decisions,
    supportsInPart(ctx.record.schemaVersion) ? kept => synthesisInPart(ctx, review, verdict, kept) : undefined);
  const { synthesis } = selected;
  return { candidate, hash, verdict, ...selected, pages,
    specs: synthesis.state === 'partial' ? specs.map(spec => spec.type === 'synthesis' ? synthesis.spec : spec) : specs };
}

// Whether a saved record is the selection computed again, for the candidate and the verdicts of its round.
export const isRecordOf = (saved: unknown, runKey: string, published: RoundSelection, first: RoundSelection): boolean =>
  isPlainObject(saved) && saved.operationId === publicationOperationId(runKey) && saved.candidate === published.hash
  && saved.verdict === published.verdict.sha256 && JSON.stringify(saved.rows) === JSON.stringify(published.rows)
  && recordRound(saved) === (published === first ? 1 : CORRECTION_ROUND) && saved.firstVerdict === (published === first ? undefined : first.verdict.sha256);

// Where a version-2 run is after its plan: read from the run's files, with no lock and no write. `select` is given when
// a valid first verdict waits for a record; `record` when a valid record exists, with the round it publishes, and
// `first` beside it when that is the second.
// `correction` is what a record that exists says of the round, whether or not the record is valid.
type Reading = { answer: PublicationAnswer; correction?: Correction; select?: RoundSelection;
  record?: PublicationRecord; published?: RoundSelection; first?: RoundSelection };
const UNDECIDED: Record<Extract<ReturnType<typeof roundSelection>, string>, 'none' | 'pending' | 'needs-repair'> =
  { 'not-ready': 'none', changed: 'none', pending: 'pending', invalid: 'needs-repair' };
function read(ctx: CandidateRun): Reading {
  let saved: unknown, result: unknown, unreadable = false;
  try {
    saved = readRunJson(ctx.run, PUBLICATION_FILE);
    result = readRunJson(ctx.run, PUBLICATION_RESULT_FILE);
  } catch { unreadable = true; }
  const round = recordRound(saved);
  const first = roundSelection(ctx, 1);
  // A record of the second round is never answered from the first: what it names is there and valid, or it needs repair.
  if (typeof first === 'string' && round !== CORRECTION_ROUND) {
    return { answer: { review: { status: UNDECIDED[first], findings: [] }, publication: { status: 'none' } } };
  }
  const published = round === CORRECTION_ROUND ? roundSelection(ctx, round) : first;
  const decided: PublicationAnswer['review'] = { status: 'decided', findings: [] };
  const known = { ...(typeof published === 'string' ? {} : { decisions: published.counts }),
    ...(round !== undefined && hasCorrectionRound(ctx.record.schemaVersion) ? { rounds: round } : {}) };
  const repair = (code: PublicationCode): PublicationAnswer => ({ review: decided, publication: { status: 'needs-repair', code }, ...known });
  const said = saved === undefined ? {} : { correction: CORRECTIONS.find(value => isPlainObject(saved) && value === saved.correction) ?? 'none' };
  if (unreadable || typeof first === 'string' || typeof published === 'string') return { answer: repair('state-io'), ...said };
  const stored = isPlainObject(result) ? result : undefined;
  const code = PUBLICATION_CODES.find(value => value === stored?.code);
  if (saved === undefined) {
    // A result with no record is the repair a step stored when it refused before making one.
    if (result === undefined) return { answer: { review: decided, publication: { status: 'unselected' }, ...known }, select: first };
    return { answer: repair(stored?.publication === 'needs-repair' && code ? code : 'state-io') };
  }
  if (!isRecordOf(saved, ctx.runKey, published, first)) return { answer: repair('state-io'), ...said };
  const { rows } = published;
  const record: PublicationRecord = { operationId: publicationOperationId(ctx.runKey), candidate: published.hash, verdict: published.verdict.sha256, rows };
  const selected = { ...said, record, published, ...(published === first ? {} : { first }) };
  if (result === undefined) return { answer: { review: decided, publication: { status: 'pending' }, ...known }, ...selected };
  if (stored?.publication === 'needs-repair' && code) return { answer: repair(code), ...selected };
  if (stored?.publication === 'complete' && rows.length > 0) {
    return { answer: { review: decided, publication: { status: 'complete' }, ...outcomeOf(ctx, published),
      ...(published.synthesis.state === 'partial' ? { removed: published.synthesis.removed } : {}), ...known }, ...selected };
  }
  if (stored?.publication === 'nothing-selected' && rows.length === 0) {
    return { answer: { review: decided, publication: { status: 'nothing-selected' }, outcome: 'nothing-selected', ...known }, ...selected };
  }
  return { answer: repair('state-io'), ...said };
}

type RoundState = { correction: Correction; plan?: PlanAnswer; second?: RoundSelection };
// Where the correction round stands: from the first candidate and verdict (`state` is a reading of them), the
// correction's proposals and plan results, the second candidate and verdict, and the clock. The time left decides only
// whether a round starts. A second verdict that does not check out stops the round. With a record it is what the record
// says. `plan` is the plan of the newest correction, while the round has one and there is no record; `second` is what a
// decided round selects. `undefined` for a run of version 1 to 3.
function roundOfReading(ctx: CandidateRun, state: Reading, clock: Date): RoundState | undefined {
  if (!hasCorrectionRound(ctx.record.schemaVersion)) return undefined;
  if (state.correction) return { correction: state.correction };
  if (!state.select) return { correction: 'none' };
  const plan = candidatePlanState(ctx, true, CORRECTION_ROUND);
  if (plan.status === 'pending') return { correction: 'pending', plan };
  if (plan.status === 'complete') {
    const second = roundSelection(ctx, CORRECTION_ROUND);
    return typeof second === 'string' ? { correction: second === 'pending' ? 'candidate' : 'stopped', plan } : { correction: 'decided', plan, second };
  }
  if (plan.status !== 'none') return { correction: plan.status === 'refused' && plan.proposal < roundSlots(CORRECTION_ROUND).last ? 'refused' : 'stopped', plan };
  const { rows, verdict: { decisions } } = state.select;
  // From version 5 anything short of `supported` calls for a round, also when the synthesis could be published in part.
  const wanted = supportsInPart(ctx.record.schemaVersion) ? decisions.some(row => row.decision !== 'supported')
    : !rows.some(row => row.kind === 'synthesis') && decisions.some(row => row.decision === 'flagged');
  if (!wanted) return { correction: 'none' };
  return { correction: Date.parse(ctx.record.expires) - clock.getTime() >= CORRECTION_MINUTES_MIN * MS_PER_MINUTE ? 'due' : 'skipped-late' };
}
export const correctionState = (ctx: CandidateRun, clock: Date): RoundState | undefined => roundOfReading(ctx, read(ctx), clock);

// Whether a step may make the publication record now. While a round is due or running it may not.
// `stopped` is recovery's alone.
const stepSelects = (correction: Correction | undefined): boolean =>
  correction === undefined || correction === 'none' || correction === 'skipped-late' || correction === 'decided';

// The state and, from the same reading of the files, whether a ticketed step has something to do after the plan:
// a verdict with no record, or a record with no result. A candidate that waits for its reviewer is not work, and
// neither is a stored repair: only `research recover` tries a repair again. On a version-4 run a verdict with no record
// is work only when no correction round is due or running, and a correction that is not prepared is work: `prepare`
// is then its slot and the verdict it is prepared against.
export function publicationState(ctx: CandidateRun, clock: Date) {
  const state = read(ctx);
  const round = roundOfReading(ctx, state, clock);
  const prepare = round?.correction === 'pending' && round.plan && state.select
    ? { slot: round.plan.proposal, verdict: state.select.verdict } : undefined;
  const work = prepare !== undefined || (state.select !== undefined && stepSelects(round?.correction))
    || (state.record !== undefined && state.answer.publication.status === 'pending');
  const answer: PublicationAnswer = { ...state.answer, ...(round ? { correction: round.correction } : {}) };
  return { answer, work, prepare, plan: round?.plan, entries: entriesOf(ctx, state) };
}

export type PublicationPoint = 'in-record-lock' | 'after-record' | 'after-capture' | 'after-ledger-row' | 'after-result';
type StepContext = CandidateRun & { locked: <Value>(work: (held: HeldVault) => Value | Promise<Value>) => Promise<Value>; assertClaim: () => void; open: () => boolean; clock: () => Date; created: Date;
  options: LockWaitOptions & { event?: (point: PublicationPoint) => void; lockWarning?: (line: string) => void; captureEvent?: NonNullable<NonNullable<Parameters<typeof captureOperation>[3]>['event']> } };

// One step of publication, under the writer lock and the claim. The record is made only after a check under the
// lock that the run is neither cancelled nor expired: a marker made first means no record. Whether a correction round is
// due or running is looked at there too; with `retry`, which is `research recover`, the record closes the round. A round
// that is decided publishes the second candidate, and any other the first.
export async function advancePublication(ctx: StepContext, retry = false): Promise<void> {
  const made = await ctx.locked(() => {
    if (!ctx.open()) return false;
    ctx.options.event?.('in-record-lock');
    const state = read(ctx);
    const { select } = state;
    if (!select) return false;
    const round = roundOfReading(ctx, state, ctx.clock());
    if (!retry && !stepSelects(round?.correction)) return false;
    const { hash, verdict, rows } = round?.second ?? select;
    const record: PublicationRecord = { operationId: publicationOperationId(ctx.runKey), candidate: hash, verdict: verdict.sha256, rows,
      ...(round ? { correction: round.correction, round: round.second ? CORRECTION_ROUND : 1 } : {}), ...(round?.second ? { firstVerdict: select.verdict.sha256 } : {}) };
    replaceRunJson(ctx.run, PUBLICATION_FILE, record);
    return true;
  });
  if (made) ctx.options.event?.('after-record');
  await ctx.locked(() => {
    const state = read(ctx);
    const { status } = state.answer.publication;
    if (!state.record || state.record.rows.length || !state.published || (status !== 'pending' && !(retry && status === 'needs-repair'))) return;
    // An empty selection writes nothing, and still checks what a publication checks before it finishes.
    const { candidate } = state.published;
    const changed = candidate.binding.sources.some(source => boundSource(ctx.vault, candidate, source.id) === 'changed');
    const taken = checkDestinations(ctx.vault, candidate, new Set()) !== undefined;
    replaceRunJson(ctx.run, PUBLICATION_RESULT_FILE, changed ? { publication: 'needs-repair', code: 'input-changed', lint: [] }
      : taken ? { publication: 'needs-repair', code: 'destination-changed', lint: [] } : { publication: 'nothing-selected', lint: [] });
  });
}

// The code for what a capture that did not finish reported, the most telling first.
function captureCode(codes: readonly string[]): PublicationCode {
  if (codes.includes('INPUT_CHANGED') || codes.includes('INPUT_INVALID')) return 'input-changed';
  if (codes.includes('DESTINATION_CONFLICT')) return 'destination-changed';
  if (codes.includes('ARTIFACT_IO')) return 'artifact-io';
  if (codes.includes('MANIFEST_IO')) return 'manifest-io';
  return 'receipt-io';
}

// The synthesis's `PASS` row in the claims ledger, written once for this run and this reviewer. Nothing is appended
// when the row is there already, or when the file is not the reviewed bytes.
function ledgerRow(ctx: CandidateRun, row: SelectedRow, verdict: StoredVerdict): PublicationCode | undefined {
  if (!isWritten(ctx.vault, row)) return 'input-changed';
  const path = join(ctx.vault, row.path);
  const root = ledgerRoot(path, ctx.vault);
  if (!root) return 'ledger-io';
  try {
    if (coreGate.hasRecordedPass(root, path, row.sha256, ctx.runKey, verdict.reviewer)) return undefined;
    const state = coreGate.draftState(root, path);
    if (state.sha256 !== row.sha256) return 'input-changed';
    coreGate.recordVerdict(root, path, 'PASS', ledgerNote(ctx.runKey, verdict.instructions), state.reviewHash, new Date(), { run: ctx.runKey, reviewer: verdict.reviewer });
  } catch (error) { return errorCode(error) === 'DRAFT_CHANGED' ? 'input-changed' : 'ledger-io'; }
  return undefined;
}

// Writes the selected entries of a record that has rows, then the synthesis's ledger row, then the result. The
// capture runs outside the locked sections, under the run's claim, and takes the writer lock itself; it is handed the
// reviewed ids, paths and fingerprints and writes only when what it renders is those. With `retry` a stored
// `needs-repair` result is tried again, which only `research recover` asks for.
export async function publishSelection(ctx: StepContext, retry = false): Promise<'done' | 'lock-busy'> {
  const state = read(ctx);
  const status = state.answer.publication.status;
  if (!state.record || !state.published || !state.record.rows.length
      || (status !== 'pending' && !(retry && status === 'needs-repair'))) return 'done';
  const { record, published: { candidate, verdict, specs: planned } } = state;
  const store = async (result: { publication: 'complete'; lint: LintRow[] } | { publication: 'needs-repair'; code: PublicationCode; lint: [] }): Promise<'done'> => {
    await ctx.locked(() => replaceRunJson(ctx.run, PUBLICATION_RESULT_FILE, result));
    ctx.options.event?.('after-result');
    return 'done';
  };
  const repair = (code: PublicationCode) => store({ publication: 'needs-repair', code, lint: [] });
  // Repeat the checks after acquiring the lock because the evidence or destinations can change during the wait.
  const checkInputs = (): PublicationCode | undefined => {
    if (candidate.binding.sources.some(source => boundSource(ctx.vault, candidate, source.id) === 'changed')) return 'input-changed';
    if (checkDestinations(ctx.vault, candidate, new Set(), record.rows) !== undefined) return 'destination-changed';
    return undefined;
  };
  const before = checkInputs();
  if (before) return repair(before);
  const specs = record.rows.map(row => planned[row.position]);
  await ctx.locked(() => { if (!runFile(ctx.run, PLAN_FILE).entry) createRunFile(ctx.run, PLAN_FILE, specs); });
  const changedWhileWaiting = new Error('publication inputs changed while waiting for the writer lock');
  let changed: PublicationCode | undefined;
  let operation;
  try {
    operation = await captureOperation(ctx.vault, runFile(ctx.run, PLAN_FILE).path, record.operationId, { now: ctx.now,
      lockWait: { now: ctx.clock(), ...boundedLockWait(ctx.options) },
      whenHeld() {
        ctx.assertClaim();
        changed = checkInputs();
        if (changed) throw changedWhileWaiting;
      },
      ...(ctx.options.captureEvent ? { event: ctx.options.captureEvent } : {}),
      frozen: record.rows.map(row => ({ id: row.id, path: row.path, fingerprint: `sha256:${row.sha256}` })) });
  } catch (error) {
    if (error === changedWhileWaiting && changed) return repair(changed);
    throw error;
  }
  const busy = operation.errors.find(fault => fault.code === 'LOCK_BUSY');
  if (busy) {
    if (typeof busy.error === 'string') ctx.options.lockWarning?.(busy.error);
    return 'lock-busy';
  }
  if (operation.errors.length || operation.operation?.phase !== 'complete') return repair(captureCode(operation.errors.map(fault => fault.code)));
  ctx.options.event?.('after-capture');
  // Every selected file is looked at before the publication is called complete or a ledger row is made: a capture
  // that finished earlier is not asked again what is on disk.
  if (record.rows.some(row => !isWritten(ctx.vault, row))) return repair('input-changed');
  const synthesis = record.rows.find(row => row.kind === 'synthesis');
  if (synthesis && !synthesis.part) {
    const code = await ctx.locked(() => record.rows.some(row => !isWritten(ctx.vault, row)) ? 'input-changed' : ledgerRow(ctx, synthesis, verdict));
    if (code) return repair(code);
    ctx.options.event?.('after-ledger-row');
  }
  return store({ publication: 'complete', lint: lintCreated(ctx.vault, operation.created, ctx.created) });
}

const CLAIM_LOST = new Error('research recovery claim lost');
type RecoveryOptions = TicketOptions & Pick<StepContext['options'], 'captureEvent' | 'lockWaitMs' | 'lockPollMs'> & { event?: (point: PublicationPoint | 'waiting-for-writer-lock') => void };
// What `research recover` answers: codes, counts and the ids of the entries that are written. No text of an entry.
export type RecoveryAnswer = Partial<PublicationAnswer> & { code?: 'no-run' | 'old-run' | 'nothing-to-recover' | 'lock-busy' | 'cancelled' | 'expired'; written?: string[] };

// Finishes a version-2 run's publication with no ticket: after a verdict is stored, whatever stopped the Workflow.
// It makes the record when none exists and the run is neither cancelled nor expired, from the second round when that is
// decided and from the first when not, publishes a record's rows, and
// tries a stored repair again. It takes the run's claim, so it and a step do not work at once.
export async function recoverPublication(runKey: string, options: RecoveryOptions = {}): Promise<RecoveryAnswer> {
  const loaded = loadRun(runKey, options);
  if (!loaded) return { code: 'no-run' };
  const { vault, run, record } = loaded;
  if (!isReviewFirst(record.schemaVersion)) return { code: 'old-run' };
  const created = new Date(record.created);
  const ctx: CandidateRun = { run, vault, runKey, record, now: isoDay(created) };
  const clock = () => (options.now ?? new Date()).getTime();
  const answer = (code?: RecoveryAnswer['code']): RecoveryAnswer => {
    const state = read(ctx);
    const written = state.record?.rows.filter(row => isWritten(vault, row)).map(row => row.id);
    return { ...state.answer, ...(code ? { code } : {}), ...(written ? { written } : {}) };
  };
  const first = read(ctx);
  const { status } = first.answer.publication;
  if (first.answer.review.status !== 'decided') return answer('nothing-to-recover');
  if (status === 'complete' || status === 'nothing-selected') return answer();
  // A verdict with no record is not published once the run is cancelled or past its expiry.
  const closed = (): 'cancelled' | 'expired' | undefined => runFile(run, 'cancelled').entry ? 'cancelled' : clock() > Date.parse(record.expires) ? 'expired' : undefined;
  const stopped = first.select ? closed() : undefined;
  if (stopped) return answer(stopped);
  const wait: LockWait = { ...(options.now ? { now: options.now } : {}), ...(options.lockWaitMs === undefined ? {} : { waitMs: options.lockWaitMs }),
    ...(options.lockPollMs === undefined ? {} : { pollMs: options.lockPollMs }), waiting: () => options.event?.('waiting-for-writer-lock') };
  const section = <Value>(work: (held: HeldVault) => Value | Promise<Value>) => withWriterLock(vault, runKey + '-recover', wait, work);
  let claim: { slot: ClaimSlot; lease: RecoveryLease } | undefined;
  let finished = false;
  try {
    claim = await section(() => {
      // Decided again under the lock: a step may have finished the work, or a cancel arrived, while this call waited.
      const now = read(ctx);
      const { status: current } = now.answer.publication;
      if (current === 'complete' || current === 'nothing-selected') { finished = true; return undefined; }
      if (now.select && closed()) { finished = true; return undefined; }
      const slot = nextClaim(run, clock(), Number.MAX_SAFE_INTEGER);
      if (!slot) return undefined;
      // One reading of the clock for both ends: a lease longer than a claim by a millisecond is no lease to any reader.
      const issued = clock();
      const lease = { issued, expires: issued + CLAIM_LENGTH_MS };
      return createLease(run, slot, lease) ? { slot, lease } : undefined;
    });
  } catch (error) {
    if (error !== LOCK_BUSY) throw error;
  }
  if (finished) return answer(read(ctx).select ? closed() : undefined);
  if (!claim) return answer('lock-busy');
  const { slot, lease } = claim;
  const holds = () => holdsLease(run, slot, lease, clock());
  const assertClaim = () => { if (!holds()) throw CLAIM_LOST; };
  const locked = <Value>(work: (held: HeldVault) => Value | Promise<Value>) => section(held => {
    assertClaim();
    return work(held);
  });
  let busy = false;
  try {
    const publisher = { ...ctx, locked, assertClaim, open: () => closed() === undefined, clock: () => new Date(clock()), created, options };
    await advancePublication(publisher, true);
    busy = await publishSelection(publisher, true) === 'lock-busy';
  } catch (error) {
    if (error !== LOCK_BUSY && error !== CLAIM_LOST) throw error;
    busy = true;
  } finally {
    try { await section(() => { if (holds()) releaseLease(run, slot); }); }
    catch (error) { if (error !== LOCK_BUSY) throw error; }
  }
  return answer(busy ? 'lock-busy' : undefined);
}

// What a finding was set against, for the report: numbers and one id, of a source or an entry that is in the vault.
function publicAgainst(vault: string, against: Against, pages: ReviewedCandidate['rows'], entries: readonly NamedEntry[]) {
  if ('entry' in against) {
    const named = entries.find(entry => entry.handle === against.entry);
    const id = named?.name.replace(/\.md$/, '');
    const known = named !== undefined && id !== undefined && DATED_ENTRY_ID.test(id) && ENTRY_FOLDERS.includes(named.folder);
    const bytes = named && handleBytes(vault, named);
    return { entry: known ? id : 'unavailable', line: against.line, ...(bytes && sha256Hex(bytes) === named.sha256 ? {} : { changed: true }) };
  }
  const row = pages[against.page];
  const source = row && row.status !== 'failed' ? row.sourceId : 'unavailable';
  return 'line' in against ? { source, line: against.line } : { source, claim: against.claim };
}

// A finding as the report gives it. Every field is named here, and the reviewer's note is not one of them: a stored
// finding is never copied whole. What a finding is on is never written: a flagged entry, or a unit that is taken out of
// the synthesis.
function publicFinding(vault: string, finding: Finding, pages: ReviewedCandidate['rows'], entries: readonly NamedEntry[]) {
  const { kind, index, line, code, reason, group, against } = finding;
  return { kind, index, line, code, written: false, ...(reason === undefined ? {} : { reason }), ...(group === undefined ? {} : { group }),
    ...(against ? { against: publicAgainst(vault, against, pages, entries) } : {}) };
}

// What became of an entry the first review flagged: the entry of the second candidate that replaced it, or nothing did.
type Became = { became: 'replaced'; by: EntryRef } | { became: 'dropped' };
export function becameOf(second: Candidate, flagged: EntryRef): Became {
  const by = second.correction?.origins.find(row => row.origin === 'corrected' && key(row.from) === key(flagged));
  return by ? { became: 'replaced', by: { kind: by.kind, index: by.index } } : { became: 'dropped' };
}

// What the report shows of a run that has a publication record: the selected rows, the entries that were withheld
// whole or, with `part`, in part (by kind and index, never by id or text) and the reviewer's findings. For a version-3 run, also the number of
// statements they are about: each group is one, and so is each finding with no group. All of it is of the published
// candidate; after two rounds the first review's findings stand apart, each with what became of its entry.
function entriesOf(ctx: CandidateRun, { record, published, first }: Reading) {
  if (!record || !published) return undefined;
  const { candidate, pages, verdict: { findings, entries } } = published;
  const whole = new Set(record.rows.filter(row => !row.part).map(row => row.id));
  const inPart = new Set(record.rows.filter(row => row.part).map(row => row.id));
  return {
    rows: record.rows,
    withheld: candidate.entries.filter(entry => !whole.has(entry.id)).map(({ id, kind, index }) => ({ kind, index, ...(inPart.has(id) ? { part: true } : {}) })),
    findings: findings.map(finding => publicFinding(ctx.vault, finding, pages, entries)),
    ...(givesReasons(ctx.record.schemaVersion)
      ? { statements: statementsOf(findings) } : {}),
    ...(first ? { earlier: first.verdict.findings.map(finding =>
      ({ ...publicFinding(ctx.vault, finding, first.pages, first.verdict.entries), ...becameOf(candidate, finding) })) } : {}),
  };
}
