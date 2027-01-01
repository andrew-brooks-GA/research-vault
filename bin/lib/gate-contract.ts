export const VERDICTS: readonly ['PASS', 'FAIL-as-sent', 'MERIT'] = ['PASS', 'FAIL-as-sent', 'MERIT'];
export const [PASS, FAIL_AS_SENT, MERIT] = VERDICTS;
export const PASSING_VERDICTS: readonly [typeof PASS, typeof MERIT] = [PASS, MERIT];
export const REVIEW_VERDICTS: readonly [typeof PASS, typeof FAIL_AS_SENT] = [PASS, FAIL_AS_SENT];

export const FINDING_ID_DIGITS = 8;
export const FINDING_ID_SOURCE = `F-[a-f0-9]{${FINDING_ID_DIGITS}}`;

export const CLAIM_VERDICTS: readonly ['supported', 'exceeds-evidence', 'unsupported', 'contradicted'] =
  ['supported', 'exceeds-evidence', 'unsupported', 'contradicted'];
export const UNIT_RESULTS: readonly ['reviewed', 'no-claims', 'needs-evidence'] =
  ['reviewed', 'no-claims', 'needs-evidence'];
export const EVIDENCE_BASES: readonly ['own', 'section', 'parent', 'whole-draft', 'none'] =
  ['own', 'section', 'parent', 'whole-draft', 'none'];
export type EvidenceBasis = (typeof EVIDENCE_BASES)[number];
export const QUOTE_RESULTS: readonly ['exact', 'normalised', 'other-entry', 'missing', 'unchecked'] =
  ['exact', 'normalised', 'other-entry', 'missing', 'unchecked'];
export const CLAIMS_EVENTS: Readonly<{ verdict: 'claims'; provisional: 'claims-provisional'; unusable: 'claims-unusable' }> = {
  verdict: 'claims',
  provisional: 'claims-provisional',
  unusable: 'claims-unusable',
};
export const { verdict: CLAIMS_EVENT, provisional: CLAIMS_PROVISIONAL, unusable: CLAIMS_UNUSABLE } = CLAIMS_EVENTS;

export function isVerdict(value: unknown): value is (typeof VERDICTS)[number] {
  return VERDICTS.some(verdict => verdict === value);
}

export type CodeLanguage = { comment: RegExp; decl: RegExp };

export type GateDraft = { text: string; page: string | null; language: CodeLanguage | null };
export type GatePin = { id: string; key: string; version: string };
export type SupersededBasis = { id: string; superseded_by: string | null; units: string[] };
export type GateUnit = {
  id: string;
  hashInput: string | Buffer;
  invalidatesExactPass: 'always' | 'never';
  shipped?: true;
  pins?: readonly GatePin[];
  withEarlierCitations?: (keys: ReadonlySet<string>) => string | undefined;
  earlier?: { hashInput: string; section: string; enclosing: readonly string[]; tables: number };
};
export type GateRange = { unit: string; start: number; end: number; row?: true; skippedWhenUncited?: true };
export type GateCut = {
  units: readonly GateUnit[];
  ranges: readonly GateRange[];
  markdown?: true;
  evidenceImages?: readonly GateEvidenceImage[];
  evidenceFiles?: { files: readonly EvidenceFile[]; problems: readonly string[] };
};

export type EvidenceFileType = 'source' | 'snippet' | 'experiment';
export type EvidenceFile = { id: string; type: EvidenceFileType; path: string; file: string; sha256: string; bytes: Buffer };
export type GateEvidenceImage = { path: string; file: string; bytes: Buffer };
export type GateFormatProvider = (draft: GateDraft) => GateCut | undefined;

export const LEDGER_BUSY = 'LEDGER_BUSY';
export const ROW_FORMAT = 2;
export const ROUND_LIMIT = 2;
export const UNUSABLE_LIMIT = 2;
export const UNRECORDED_PART_REPLIES = 'Part replies of a round were not recorded.';

export const GATE_ACTIONS = Object.freeze({
  'repair-ledger': 'Inspect damaged ledger lines or history that exceeds the replay budget.',
  none: 'The draft has a verdict.',
  'fix-citations': 'Correct the citations or code links.',
  'ask-person': 'Ask a person to inspect the unusable replies.',
  correct: 'Address the findings or send them to a fresh reviewer.',
  review: 'Prepare the next claims review.',
  decide: 'Make a judgement on the merits.',
  'read-scripts': 'Read the pending scripts and compare them with the draft.',
});
