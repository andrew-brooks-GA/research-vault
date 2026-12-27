// The Codex host payload includes bin/lib/research-proposal.ts.
import { join } from 'node:path';
import { sha256Hex } from './hash.ts';
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { slugify } from './ids.ts';
import { DRAFT_KINDS } from './research-contract.ts';
import type { DraftKind, Refusal } from './research-contract.ts';
import { codePointLength, containsTicket, createRunFile, FRONTMATTER_START, hasProhibitedProse, hasYamlScalarForm, isPlainObject, isWellFormedText, MULTILINE_FORBIDDEN,
  readRunJson, resultTooLarge, runFile, runJsonReader, SINGLE_LINE_FORBIDDEN, YAML_NONCHARACTER } from './research-run.ts';
import type { checkHandInTicket, RunJsonReader } from './research-run.ts';
import { quotesFile, readFinishedResearch, readResearchSlots } from './research-pages.ts';
import { loadSchema } from './schema.ts';
import { isIntegerInRange } from './unknowns.ts';

const PLAN_RESULT_STATUSES: readonly ['complete', 'refused', 'needs-repair'] = ['complete', 'refused', 'needs-repair'];

export const PROPOSAL_LIMITS = Object.freeze({
  bytes: 262144, // 262144 UTF-8 bytes
  slots: 3, // three proposals
  correctionSlots: 2, // two correction proposals, in the slots after those
  // Code points, measured after cleaning.
  text: Object.freeze({
    title: 200, summary: 300, question: 600, claim: 600, p: 2000, quote: 1200, code: 4000,
    // title 200, summary 300, question 600, claim 600, p 2000, quote 1200, code 4000
  }),
  // There are up to 16 added claims, up to 12 notes, up to 12 questions, up to 16 references.
  // 1 to 40 note blocks, 0 to 20 question blocks, 1 to 20 list items.
  // 1 to 20 answer blocks, 0 to 60 evidence blocks, 0 to 20 recommendation blocks.
  counts: Object.freeze({
    added: 16, notes: 12, questions: 12, noteBlocks: 40, questionBlocks: 20,
    list: 20, refs: 16, answer: 20, evidence: 60, recommendation: 20,
  }),
  minimum: Object.freeze({ list: 1, noteBlocks: 1, answer: 1 }),
  verdicts: Object.freeze(['verified', 'cut', 'dropped']),
  // Example dropped rows use verdict: 'dropped', reason: 'not-found' or verdict: 'dropped', reason: 'other'.
  reasons: Object.freeze(['not-found', 'other-section', 'version-history', 'quoted-comment', 'several-subjects',
    'says-more', 'not-relevant', 'other']),
  bases: Object.freeze(['interpretive', 'primary-rollup']),
  statuses: Object.freeze(PLAN_RESULT_STATUSES),
  refusalReasons: Object.freeze({
    'unknown-field': true, 'missing-field': true, 'wrong-type': true, 'too-long': true, 'too-many': true,
    empty: true, 'bad-text': true, 'forbidden-text': true, 'bad-verdict': true, 'bad-ref': true,
    'bad-page': true, 'no-support': true, 'invalid-value': true, 'duplicate-title': true, 'bad-position': true,
  }),
  languages: Object.freeze('text plaintext js javascript ts typescript jsx tsx json jsonc yaml yml toml ini xml html css scss sh bash zsh shell console powershell python py ruby rb go rust rs java kotlin swift c cpp c++ csharp cs php sql diff markdown md dockerfile makefile lua r perl haskell elixir erlang scala zig graphql proto'.split(' ')),
});

// A run of version 4 can have a correction round (spec 59 stage 3). The first round's proposals are slots 1 to 3 and the
// correction's are slots 4 and 5, with the same file names. A reader of the first round never opens a file of slot 4 or 5.
export const CORRECTION_ROUND = 2;
export type Round = 1 | typeof CORRECTION_ROUND;
export const roundSlots = (round: Round): { first: number; last: number } => round === 1 ? { first: 1, last: PROPOSAL_LIMITS.slots }
  : { first: PROPOSAL_LIMITS.slots + 1, last: PROPOSAL_LIMITS.slots + PROPOSAL_LIMITS.correctionSlots };
export const roundOf = (slot: number): Round => slot > PROPOSAL_LIMITS.slots ? CORRECTION_ROUND : 1;
export { DRAFT_KINDS } from './research-contract.ts';
// An entry as a reviewer names it: its kind and its one-based index within the kind.
export type EntryRef = { kind: DraftKind; index: number };

type Checked = Extract<ReturnType<typeof checkHandInTicket>, { run: string }>;
type Finished = NonNullable<ReturnType<typeof readFinishedResearch>>;
type Pages = NonNullable<Finished['finishedRows']>;
type Reason = keyof typeof PROPOSAL_LIMITS.refusalReasons;
type Fields = Record<string, unknown>;
type TextField = keyof typeof PROPOSAL_LIMITS.text;
const { text: textLimits, counts, minimum } = PROPOSAL_LIMITS;
const SHAPE = Symbol('proposal shape');
const PLUGIN_ROOT = join(import.meta.dirname, '..', '..');

const VISIBLE_TEXT = /(?![\u115F\u1160\u3164\uFFA0])[\p{L}\p{N}]/u;

function bad(reason: Reason): never {
  throw new Error(reason, { cause: SHAPE });
}

function object(value: unknown): Fields {
  if (!isPlainObject(value)) return bad('wrong-type');
  return value;
}

function fields(value: unknown, ...keys: string[]): Fields {
  const item = object(value);
  if (Object.keys(item).some(key => !keys.includes(key))) return bad('unknown-field');
  return item;
}

function required(item: Fields, key: string): unknown {
  if (!Object.hasOwn(item, key)) return bad('missing-field');
  return item[key];
}

function string(value: unknown): string {
  if (typeof value !== 'string') return bad('wrong-type');
  if (containsTicket(value)) return bad('forbidden-text');
  return value;
}

function number(value: unknown): number {
  if (typeof value !== 'number') return bad('wrong-type');
  return value;
}

function choice(value: unknown, choices: readonly string[], reason: Reason = 'invalid-value'): string {
  const selected = string(value);
  if (!choices.includes(selected)) return bad(reason);
  return selected;
}

function array(value: unknown, max: number, min = 0): readonly unknown[] {
  if (!Array.isArray(value)) return bad('wrong-type');
  if (value.length > max) return bad('too-many');
  if (value.length < min) return bad('empty');
  return value;
}

function text(value: unknown, key: TextField, runKey: string, limit: number = textLimits[key]): string {
  const original = string(value);
  const oneLine = key !== 'code';
  const cleaned = cleanHiddenCharacters(original);
  const clean = oneLine ? cleaned : cleaned.replace(/\r/g, '');
  if (!isWellFormedText(original) || (oneLine ? SINGLE_LINE_FORBIDDEN : MULTILINE_FORBIDDEN).test(original)) return bad('bad-text');
  if ((key === 'quote' || key === 'code') && YAML_NONCHARACTER.test(original)) return bad('bad-text');
  if (codePointLength(clean) > limit) return bad('too-long');
  if (containsTicket(clean)) return bad('forbidden-text');
  const frontmatter = key === 'title' || key === 'summary' || key === 'question';
  if (frontmatter && hasYamlScalarForm(clean)) return bad('forbidden-text');
  if (key === 'quote' && clean.includes('`')) return bad('forbidden-text');
  if (!VISIBLE_TEXT.test(clean)) return bad('empty');
  if (oneLine && key !== 'quote' && (hasProhibitedProse(clean, runKey) || (frontmatter && FRONTMATTER_START.test(clean.trim())))) return bad('forbidden-text');
  return clean;
}

// Text of another hand-in under the rules of a paragraph, with a limit of its own: cleaned, or `undefined` when refused.
export function paragraphText(value: unknown, runKey: string, limit: number): string | undefined {
  try { return text(value, 'p', runKey, limit); }
  catch (error) {
    if (error instanceof Error && error.cause === SHAPE) return undefined;
    throw error;
  }
}

function claimVerdict(value: unknown, expected: number, found: boolean, runKey: string) {
  const item = fields(value, 'n', 'verdict', 'claim', 'reason');
  const claimNumber = number(required(item, 'n'));
  if (claimNumber !== expected) return bad('bad-verdict');
  const verdict = choice(required(item, 'verdict'), PROPOSAL_LIMITS.verdicts, 'bad-verdict');
  const hasClaim = Object.hasOwn(item, 'claim');
  const hasReason = Object.hasOwn(item, 'reason');
  if ((!found && verdict !== 'dropped') || hasClaim !== (verdict === 'cut')) return bad('bad-verdict');
  const wording = hasClaim ? { claim: text(item.claim, 'claim', runKey) } : {};
  if (hasReason !== (verdict !== 'verified')) return bad('bad-verdict');
  if (verdict === 'verified') return { n: claimNumber, verdict };
  const reason = choice(item.reason, PROPOSAL_LIMITS.reasons, 'bad-verdict');
  return { n: claimNumber, verdict, ...wording, reason };
}

function readClaims(input: unknown, runKey: string, { pages, finishedRows }: Finished, read: RunJsonReader) {
  if (!Array.isArray(input)) return bad('wrong-type');
  const values: readonly unknown[] = input;
  const claims = [];
  for (const page of pages) {
    if (!page.claims.length) continue;
    const saved = finishedRows?.[page.i]?.status === 'failed' ? undefined : read(quotesFile(page.i));
    if (saved !== undefined && (!Array.isArray(saved) || saved.length !== page.claims.length)) {
      throw new Error('invalid research quotes for proposal');
    }
    const quotes: readonly unknown[] | undefined = saved;
    for (const [i, { n }] of page.claims.entries()) {
      if (n >= values.length) return bad('bad-verdict');
      const quote = quotes?.[i];
      if (quotes && (!isPlainObject(quote) || quote.n !== n || typeof quote.found !== 'boolean')) {
        throw new Error('invalid research quote for proposal');
      }
      claims.push(claimVerdict(values[n], n, isPlainObject(quote) && quote.found === true, runKey));
    }
  }
  if (values.length !== claims.length) return bad('bad-verdict');
  return claims;
}

function addedClaim(value: unknown, pages: Pages, runKey: string) {
  const item = fields(value, 'page', 'quote');
  const page = number(required(item, 'page'));
  if (!isIntegerInRange(page, 0, pages.length - 1) || pages[page]?.status === 'failed') return bad('bad-page');
  return { page, quote: text(required(item, 'quote'), 'quote', runKey) };
}

type Paragraph = { p: string; refs: string[] };
type Block = Paragraph | { quote: string } | { list: Paragraph[] } | { code: string; language: string };

function reference(value: unknown, valid: ReadonlySet<string>): string {
  const ref = string(value);
  if (!valid.has(ref)) return bad('bad-ref');
  return ref;
}

function paragraph(value: unknown, valid: ReadonlySet<string>, runKey: string): Paragraph {
  const item = fields(value, 'p', 'refs');
  const prose = text(required(item, 'p'), 'p', runKey);
  const refs = Array.from(array(required(item, 'refs'), counts.refs), ref => reference(ref, valid));
  if (new Set(refs).size !== refs.length) return bad('bad-ref');
  return { p: prose, refs };
}

function block(value: unknown, valid: ReadonlySet<string>, runKey: string): Block {
  const item = fields(value, 'p', 'refs', 'quote', 'list', 'code', 'language');
  if (Object.hasOwn(item, 'p') || Object.hasOwn(item, 'refs')) return paragraph(item, valid, runKey);
  if (Object.hasOwn(item, 'quote')) {
    return { quote: reference(fields(item, 'quote').quote, valid) };
  }
  if (Object.hasOwn(item, 'list')) {
    const list = array(fields(item, 'list').list, counts.list, minimum.list);
    return { list: Array.from(list, entry => paragraph(entry, valid, runKey)) };
  }
  if (!Object.hasOwn(item, 'code') && !Object.hasOwn(item, 'language')) return bad('missing-field');
  fields(item, 'code', 'language');
  const code = text(required(item, 'code'), 'code', runKey);
  const language = required(item, 'language');
  if (typeof language !== 'string') return bad('wrong-type');
  if (!PROPOSAL_LIMITS.languages.includes(language)) return bad('invalid-value');
  return { code, language };
}

function hasSupport(blocks: readonly Block[]): boolean {
  return blocks.some(item => 'quote' in item || ('refs' in item && item.refs.length > 0)
    || ('list' in item && item.list.some(paragraph => paragraph.refs.length > 0)));
}

// What a synthesis stands on: a note of the run, or a block that cites a quote.
export const synthesisHasSupport = ({ notes, answer, evidence, recommendation }: { notes: readonly number[] } & Record<'answer' | 'evidence' | 'recommendation', readonly Block[]>): boolean =>
  notes.length > 0 || hasSupport(answer) || hasSupport(evidence) || hasSupport(recommendation);

function positions(value: unknown, length: number): number[] {
  if (!Array.isArray(value)) return bad('wrong-type');
  const items: readonly unknown[] = value;
  const seen = new Set<number>();
  for (const item of items) {
    const index = number(item);
    if (!isIntegerInRange(index, 0, length - 1) || seen.has(index)) return bad('bad-position');
    seen.add(index);
  }
  return [...seen];
}

function entryReaders(vault: string, runKey: string, valid: ReadonlySet<string>) {
  const titles = new Set<string>();
  let confidences: readonly string[] | undefined;
  const read = (item: Fields, key: TextField) => text(required(item, key), key, runKey);
  function takeTitle(value: string) {
    const slug = slugify(value, { hashEmpty: false });
    if (!slug || titles.has(slug)) return bad('duplicate-title');
    titles.add(slug);
    return value;
  }
  const title = (item: Fields) => takeTitle(read(item, 'title'));
  function confidence(item: Fields) {
    const value = required(item, 'confidence');
    confidences ??= loadSchema(PLUGIN_ROOT, { vaultPath: vault }).taxonomy.confidence;
    return choice(value, confidences);
  }
  function blocks(item: Fields, key: string, max: number, min = 0) {
    return Array.from(array(required(item, key), max, min), value => block(value, valid, runKey));
  }
  function note(value: unknown) {
    const item = fields(value, 'title', 'summary', 'confidence', 'blocks');
    const entry = { title: title(item), summary: read(item, 'summary'), confidence: confidence(item),
      blocks: blocks(item, 'blocks', counts.noteBlocks, minimum.noteBlocks) };
    if (!hasSupport(entry.blocks)) return bad('no-support');
    return entry;
  }
  function question(value: unknown) {
    const item = fields(value, 'title', 'question', 'blocks');
    return { title: title(item), question: read(item, 'question'), blocks: blocks(item, 'blocks', counts.questionBlocks) };
  }
  function synthesis(value: unknown, noteCount: number, questionCount: number) {
    const item = fields(value, 'title', 'summary', 'confidence', 'basis', 'notes', 'questions', 'answer', 'evidence', 'recommendation');
    const entry = {
      title: title(item), summary: read(item, 'summary'), confidence: confidence(item),
      basis: choice(required(item, 'basis'), PROPOSAL_LIMITS.bases),
      notes: positions(required(item, 'notes'), noteCount), questions: positions(required(item, 'questions'), questionCount),
      answer: blocks(item, 'answer', counts.answer, minimum.answer), evidence: blocks(item, 'evidence', counts.evidence),
      recommendation: blocks(item, 'recommendation', counts.recommendation),
    };
    if (!synthesisHasSupport(entry)) return bad('no-support');
    return entry;
  }
  return { note, question, synthesis, takeTitle };
}

function rebuildProposal(input: unknown, checked: ProposalRun, finished: Finished, pages: Pages, readFile: RunJsonReader) {
  const { runKey, vault } = checked;
  const item = fields(input, 'claims', 'added', 'notes', 'questions', 'synthesis');
  const claims = readClaims(required(item, 'claims'), runKey, finished, readFile);
  const added = Array.from(array(required(item, 'added'), counts.added), value => addedClaim(value, pages, runKey));
  const valid = new Set(claims.filter(claim => claim.verdict !== 'dropped').map(claim => `c${claim.n}`));
  for (const i of added.keys()) valid.add(`a${i}`);
  const read = entryReaders(vault, runKey, valid);
  const notes = Array.from(array(required(item, 'notes'), counts.notes), read.note);
  const questions = Array.from(array(required(item, 'questions'), counts.questions), read.question);
  const synthesis = read.synthesis(required(item, 'synthesis'), notes.length, questions.length);
  return { claims, added, notes, questions, synthesis };
}

export type Proposal = ReturnType<typeof rebuildProposal>;

function entryRef(value: unknown): EntryRef {
  const item = fields(value, 'kind', 'index');
  const kind = DRAFT_KINDS.find(known => known === required(item, 'kind'));
  const index = required(item, 'index');
  if (!kind || !isIntegerInRange(index, 1, Number.MAX_SAFE_INTEGER)) return bad('invalid-value');
  return { kind, index };
}

type Kept = { keep: EntryRef };
type Corrected<Entry> = Entry & { replaces?: EntryRef };
export type Correction = Pick<Proposal, 'added' | 'synthesis'> & {
  notes: (Kept | Corrected<Proposal['notes'][number]>)[]; questions: (Kept | Corrected<Proposal['questions'][number]>)[] };

// A correction is a proposal without `claims`: the first proposal's claim verdicts and added quotes hold for it too, and
// its own added quotes are numbered after those. A note or a question may name a first-round entry to keep in its
// place, or say which one it replaces. Whether that entry exists and may be kept is the preparation's to see.
function rebuildCorrection(input: unknown, checked: ProposalRun, pages: Pages, first: Proposal): Correction {
  const { runKey, vault } = checked;
  const item = fields(input, 'added', 'notes', 'questions', 'synthesis');
  const added = Array.from(array(required(item, 'added'), counts.added - first.added.length), value => addedClaim(value, pages, runKey));
  const valid = new Set(first.claims.filter(claim => claim.verdict !== 'dropped').map(claim => `c${claim.n}`));
  for (let i = 0; i < first.added.length + added.length; i++) valid.add(`a${i}`);
  const read = entryReaders(vault, runKey, valid);
  function corrected<Entry>(value: unknown, entry: (value: unknown) => Entry): Kept | Corrected<Entry> {
    const { keep, replaces, ...rest } = object(value);
    if (keep !== undefined) {
      const kept = entryRef(fields(value, 'keep').keep);
      const { title } = (kept.kind === 'note' ? first.notes : kept.kind === 'question' ? first.questions : [])[kept.index - 1] ?? {};
      if (title !== undefined) read.takeTitle(title);
      return { keep: kept };
    }
    return { ...entry(rest), ...(replaces === undefined ? {} : { replaces: entryRef(replaces) }) };
  }
  const notes = Array.from(array(required(item, 'notes'), counts.notes), value => corrected(value, read.note));
  const questions = Array.from(array(required(item, 'questions'), counts.questions), value => corrected(value, read.question));
  const synthesis = read.synthesis(required(item, 'synthesis'), notes.length, questions.length);
  return { added, notes, questions, synthesis };
}

// What each entry of a second candidate is, in the candidate's order: kept or corrected `from` a first-round entry, or
// new. The synthesis is always written again, so it always replaces the first one.
export type Origin = EntryRef & ({ origin: 'kept' | 'corrected'; from: EntryRef } | { origin: 'new' });
export function correctionOrigins({ notes, questions }: Correction): Origin[] {
  const originsOf = (kind: 'note' | 'question', items: readonly (Kept | { replaces?: EntryRef })[]) => items.map((item, i): Origin => {
    const place = { kind, index: i + 1 };
    if ('keep' in item) return { ...place, origin: 'kept', from: item.keep };
    return item.replaces ? { ...place, origin: 'corrected', from: item.replaces } : { ...place, origin: 'new' };
  });
  return [...originsOf('question', questions), ...originsOf('note', notes),
    { kind: 'synthesis', index: 1, origin: 'corrected', from: { kind: 'synthesis', index: 1 } }];
}

// The whole final set as one proposal: the first proposal's own entry stands in the place of each kept one.
export function correctedProposal(first: Proposal, correction: Correction): Proposal {
  function whole<Entry>(items: readonly (Kept | Entry & object)[], entries: readonly Entry[]): Entry[] {
    return items.map(item => {
      if (!('keep' in item)) return item;
      const entry = entries[item.keep.index - 1];
      if (entry === undefined) throw new Error('missing kept research entry');
      return entry;
    });
  }
  return { claims: first.claims, added: [...first.added, ...correction.added], notes: whole(correction.notes, first.notes),
    questions: whole(correction.questions, first.questions), synthesis: correction.synthesis };
}
export type ProposalSources = Finished & { finishedRows: Pages };
export type ProposalEvidence = { finished: ProposalSources; read: RunJsonReader };
export type ProposalPreflight = (proposal: Proposal, evidence: ProposalEvidence) => Refusal | undefined;
export type CorrectionPreflight = (correction: Correction) => Refusal | undefined;
export const noPreflight = (): undefined => undefined;

type ProposalRun = Pick<Checked, 'run' | 'runKey' | 'vault'>;

export const proposalFile = (slot: number) => `proposal-${slot}.json`; // proposal-<k>.json (first: proposal-1.json)
// A version-2 run's candidate (spec 58 part one, plan step 4). A slot that holds one takes no further proposal.
export const candidateFile = (slot: number) => `candidate-${slot}.json`; // candidate-<k>.json (first: candidate-1.json)
export const planResultFile = (slot: number) => `plan-result-${slot}.json`; // plan-result-<k>.json (first: plan-result-1.json)

function checkEnvelope(saved: unknown) {
  if (!isPlainObject(saved) || Object.keys(saved).some(key => !['kind', 'resultSha256', 'result'].includes(key))
      || saved.kind !== 'proposal' || !isPlainObject(saved.result)
      || saved.resultSha256 !== sha256Hex(JSON.stringify(saved.result))) {
    throw new Error('invalid stored proposal');
  }
  return { resultSha256: saved.resultSha256, result: saved.result };
}

function storedResult(slot: number, read: RunJsonReader) {
  const { result } = checkEnvelope(read(proposalFile(slot)));
  if (resultTooLarge(result, PROPOSAL_LIMITS.bytes, true)) throw new Error('stored proposal too large');
  return result;
}

export function readPlanProposal(checked: ProposalRun, slot: number, finished: ProposalSources, read: RunJsonReader): Proposal {
  return rebuildProposal(storedResult(slot, read), checked, finished, finished.finishedRows, read);
}

export function readCorrection(checked: ProposalRun, slot: number, finished: ProposalSources, first: Proposal, read: RunJsonReader): Correction {
  return rebuildCorrection(storedResult(slot, read), checked, finished.finishedRows, first);
}

function newestProposal(run: string, { first, last }: ReturnType<typeof roundSlots>) {
  for (let slot = last; slot >= first; slot--) {
    const saved = readRunJson(run, proposalFile(slot));
    if (saved === undefined) continue;
    return { slot, resultSha256: checkEnvelope(saved).resultSha256 };
  }
  return undefined;
}

function planStatus(run: string, slot: number): string | undefined {
  const saved = readRunJson(run, planResultFile(slot));
  if (saved === undefined) return;
  if (!isPlainObject(saved) || typeof saved.status !== 'string' || !PROPOSAL_LIMITS.statuses.some(status => status === saved.status)) {
    throw new Error('invalid proposal plan result');
  }
  return saved.status;
}

function storeProposal(run: string, result: Proposal | Correction, round: Round, preflight: () => Refusal | undefined): 'accepted' | Refusal {
  const slots = roundSlots(round);
  const resultSha256 = sha256Hex(JSON.stringify(result));
  const saved = { kind: 'proposal', resultSha256, result };
  let preflightRan = false;
  for (;;) {
    const newest = newestProposal(run, slots);
    const slot = newest?.slot ?? slots.first - 1;
    if (newest) {
      const status = planStatus(run, slot);
      if (status === undefined) return newest.resultSha256 === resultSha256 ? 'accepted' : 'already-used';
      // A candidate closes its slot whatever the plan result beside it says (plan review nine, finding 156).
      if (status !== 'refused' || runFile(run, candidateFile(slot)).entry) return 'slot-closed';
      if (slot === slots.last) return 'no-proposal-left';
    }
    if (!preflightRan) {
      const fault = preflight();
      if (fault !== undefined) return fault;
      preflightRan = true;
    }
    if (createRunFile(run, proposalFile(slot + 1), saved)) return 'accepted';
  }
}

function shapeHandIn<Result extends Proposal | Correction>(rebuild: () => Result): Result | Refusal {
  try { return rebuild(); }
  catch (error) {
    if (error instanceof Error && error.cause === SHAPE) return `bad-proposal ${error.message}`;
    throw error;
  }
}

export function prepareProposalHandIn(checked: Checked, input: unknown, preflight: ProposalPreflight): Refusal | (() => 'accepted' | Refusal) {
  const { run, record } = checked;
  const read = runJsonReader(run);
  const finished = readFinishedResearch(run, readResearchSlots(run, record, read), read);
  // An unfinished run gives refused: not-ready.
  if (!finished?.finishedRows) return 'not-ready';
  const { finishedRows } = finished;
  if (resultTooLarge(input, PROPOSAL_LIMITS.bytes, true)) return 'too-large';
  const evidence: ProposalEvidence = { finished: { ...finished, finishedRows }, read };
  const result = shapeHandIn(() => rebuildProposal(input, checked, finished, finishedRows, read));
  if (typeof result === 'string') return result;
  return () => storeProposal(run, result, 1, () => preflight(result, evidence));
}

// Stores a correction in the next slot of its round, against the first round's proposal and page rows. Whether a
// correction may be handed in at all is the caller's to decide, under the writer lock.
export function storeCorrection(checked: Checked, input: unknown, first: { proposal: Proposal; rows: Pages },
  preflight: CorrectionPreflight): 'accepted' | Refusal {
  const result = shapeHandIn(() => rebuildCorrection(input, checked, first.rows, first.proposal));
  return typeof result === 'string' ? result : storeProposal(checked.run, result, CORRECTION_ROUND, () => preflight(result));
}
