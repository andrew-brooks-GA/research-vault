// The Codex host payload includes bin/lib/research-state.ts.
// Spec 58 part one, plan step 2: the one reader of a version-2 run's files of the review-first flow.
// It reads and never writes. A file that must be there and is missing, unreadable, not JSON or of the wrong
// kind is the fault `state-io`; it is never thrown. The steps that write each file add the checks of its
// contents (hashes that must agree, the rows of a record): here are the files and which needs which.
// The inputs, the plan and the candidate come back with the bytes that were read and their SHA-256, and the plan is
// not parsed here: a caller compares a recorded hash with those bytes before it trusts a value (plan review nine,
// finding 159).
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertInsideVault } from './containment.ts';
import { sha256Hex } from './hash.ts';
import { candidateFile, planResultFile, proposalFile, roundSlots } from './research-proposal.ts';
import type { Round } from './research-proposal.ts';
export { candidateFile };
import { isPlainObject, runFile } from './research-run.ts';
import { parseJson } from './unknowns.ts';
import { captureOperationsFolder } from './writer-lock.ts';

export const inputsFile = (slot: number) => `inputs-${slot}.json`; // inputs-<k>.json (first: inputs-1.json)
export const candidatePlanFile = (slot: number) => `plan-${slot}.json`; // plan-<k>.json (first: plan-1.json), as the version-1 plan stage names it
export const VERDICT_FILE = 'verdict.json';
export const SECOND_VERDICT_FILE = 'verdict-2.json'; // of the correction round's reviewer
export const PUBLICATION_FILE = 'publication.json';
export const LEDGER_NOTE_FILE = 'ledger-row.json';
export const PUBLICATION_RESULT_FILE = 'publication-result.json';
// <run key>-publication (fixture: run-abcdef012345-publication) is the publication's capture operation ID.
export const publicationOperationId = (runKey: string) => `${runKey}-publication`;
const TERMINAL_PUBLICATIONS: readonly string[] = ['complete', 'nothing-selected'];

type StateObject = Record<string, unknown>;
export type StateFile = { bytes: Buffer; sha256: string };
export type RunState = {
  slot: number;
  raw: { inputs?: StateFile; plan?: StateFile; candidate?: StateFile };
  inputs?: StateObject; candidate?: StateObject; planResult?: StateObject;
  verdict?: StateObject; record?: StateObject; receipt?: StateObject; ledgerNote?: StateObject; result?: StateObject;
};
export type StateFault = { fault: 'state-io'; file: string };

const FAULT = Symbol('research state fault');
const stateFault = (file: string): never => { throw Object.assign(new Error('research state fault'), { cause: FAULT, file }); };

function rawFile(file: string, read: () => Buffer | undefined): StateFile | undefined {
  let bytes;
  try { bytes = read(); } catch { return stateFault(file); }
  return bytes === undefined ? undefined : { bytes, sha256: sha256Hex(bytes) };
}

function parsed(file: string, raw: StateFile | undefined): unknown {
  if (raw === undefined) return undefined;
  try { return parseJson(raw.bytes.toString('utf8')); } catch { return stateFault(file); }
}

const readBytes = (file: string, read: () => Buffer | undefined): unknown => parsed(file, rawFile(file, read));

function runBytes(run: string, name: string): Buffer | undefined {
  const { path, entry } = runFile(run, name);
  return entry ? readFileSync(path) : undefined;
}

function receiptBytes(vault: string, name: string): Buffer | undefined {
  const path = join(captureOperationsFolder(vault), name);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error('publication receipt must be a regular file');
  assertInsideVault(vault, path);
  return readFileSync(path);
}

function objectOf(file: string, value: unknown): StateObject | undefined {
  if (value === undefined) return undefined;
  return isPlainObject(value) ? value : stateFault(file);
}

function exists(run: string, name: string): boolean {
  try { return runFile(run, name).entry !== undefined; } catch { return stateFault(name); }
}

function needs(file: string, ...required: unknown[]): void {
  if (required.some(value => value === undefined)) stateFault(file);
}

type Slots = Pick<RunState, 'slot' | 'raw' | 'inputs' | 'candidate' | 'planResult'>;

// The newest slot of one round's sequence of proposals. Every numbered file of the flow counts when it is looked for,
// and every slot of the round below it must be a refused proposal with no candidate: a candidate closes the sequence
// (plan review nine, finding 156).
function readSlots(run: string, { first, last }: ReturnType<typeof roundSlots>): Slots {
  let slot = last;
  const started = (candidate: number) => [planResultFile, candidateFile, candidatePlanFile, inputsFile, proposalFile].some(name => exists(run, name(candidate)));
  while (slot > first && !started(slot)) slot--;
  for (let earlier = first; earlier < slot; earlier++) {
    if (!exists(run, proposalFile(earlier))) stateFault(proposalFile(earlier));
    if (exists(run, candidateFile(earlier))) stateFault(candidateFile(earlier));
    const refused = objectOf(planResultFile(earlier), readBytes(planResultFile(earlier), () => runBytes(run, planResultFile(earlier))));
    if (refused?.status !== 'refused') stateFault(planResultFile(earlier));
  }
  const planResult = objectOf(planResultFile(slot), readBytes(planResultFile(slot), () => runBytes(run, planResultFile(slot))));
  const rawCandidate = rawFile(candidateFile(slot), () => runBytes(run, candidateFile(slot)));
  const candidate = objectOf(candidateFile(slot), parsed(candidateFile(slot), rawCandidate));
  const plan = rawFile(candidatePlanFile(slot), () => runBytes(run, candidatePlanFile(slot)));
  const rawInputs = rawFile(inputsFile(slot), () => runBytes(run, inputsFile(slot)));
  const inputs = objectOf(inputsFile(slot), parsed(inputsFile(slot), rawInputs));

  if (inputs && !exists(run, proposalFile(slot))) stateFault(inputsFile(slot));
  if (plan) needs(candidatePlanFile(slot), inputs);
  if (candidate) needs(candidateFile(slot), inputs, plan);
  if (planResult && !exists(run, proposalFile(slot))) stateFault(planResultFile(slot));
  if (planResult && typeof planResult.candidate === 'string') needs(planResultFile(slot), candidate);
  const raw = { ...(rawInputs ? { inputs: rawInputs } : {}), ...(plan ? { plan } : {}), ...(rawCandidate ? { candidate: rawCandidate } : {}) };
  return { slot, raw, ...(inputs ? { inputs } : {}), ...(candidate ? { candidate } : {}), ...(planResult ? { planResult } : {}) };
}

// The correction's sequence starts only after the first round has a candidate and a verdict (spec 59 D7). Nothing else
// is looked at here: the first round's own files are its own reader's to judge.
function readCorrectionSlots(run: string, slots: ReturnType<typeof roundSlots>): RunState {
  const { first } = slots;
  const state = readSlots(run, slots);
  const { first: from, last } = roundSlots(1);
  let begun = false;
  for (let slot = from; slot <= last; slot++) begun ||= exists(run, candidateFile(slot));
  if (exists(run, proposalFile(first)) && !(begun && exists(run, VERDICT_FILE))) stateFault(proposalFile(first));
  return state;
}

// A file that is written later is read first, so a file seen here has its predecessor on disk by the time
// the predecessor is read: a publisher at work is not mistaken for damage.
function read(vault: string, run: string, runKey: string): RunState {
  const receiptName = `${publicationOperationId(runKey)}.json`;
  const result = objectOf(PUBLICATION_RESULT_FILE, readBytes(PUBLICATION_RESULT_FILE, () => runBytes(run, PUBLICATION_RESULT_FILE)));
  const ledgerNote = objectOf(LEDGER_NOTE_FILE, readBytes(LEDGER_NOTE_FILE, () => runBytes(run, LEDGER_NOTE_FILE)));
  const receipt = objectOf(receiptName, readBytes(receiptName, () => receiptBytes(vault, receiptName)));
  const record = objectOf(PUBLICATION_FILE, readBytes(PUBLICATION_FILE, () => runBytes(run, PUBLICATION_FILE)));
  const verdict = objectOf(VERDICT_FILE, readBytes(VERDICT_FILE, () => runBytes(run, VERDICT_FILE)));

  const slots = readSlots(run, roundSlots(1));
  const { candidate, planResult } = slots;

  if (verdict) needs(VERDICT_FILE, candidate, planResult);
  if (record) needs(PUBLICATION_FILE, candidate, verdict);
  if (receipt) needs(receiptName, record);
  if (ledgerNote) needs(LEDGER_NOTE_FILE, record, receipt);
  // A `needs-repair` result can stand with no record: a step that refused before making one stores it.
  if (result && TERMINAL_PUBLICATIONS.some(status => status === result.publication)) needs(PUBLICATION_RESULT_FILE, record);

  return { ...slots, ...(verdict ? { verdict } : {}), ...(record ? { record } : {}),
    ...(receipt ? { receipt } : {}), ...(ledgerNote ? { ledgerNote } : {}), ...(result ? { result } : {}) };
}

// The first round reads slots 1 to 3 and the files of the verdict and the publication. The correction round reads slots 4
// and 5 alone.
export function readRunState(vault: string, run: string, runKey: string, round: Round = 1): RunState | StateFault {
  try { return round === 1 ? read(vault, run, runKey) : readCorrectionSlots(run, roundSlots(round)); }
  catch (error) {
    if (error instanceof Error && error.cause === FAULT && 'file' in error && typeof error.file === 'string') {
      return { fault: 'state-io', file: error.file };
    }
    throw error;
  }
}
