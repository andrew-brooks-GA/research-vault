// The Codex host payload includes bin/lib/research-plan-stage.ts.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureOperation } from './capture-operation.ts';
import { entryIdOrNull } from './ids.ts';
import { lintAndCompare } from './lintrules.ts';
import { MANIFEST_NOT_WRITTEN } from './manifest-stamp.ts';
import { manifestCheckpoint } from './manifest-upkeep.ts';
import { checkQuotes } from './quotes.ts';
import type { SourceIdentity } from './quotes.ts';
import { addedSource, buildResearchPlan, PLAN_BY_ID, planQuotes } from './research-plan.ts';
import type { BuiltPlan, SourceTags } from './research-plan.ts';
import { DRAFT_KINDS, isItemCode, ITEM_KINDS } from './research-contract.ts';
import type { ItemCode, ItemKind, StepStatus } from './research-contract.ts';
import { planResultFile, proposalFile, PROPOSAL_LIMITS, readPlanProposal } from './research-proposal.ts';
import type { Proposal, ProposalSources } from './research-proposal.ts';
import { createRunFile, hasProhibitedFrontmatter, isPlainObject, readRunJson, runFile, runJsonReader } from './research-run.ts';
import { errorCode, isIntegerInRange, parseJson } from './unknowns.ts';
import { boundedLockWait } from './writer-lock.ts';
import type { HeldVault, LockWaitOptions } from './writer-lock.ts';

type Operation = Awaited<ReturnType<typeof captureOperation>>;
type Fault = Operation['errors'][number];
export type EntryKind = BuiltPlan['items'][number]['spec']['type'];
const REPAIR_CODES: Record<'RECEIPT_IO' | 'INPUT_CHANGED' | 'MANIFEST_IO' | 'ARTIFACT_IO', ItemCode> = {
  RECEIPT_IO: 'receipt-io', INPUT_CHANGED: 'input-changed', MANIFEST_IO: 'manifest-io', ARTIFACT_IO: 'artifact-io',
};
export const LINT_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const LINT_FAILED = 'lint-failed';
const nonnegative = (value: unknown): value is number => isIntegerInRange(value, 0, Number.MAX_SAFE_INTEGER);
const itemKind = (value: unknown): value is ItemKind =>
  ITEM_KINDS.some(kind => value === kind);
export type Item = { kind: ItemKind; index: number; code: ItemCode };
export type LintRow = { code: string; count: number };
type ResultStatus = typeof PROPOSAL_LIMITS.statuses[number];
export const PLAN_STATUSES: readonly ['none', 'pending', ...typeof PROPOSAL_LIMITS.statuses] =
  ['none', 'pending', ...PROPOSAL_LIMITS.statuses];
export const isDraftKind = (value: unknown): value is EntryKind =>
  DRAFT_KINDS.some(kind => value === kind);
export type PlanEntry = { kind: EntryKind; id: string; sha256: string; created: boolean };
type Result = {
  status: ResultStatus; created: string[]; reused: string[];
  entries: { questions: string[]; notes: string[]; synthesis: string | null };
  items: Item[]; lint: LintRow[];
  hashes?: PlanEntry[];
  contributing?: string[];
};
export type PlanPoint = 'after-plan-file' | 'after-plan-capture' | 'after-plan-result' | 'after-inputs-file' | 'after-candidate';
export type PlanCaptureEvent = NonNullable<NonNullable<Parameters<typeof captureOperation>[3]>['event']>;
export type PlanContext = {
  run: string; vault: Parameters<typeof captureOperation>[0]; runKey: string; now: string;
  record: { question: string }; options: LockWaitOptions & { lockWarning?: (line: string) => void; event?: (point: PlanPoint) => void; captureEvent?: PlanCaptureEvent }; created: Date;
  clock: Date;
  assertClaim: () => void;
  locked: <Value>(work: (held: HeldVault) => Value | Promise<Value>) => Promise<Value>;
  entry: (id: string) => { data: SourceTags };
};
const planFile = (slot: number) => `plan-${slot}.json`; // plan-<k>.json (first: plan-1.json)
const progressFile = (slot: number) => `plan-progress-${slot}.json`; // plan-progress-<k>.json (first: plan-progress-1.json)
// <run key>-plan-<k> (fixture: run-abcdef012345-plan-1) is the capture owner.json operation ID.
const operationId = (runKey: string, slot: number) => `${runKey}-plan-${slot}`;

const PLAN_FIELDS = new Set(['type', 'title', 'body', 'domain', 'topics', 'byId']);
const KIND_FIELDS = {
  question: ['question', 'state', 'related'],
  note: ['summary', 'confidence', 'sources'],
  synthesis: ['summary', 'confidence', 'synthesisBasis', 'question', 'contributingIds'],
};

type PlanLayout = { kinds: EntryKind[]; contributing: string[] };
export type StoredSpec = Record<string, unknown> & { type: EntryKind };

const storedPlanLayout = (path: string): PlanLayout | undefined => planLayout(readFileSync(path));

// The validator of a stored plan's bytes. A version-2 reader hands in the bytes it hashed and opens no file twice.
export function planLayout(bytes: Buffer): (PlanLayout & { specs: StoredSpec[] }) | undefined {
  let specs;
  try { specs = parseJson(bytes.toString('utf8')); } catch { return; }
  if (!Array.isArray(specs) || !specs.length || !bytes.equals(Buffer.from(JSON.stringify(specs) + '\n'))) return;
  const kinds: EntryKind[] = [];
  const stored: StoredSpec[] = [];
  let contributing: string[] = [];
  for (const spec of specs) {
    if (!isPlainObject(spec)) return;
    const { type } = spec;
    if (type !== 'question' && type !== 'note' && type !== 'synthesis') return;
    // Capture also accepts file inputs. Pass only the fields the research plan writes.
    if (Object.keys(spec).some(key => !PLAN_FIELDS.has(key) && !KIND_FIELDS[type].includes(key))) return;
    if (type === 'synthesis') {
      if (!Array.isArray(spec.contributingIds)) return;
      const ids: unknown[] = spec.contributingIds;
      if (!ids.every((id): id is string => typeof id === 'string' && entryIdOrNull(id) !== null)) return;
      contributing = ids;
    }
    kinds.push(type);
    stored.push({ ...spec, type });
  }
  return { kinds, contributing, specs: stored };
}
function publicResult(value: unknown, proposal: number): PlanAnswer {
  if (!isPlainObject(value) || !Array.isArray(value.created) || !Array.isArray(value.reused)
      || !Array.isArray(value.items) || !Array.isArray(value.lint)) {
    throw new Error('invalid research plan result');
  }
  const status = PROPOSAL_LIMITS.statuses.find(candidate => candidate === value.status);
  if (!status) throw new Error('invalid research plan result');
  const items = Array.from(value.items, (row: unknown): Item => {
    if (!isPlainObject(row) || !itemKind(row.kind) || !nonnegative(row.index)
        || !isItemCode(row.code)) throw new Error('invalid research plan item');
    return { kind: row.kind, index: row.index, code: row.code };
  });
  const lint = Array.from(value.lint, (row: unknown): LintRow => {
    if (!isPlainObject(row) || !nonnegative(row.count) || typeof row.code !== 'string' || (row.code !== LINT_FAILED && !LINT_CODE.test(row.code))) {
      throw new Error('invalid research plan lint');
    }
    return { code: row.code, count: row.count };
  });
  return { status, proposal, created: value.created.length, reused: value.reused.length, items, lint };
}

export type PlanAnswer = {
  status: typeof PLAN_STATUSES[number]; proposal: number; created: number; reused: number; items: Item[]; lint: LintRow[];
};

export function completePlan(run: string, plan = planState(run, true)) {
  if (plan.status !== 'complete') return;
  const result = readRunJson(run, planResultFile(plan.proposal));
  if (!isPlainObject(result) || !Array.isArray(result.hashes)) throw new Error('invalid research plan hashes');
  const entries = Array.from(result.hashes, (row: unknown) => {
    if (!isPlainObject(row) || !isDraftKind(row.kind) || typeof row.id !== 'string' || !entryIdOrNull(row.id)
        || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) || typeof row.created !== 'boolean') {
      throw new Error('invalid research plan hash');
    }
    return { kind: row.kind, id: row.id, sha256: row.sha256, created: row.created };
  });
  if (!Array.isArray(result.contributing)) throw new Error('invalid research plan contributors');
  const contributing: unknown[] = result.contributing;
  if (!contributing.every((id): id is string => typeof id === 'string' && entryIdOrNull(id) !== null)) {
    throw new Error('invalid research plan contributor');
  }
  return { entries, contributing };
}

export function planState(run: string, sourcesFinished: boolean): PlanAnswer {
  if (sourcesFinished) {
    for (let slot = PROPOSAL_LIMITS.slots; slot >= 1; slot--) {
      // Inspect only the directory entry here. Invalid proposals are handled under the claim.
      if (!lstatSync(join(run, proposalFile(slot)), { throwIfNoEntry: false })) continue;
      const result = readRunJson(run, planResultFile(slot));
      if (result !== undefined) return publicResult(result, slot);
      return { status: 'pending', proposal: slot, created: 0, reused: 0, items: [], lint: [] };
    }
  }
  return { status: 'none', proposal: 0, created: 0, reused: 0, items: [], lint: [] };
}

function emptyResult(status: Exclude<ResultStatus, 'complete'>, items: Item[]): Result {
  return { status, created: [], reused: [], entries: { questions: [], notes: [], synthesis: null }, items, lint: [] };
}

const repair = (code: ItemCode) => emptyResult('needs-repair', [{ kind: 'plan', index: 0, code }]);

export type AddedCheck = { page: number; sourceId: string; quote: string; source: SourceIdentity | null } & (
  | { found: false } | { found: true; foundIn: 'body' | 'page'; lines: number[]; occurrences: number; context: string });

// Each added quote of a proposal, checked against the source its page maps to. With `withSource` each answer carries
// the identity of the source as the check read it (the candidate stage of a version-2 run saves it).
export async function checkAddedQuotes(ctx: Pick<PlanContext, 'assertClaim' | 'runKey' | 'now'>, held: HeldVault, proposal: Proposal,
  finished: ProposalSources, withSource = false): Promise<AddedCheck[]> {
  const manifest = manifestCheckpoint(new Date());
  const added = proposal.added.map(({ page, quote }, index) =>
    ({ page, quote, index, n: proposal.claims.length + index }));
  const bySource = Map.groupBy(added, ({ page }) => addedSource(finished, page));
  const checks: AddedCheck[] = [];
  let sourceFailure: { error: unknown } | undefined;
  let claimChecked = false;
  try {
    for (const [sourceId, items] of bySource) {
      claimChecked = false;
      ctx.assertClaim();
      claimChecked = true;
      let found: Awaited<ReturnType<typeof checkQuotes>> = [];
      try {
        found = await checkQuotes(held, sourceId, items, { byId: PLAN_BY_ID, runKey: ctx.runKey, now: ctx.now, withSource, manifest });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('network access is off: this source holds no stored text')) throw error;
      }
      for (const [i, { page, quote, index }] of items.entries()) {
        const match = found[i];
        const base = { page, sourceId, quote, source: match?.source ?? null };
        if (match?.found) {
          const { foundIn, lines, occurrences, context } = match;
          checks[index] = { ...base, found: true, foundIn, lines, occurrences, context };
        } else checks[index] = { ...base, found: false };
      }
    }
  } catch (error) {
    sourceFailure = { error };
    throw error;
  } finally {
    try { manifest.publish(held); }
    catch (error) {
      if (!sourceFailure) throw error;
      // The claim error may be shared and callers can compare it by identity.
      if (claimChecked && sourceFailure.error instanceof Error && error instanceof Error && errorCode(error) === MANIFEST_NOT_WRITTEN) {
        sourceFailure.error.message += `\n${error.message}`;
      }
    }
  }
  return checks;
}

async function checkAdded(ctx: PlanContext, held: HeldVault, proposal: Proposal, finished: ProposalSources): Promise<Item[]> {
  const checks = await checkAddedQuotes(ctx, held, proposal, finished);
  return checks.flatMap((check, index): Item[] => check.found ? [] : [{ kind: 'added', index, code: 'quote-not-found' }]);
}

type Prepared = { result: Result } | ({ path: string } & PlanLayout &
  ({ wrote: true; built: BuiltPlan } | { wrote: false }));

async function preparePlan(ctx: PlanContext, held: HeldVault, slot: number, finished: ProposalSources): Promise<Prepared> {
  const name = planFile(slot);
  try {
    const { path, entry } = runFile(ctx.run, name);
    if (entry) {
      const layout = storedPlanLayout(path);
      return layout ? { path, ...layout, wrote: false } : { result: repair('input-changed') };
    }
  } catch { return { result: repair('artifact-io') }; }

  if (hasProhibitedFrontmatter(ctx.record.question)) return { result: repair('invalid-value') };
  let proposal;
  let quotes;
  try {
    const read = runJsonReader(ctx.run);
    proposal = readPlanProposal(ctx, slot, finished, read);
    quotes = planQuotes(proposal, finished, read);
  } catch { return { result: repair('bad-proposal-file') }; }

  const sourceReadFailed = Symbol();
  let built;
  try {
    built = buildResearchPlan({ now: ctx.now, runKey: ctx.runKey, question: ctx.record.question, proposal, quotes,
      sourceTags(id) {
        try { return ctx.entry(id).data; }
        catch { throw sourceReadFailed; }
      } });
  } catch (error) {
    if (error !== sourceReadFailed) throw error;
    return { result: repair('input-changed') };
  }
  let missed;
  try { missed = await checkAdded(ctx, held, proposal, finished); }
  catch {
    ctx.assertClaim();
    return { result: repair('error') };
  }
  ctx.assertClaim();
  if (missed.length) return { result: emptyResult('refused', missed) };
  if (built.mismatches.length) return { result: emptyResult('refused', built.mismatches) };
  const specs = built.items.map(item => item.spec);
  try {
    const { path } = runFile(ctx.run, name);
    if (createRunFile(ctx.run, name, specs)) {
      const synthesis = specs.find(spec => spec.type === 'synthesis');
      return { built, path, kinds: specs.map(spec => spec.type), contributing: synthesis?.contributingIds ?? [], wrote: true };
    }
    const layout = storedPlanLayout(path);
    return layout ? { path, ...layout, wrote: false } : { result: repair('input-changed') };
  } catch { return { result: repair('artifact-io') }; }
}

const lintFailed = () => [{ code: LINT_FAILED, count: 1 }];

export function planLintCounts(codes: Iterable<string>): LintRow[] {
  const counts = new Map<string, number>();
  for (const code of codes) {
    if (!LINT_CODE.test(code)) return lintFailed();
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.keys()].sort().map(code => ({ code, count: counts.get(code) ?? 0 }));
}

export function lintCreated(vault: PlanContext['vault'], created: Operation['created'], now: Date): LintRow[] {
  try {
    const paths = new Set(created.map(row => row.path));
    const { violations, warnings } = lintAndCompare(vault, { now });
    return planLintCounts([...violations, ...warnings].filter(row => paths.has(row.file)).map(row => row.code));
  } catch { return lintFailed(); }
}

function completeResult(ctx: PlanContext, operation: Operation, { kinds, contributing }: PlanLayout): Result {
  const entries: Result['entries'] = { questions: [], notes: [], synthesis: null };
  const { created, skipped } = operation;
  for (const { id, index } of [...created, ...skipped].sort((left, right) => left.index - right.index)) {
    const kind = kinds[index];
    if (kind === 'synthesis') entries.synthesis = id;
    else if (kind === 'note') entries.notes.push(id);
    else if (kind === 'question') entries.questions.push(id);
  }
  // The receipt fingerprints the published bytes even if a file changes before a retry.
  const hashes = operation.operation?.results.map(({ index, id, fingerprint, state }) => {
    const kind = kinds[index];
    const hash = typeof fingerprint === 'string' && /^sha256:([a-f0-9]{64})$/.exec(fingerprint)?.[1];
    if (!kind || !hash) throw new Error('missing research plan fingerprint');
    return { kind, id, sha256: hash, created: state === 'created' };
  });
  if (!hashes) throw new Error('missing research plan receipt');
  return { status: 'complete', hashes, contributing, created: created.map(row => row.id), reused: skipped.map(row => row.id), entries, items: [],
    lint: lintCreated(ctx.vault, created, ctx.created) };
}

function repairCode(code: Fault['code']): ItemCode | undefined {
  if (code === 'RECEIPT_IO' || code === 'INPUT_CHANGED' || code === 'MANIFEST_IO' || code === 'ARTIFACT_IO') return REPAIR_CODES[code];
  return undefined;
}

function changedCaptureInput(fault: Fault, finished: ProposalSources): boolean {
  if (!('index' in fault) || fault.index < 0) return true;
  if (typeof fault.error !== 'string') return false;
  const reference = /^(?:unresolved reference: |ambiguous reference: )([^;]+);/.exec(fault.error)?.[1];
  return reference !== undefined && finished.finishedRows.some(row => row.status !== 'failed' && row.sourceId === reference);
}

function refusedOperation(errors: Fault[], built: BuiltPlan): Result {
  const items: Item[] = [];
  for (const fault of errors) {
    const item = 'index' in fault ? built.items[fault.index] : undefined;
    if (!item) continue;
    const code = fault.code === 'DESTINATION_CONFLICT' ? 'id-taken'
      : fault.code === 'INPUT_INVALID' && typeof fault.error === 'string' && fault.error.startsWith('unknown ')
        && fault.error.includes(' (allowed: ') ? 'invalid-value' : 'error';
    items.push({ kind: item.spec.type, index: item.index, code });
  }
  return emptyResult('refused', items);
}

async function saveResult(ctx: PlanContext, slot: number, result: Result): Promise<'complete'> {
  await ctx.locked(() => createRunFile(ctx.run, planResultFile(slot), result));
  ctx.options.event?.('after-plan-result');
  return 'complete';
}

export async function runPlanStage(ctx: PlanContext, slot: number, finished: ProposalSources): Promise<Exclude<StepStatus, 'waiting'>> {
  const prepared = await ctx.locked(held => preparePlan(ctx, held, slot, finished));
  if ('result' in prepared) return saveResult(ctx, slot, prepared.result);
  if (prepared.wrote) ctx.options.event?.('after-plan-file');

  // captureOperation takes the writer lock itself. A killed writer can leave that lock behind.
  ctx.assertClaim();
  const operation = await captureOperation(ctx.vault, prepared.path, operationId(ctx.runKey, slot),
    { now: ctx.now, lockWait: { now: ctx.clock, ...boundedLockWait(ctx.options) }, whenHeld: ctx.assertClaim,
      ...(ctx.options.captureEvent ? { event: ctx.options.captureEvent } : {}) });
  const { errors } = operation;
  if (!errors.length && operation.operation?.phase === 'complete') {
    ctx.options.event?.('after-plan-capture');
    return saveResult(ctx, slot, completeResult(ctx, operation, prepared));
  }
  const busy = errors.find(fault => fault.code === 'LOCK_BUSY');
  if (busy) {
    if (typeof busy.error === 'string') ctx.options.lockWarning?.(busy.error);
    return 'lock-busy';
  }
  // The operation checks every vault reference after publishing. A dangling reference
  // anywhere can leave this run's entries written with a manifest-io result.
  for (const fault of errors) {
    const code = repairCode(fault.code);
    if (code) return saveResult(ctx, slot, repair(code));
  }
  if (!prepared.wrote && errors.some(fault => fault.code === 'DESTINATION_CONFLICT'
    && (('phase' in fault && fault.phase === 'reconciliation')
      || (typeof fault.error === 'string' && fault.error.startsWith('reference disappeared or became ambiguous:'))))) {
    return saveResult(ctx, slot, repair('input-changed'));
  }
  const progress = progressFile(slot);
  if (readRunJson(ctx.run, progress) === true) return saveResult(ctx, slot, repair('incomplete'));
  if (operation.recoveryStateCreated) {
    await ctx.locked(() => createRunFile(ctx.run, progress, true));
    return 'more';
  }
  if (!prepared.wrote || errors.some(fault => changedCaptureInput(fault, finished))) {
    return saveResult(ctx, slot, repair('input-changed'));
  }
  return saveResult(ctx, slot, refusedOperation(errors, prepared.built));
}
