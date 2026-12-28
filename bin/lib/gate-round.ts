// Plan one review from the draft, ledger and current evidence.
import { resolve } from 'node:path';
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE, ROW_FORMAT } from './gate-contract.ts';
import { excerptPrints } from './excerpt.ts';
import type { CodeContext, GateDecision, GateSnapshot } from './gate-decision.ts';
import type { Evidence, EvidenceOptions, UnitEvidence } from './gate-evidence.ts';
import type { GateOptions } from './gate-files.ts';
import type { DraftState, GateCut } from './gate-format.ts';
import type { EvidencePrints, reduceGate } from './gate-state.ts';
import type { PinEvidencePrints } from './pin-evidence.ts';
import { contentHash } from './gate-format.ts';
import { ledgerReader, reviewerHash } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { pinEvidencePrints } from './pin-evidence.ts';
import type { ReplyRound } from './gate-reply.ts';
import { screenName, screenText } from './screen.ts';

const ROUND_CODE_DIGITS = 12;
const VERIFY_DISPLAY_MAX = 4096;
type Gate = {
  draftReview: (root: string, file: string, options: GateOptions, printPin: PinEvidencePrints, now: Date) => {
    content: Buffer;
    cut: GateCut;
    state: DraftState;
    snapshot: GateSnapshot;
    decision: GateDecision;
    reduced: ReturnType<typeof reduceGate>;
    evidence: UnitEvidence;
    evidenceForUnit: (unit: string, extra: readonly string[]) => EvidencePrints;
  };
  ledgerKey: (root: string, file: string) => string;
  evidenceFor: (file: string, vault: string, options: EvidenceOptions) => Evidence;
  workingCodeContext: (root: string, file: string) => CodeContext | null;
};
type RoundOptions = { changed?: boolean; final?: boolean; mode?: 'vault' | 'packet'; extra?: readonly string[] };

export function roundAttempts(rows: readonly { row: Record<string, unknown> }[]): number {
  return rows.filter(({ row }) => row.format === ROW_FORMAT &&
    [CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE].some(event => row.event === event)).length;
}

export function prepareRound(gate: Gate, root: string, file: string, vaultPath: string | undefined, now: Date, {
  ledger = ledgerReader(), code: resolved,
}: { ledger?: ReadLedger; code?: CodeContext | null } = {}) {
  const absolute = resolve(root, file);
  const code = resolved === undefined ? gate.workingCodeContext(root, absolute) : resolved;
  const pinPrint = vaultPath === undefined ? () => null : pinEvidencePrints(vaultPath);
  const review = gate.draftReview(root, absolute, { code, vaultPath, ledger }, pinPrint, now);
  const attempt = 1 + roundAttempts(ledger(root).byFile.get(review.snapshot.file) ?? []);
  const printExcerpt = excerptPrints(vaultPath);
  return { review, attempt, code, pinPrint, printExcerpt, gate, absolute, vaultPath, now };
}

export function planRound(prepared: ReturnType<typeof prepareRound>, {
  changed = false, final = false, mode = 'vault', extra: requested = [],
}: RoundOptions = {}) {
  const { review, code, gate, absolute, vaultPath, now, attempt, printExcerpt, pinPrint } = prepared;
  const { cut, state, reduced, decision, snapshot } = review;
  const extra = [...new Set(requested)].sort();
  const pending = new Set(decision.units);
  const needsDecision = [...reduced.units].filter(([name, unit]) => pending.has(name) && unit.needs === 'decision').map(([name]) => name);
  const scripts = cut.units.filter(unit => pending.has(unit.id) && unit.id.startsWith('script:')).map(unit => unit.id);
  const awaiting = new Set([...needsDecision, ...scripts]);
  const kept = new Map([...reduced.units].flatMap(([name, unit]) =>
    changed && pending.has(name) && !awaiting.has(name) && unit.needs === 'nothing' && unit.support ? [[name, unit.support]] : []));
  const askable = (changed || final ? decision.units : Object.keys(state.units)).filter(name =>
    !name.startsWith('script:') && (!reduced.final && (final || !awaiting.has(name))));
  let asked = askable.filter(name => !kept.has(name));
  if (!asked.length && !needsDecision.length && !final && kept.size) {
    asked = askable;
    kept.clear();
  }
  const evidence = vaultPath === undefined ? { entries: [], uncovered: [] } : gate.evidenceFor(absolute, vaultPath, {
    extra, changed: asked, code, now, content: review.content, decision, includeCodeAgeExemptions: true,
  });
  const entryPrints = evidence.entries.map(({ id }) => [id, review.evidence.fingerprint(id)]);
  const unitEvidence = new Map([...new Set([...asked, ...needsDecision, ...scripts])].map(unit => [unit, review.evidenceForUnit(unit, extra)]));
  const excerptIds = new Set([
    ...evidence.entries.filter(entry => 'excerptOf' in entry && entry.excerptOf).map(({ id }) => id),
    ...[...unitEvidence.values(), ...[...kept.values()].map(unit => unit.evidence)].flatMap(unit => unit.entries.map(({ id }) => id)),
  ]);
  const excerpts = new Map([...excerptIds].flatMap(id => {
    if (!review.evidence.isExcerpt(id)) return [];
    const print = printExcerpt(id);
    return print === undefined ? [] : [[id, print ?? '']];
  }));
  const pins = new Map(cut.units.map(unit => [unit.id, (unit.pins ?? []).map(pin => ({ ...pin, evidence: pinPrint(pin.id) }))]));
  const reviewHash = contentHash(JSON.stringify([
    ROW_FORMAT, snapshot.file, state.reviewHash, reviewerHash(), attempt, mode, final,
    asked, [...kept].map(([name, unit]) => [name, unit.hash, unit.evidence]), needsDecision, scripts,
    extra, evidence.uncovered, entryPrints, [...unitEvidence], [...excerpts], [...pins],
  ]));
  const verify = Map.groupBy(decision.verification, pin => pin.unit);
  const units = asked.map((unit, index) => ({
    unit, handle: `u${index + 1}`,
    basis: evidence.units?.find(item => item.unit === unit)?.basis ?? review.evidence.basis.get(unit) ?? 'whole-draft',
    verify: (verify.get(unit) ?? []).map(({ id, key, version }) =>
      `${screenName(id)}@${screenName(key)}=${screenText(version, VERIFY_DISPLAY_MAX)}`),
  }));
  const others = cut.units.filter(unit => !asked.includes(unit.id)).map(unit => unit.id);
  const reply: ReplyRound = {
    code: `r-${reviewHash.slice(0, ROUND_CODE_DIGITS)}`, units,
    extra: new Set(extra),
    evidence: new Set([...evidence.entries.map(({ id }) => id), ...(evidence.images ?? []).map(({ path }) => path)]),
    ...(cut.markdown ? { markdown: true, ranges: review.evidence.ranges, lineCount: review.content.toString('utf8').split(/\r?\n/).length }
      : { markdown: false, other: new Map(others.map((unit, index) => [`o${index + 1}`, unit])) }),
  };
  const finalProblem = final && (reduced.final ? 'the file has had its final round' : !needsDecision.length && 'no unit needs a decision');
  return { reviewHash, changed, asked, kept, scripts, needsDecision, pending, extra, mode, final, finalProblem, evidence, reply, unitEvidence, excerpts, pins };
}

export type PlannedRound = ReturnType<typeof planRound>;
