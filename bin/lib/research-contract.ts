// The Codex host payload includes bin/lib/research-contract.ts.
export const STEP_STATUSES: readonly ['complete', 'more', 'waiting', 'lock-busy'] =
  ['complete', 'more', 'waiting', 'lock-busy'];

export const SLOT_STATES: readonly ['open', 'handed-in', 'empty', 'given-up'] =
  ['open', 'handed-in', 'empty', 'given-up'];

export const NEXT_STEPS: readonly ['read', 'step', 'judge', 'review', 'correct', 'review-correction', 'done', 'no-pages', 'stop'] =
  ['read', 'step', 'judge', 'review', 'correct', 'review-correction', 'done', 'no-pages', 'stop'];

export const STAGES: readonly ['sources', 'plan', 'review'] =
  ['sources', 'plan', 'review'];

export const DRAFT_KINDS: readonly ['question', 'note', 'synthesis'] =
  ['question', 'note', 'synthesis'];

export const ITEM_KINDS: readonly ['added', ...typeof DRAFT_KINDS, 'plan'] =
  ['added', ...DRAFT_KINDS, 'plan'];

export type StepStatus = typeof STEP_STATUSES[number];
export type SlotState = typeof SLOT_STATES[number];
export type NextStep = typeof NEXT_STEPS[number];
export type Stage = typeof STAGES[number];
export type DraftKind = typeof DRAFT_KINDS[number];
export type ItemKind = typeof ITEM_KINDS[number];

// A null value marks a code for which the judge has no correction to make.
export const ITEM_CODE_TEXTS = {
  'quote-not-found': 'quote-not-found means the added quote was not found in the page\'s stored text. Replace it with an exact quote you can find there or drop it and revise its references.',
  'id-taken': 'id-taken means the entry would conflict at its destination. Change that entry\'s title.',
  'invalid-value': 'invalid-value means capture rejected a value against its allowed list. Check the affected entry\'s controlled fields, including confidence, against their allowed values. This can also come from a domain value on a reused source, which you cannot change. Support the entry with other evidence if there is enough, or return {status: "could-not-hand-in"}.',
  'citation-mismatch': 'citation-mismatch means the rendered entry contains the run key or the detected entry IDs differ from those generated for the entry\'s references. The citation check skips IDs inside quotations and code blocks. The run key is refused even there. For a saved quote containing the run key, state the claim in a paragraph in your own words without the run key and cite it through refs, keeping the saved quote out of QUOTATION blocks. Remove stray IDs from prose and use claim references for citations.',
  'bad-proposal-file': null,
  'receipt-io': null,
  'input-changed': null,
  'manifest-io': null,
  'artifact-io': null,
  'incomplete': null,
  'error': 'error means capture could not accept the item and returned no more specific item code. Check that entry against the proposal rules. If you cannot correct it, return {status: "could-not-hand-in"}.',
  'state-io': null,
  'changed': null,
  'unchanged': 'unchanged means the entry had the same text as an entry the first reviewer flagged, or as a synthesis decided supported-except that had findings. Change it where its findings are.',
  'bad-keep': 'bad-keep means keep named an entry that the first reviewer did not support, that does not exist or that is of another kind than the array it stands in, or an entry whose text would no longer come out the same. Give a corrected entry with replaces, or drop it.',
  'bad-replaces': 'bad-replaces means replaces named an entry that does not exist, that is kept, or that another entry replaces already. The new synthesis always replaces the first one.',
};
export type ItemCode = keyof typeof ITEM_CODE_TEXTS;

export function isItemCode(value: unknown): value is ItemCode {
  return typeof value === 'string' && Object.hasOwn(ITEM_CODE_TEXTS, value);
}

export const TICKET_REFUSALS: readonly ['no-ticket', 'bad-ticket', 'wrong-tool', 'cancelled', 'expired'] =
  ['no-ticket', 'bad-ticket', 'wrong-tool', 'cancelled', 'expired'];

export const STEP_REFUSALS: readonly [...typeof TICKET_REFUSALS, 'bad-arguments', 'unknown-tool'] =
  [...TICKET_REFUSALS, 'bad-arguments', 'unknown-tool'];

export const HAND_IN_REFUSALS: readonly [...typeof STEP_REFUSALS, 'too-large', 'not-ready', 'already-used', 'slot-closed', 'no-proposal-left', 'closed', 'changed', 'lock-busy', 'reviewer-missing', 'error'] =
  [...STEP_REFUSALS, 'too-large', 'not-ready', 'already-used', 'slot-closed', 'no-proposal-left', 'closed', 'changed', 'lock-busy', 'reviewer-missing', 'error'];

export const EVIDENCE_REFUSALS: readonly [...typeof STEP_REFUSALS, 'not-ready', 'changed', 'call-limit', 'no-source', 'no-text', 'error'] =
  [...STEP_REFUSALS, 'not-ready', 'changed', 'call-limit', 'no-source', 'no-text', 'error'];

export const REFUSAL_FAMILIES: readonly ['bad-result', 'bad-proposal', 'bad-verdict'] =
  ['bad-result', 'bad-proposal', 'bad-verdict'];

export const RESUME_REFUSALS: readonly ['bad-arguments', 'no-run', 'old-run', 'lock-busy', 'cancelled', 'expired', 'verdict-stored', 'nothing-to-resume', 'no-resume-left'] =
  ['bad-arguments', 'no-run', 'old-run', 'lock-busy', 'cancelled', 'expired', 'verdict-stored', 'nothing-to-resume', 'no-resume-left'];

export const FETCH_CAUSES: readonly ['timeout', 'connection', 'server-busy', 'no-such-host', 'not-found', 'not-allowed', 'http-error', 'redirect', 'body-too-large', 'other'] =
  ['timeout', 'connection', 'server-busy', 'no-such-host', 'not-found', 'not-allowed', 'http-error', 'redirect', 'body-too-large', 'other'];

export type TicketRefusal = typeof TICKET_REFUSALS[number];
export type StepRefusal = typeof STEP_REFUSALS[number];
export type HandInRefusal = typeof HAND_IN_REFUSALS[number];
export type EvidenceRefusal = typeof EVIDENCE_REFUSALS[number];
export type ResumeRefusal = typeof RESUME_REFUSALS[number];
export type RefusalFamily = typeof REFUSAL_FAMILIES[number];
export type FetchCause = typeof FETCH_CAUSES[number];
export type Refusal = HandInRefusal | EvidenceRefusal | ResumeRefusal | `${RefusalFamily} ${string}`;
