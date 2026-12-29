import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { parseFrontmatter } from './frontmatter.ts';
import { TYPE_FOLDER } from './fsutil.ts';
import { coreGate } from './gate.ts';
import { ledgerRoot, runReviewerHash } from './gate-ledger.ts';
import { OPEN_COMPARISON } from './gate-record.ts';
import type { Refusal } from './research-contract.ts';
import { sha256Hex } from './hash.ts';
import { completePlan, isDraftKind } from './research-plan-stage.ts';
import type { EntryKind, PlanEntry } from './research-plan-stage.ts';
import { createRunFile, isPlainObject, readRunJson, replaceRunJson, RESULT_BYTES_MAX, resultTooLarge } from './research-run.ts';
import { errorCode, isIntegerInRange } from './unknowns.ts';

export const REVIEW_FILE = 'review.json';
const REVIEW_RESULT_FILE = 'review-result.json';
const FINDINGS_MAX = 50;
export const FINDING_CODES = ['unsupported', 'exceeds-evidence', 'contradicted-listed', 'contradicted-vault', 'misquoted', 'other'];

type Finding = { kind: EntryKind; index: number; line: number; code: string };
type Verdict = { verdict: 'pass' | 'fail'; findings: Finding[] };
export const REVIEW_REPAIR_CODES: readonly ['input-changed', 'reviewer-missing', typeof OPEN_COMPARISON] =
  ['input-changed', 'reviewer-missing', OPEN_COMPARISON];
export const REVIEW_STATUSES: readonly ['none', 'pending', 'passed', 'failed', 'needs-repair'] =
  ['none', 'pending', 'passed', 'failed', 'needs-repair'];
type RepairCode = typeof REVIEW_REPAIR_CODES[number];
type ReviewAnswerStatus = typeof REVIEW_STATUSES[number];
type ReviewResult = { status: Extract<ReviewAnswerStatus, 'passed' | 'failed'> }
  | { status: 'needs-repair'; code: RepairCode };
export type ReviewAnswer = ReviewResult & { findings: Finding[] }
  | { status: Extract<ReviewAnswerStatus, 'none' | 'pending'>; findings: Finding[] };
export type DraftEntry = PlanEntry & { index: number };

export function draftEntries(plan: PlanEntry[]): DraftEntry[] {
  const counts = { question: 0, note: 0, synthesis: 0 };
  return plan.map(row => ({ ...row, index: ++counts[row.kind] }));
}

function planEntryPath(vault: string, entry: PlanEntry): string {
  const folder = join(vault, TYPE_FOLDER[entry.kind]);
  const path = join(folder, entry.id + '.md');
  assertInsideWorkspaceFolder(vault, folder, path, { regular: true });
  return path;
}

function entryBytes(vault: string, entry: PlanEntry): Buffer | undefined {
  try { return readFileSync(planEntryPath(vault, entry)); }
  catch { return undefined; }
}

export function checkedEntry(vault: string, entry: PlanEntry) {
  const bytes = entryBytes(vault, entry);
  if (!bytes || sha256Hex(bytes) !== entry.sha256) return;
  const text = bytes.toString('utf8');
  const { data, body } = parseFrontmatter(text);
  if (typeof data.title !== 'string') throw new Error('invalid research entry title');
  return { title: data.title, question: typeof data.question === 'string' ? data.question : undefined, body, text };
}

export function fileLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

const SHAPE = Symbol('review verdict shape');
const badVerdict = (reason: string): never => { throw new Error(reason, { cause: SHAPE }); };

function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (!isPlainObject(value)) return badVerdict('wrong-type');
  if (Object.keys(value).some(key => !keys.includes(key))) return badVerdict('unknown-field');
  if (keys.some(key => !Object.hasOwn(value, key))) return badVerdict('missing-field');
  return value;
}

function verdictShape(input: unknown): Verdict {
  const { verdict, findings } = fields(input, 'verdict', 'findings');
  if (typeof verdict !== 'string' || !Array.isArray(findings)) return badVerdict('wrong-type');
  if (verdict !== 'pass' && verdict !== 'fail') return badVerdict('invalid-value');
  if (verdict === 'pass' ? findings.length !== 0 : !isIntegerInRange(findings.length, 1, FINDINGS_MAX)) {
    return badVerdict('finding-count');
  }
  return { verdict, findings: Array.from(findings, (input: unknown): Finding => {
    const { kind, index, line, code } = fields(input, 'kind', 'index', 'line', 'code');
    if (typeof kind !== 'string' || typeof index !== 'number' || typeof line !== 'number' || typeof code !== 'string') {
      return badVerdict('wrong-type');
    }
    if (!isDraftKind(kind) || !FINDING_CODES.includes(code)) return badVerdict('invalid-value');
    if (!isIntegerInRange(index, 1, Number.MAX_SAFE_INTEGER)) return badVerdict('bad-entry');
    if (!isIntegerInRange(line, 1, Number.MAX_SAFE_INTEGER)) return badVerdict('bad-line');
    return { kind, index, line, code };
  }) };
}

function readVerdict(run: string) {
  const saved = readRunJson(run, REVIEW_FILE);
  if (saved === undefined) return;
  const { kind, resultSha256, result } = fields(saved, 'kind', 'resultSha256', 'result');
  const verdict = verdictShape(result);
  if (kind !== 'verdict' || resultSha256 !== sha256Hex(JSON.stringify(verdict))) throw new Error('invalid stored review');
  return { resultSha256, verdict };
}

export function handInVerdict({ run, vault }: { run: string; vault: string }, input: unknown): 'accepted' | Refusal {
  const plan = completePlan(run);
  if (!plan) return 'not-ready';
  if (resultTooLarge(input, RESULT_BYTES_MAX, true)) return 'too-large';
  try {
    const result = verdictShape(input);
    const resultSha256 = sha256Hex(JSON.stringify(result));
    const existing = readVerdict(run);
    if (existing) return existing.resultSha256 === resultSha256 ? 'accepted' : 'already-used';
    const entries = draftEntries(plan.entries);
    const lineCounts = new Map<DraftEntry, number>();
    for (const { kind, index, line } of result.findings) {
      const entry = entries.find(row => row.kind === kind && row.index === index);
      if (!entry) return badVerdict('bad-entry');
      let count = lineCounts.get(entry);
      if (count === undefined) {
        const bytes = entryBytes(vault, entry);
        count = bytes?.length ? fileLines(bytes.toString('utf8')).length : 0;
        lineCounts.set(entry, count);
      }
      if (line > count) return badVerdict('bad-line');
    }
    if (createRunFile(run, REVIEW_FILE, { kind: 'verdict', resultSha256, result })) return 'accepted';
    return readVerdict(run)?.resultSha256 === resultSha256 ? 'accepted' : 'already-used';
  } catch (error) {
    if (error instanceof Error && error.cause === SHAPE) return `bad-verdict ${error.message}`;
    throw error;
  }
}

export function reviewState(run: string, planComplete: boolean): ReviewAnswer {
  if (!planComplete) return { status: 'none', findings: [] };
  const result = readRunJson(run, REVIEW_RESULT_FILE);
  const handIn = readVerdict(run);
  if (result === undefined) return { status: handIn ? 'pending' : 'none', findings: [] };
  if (handIn && isPlainObject(result)) {
    if (result.status === 'failed' && handIn.verdict.verdict === 'fail') {
      return { status: 'failed', findings: handIn.verdict.findings };
    }
    if (handIn.verdict.verdict === 'pass') {
      if (result.status === 'passed') return { status: 'passed', findings: [] };
      const code = REVIEW_REPAIR_CODES.find(candidate => candidate === result.code);
      if (result.status === 'needs-repair' && code) return { status: 'needs-repair', code, findings: [] };
    }
  }
  throw new Error('invalid research review result');
}

function passReview(ctx: { vault: string; runKey: string }, synthesis: PlanEntry, afterRow: () => void): ReviewResult {
  const changed = { status: 'needs-repair', code: 'input-changed' } satisfies ReviewResult;
  const { vault, runKey } = ctx;
  const bytes = entryBytes(vault, synthesis);
  if (!bytes || sha256Hex(bytes) !== synthesis.sha256) return changed;
  const path = planEntryPath(vault, synthesis);
  const root = ledgerRoot(path, vault);
  const reviewer = runReviewerHash();
  if (!reviewer) return { status: 'needs-repair', code: 'reviewer-missing' };
  if (!root) throw new Error('missing research review ledger');
  const note = 'research run ' + runKey;
  if (!coreGate.hasRecordedPass(root, path, synthesis.sha256, runKey, reviewer)) {
    const state = coreGate.draftState(root, path);
    if (state.sha256 !== synthesis.sha256) return changed;
    try { coreGate.recordRunPass(root, path, { sha256: synthesis.sha256, run: runKey, reviewer, note }, vault); }
    catch (error) {
      if (errorCode(error) === 'DRAFT_CHANGED') return changed;
      if (errorCode(error) === OPEN_COMPARISON) return { status: 'needs-repair', code: OPEN_COMPARISON };
      throw error;
    }
    afterRow();
  }
  return { status: 'passed' };
}

export function openComparison(result: unknown): boolean {
  return isPlainObject(result) && result.status === 'needs-repair' && result.code === OPEN_COMPARISON;
}

export function runReviewStage(ctx: { run: string; vault: string; runKey: string }, afterRow: () => void): void {
  const { run } = ctx;
  const previous = readRunJson(run, REVIEW_RESULT_FILE);
  if (previous !== undefined && !openComparison(previous)) return;
  const handIn = readVerdict(run);
  if (!handIn) return;
  let result: ReviewResult = { status: 'failed' };
  if (handIn.verdict.verdict === 'pass') {
    const synthesis = completePlan(run)?.entries.find(row => row.kind === 'synthesis');
    if (!synthesis) throw new Error('missing research synthesis');
    result = passReview(ctx, synthesis, afterRow);
  }
  if (previous === undefined) createRunFile(run, REVIEW_RESULT_FILE, result);
  else if (!openComparison(result)) replaceRunJson(run, REVIEW_RESULT_FILE, result);
}
