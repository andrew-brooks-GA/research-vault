// Plan one review from the draft, ledger and current evidence.
import { extname, resolve } from 'node:path';
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE, ROW_FORMAT } from './gate-contract.ts';
import type { GateDecision, GateSnapshot } from './gate-decision.ts';
import type { CodeContext, Evidence, UnitEvidence } from './gate-evidence.ts';
import type { GateCut, GatePin, SupersededBasis } from './gate-contract.ts';
import type { DraftState } from './gate-format.ts';
import type { EvidencePrints, reduceGate } from './gate-state.ts';
import { contentHash } from './gate-format.ts';
import { REPLAY_LIMIT_REASON } from './gate-work.ts';
import { ledgerReader } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import type { ReplyRound } from './gate-reply.ts';
import { screenName, screenText } from './screen.ts';

export const ROUND_CODE_DIGITS = 12;
const VERIFY_DISPLAY_MAX = 4096;
type Gate = {
  draftReview: (root: string, file: string, options: { code: CodeContext | null; vaultPath: string | undefined; ledger: ReadLedger; now: Date; content?: Buffer | undefined }) => {
    content: Buffer;
    cut: GateCut;
    state: DraftState;
    snapshot: GateSnapshot;
    decision: GateDecision;
    superseded: SupersededBasis[];
    replayLimited: boolean;
    reduced: ReturnType<typeof reduceGate>;
    evidence: UnitEvidence;
    evidenceForUnit: (unit: string, extra: readonly string[]) => EvidencePrints;
  };
  ledgerKey: (root: string, file: string) => string;
  workingCodeContext: (root: string, file: string) => CodeContext | null;
};
type RoundOptions = { attempt: number; changed?: boolean; defer?: boolean; final?: boolean; mode?: 'vault' | 'packet'; extra?: readonly string[] };

export function roundAttempts(rows: readonly { row: Record<string, unknown> }[]): number {
  let attempts = 0;
  let unusable = 0;
  for (const { row } of rows) {
    if (row.format !== ROW_FORMAT) continue;
    if (row.event === CLAIMS_UNUSABLE) unusable += 1;
    if (row.event === CLAIMS_EVENT || row.event === CLAIMS_PROVISIONAL) {
      // Keep the attempt numbers of rounds recorded under the old counting rule.
      attempts += unusable + 1;
      unusable = 0;
    }
  }
  return attempts;
}

export function prepareRound(gate: Gate, root: string, file: string, vaultPath: string | undefined, now: Date, {
  ledger = ledgerReader(), code: resolved, content,
}: { ledger?: ReadLedger; code?: CodeContext | null; content?: Buffer } = {}) {
  const absolute = resolve(root, file);
  const code = resolved === undefined ? gate.workingCodeContext(root, absolute) : resolved;
  const review = gate.draftReview(root, absolute, { code, vaultPath, ledger, now, content });
  const rows = review.replayLimited ? [] : ledger(root).byFile.get(review.snapshot.file) ?? [];
  return { review, rows, code, now };
}

export function acceptsParts(file: string, prepared: ReturnType<typeof prepareRound>): boolean {
  return !prepared.code && prepared.review.cut.markdown === true &&
    ['.md', '.markdown'].includes(extname(file).toLowerCase());
}

export function planRound(prepared: ReturnType<typeof prepareRound>, {
  attempt, changed = false, defer = false, final = false, mode = 'vault', extra: requested = [],
}: RoundOptions) {
  const { review } = prepared;
  if (review.replayLimited) throw new Error(REPLAY_LIMIT_REASON);
  const { cut, state, reduced, decision, snapshot } = review;
  const extra = [...new Set(requested)].sort();
  const pending = new Set(decision.units);
  const needsDecision = [...reduced.units].filter(([name, unit]) => pending.has(name) && unit.needs === 'decision').map(([name]) => name);
  const scripts = cut.units.filter(unit => pending.has(unit.id) && unit.id.startsWith('script:')).map(unit => unit.id);
  const awaiting = new Set([...needsDecision, ...scripts]);
  const kept = new Map([...reduced.units].flatMap(([name, unit]) =>
    changed && pending.has(name) && !awaiting.has(name) && unit.needs === 'nothing' && unit.support ? [[name, unit.support]] : []));
  const askable = (changed || final ? decision.units : Object.keys(state.units)).filter(name =>
    !name.startsWith('script:') && (final ? !reduced.final : !awaiting.has(name)));
  let asked = askable.filter(name => !kept.has(name));
  if (!asked.length && !needsDecision.length && !final && kept.size) {
    asked = askable;
    kept.clear();
  }
  const deferrable = changed && !final && mode === 'vault' ? unitsToDefer(prepared, asked) : [];
  const deferred = defer ? deferrable : [];
  if (deferred.length) {
    const omitted = new Set(deferred);
    asked = asked.filter(unit => !omitted.has(unit));
  }
  const evidence = review.evidence.render({ extra, changed: asked, decision, includeCodeAgeExemptions: true });
  const entryPrints = evidence.entries.map(({ id }): [string, string | null] => [id, review.evidence.fingerprint(id)]);
  const unitEvidence = new Map([...new Set([...asked, ...needsDecision, ...scripts])].map(unit => [unit, review.evidenceForUnit(unit, extra)]));
  const excerptIds = new Set([
    ...evidence.entries.filter(entry => entry.excerptOf).map(({ id }) => id),
    ...[...unitEvidence.values(), ...[...kept.values()].map(unit => unit.evidence)].flatMap(unit => unit.entries.map(({ id }) => id)),
  ]);
  const excerpts = new Map([...excerptIds].flatMap((id): [string, string][] =>
    review.evidence.isExcerpt(id) ? [[id, review.evidence.printExcerpt(id) ?? '']] : []));
  const pins = new Map(cut.units.map(unit => [unit.id, (unit.pins ?? []).map(pin => ({
    ...pin, evidence: snapshot.pinEvidence.get(pin.id) ?? null,
  }))]));
  const compare = new Map(asked.flatMap(unit => {
    const findings = reduced.units.get(unit)?.findings.filter(finding => finding.compare === true)
      .map(({ id, claim, verdict }) => ({ id, claim, verdict })) ?? [];
    return findings.length ? [[unit, findings] satisfies [string, typeof findings]] : [];
  }));
  const round: RoundHashInput = {
    file: snapshot.file, draftHash: state.reviewHash, reviewer: snapshot.reviewerHashes[0] ?? null, attempt, mode, final,
    asked, kept, needsDecision, scripts, extra, evidence, entryPrints, unitEvidence, excerpts, pins, compare,
  };
  const reviewHash = roundHash(round);
  const verify = Map.groupBy(decision.verification, pin => pin.unit);
  const units = asked.map((unit, index) => ({
    unit, handle: `u${index + 1}`,
    basis: evidence.units?.find(item => item.unit === unit)?.basis ?? review.evidence.basis.get(unit) ?? 'whole-draft',
    ...(compare.has(unit) && { compare: compare.get(unit) }),
    verify: (verify.get(unit) ?? []).map(({ id, key, version }) =>
      `${screenName(id)}@${screenName(key)}=${screenText(version, VERIFY_DISPLAY_MAX)}`),
  }));
  const others = cut.units.filter(unit => !asked.includes(unit.id)).map(unit => unit.id);
  const reply: ReplyRound = {
    code: `r-${reviewHash.slice(0, ROUND_CODE_DIGITS)}`, units,
    extra: new Set([...extra, ...(cut.evidenceFiles?.files ?? []).map(({ id }) => id)]),
    ...(cut.evidenceFiles?.files.length && { repositoryFiles: true }),
    evidence: new Set([...evidence.entries.map(({ id }) => id), ...(evidence.images ?? []).map(({ path }) => path)]),
    ...(cut.markdown ? { markdown: true, ranges: review.evidence.ranges, lineCount: review.content.toString('utf8').split(/\r?\n/).length }
      : { markdown: false, other: new Map(others.map((unit, index) => [`o${index + 1}`, unit])) }),
  };
  const finalProblem = final && (reduced.final ? 'the file has had its final round' : !needsDecision.length && 'no unit needs a decision');
  return { ...round, reviewHash, changed, pending, finalProblem, reply, deferred, deferrable };
}

export type PlannedRound = ReturnType<typeof planRound>;

function unitsToDefer(prepared: ReturnType<typeof prepareRound>, asked: readonly string[]): string[] {
  const { review } = prepared;
  if (!acceptsParts(review.snapshot.file, prepared)) return [];
  const grown = asked.filter(name => review.reduced.units.get(name)?.inheritedListGrew);
  return grown.length < asked.length ? grown : [];
}

export function* changedRoundCandidates(prepared: ReturnType<typeof prepareRound>, ordinary: PlannedRound) {
  yield ordinary;
  const { attempt, extra } = ordinary;
  if (ordinary.deferrable.length) yield planRound(prepared, { attempt, changed: true, defer: true, extra });
  if (prepared.review.cut.evidenceFiles) yield planRound(prepared, { attempt, extra });
}

type RoundHashInput = {
  file: string;
  draftHash: string;
  reviewer: string | null;
  attempt: number;
  mode: 'vault' | 'packet';
  final: boolean;
  asked: string[];
  kept: ReadonlyMap<string, { hash: string; evidence: EvidencePrints }>;
  needsDecision: string[];
  scripts: string[];
  extra: string[];
  evidence: Evidence;
  entryPrints: readonly (readonly [string, string | null])[];
  unitEvidence: ReadonlyMap<string, EvidencePrints>;
  excerpts: ReadonlyMap<string, string>;
  compare?: ReadonlyMap<string, readonly { id: string; claim: string; verdict: string }[]>;
  pins: ReadonlyMap<string, (GatePin & { evidence: string | null })[]>;
};

export function roundHash(round: RoundHashInput): string {
  const { file, draftHash, reviewer, attempt, mode, final, asked, kept, needsDecision, scripts,
    extra, evidence, entryPrints, unitEvidence, excerpts, pins } = round;
  const judgedEvidence = [...unitEvidence].filter(([name]) => asked.includes(name) || needsDecision.includes(name))
    .map(([name, { entries, uncovered }]) => [name, entries, uncovered]);
  return contentHash(JSON.stringify([
    ROW_FORMAT, file, draftHash, reviewer,
    attempt,
    mode, final,
    asked, [...kept].map(([name, unit]) => [name, unit.hash, unit.evidence]), needsDecision, scripts,
    extra, evidence.uncovered, entryPrints, judgedEvidence,
    [...excerpts], [...pins],
    // The prompt displays the verdict, but keep the original hash input for existing rounds.
    ...(round.compare?.size ? [[...round.compare].map(([name, findings]) =>
      [name, findings.map(({ id, claim }) => ({ id, claim }))])] : []),
  ]));
}
