// What a failed claims round still settles: the units whose every row in the reviewer's table is supported keep that,
// so the next round is asked only about the rest. It narrows the reviewer's worklist and nothing else: gate status,
// gate staged, publish, serve, export and a protected run read passing rows only, and never this.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ID_RE } from './citations.ts';
import { excerptPrints, excerptProblem, isExcerpt } from './excerpt.ts';
import type { ExcerptPrints } from './excerpt.ts';
import { CLAIMS_EVENT, FAIL_AS_SENT } from './gate-contract.ts';
import { contentHash } from './gate-format.ts';
import { installedReviewerHashes, ledgerRows, PACKET_EVENT, reviewerHash } from './gate-ledger.ts';
import { isRepeated, readReply } from './gate-reply.ts';
import { readPinRecords, endedUnits, isPassingRow } from './gate-decision.ts';
import type { CodeContext, GateDecision, PinRecord, UnitExcerpts, UnitPins } from './gate-decision.ts';
import type { CodeLanguage, DraftState, GateCut, GatePin, GateUnit } from './gate-format.ts';
import type { Evidence, EvidenceOptions, UnitEvidence } from './gate-evidence.ts';
import { pinEvidencePrints } from './pin-evidence.ts';
import type { PinEvidencePrints } from './pin-evidence.ts';
import { isRecord } from './unknowns.ts';

type Gate = {
  changedUnits: (root: string, file: string, options: { vaultPath: string }) => string[];
  draftCut: (content: Buffer, page: string, language: CodeLanguage) => GateCut;
  draftReview: (root: string, file: string, options: { code: CodeContext; vaultPath: string }, print: PinEvidencePrints) =>
    { content: Buffer; cut: GateCut; decision: GateDecision; state: DraftState };
  draftState: (root: string, file: string) => DraftState;
  evidenceFor: (file: string, vaultPath: string, options: EvidenceOptions) => Evidence;
  ledgerKey: (root: string, file: string) => string;
  passedWith: (root: string, file: string, unit: string, hash: string, print: ExcerptPrints) => Record<string, string>;
  unitEvidence: (file: string, vaultPath: string, now: Date) => UnitEvidence;
  workingCodeContext: (root: string, file: string) => CodeContext | null;
};

type LedgerRow = ReturnType<typeof ledgerRows>[number];
// What a row says of the round behind it (gate-round.ts): the units the reviewer was asked about, those of them whose
// support a failed round keeps, and, on a row recorded after a narrowed round, the units it was not asked about.
export type KeptSupport = { hash: string; evidence: Record<string, string> };
// `excerpts`, on a passing row, holds for each unit the excerpts on the evidence list it was judged with, each with the
// hash of its text (gate-round.ts); a row in which it has another form does not count.
export type RoundFields = {
  asked?: string[]; supported?: Record<string, KeptSupport>; kept?: string[]; excerpts?: UnitExcerpts; pins?: UnitPins;
};

type Kept = Record<string, KeptSupport>;
// What `gate evidence --changed` asks a reviewer about, and the units left out because a failed round keeps them.
export type Worklist = { changed: string[]; kept: Kept };
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextRecord = (value: unknown): value is Record<string, string> => isRecord(value) && Object.values(value).every(isText);
const keptOf = (value: unknown): KeptSupport | null =>
  isRecord(value) && isText(value.hash) && isTextRecord(value.evidence) ? { hash: value.hash, evidence: value.evidence } : null;

// The support the failed rounds of a file keep, the latest round deciding for each unit it was asked about. A failed
// row that does not say what was asked (recorded without the reply) ends all of it. Rows of another reviewer, and rows
// that name none, give nothing.
function recordedSupport(rows: readonly LedgerRow[], file: string, reviewer: string): Map<string, KeptSupport> {
  const support = new Map<string, KeptSupport>();
  for (const row of rows) {
    if (row.event !== CLAIMS_EVENT || row.file !== file || row.verdict !== FAIL_AS_SENT) continue;
    if (!Array.isArray(row.asked)) { support.clear(); continue; }
    for (const unit of row.asked) support.delete(String(unit));
    if (row.reviewer !== reviewer || !isRecord(row.supported)) continue;
    for (const [unit, value] of Object.entries(row.supported)) {
      const kept = keptOf(value);
      if (kept) support.set(unit, kept);
    }
  }
  return support;
}

// Whether the evidence a unit was judged on stands: each entry has the bytes and the freshness it had, and a unit with
// a list of its own (a section, a table row, a step) cites none beside them.
function evidenceStands(unit: string, { evidence }: KeptSupport, vault: UnitEvidence): boolean {
  const now = vault.list([unit]);
  return (!vault.ranges.length || (!now.uncovered.length && now.ids.every((id: string) => Object.hasOwn(evidence, id))))
    && Object.entries(evidence).every(([id, print]: [string, string]) => vault.fingerprint(id) === print);
}

// The units no passing row covers, less those a failed round keeps. With nothing left to ask, all of them are asked:
// a pass always comes from a round that reviewed something.
export function worklist(gate: Gate, repoRoot: string, filePath: string, vaultPath: string, now: Date): Worklist {
  const pending = gate.changedUnits(repoRoot, filePath, { vaultPath });
  const reviewer = reviewerHash();
  const support = reviewer ? recordedSupport(ledgerRows(repoRoot), gate.ledgerKey(repoRoot, filePath), reviewer) : new Map<string, KeptSupport>();
  const { units } = gate.draftState(repoRoot, filePath);
  const candidates = [...support].filter(([unit, { hash }]: [string, KeptSupport]) => pending.includes(unit) && units[unit] === hash && !isRepeated(unit, Object.keys(units)));
  if (!candidates.length) return { changed: pending, kept: {} };
  const vault = gate.unitEvidence(resolve(repoRoot, filePath), vaultPath, now);
  const kept: Kept = Object.fromEntries(candidates.filter(([unit, value]: [string, KeptSupport]) => evidenceStands(unit, value, vault)));
  const changed = pending.filter((unit: string) => !Object.hasOwn(kept, unit));
  return changed.length ? { changed, kept } : { changed: pending, kept: {} };
}

// The review hash of a round that left units out holds them and their evidence too, so a verdict is recorded with it
// only while they still stand. That of a round with excerpts on its list holds them and the units asked about, so
// that a verdict is recorded for the excerpts the reviewer read and the units it read them for. Pins bind their
// current evidence to that hash.
export function roundHash(reviewHash: string, { asked, kept, excerpts, pins }: Round): string {
  const previous = Object.keys(excerpts).length ? contentHash(JSON.stringify([reviewHash, kept, excerpts, asked]))
    : Object.keys(kept).length ? contentHash(JSON.stringify([reviewHash, kept])) : reviewHash;
  return pins.length ? contentHash(JSON.stringify([previous, pins])) : previous;
}

// What identifies one dispatch on the whole evidence: the draft, the units asked about, the evidence list with each
// entry as it stood, the extra ids and the reviewer.
export function dispatchHash(file: string, reviewHash: string, changed: readonly string[], extra: readonly string[], vault: UnitEvidence): string {
  const { ids, uncovered } = vault.list(changed, extra);
  return contentHash(JSON.stringify([file, reviewHash, reviewerHash(), changed, [...new Set(extra)].sort(), uncovered, ids.map((id: string) => [id, vault.fingerprint(id)])]));
}

// What a row of a failed round stores of the reviewer's reply. The evidence kept with a unit is every entry on its own
// list, the extra ids, and every listed entry its rows name; when a row names no listed entry in full, it is the
// round's whole list. A unit whose rows name an entry that was not on the list keeps nothing. A unit a finding names
// is decided by this round too, though it was not asked about. A reply that cannot be read says nothing of what was
// asked, so its row ends the support of earlier rounds (recordedSupport).
export function roundFields(gate: Gate, repoRoot: string, filePath: string, reply: string, changed: readonly string[], extra: readonly string[], vault: UnitEvidence): RoundFields & { problem?: string } {
  const { units, sha256 } = gate.draftState(repoRoot, filePath);
  // By content and not by file: a copy or a renamed draft has the packet's round too.
  if (ledgerRows(repoRoot).some((row: LedgerRow) => row.event === PACKET_EVENT && row.sha256 === sha256)) return { problem: 'an evidence packet was made for this content, and a round on a packet keeps nothing' };
  const read = readReply(reply, changed, Object.keys(units), vault.ranges);
  if ('problem' in read) return { problem: read.problem };
  const whole = vault.list(changed, extra).ids;
  const supported: Kept = {};
  for (const unit of read.supported) {
    const hash = units[unit];
    const own = vault.list([unit], extra);
    const cited = read.rows.filter((row) => row.units.includes(unit)).map(({ evidence }): string[] => evidence.match(ID_RE) ?? []);
    if (hash === undefined || own.uncovered.length || !whole.length || cited.flat().some((id: string) => !whole.includes(id))) continue;
    const ids = cited.every((named: string[]) => named.length > 0) ? [...own.ids, ...cited.flat()] : [...own.ids, ...whole];
    const evidence: Record<string, string> = {};
    for (const id of [...new Set(ids)].sort()) evidence[id] = vault.fingerprint(id) ?? '';
    supported[unit] = { hash, evidence };
  }
  return { asked: [...new Set([...changed, ...read.doubted])], supported, ...(!Object.keys(supported).length && { problem: 'no unit has rows that are all supported on listed evidence' }) };
}

// One round as `gate evidence` lists it: the units asked about (those of the worklist with --changed, else every unit),
// the units left out with what a failed round kept, the excerpts on its list, and the pins of the units asked about.
type RoundPins = { unit: string; pins: (GatePin & { evidence: string | null })[] }[];
export type Round = { asked: string[]; kept: Kept; excerpts: Record<string, string>; pins: RoundPins };

function roundPins(cutUnits: readonly GateUnit[], print: PinEvidencePrints, asked?: readonly string[]): RoundPins {
  const units = new Map(cutUnits.map(({ id, pins }) => [id, pins]));
  const selected = asked ?? [...units.keys()];
  return selected.flatMap((unit) => {
    const pins = units.get(unit);
    return pins?.length ? [{ unit, pins: pins.map(pin => ({ ...pin, evidence: print(pin.id) })) }] : [];
  });
}

export function prepareRound(gate: Gate, repoRoot: string, filePath: string, vaultPath: string, now: Date, printPin = pinEvidencePrints(vaultPath)) {
  const abs = resolve(repoRoot, filePath);
  const code = gate.workingCodeContext(repoRoot, abs);
  const review = code && gate.draftReview(repoRoot, abs, { code, vaultPath }, printPin);
  const state = review ? review.state : gate.draftState(repoRoot, abs);
  const print = excerptPrints(vaultPath);
  let codeEvidence: Evidence | undefined;
  function read(narrowed: boolean, extra: readonly string[] = []) {
    const { changed, kept }: Worklist = !narrowed ? { changed: Object.keys(state.units), kept: {} }
      : review ? { changed: review.decision.units, kept: {} } : worklist(gate, repoRoot, abs, vaultPath, now);
    const options = { extra, changed: narrowed ? changed : null, code, now,
      content: review?.content, decision: review?.decision };
    // Code citations are the same for a narrowed round and a whole-draft round.
    const evidence = code && !extra.length
      ? codeEvidence ??= gate.evidenceFor(abs, vaultPath, options)
      : gate.evidenceFor(abs, vaultPath, options);
    const pins = review ? roundPins(review.cut.units, printPin, changed) : [];
    const round: Round = { asked: changed, kept, excerpts: Object.fromEntries(evidence.entries
      .filter(({ excerptOf }) => excerptOf).map(({ id }) => [id, print(id) ?? ''])), pins };
    return { evidence, round };
  }
  return { state, code, read };
}

export function roundOf(gate: Gate, repoRoot: string, filePath: string, vaultPath: string, now: Date, narrowed: boolean, printPin?: PinEvidencePrints): Round {
  return prepareRound(gate, repoRoot, filePath, vaultPath, now, printPin).read(narrowed).round;
}

// The excerpts each unit's passing verdict rests on, for the row that records it: those on the list of this round for
// the units it was asked about, those among the evidence a failed round kept for the units left out of it, and for the
// rest those of the row that passed them. `problem` names one that does not stand: no verdict can rest on it.
export function verdictExcerpts(gate: Gate, repoRoot: string, filePath: string, vaultPath: string, { asked, kept, excerpts }: Round): { excerpts?: UnitExcerpts; problem?: string } {
  const print = excerptPrints(vaultPath);
  const held: UnitExcerpts = {};
  for (const [unit, hash] of Object.entries(gate.draftState(repoRoot, filePath).units)) {
    const support = Object.hasOwn(kept, unit) ? kept[unit] : undefined;
    const own = asked.includes(unit) ? excerpts
      : support ? Object.fromEntries(Object.keys(support.evidence).filter((id: string) => isExcerpt(vaultPath, id)).map((id: string) => [id, print(id) ?? '']))
        : gate.passedWith(repoRoot, filePath, unit, hash, print);
    if (Object.keys(own).length) held[unit] = own;
  }
  for (const id of new Set([...Object.keys(excerpts), ...Object.values(held).flatMap((own: Record<string, string>) => Object.keys(own))])) {
    const problem = excerptProblem(vaultPath, id);
    if (problem) return { problem: `the excerpt ${id} does not stand: ${problem}` };
  }
  return Object.keys(held).length ? { excerpts: held } : {};
}

// A manual verdict confirms the current prints. A reviewed verdict confirms the prints bound to its round,
// and takes the pins of each unit left out from the latest standing row that covers its hash.
export function verdictPins(gate: Gate, repoRoot: string, filePath: string, vaultPath: string, {
  reviewed, manualLanguage, printPin,
}: { reviewed: Round; manualLanguage: CodeLanguage | null; printPin: PinEvidencePrints }): UnitPins | undefined {
  const abs = resolve(repoRoot, filePath);
  const confirmed = manualLanguage ? roundPins(gate.draftCut(readFileSync(abs), abs, manualLanguage).units, printPin) : reviewed.pins;
  const held = new Map<string, PinRecord[]>();
  for (const { unit, pins } of confirmed) {
    const items = pins.flatMap(({ id, key, version, evidence }) => evidence === null ? [] : [{ id, key, version, evidence }]);
    if (items.length) held.set(unit, items);
  }
  if (!manualLanguage) {
    const asked = new Set(reviewed.asked);
    const leftOut = Object.entries(gate.draftState(repoRoot, filePath).units).filter(([unit]) => !asked.has(unit));
    if (leftOut.length) {
      const file = gate.ledgerKey(repoRoot, filePath);
      const reviewers = installedReviewerHashes();
      const print = excerptPrints(vaultPath);
      const passingRows = ledgerRows(repoRoot).reverse().flatMap(row =>
        isPassingRow(row, file, reviewers) && isRecord(row.units)
          ? [{ units: row.units, ended: endedUnits(row, print), pins: isRecord(row.pins) ? row.pins : {} }]
          : []);
      for (const [unit, hash] of leftOut) {
        for (const { units, ended, pins } of passingRows) {
          // If the same hash occurs twice in one row, preserve the items of the unit's own key.
          const key = units[unit] === hash && !ended.has(unit) ? unit
            : Object.keys(units).find(recorded => units[recorded] === hash && !ended.has(recorded));
          if (key === undefined) continue;
          const items = readPinRecords(Object.hasOwn(pins, key) ? pins[key] : undefined);
          if (items.length) held.set(unit, items);
          break;
        }
      }
    }
  }
  return held.size ? Object.fromEntries(held) : undefined;
}
