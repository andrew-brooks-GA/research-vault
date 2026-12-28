export const VERDICTS: readonly ['PASS', 'FAIL-as-sent', 'MERIT'] = ['PASS', 'FAIL-as-sent', 'MERIT'];
export const [PASS, FAIL_AS_SENT, MERIT] = VERDICTS;
export const PASSING_VERDICTS: readonly [typeof PASS, typeof MERIT] = [PASS, MERIT];
export const REVIEW_VERDICTS: readonly [typeof PASS, typeof FAIL_AS_SENT] = [PASS, FAIL_AS_SENT];

export const CLAIM_VERDICTS: readonly ['supported', 'exceeds-evidence', 'unsupported', 'contradicted'] =
  ['supported', 'exceeds-evidence', 'unsupported', 'contradicted'];
export const UNIT_RESULTS: readonly ['reviewed', 'no-claims', 'needs-evidence'] =
  ['reviewed', 'no-claims', 'needs-evidence'];
export const QUOTE_RESULTS: readonly ['exact', 'normalised', 'other-entry', 'missing', 'unchecked'] =
  ['exact', 'normalised', 'other-entry', 'missing', 'unchecked'];
export const CLAIMS_EVENT = 'claims';

export function isVerdict(value: unknown): value is (typeof VERDICTS)[number] {
  return VERDICTS.some(verdict => verdict === value);
}

export const LEDGER_BUSY = 'LEDGER_BUSY';
export const ROW_FORMAT = 2;
export const CLAIMS_PROVISIONAL = 'claims-provisional';
export const CLAIMS_UNUSABLE = 'claims-unusable';
export const ROUND_LIMIT = 2;
