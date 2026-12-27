import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CLAIMS_EVENT, isVerdict, VERDICTS } from './gate-contract.ts';
import { contentApproval, passing } from './gate-decision.ts';
import type { GateSnapshot } from './gate-decision.ts';
import { draftStateFor } from './gate-format.ts';
import type { CodeLanguage, DraftState, GateCut } from './gate-format.ts';
import { ledgerTransaction, reviewerHash } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import type { RoundFields } from './gate-round.ts';
import { isPlainName } from './screen.ts';

type RecordedVerdict = Omit<DraftState, 'reviewHash'> & {
  ts: string; event: typeof CLAIMS_EVENT; file: string; verdict: unknown; reviewer?: string; note?: unknown; manual?: true; run?: string;
} & RoundFields;

export function createGateRecorder({ codeLang, draftCut, buildSnapshot, ledgerKey }: {
  codeLang: (repoRoot: string, filePath: string) => { lang: CodeLanguage } | null;
  draftCut: (content: Buffer, page: string, language?: CodeLanguage) => GateCut;
  buildSnapshot: (repoRoot: string, page: string, content: Buffer, cut: GateCut, versions: null, vaultPath: undefined, printPin: undefined, ledger: ReadLedger) => GateSnapshot;
  ledgerKey: (repoRoot: string, filePath: string) => string;
}) {
  function recordVerdict(repoRoot: string, filePath: string, verdict: unknown, note?: unknown, expect?: string, now: Date = new Date(), runReview?: { run: string; reviewer: string }, round: RoundFields = {}): RecordedVerdict {
    const language = codeLang(repoRoot, filePath)?.lang;
    let row: RecordedVerdict | undefined;
    ledgerTransaction(repoRoot, state => {
      row = verdictRow(repoRoot, filePath, language, () => state, verdict, note, expect, now, runReview, round);
      return row;
    }, { now });
    if (!row) throw new Error('no verdict row recorded');
    return row;
  }

  // `expect` is the review hash `gate evidence` printed: a mismatch throws (code DRAFT_CHANGED, `actual` the current
  // hash) and writes nothing. A row recorded without it is marked `manual`; nothing reads the mark for the verdict.
  function verdictRow(repoRoot: string, filePath: string, language: CodeLanguage | undefined, ledger: ReadLedger, verdict: unknown, note?: unknown, expect?: string, now: Date = new Date(), runReview?: { run: string; reviewer: string }, round: RoundFields = {}): RecordedVerdict {
    if (!isVerdict(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(', ')}`);
    const page = resolve(repoRoot, filePath);
    const content = readFileSync(page);
    const cut = draftCut(content, page, language);
    const { sha256, units, reviewHash } = draftStateFor(content, cut);
    if (expect !== undefined && expect.toLowerCase() !== reviewHash) {
      throw Object.assign(new Error('draft changed since gate evidence'), { code: 'DRAFT_CHANGED', actual: reviewHash });
    }
    if (passing(verdict) && Object.keys(units).some((unit) => !isPlainName(unit))) {
      const { pending } = contentApproval(buildSnapshot(repoRoot, page, content, cut, null, undefined, undefined, ledger));
      const marked = pending.filter((unit) => !isPlainName(unit));
      if (marked.length) {
        throw Object.assign(new Error('has a changed unit whose name cannot be printed as it is'), { code: 'UNIT_NAME_SCREENED', units: marked });
      }
    }
    const row: RecordedVerdict = { ts: now.toISOString(), event: CLAIMS_EVENT, file: ledgerKey(repoRoot, filePath), sha256, verdict, units, ...round };
    const reviewer = runReview?.reviewer ?? reviewerHash();
    if (reviewer) row.reviewer = reviewer;
    if (runReview) row.run = runReview.run;
    if (note !== undefined) row.note = note;
    if (expect === undefined) row.manual = true;
    return row;
  }

  return { recordVerdict, verdictRow };
}
