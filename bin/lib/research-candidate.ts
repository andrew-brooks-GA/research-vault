// The Codex host payload includes bin/lib/research-candidate.ts.
// Spec 58 part one, plan step 4: the plan stage of a version-2 run. It writes four run files, each created once:
// inputs-<k>.json (what the plan is built from), plan-<k>.json (the specs), candidate-<k>.json (the entries as they
// would be written, and what they are bound to) and plan-result-<k>.json. It writes no question, note or synthesis.
// Every run file is read once through a bound reader and answered from those bytes. While no candidate exists a
// fault is stored as the plan result; once one exists a fault is only answered, so that a run whose files are put
// right can still get its one legal result, `complete` with the candidate's hash.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { prepareResearchEntries } from './capture-operation.ts';
import type { ResearchFault } from './capture-operation.ts';
import { assertInsideVault, assertInsideWorkspaceFolder } from './containment.ts';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.ts';
import { ENTRY_FOLDERS, readEntry, TYPE_FOLDER, walkEntries } from './fsutil.ts';
import { sha256Hex } from './hash.ts';
import { entryIdOrNull, makeId } from './ids.ts';
import { sourceIdentity } from './quotes.ts';
import type { SourceIdentity } from './quotes.ts';
import { quotesFile, pageFile, readFinishedResearch, readResearchSlots } from './research-pages.ts';
import { isItemCode, ITEM_KINDS } from './research-contract.ts';
import type { ItemCode } from './research-contract.ts';
import { checkAddedQuotes } from './research-plan-stage.ts';
import type { EntryKind, Item, PlanAnswer, PlanContext } from './research-plan-stage.ts';
import { addedSource, buildResearchPlan, planBody, planQuotes, withoutUnits } from './research-plan.ts';
import type { BuiltPlan } from './research-plan.ts';
import { correctedProposal, correctionOrigins, CORRECTION_ROUND, planResultFile, proposalFile, readCorrection, readPlanProposal, roundOf,
  roundSlots, synthesisHasSupport } from './research-proposal.ts';
import type { EntryRef, Origin, Proposal, ProposalSources, Round } from './research-proposal.ts';
import { createRunFile, hasProhibitedFrontmatter, isPlainObject, readRunJson, runFile, slotFileName } from './research-run.ts';
import type { RunJsonReader, RunVersion } from './research-run.ts';
import { candidateFile, candidatePlanFile, inputsFile, readRunState } from './research-state.ts';
import type { RunState } from './research-state.ts';
import { isIntegerInRange, isRecord, parseJson } from './unknowns.ts';

export const ADDED_LINES_MAX = 50; // first 50 matching line numbers of an added quote
const HASH = /^[a-f0-9]{64}$/;
const SCHEMA_DIGEST = /^sha256:[a-f0-9]{64}$/;

type Hashes = Record<string, string>;
type BoundSource = SourceIdentity & { id: string };
type SavedSource = BoundSource & { domain: string[]; topics: string[] };
type SavedAdded = { page: number; sourceId: string; quote: string; found: boolean; foundIn: 'body' | 'page' | null;
  lines: number[]; occurrences: number; context: string | null; source: SourceIdentity | null };
type Inputs = { files: Hashes; added: SavedAdded[]; sources: SavedSource[] };
type CandidateEntry = { kind: EntryKind; index: number; id: string; path: string; text: string; sha256: string; exists: boolean };
export type Candidate = {
  entries: CandidateEntry[]; contributing: string[]; schemaDigest: string; plan: string; inputs: string;
  binding: { sources: BoundSource[]; files: Hashes };
  // Of the correction round's candidate only: the SHA-256 of the first candidate it was prepared against, and what each
  // entry is, in the order of `entries`.
  correction?: { first: string; origins: Origin[] };
};
export type CandidateFault = 'state-io' | 'input-changed';
type StoredResult = { status: 'refused' | 'needs-repair'; items: Item[] };
export type CandidateRun = {
  run: string; vault: PlanContext['vault']; runKey: string; now: string;
  record: { schemaVersion: RunVersion; question: string; slots: readonly unknown[]; expires: string };
};
type StageContext = PlanContext & CandidateRun;

const repair = (code: ItemCode): StoredResult => ({ status: 'needs-repair', items: [{ kind: 'plan', index: 0, code }] });
const refused = (items: Item[]): StoredResult => ({ status: 'refused', items });
const SOURCE_CHANGED: Item = { kind: 'plan', index: 0, code: 'changed' }; // a bound source changed between the rounds
const answer = (status: PlanAnswer['status'], proposal: number, items: Item[] = []): PlanAnswer =>
  ({ status, proposal, created: 0, reused: 0, items, lint: [] });
const faultAnswer = (proposal: number, code: CandidateFault): PlanAnswer => answer('needs-repair', proposal, repair(code).items);

// A bound run file whose bytes are not the recorded ones. The step turns it into the answer `input-changed`.
const CHANGED = Symbol('bound run file changed');
export const isBoundChange = (error: unknown): boolean => error instanceof Error && error.cause === CHANGED;
const boundChange = (name: string): never => { throw new Error(`bound run file changed: ${name}`, { cause: CHANGED }); };

// Reads each run file once, keeps the SHA-256 of the bytes, and answers every later request for the name from
// them. With a table of recorded hashes, a named file whose bytes have another hash is refused before it is parsed.
export function boundReader(run: string, recorded?: Readonly<Hashes>): { read: RunJsonReader; hashes: () => Hashes } {
  const seen = new Map<string, { sha256: string; value: unknown } | undefined>();
  const read: RunJsonReader = name => {
    if (!seen.has(name)) {
      const expected = recorded && Object.hasOwn(recorded, name) ? recorded[name] : undefined;
      let bytes: Buffer | undefined;
      try {
        const { path, entry } = runFile(run, name);
        bytes = entry ? readFileSync(path) : undefined;
      } catch (error) {
        if (expected === undefined) throw error;
        return boundChange(name);
      }
      const sha256 = bytes === undefined ? undefined : sha256Hex(bytes);
      if (expected !== undefined && sha256 !== expected) return boundChange(name);
      seen.set(name, bytes === undefined || sha256 === undefined ? undefined : { sha256, value: parseJson(bytes.toString('utf8')) });
    }
    return seen.get(name)?.value;
  };
  return { read, hashes: () => Object.fromEntries([...seen].flatMap(([name, file]) => file ? [[name, file.sha256]] : [])) };
}

function finishedResearch(ctx: CandidateRun, read: RunJsonReader): ProposalSources | undefined {
  const research = readFinishedResearch(ctx.run, readResearchSlots(ctx.run, ctx.record, read), read);
  return research?.finishedRows ? { ...research, finishedRows: research.finishedRows } : undefined;
}

// The run files an inputs file must name, derived from the run and not from the file: the proposal, every slot,
// every page, and the quotes of every page that did not fail (a page with no claims included). A correction inherits
// from the first round's proposal, so it names that one too.
function boundNames(ctx: CandidateRun, slot: number, finished: ProposalSources, first?: FirstRound): string[] {
  return [proposalFile(slot), ...(first ? [proposalFile(first.slot)] : []), ...ctx.record.slots.map((_, i) => slotFileName(i + 1)),
    ...finished.finishedRows.flatMap(row => row.status === 'failed' ? [pageFile(row.i)] : [pageFile(row.i), quotesFile(row.i)])].sort();
}

// The sources of the page rows that did not fail, `same-document` rows included, each once, in row order.
export function sourceIds(finished: ProposalSources): string[] {
  return [...new Set(finished.finishedRows.flatMap(row => row.status === 'failed' ? [] : [row.sourceId]))];
}

// Each saved quote of a page carries the number and the text of the reader's claim at its place.
export function quotesAgree(finished: ProposalSources, read: RunJsonReader): boolean {
  return finished.finishedRows.every(row => {
    if (row.status === 'failed') return true;
    const saved = read(quotesFile(row.i));
    const claims = finished.pages[row.i]?.claims;
    if (!Array.isArray(saved) || !claims || saved.length !== claims.length) return false;
    const quotes: readonly unknown[] = saved;
    return claims.every((claim, at) => {
      const quote = quotes[at];
      return isPlainObject(quote) && quote.n === claim.n && quote.quote === claim.quote;
    });
  });
}

// A source of a run: a regular file in the real sources folder whose type is `source` and that is no excerpt.
export function plainSource(vault: string, id: string) {
  const folder = join(vault, TYPE_FOLDER.source);
  const path = join(folder, id + '.md');
  try {
    assertInsideWorkspaceFolder(vault, folder, path, { regular: true });
    const entry = readEntry(path, { vaultPath: vault });
    return entry.data.type === 'source' && !entry.data.excerpt_of ? entry : undefined;
  } catch { return undefined; }
}

const sameIdentity = (left: SourceIdentity, right: SourceIdentity): boolean =>
  left.sourceUrl === right.sourceUrl && left.subjectVersion === right.subjectVersion && left.bodySha256 === right.bodySha256;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const text = (value: unknown): value is string | null => value === null || typeof value === 'string';
const exactKeys = (value: Record<string, unknown>, ...keys: string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function hashesOf(value: unknown): Hashes | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Hashes = {};
  for (const [name, hash] of Object.entries(value)) {
    if (typeof hash !== 'string' || !HASH.test(hash)) return undefined;
    out[name] = hash;
  }
  return out;
}

function identityOf(value: unknown): SourceIdentity | undefined {
  if (!isPlainObject(value)) return undefined;
  const { sourceUrl, subjectVersion, bodySha256 } = value;
  return text(sourceUrl) && text(subjectVersion) && typeof bodySha256 === 'string' && HASH.test(bodySha256)
    ? { sourceUrl, subjectVersion, bodySha256 } : undefined;
}

function boundSourceOf(value: unknown): BoundSource | undefined {
  const identity = identityOf(value);
  return identity && isPlainObject(value) && typeof value.id === 'string' && entryIdOrNull(value.id) !== null ? { id: value.id, ...identity } : undefined;
}

function inputsOf(value: unknown): Inputs | undefined {
  if (!isPlainObject(value) || !exactKeys(value, 'files', 'added', 'sources') || !Array.isArray(value.added) || !Array.isArray(value.sources)) return undefined;
  const files = hashesOf(value.files);
  if (!files) return undefined;
  const added: SavedAdded[] = [], sources: SavedSource[] = [];
  for (const row of Array.from<unknown>(value.added)) {
    if (!isPlainObject(row) || !exactKeys(row, 'page', 'sourceId', 'quote', 'found', 'foundIn', 'lines', 'occurrences', 'context', 'source')) return undefined;
    const { page, sourceId, quote, found, foundIn, lines, occurrences, context } = row;
    const source = row.source === null ? null : identityOf(row.source);
    if (!isIntegerInRange(page, 0, Number.MAX_SAFE_INTEGER) || typeof sourceId !== 'string' || typeof quote !== 'string' || typeof found !== 'boolean'
        || (foundIn !== null && foundIn !== 'body' && foundIn !== 'page') || !Array.isArray(lines) || lines.length > ADDED_LINES_MAX
        || !isIntegerInRange(occurrences, 0, Number.MAX_SAFE_INTEGER) || !text(context) || source === undefined) return undefined;
    const numbers: unknown[] = lines;
    if (!numbers.every((line): line is number => isIntegerInRange(line, 1, Number.MAX_SAFE_INTEGER))) return undefined;
    added.push({ page, sourceId, quote, found, foundIn, lines: numbers, occurrences, context, source });
  }
  for (const row of Array.from<unknown>(value.sources)) {
    const bound = boundSourceOf(row);
    if (!bound || !isPlainObject(row) || !exactKeys(row, 'id', 'sourceUrl', 'subjectVersion', 'bodySha256', 'domain', 'topics')
        || !strings(row.domain) || !strings(row.topics)) return undefined;
    sources.push({ ...bound, domain: row.domain, topics: row.topics });
  }
  return { files, added, sources };
}

function candidateOf(value: unknown): Candidate | undefined {
  // `correction` is compared whole with what the proposals give, by the caller.
  if (!isPlainObject(value) || !exactKeys(value, 'entries', 'contributing', 'schemaDigest', 'plan', 'inputs', 'binding',
    ...(Object.hasOwn(value, 'correction') ? ['correction'] : []))) return undefined;
  const { contributing, schemaDigest, plan, inputs, binding } = value;
  if (!Array.isArray(value.entries) || !strings(contributing) || typeof schemaDigest !== 'string' || !SCHEMA_DIGEST.test(schemaDigest)
      || typeof plan !== 'string' || !HASH.test(plan) || typeof inputs !== 'string' || !HASH.test(inputs)
      || !isPlainObject(binding) || !exactKeys(binding, 'sources', 'files') || !Array.isArray(binding.sources)) return undefined;
  const files = hashesOf(binding.files);
  if (!files) return undefined;
  const entries: CandidateEntry[] = [], sources: BoundSource[] = [];
  for (const row of Array.from<unknown>(value.entries)) {
    if (!isPlainObject(row) || !exactKeys(row, 'kind', 'index', 'id', 'path', 'text', 'sha256', 'exists')) return undefined;
    const { kind, index, id, path, sha256, exists } = row;
    if ((kind !== 'question' && kind !== 'note' && kind !== 'synthesis') || !isIntegerInRange(index, 1, Number.MAX_SAFE_INTEGER)
        || typeof id !== 'string' || typeof path !== 'string' || typeof row.text !== 'string' || typeof sha256 !== 'string'
        || typeof exists !== 'boolean') return undefined;
    entries.push({ kind, index, id, path, text: row.text, sha256, exists });
  }
  for (const row of Array.from<unknown>(binding.sources)) {
    const bound = boundSourceOf(row);
    if (!bound || !isPlainObject(row) || !exactKeys(row, 'id', 'sourceUrl', 'subjectVersion', 'bodySha256')) return undefined;
    sources.push(bound);
  }
  return { entries, contributing, schemaDigest, plan, inputs, binding: { sources, files } };
}

const sameList = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left.length === right.length && left.every((item, at) => item === right[at]);
const sameHashes = (left: Hashes, right: Hashes): boolean =>
  sameList(Object.keys(left).sort(), Object.keys(right).sort()) && Object.keys(left).every(name => left[name] === right[name]);
const bound = ({ id, sourceUrl, subjectVersion, bodySha256 }: BoundSource): BoundSource => ({ id, sourceUrl, subjectVersion, bodySha256 });

type BuiltSpec = ReturnType<typeof buildResearchPlan>['items'][number]['spec'];

// Whether a candidate agrees with itself, with the stored plan and with the saved inputs. Its recorded hashes of
// those two files are compared by the caller first, on the bytes.
function candidateAgrees(candidate: Candidate, specs: readonly BuiltSpec[], inputs: Inputs, now: string): boolean {
  if (!sameHashes(candidate.binding.files, inputs.files)) return false;
  if (candidate.binding.sources.length !== inputs.sources.length
      || !candidate.binding.sources.every((source, at) => {
        const saved = inputs.sources[at];
        return saved !== undefined && source.id === saved.id && sameIdentity(source, saved);
      })) return false;
  if (candidate.entries.length !== specs.length) return false;
  const counts = { question: 0, note: 0, synthesis: 0 };
  for (const [at, spec] of specs.entries()) {
    const entry = candidate.entries[at];
    if (!entry) return false;
    const id = makeId(now, spec.title);
    if (entry.kind !== spec.type || entry.index !== ++counts[spec.type] || entry.id !== id
        || entry.path !== `${TYPE_FOLDER[spec.type]}/${id}.md` || sha256Hex(Buffer.from(entry.text)) !== entry.sha256) return false;
    let stored;
    try { stored = parseFrontmatter(entry.text); } catch { return false; }
    // The body is compared with what the spec gives, with no rendering: the section of a synthesis that names the
    // run's entries is body text, and the frontmatter's list is read for itself.
    if (stored.body !== planBody(spec.title, spec.body)) return false;
    if (spec.type !== 'synthesis') continue;
    const named = stored.data.contributing_ids;
    if (!strings(named) || !sameList(named, spec.contributingIds) || !sameList(candidate.contributing, spec.contributingIds)) return false;
  }
  return counts.synthesis === 1 || sameList(candidate.contributing, []);
}

// The first round as the correction round builds on it: its candidate, proposal and saved sources, checked as any
// reader of the first round checks them. `undefined` for a slot of the first round.
type FirstRound = Exclude<ReturnType<typeof reviewCandidate>, string>;
const firstRound = (ctx: CandidateRun, slot: number): FirstRound | string | undefined =>
  roundOf(slot) === CORRECTION_ROUND ? reviewCandidate(ctx) : undefined;

type Decisions = readonly (EntryRef & { decision: string })[];
type FirstVerdict = { decisions: Decisions; findings: readonly EntryRef[] };
const place = ({ kind, index }: EntryRef): string => `${kind} ${index}`;
const itemOf = ({ kind, index }: EntryRef, code: ItemCode): Item => ({ kind, index: index - 1, code });
const placesDecided = (decisions: Decisions, decision: string) => new Set(decisions.filter(row => row.decision === decision).map(place));

// What a correction may not do with the first round's entries (spec 59 D6): keep one the first reviewer did not support,
// one that does not exist or one of another kind, or replace one that does not exist, is kept, or is replaced already.
export function originItems(origins: readonly Origin[], decisions: Decisions): Item[] {
  const known = new Set(decisions.map(place));
  const supported = placesDecided(decisions, 'supported');
  // The new synthesis replaces the first one.
  const taken = new Set(['synthesis 1', ...origins.flatMap(row => row.origin === 'kept' ? [place(row.from)] : [])]);
  return origins.flatMap((row): Item[] => {
    if (row.origin === 'new' || row.kind === 'synthesis') return [];
    const from = place(row.from);
    if (row.origin === 'kept') return row.from.kind === row.kind && supported.has(from) ? [] : [itemOf(row, 'bad-keep')];
    if (!known.has(from) || taken.has(from)) return [itemOf(row, 'bad-replaces')];
    taken.add(from);
    return [];
  });
}

// Against the rendered bytes: a kept entry has the first candidate's, and no other entry has those of one with a finding,
// which every flagged entry has. A synthesis supported except for an entry it names can have none, and may come again.
export function renderedItems(entries: readonly CandidateEntry[], origins: readonly Origin[], first: FirstRound, findings: FirstVerdict['findings']): Item[] {
  const before = new Map(first.candidate.entries.map(entry => [place(entry), entry.sha256]));
  const refusedBytes = new Set(findings.map(finding => before.get(place(finding))));
  return origins.flatMap((row, at): Item[] => {
    const sha256 = entries[at]?.sha256;
    if (row.origin === 'kept') return sha256 === before.get(place(row.from)) ? [] : [itemOf(row, 'bad-keep')];
    return refusedBytes.has(sha256) ? [itemOf(row, 'unchanged')] : [];
  });
}

type Examined =
  | { fault: CandidateFault; stored?: StoredResult }
  | { stored: StoredResult }
  | { inputs: Inputs; finished: ProposalSources; specs: BuiltSpec[]; units: BuiltPlan['units']; quotes: ReturnType<typeof planQuotes>; planBytes: Buffer; planStored: boolean; proposal: Proposal;
    correction?: Candidate['correction']; candidate?: Candidate; candidateHash?: string };

export const savedTags = (sources: readonly SavedSource[]) => (id: string) => {
  const saved = sources.find(source => source.id === id);
  if (!saved) throw new Error('missing saved source tags');
  return { domain: saved.domain, topics: saved.topics };
};

// Everything the run's files say about a slot that has an inputs file, read once and checked against each other.
// It reads no source of the vault.
function examine(ctx: CandidateRun, slot: number, state: RunState): Examined {
  const rawInputs = state.raw.inputs;
  if (!rawInputs) throw new Error('missing research inputs');
  const hasCandidate = state.candidate !== undefined;
  // Before a candidate exists every fault is stored as `input-changed`. After one, a bound file with other bytes is
  // `input-changed` and a file that disagrees with itself or with another is `state-io`; neither is stored.
  const changed = (): Examined => hasCandidate ? { fault: 'input-changed' } : { fault: 'input-changed', stored: repair('input-changed') };
  const inconsistent = (): Examined => hasCandidate ? { fault: 'state-io' } : changed();
  let candidate: Candidate | undefined;
  if (hasCandidate) {
    candidate = candidateOf(state.candidate);
    if (!candidate) return { fault: 'state-io' };
    if (candidate.plan !== state.raw.plan?.sha256 || candidate.inputs !== rawInputs.sha256) return { fault: 'input-changed' };
  }
  const inputs = inputsOf(state.inputs);
  if (!inputs) return inconsistent();
  const first = firstRound(ctx, slot);
  if (typeof first === 'string') return { fault: 'input-changed' };
  const { read } = boundReader(ctx.run, inputs.files);
  let finished: ProposalSources | undefined, proposal: Proposal | undefined, quotes;
  let correction: Candidate['correction'];
  try {
    finished = finishedResearch(ctx, read);
    if (!finished || !sameList(Object.keys(inputs.files).sort(), boundNames(ctx, slot, finished, first)) || !quotesAgree(finished, read)
        || !sameList(inputs.sources.map(source => source.id), sourceIds(finished))) return inconsistent();
    if (first) {
      const corrected = readCorrection(ctx, slot, finished, first.proposal, read);
      proposal = correctedProposal(first.proposal, corrected);
      correction = { first: first.hash, origins: correctionOrigins(corrected) };
    } else proposal = readPlanProposal(ctx, slot, finished, read);
    quotes = planQuotes(proposal, finished, read);
    const research = finished, addedQuotes = proposal.added;
    if (inputs.added.length !== addedQuotes.length || !inputs.added.every((saved, at) => {
      const added = addedQuotes[at];
      const source = inputs.sources.find(row => row.id === saved.sourceId);
      return added !== undefined && source !== undefined && saved.page === added.page && saved.quote === added.quote
        && saved.sourceId === addedSource(research, added.page) && (saved.source === null || sameIdentity(saved.source, source));
    })) return inconsistent();
  } catch (error) {
    return isBoundChange(error) ? changed() : inconsistent();
  }
  // An item names a quote by its place in the proposal that added it. An inherited one was found in the first round.
  const inherited = first?.proposal.added.length ?? 0;
  const missed = inputs.added.flatMap((saved, index): Item[] => saved.found ? [] : [{ kind: 'added', index: index - inherited, code: 'quote-not-found' }]);
  if (missed.length) return state.raw.plan || hasCandidate ? inconsistent() : { stored: refused(missed) };
  let built;
  try {
    built = buildResearchPlan({ now: ctx.now, runKey: ctx.runKey, question: ctx.record.question, proposal, quotes, sourceTags: savedTags(inputs.sources) });
  } catch { return inconsistent(); }
  const specs = built.items.map(item => item.spec);
  const planBytes = Buffer.from(JSON.stringify(specs) + '\n');
  if (state.raw.plan ? !state.raw.plan.bytes.equals(planBytes) || built.mismatches.length > 0 : hasCandidate) return inconsistent();
  if (!state.raw.plan && built.mismatches.length) return { stored: refused(built.mismatches) };
  if (candidate && (!candidateAgrees(candidate, specs, inputs, ctx.now)
      || JSON.stringify(state.candidate?.correction) !== JSON.stringify(correction))) return { fault: 'state-io' };
  if (candidate && correction) candidate = { ...candidate, correction };
  return { inputs, finished, specs, units: built.units, quotes, planBytes, planStored: state.raw.plan !== undefined, proposal, ...(correction ? { correction } : {}),
    ...(candidate && state.raw.candidate ? { candidate, candidateHash: state.raw.candidate.sha256 } : {}) };
}

// Whether any bound source is no longer the source that was bound: gone, an excerpt, or with another identity.
export function sourcesChanged(vault: string, sources: readonly BoundSource[]): boolean {
  return sources.some(source => {
    const entry = plainSource(vault, source.id);
    return !entry || !sameIdentity(sourceIdentity(entry), source);
  });
}

const tagList = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

// The inputs of a new slot. The proposal and the evidence are read once, the added quotes are checked, and the file
// that is written holds the hashes of what was read. Nothing of a later step reads those files another way.
// A correction is given the first round's evidence: its files and sources as they were bound, and its added quotes.
async function makeInputs(ctx: StageContext, slot: number, first: FirstRound | undefined, decisions: Decisions): Promise<{ wrote: true } | { stored: StoredResult }> {
  if (hasProhibitedFrontmatter(ctx.record.question)) return { stored: repair('invalid-value') };
  if (first && sourcesChanged(ctx.vault, first.sources)) return { stored: refused([SOURCE_CHANGED]) };
  const reader = boundReader(ctx.run, first?.candidate.binding.files);
  let finished, proposal;
  try {
    finished = finishedResearch(ctx, reader.read);
    if (!finished) return { stored: repair('input-changed') };
    if (first) {
      const corrected = readCorrection(ctx, slot, finished, first.proposal, reader.read);
      const items = originItems(correctionOrigins(corrected), decisions);
      if (items.length) return { stored: refused(items) };
      proposal = correctedProposal(first.proposal, corrected);
    } else proposal = readPlanProposal(ctx, slot, finished, reader.read);
    planQuotes(proposal, finished, reader.read);
    if (!quotesAgree(finished, reader.read)) return { stored: repair('input-changed') };
  } catch { return { stored: repair('bad-proposal-file') }; }
  const ids = sourceIds(finished);
  // An excerpt is not a run's source: looked for before any quote is checked against it.
  if (ids.some(id => !plainSource(ctx.vault, id))) return { stored: repair('input-changed') };
  let checks;
  const inherited = first?.added ?? [];
  try { checks = await checkAddedQuotes(ctx, { ...proposal, added: proposal.added.slice(inherited.length) }, finished, true); }
  catch {
    ctx.assertClaim();
    return { stored: repair('error') };
  }
  ctx.assertClaim();
  const sources: SavedSource[] = first ? [...first.sources] : [];
  if (!first) for (const id of ids) {
    const entry = plainSource(ctx.vault, id);
    if (!entry) return { stored: repair('input-changed') };
    sources.push({ id, ...sourceIdentity(entry), domain: tagList(entry.data.domain), topics: tagList(entry.data.topics) });
  }
  const added = [...inherited, ...checks.map((check): SavedAdded => ({
    page: check.page, sourceId: check.sourceId, quote: check.quote, found: check.found,
    foundIn: check.found ? check.foundIn : null, lines: check.found ? check.lines.slice(0, ADDED_LINES_MAX) : [],
    occurrences: check.found ? check.occurrences : 0, context: check.found ? check.context : null, source: check.source,
  }))];
  // The identity the quote check read must be the identity saved for its source.
  if (added.some(row => {
    const source = sources.find(saved => saved.id === row.sourceId);
    return !source || (row.source !== null && !sameIdentity(row.source, source));
  })) return { stored: repair('input-changed') };
  const read: Hashes = { ...first?.candidate.binding.files, ...reader.hashes() };
  const files: Hashes = {};
  for (const name of boundNames(ctx, slot, finished, first)) {
    const hash = read[name];
    if (hash === undefined) return { stored: repair('bad-proposal-file') };
    files[name] = hash;
  }
  const inputs: Inputs = { files, added, sources };
  createRunFile(ctx.run, inputsFile(slot), inputs);
  return { wrote: true };
}

// The plan result for the faults of a preparation, by the kind each fault carries. The same fresh and resumed.
export function preparationResult(errors: readonly ResearchFault[], specs: readonly BuiltSpec[], runSources: readonly string[]): StoredResult {
  const reference = (fault: ResearchFault) => fault.kind === 'unresolved-reference' || fault.kind === 'ambiguous-reference';
  if (errors.some(fault => reference(fault) && fault.reference !== undefined && runSources.includes(fault.reference))) return repair('input-changed');
  if (errors.some(fault => fault.kind === 'vault-read')) return repair('error');
  return refused(errors.flatMap((fault): Item[] => {
    const spec = 'index' in fault ? specs[fault.index] : undefined;
    if (!spec || !('index' in fault)) return [];
    const index = specs.slice(0, fault.index).filter(earlier => earlier.type === spec.type).length;
    return [{ kind: spec.type, index, code: fault.kind === 'destination' ? 'id-taken' : fault.kind === 'invalid-value' ? 'invalid-value' : 'error' }];
  }));
}

export function candidateEntries(prepared: ReturnType<typeof prepareResearchEntries>, specs: readonly BuiltSpec[]): CandidateEntry[] {
  const counts = { question: 0, note: 0, synthesis: 0 };
  return prepared.entries.map((entry, at): CandidateEntry => {
    const spec = specs[at];
    if (!spec || entry.index !== at) throw new Error('missing research candidate entry');
    return { kind: spec.type, index: ++counts[spec.type], id: entry.id, path: entry.path, text: entry.bytes.toString('utf8'),
      sha256: entry.sha256, exists: entry.exists };
  });
}

type Wrote = 'after-inputs-file' | 'after-plan-file' | 'after-candidate' | 'after-plan-result' | 'done';

// One write of the stage, under the writer lock and the claim: the next file that is missing, or the plan result
// that a fault before the candidate asks for. `done` when nothing is left to write, or when a fault is only answered.
async function advance(ctx: StageContext, slot: number, { decisions, findings }: FirstVerdict): Promise<Wrote> {
  const state = readRunState(ctx.vault, ctx.run, ctx.runKey, roundOf(slot));
  if ('fault' in state || state.slot !== slot || state.planResult) return 'done';
  const first = firstRound(ctx, slot);
  if (typeof first === 'string') return 'done';
  const store = (result: StoredResult | { status: 'complete'; candidate: string }): Wrote => {
    createRunFile(ctx.run, planResultFile(slot), result);
    return 'after-plan-result';
  };
  if (!state.raw.inputs) {
    const made = await makeInputs(ctx, slot, first, decisions);
    return 'stored' in made ? store(made.stored) : 'after-inputs-file';
  }
  const examined = examine(ctx, slot, state);
  if ('stored' in examined && examined.stored) return store(examined.stored);
  if (!('inputs' in examined)) return 'done';
  const { inputs, finished, specs, planBytes, correction } = examined;
  if (!examined.planStored) {
    createRunFile(ctx.run, candidatePlanFile(slot), specs);
    return 'after-plan-file';
  }
  const sources = inputs.sources.map(bound);
  if (examined.candidate && examined.candidateHash) {
    // A candidate that waits for its result: the sources are read once more, and a change is answered, not stored.
    return sourcesChanged(ctx.vault, sources) ? 'done' : store({ status: 'complete', candidate: examined.candidateHash });
  }
  const prepared = prepareResearchEntries(ctx.vault, specs, { now: ctx.now });
  if (prepared.errors.length) return store(preparationResult(prepared.errors, specs, sourceIds(finished)));
  if (sourcesChanged(ctx.vault, sources)) return store(first ? refused([SOURCE_CHANGED]) : repair('input-changed'));
  const entries = candidateEntries(prepared, specs);
  if (first && correction) {
    const items = renderedItems(entries, correction.origins, first, findings);
    if (items.length) return store(refused(items));
  }
  const synthesis = specs.find(spec => spec.type === 'synthesis');
  const candidate: Candidate = {
    entries, contributing: synthesis?.type === 'synthesis' ? synthesis.contributingIds : [], schemaDigest: prepared.schemaDigest,
    plan: sha256Hex(planBytes), inputs: state.raw.inputs.sha256, binding: { sources, files: inputs.files },
    ...(correction ? { correction } : {}),
  };
  createRunFile(ctx.run, candidateFile(slot), candidate);
  return 'after-candidate';
}

// The plan stage of a version-2 run. Each file is written in a section of its own under the writer lock, and the
// event that names it fires after the section, so a stop there leaves the file and nothing after it. A correction's slot
// is prepared against the first reviewer's `verdict`.
export async function runCandidateStage(ctx: StageContext, slot: number, verdict: FirstVerdict = { decisions: [], findings: [] }): Promise<'complete'> {
  for (;;) {
    const wrote = await ctx.locked(() => advance(ctx, slot, verdict));
    if (wrote === 'done') return 'complete';
    ctx.options.event?.(wrote);
    if (wrote === 'after-plan-result') return 'complete';
  }
}

function storedAnswer(result: Record<string, unknown>, proposal: number): PlanAnswer | undefined {
  const { status, items } = result;
  if (!exactKeys(result, 'status', 'items') || (status !== 'refused' && status !== 'needs-repair') || !Array.isArray(items)) return undefined;
  const rows: Item[] = [];
  for (const row of Array.from<unknown>(items)) {
    if (!isPlainObject(row) || !exactKeys(row, 'kind', 'index', 'code')) return undefined;
    const kind = ITEM_KINDS.find(known => known === row.kind);
    if (!kind || !isIntegerInRange(row.index, 0, Number.MAX_SAFE_INTEGER) || !isItemCode(row.code)) return undefined;
    rows.push({ kind, index: row.index, code: row.code });
  }
  return answer(status, proposal, rows);
}

// The plan state of a version-2 run, computed with no lock from the run's files by the checks the stage makes. A
// candidate that fails them is answered here, so the step takes no claim for a fault it could only answer.
export function candidatePlanState(ctx: CandidateRun, sourcesFinished: boolean, round: Round = 1): PlanAnswer {
  if (!sourcesFinished) return answer('none', 0);
  const state = readRunState(ctx.vault, ctx.run, ctx.runKey, round);
  if ('fault' in state) return faultAnswer(roundSlots(round).first, 'state-io');
  const { slot, planResult, candidate } = state;
  if (!runFile(ctx.run, proposalFile(slot)).entry) return answer('none', 0);
  if (!candidate) {
    if (!planResult) return answer('pending', slot);
    return storedAnswer(planResult, slot) ?? faultAnswer(slot, 'state-io');
  }
  if (planResult && (!exactKeys(planResult, 'status', 'candidate') || planResult.status !== 'complete'
      || planResult.candidate !== state.raw.candidate?.sha256)) return faultAnswer(slot, 'state-io');
  let examined;
  try { examined = examine(ctx, slot, state); }
  catch { return faultAnswer(slot, 'state-io'); }
  if ('fault' in examined) return faultAnswer(slot, examined.fault);
  if (!('inputs' in examined)) return faultAnswer(slot, 'state-io');
  if (planResult) return answer('complete', slot);
  return sourcesChanged(ctx.vault, examined.inputs.sources.map(bound)) ? faultAnswer(slot, 'input-changed') : answer('pending', slot);
}

// The hashes a version-2 step reads its slots and page rows through: those of the newest slot's inputs file, when
// there is one that can be read.
// A fault of the run's state is given back as `state-io`: the step answers it before it reads or works on a page.
export function boundStepHashes(ctx: Pick<CandidateRun, 'vault' | 'run' | 'runKey'>): Hashes | 'state-io' | undefined {
  const state = readRunState(ctx.vault, ctx.run, ctx.runKey);
  return 'fault' in state ? 'state-io' : inputsOf(state.inputs)?.files;
}

// The unit of each line of the synthesis's file, by the line number a reviewer sees. `candidateAgrees` has found the
// spec's body at the end of the file, so the lines before it are counted in the file itself.
function fileUnits(candidate: Candidate, specs: readonly BuiltSpec[], units: BuiltPlan['units']): BuiltPlan['units'] {
  const at = specs.findIndex(spec => spec.type === 'synthesis');
  const file = candidate.entries[at]?.text ?? '';
  const before = file.slice(0, file.lastIndexOf(specs[at]?.body.trim() ?? '')).split('\n').length - 1;
  return new Map([...units].map(([line, unit]) => [before + line, unit]));
}

// What a reviewer of a version-2 run reads: the candidate with its hash, the saved added quotes and the page rows,
// all from the run's files as the binding holds them. `not-ready` until a candidate has its plan result; `changed`
// when a bound file or the candidate no longer checks out. The first round's candidate is asked for unless `round` says
// the correction's, whose `candidate.correction` says what each entry is.
export function reviewCandidate(ctx: CandidateRun, round: Round = 1) {
  const state = readRunState(ctx.vault, ctx.run, ctx.runKey, round);
  if ('fault' in state) return 'changed';
  if (!state.candidate || !state.planResult) return 'not-ready';
  if (state.planResult.status !== 'complete' || state.planResult.candidate !== state.raw.candidate?.sha256) return 'changed';
  let examined;
  try { examined = examine(ctx, state.slot, state); }
  catch { return 'changed'; }
  if (!('inputs' in examined) || !examined.candidate || !examined.candidateHash) return 'changed';
  const { candidate, candidateHash, specs, units, quotes, proposal, inputs: { added, sources }, finished: { pages, finishedRows: rows } } = examined;
  return { slot: state.slot, candidate, hash: candidateHash, proposal, added, sources, pages, rows, specs, units: fileUnits(candidate, specs, units), quotes };
}
export type ReviewedCandidate = Exclude<ReturnType<typeof reviewCandidate>, string>;

// The reviewed synthesis rendered again without the units in `units` and the entries in `left`, and with the section
// `removed` at its end (spec 60 D4): its spec and the SHA-256 of the file the capture makes of it. `undefined` when no
// answer is left, or nothing it stands on. It reads nothing of the vault: the frontmatter is the reviewed draft's with the
// lists that follow from the blocks made again, and a topic of the draft keeps the name the draft gives it.
export function renderInPart(ctx: CandidateRun, { candidate, proposal, specs, quotes, sources }: ReviewedCandidate, units: ReadonlySet<number>,
  left: readonly EntryRef[], removed: string): { spec: BuiltSpec; contributing: string[]; sha256: string } | undefined {
  const at = specs.findIndex(spec => spec.type === 'synthesis');
  const planned = specs[at], reviewed = candidate.entries[at];
  if (!planned || !reviewed) return undefined;
  const gone = new Set(left.map(place));
  const whole = withoutUnits(proposal.synthesis, units);
  const synthesis = { ...whole, notes: whole.notes.filter(index => !gone.has(`note ${index + 1}`)),
    questions: whole.questions.filter(index => !gone.has(`question ${index + 1}`)) };
  if (!synthesis.answer.length || !synthesisHasSupport(synthesis)) return undefined;
  const tagsOf = savedTags(sources);
  const { items, mismatches } = buildResearchPlan({ now: ctx.now, runKey: ctx.runKey, question: ctx.record.question, proposal: { ...proposal, synthesis }, quotes, removed,
    sourceTags(id) {
      const { domain, topics } = tagsOf(id);
      return { domain, topics: topics.filter(topic => planned.topics.includes(topic)) };
    } });
  const spec = items[at]?.spec;
  // A code block can hold an id whose citation was taken out: such a rendering is refused as a proposal's is.
  if (spec?.type !== 'synthesis' || mismatches.length) return undefined;
  const { data } = parseFrontmatter(reviewed.text);
  const named = tagList(data.topics);
  const file = serializeFrontmatter(Object.assign(data, { domain: tagList(spec.domain), topics: spec.topics.map(topic => named[planned.topics.indexOf(topic)]),
    contributing_ids: spec.contributingIds }), planBody(spec.title, spec.body));
  return { spec, contributing: spec.contributingIds, sha256: sha256Hex(Buffer.from(file)) };
}

// Whether an entry is one a correction kept from the first round: the first reviewer supported it, and the second
// decides nothing on it. No entry of a first round's candidate is.
export const isKept = (candidate: Candidate, entry: EntryRef): boolean =>
  candidate.correction?.origins.some(row => row.origin === 'kept' && place(row) === place(entry)) ?? false;

// Three reads for the later steps. Each reads a file once and answers from the bytes it read.

// A bound source: its body and frontmatter from one read, or `changed` when it is no longer the source that was bound.
export function boundSource(vault: string, candidate: Candidate, sourceId: string) {
  const recorded = candidate.binding.sources.find(source => source.id === sourceId);
  const entry = recorded ? plainSource(vault, sourceId) : undefined;
  if (!recorded || !entry || !sameIdentity(sourceIdentity(entry), recorded)) return 'changed';
  return { body: entry.body, data: entry.data };
}

// A bound run file: the value parsed from the bytes that have the recorded hash, or `changed`.
export function boundRunFile(run: string, candidate: Candidate, name: string): { value: unknown } | 'changed' {
  if (!Object.hasOwn(candidate.binding.files, name)) return 'changed';
  try { return { value: boundReader(run, candidate.binding.files).read(name) }; }
  catch { return 'changed'; }
}

// The entries of the vault that the `vault` view gave the reviewer of a round: handle e<n> is the nth of them.
export const handleFile = (round: Round): string => round === 1 ? 'review-handles.json' : 'review-handles-2.json';
export const HANDLE = /^e([1-9][0-9]*)$/;
export type HandleEntry = { folder: string; name: string };
export function readHandles(run: string, round: Round = 1): HandleEntry[] {
  const saved = readRunJson(run, handleFile(round));
  if (saved === undefined) return [];
  if (!Array.isArray(saved)) throw new Error('invalid research entry handles');
  return Array.from(saved, (item: unknown) => {
    if (!isRecord(item) || typeof item.folder !== 'string' || !ENTRY_FOLDERS.includes(item.folder)
        || typeof item.name !== 'string' || !item.name.endsWith('.md') || /[\\/]/.test(item.name)) {
      throw new Error('invalid research entry handle');
    }
    return { folder: item.folder, name: item.name };
  });
}

// The bytes a handle's file holds now, or `undefined` when it is gone or cannot be read in the vault.
export function handleBytes(vault: string, { folder, name }: HandleEntry): Buffer | undefined {
  const path = join(vault, folder, name);
  try {
    assertInsideVault(vault, path);
    return statSync(path).isFile() ? readFileSync(path) : undefined;
  } catch { return undefined; }
}

// `destination-changed` when an entry other than the candidate's bytes is at a candidate id that no receipt
// confirms: at the candidate's own path, or under that id in another entry folder. A selected row's own hash comes before
// the candidate's: a synthesis published in part is not the reviewed draft.
export function checkDestinations(vault: string, candidate: Candidate, confirmed: ReadonlySet<string>,
  rows: readonly { id: string; sha256: string }[] = []): 'destination-changed' | undefined {
  const pending = candidate.entries.filter(entry => !confirmed.has(entry.id));
  const holders = walkEntries(vault);
  for (const entry of pending) {
    const path = join(vault, entry.path);
    // A destination folder that is a link, or a path that leaves the vault, is not read through.
    try { assertInsideWorkspaceFolder(vault, join(vault, TYPE_FOLDER[entry.kind]), path); }
    catch { return 'destination-changed'; }
    const destination = lstatSync(path, { throwIfNoEntry: false });
    if (destination && (!destination.isFile() || sha256Hex(readFileSync(path)) !== (rows.find(row => row.id === entry.id) ?? entry).sha256)) return 'destination-changed';
    if (holders.some(holder => basename(holder) === `${entry.id}.md` && holder !== path)) return 'destination-changed';
  }
  return undefined;
}
