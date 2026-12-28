// Claims decisions over a draft and the ledger as read by the gate instance.
import type { pinProblem } from './codelinks.ts';
import type { GatePin, GateUnit } from './gate-contract.ts';
import { CLAIMS_EVENT, PASSING_VERDICTS } from './gate-contract.ts';
import type { ChargeReplay } from './gate-work.ts';
import { isRecord } from './unknowns.ts';

type LedgerRow = Readonly<Record<string, unknown>>;
type SnapshotUnit = Readonly<{
  id: string;
  hash: string;
  invalidatesExactPass: GateUnit['invalidatesExactPass'];
  shipped: boolean;
  pins?: readonly Readonly<GatePin>[];
}>;

export type GateSnapshot = Readonly<{
  file: string;
  sha256: string;
  units: readonly SnapshotUnit[];
  rows: readonly LedgerRow[];
  reviewerHashes: readonly (string | null)[];
  excerptPrints: ReadonlyMap<string, string | null>;
  acceptsLegacyWholePass: boolean;
  versions: Readonly<Record<string, string | undefined>> | null;
  pinEvidence: ReadonlyMap<string, string | null>;
}>;

type ContentApproval = {
  verdict: unknown;
  ts: unknown;
  units: string[];
  pending: string[];
  reviewerChanged?: true;
  ended?: string[];
};

type UnitPin = GatePin & { unit: string };
type UnfreshPin = UnitPin & { reason: string };

export type GateDecision = {
  approval: ContentApproval;
  freshness: UnfreshPin[];
  verification: UnitPin[];
  verdict: ContentApproval['verdict'];
  units: string[];
};

export type UnitExcerpts = Record<string, Record<string, string>>;
export type PinRecord = GatePin & { evidence: string };
export type UnitPins = Record<string, PinRecord[]>;

export const isExcerptMap = (value: unknown): value is UnitExcerpts =>
  isRecord(value) && Object.values(value).every(held => isRecord(held) && Object.values(held).every(print => typeof print === 'string'));

export const passing = (verdict: unknown) => PASSING_VERDICTS.some(passingVerdict => passingVerdict === verdict);
const knownReviewer = (value: unknown, hashes: readonly (string | null)[]) => value == null || hashes.some(hash => hash === value);
const isPassingClaim = (row: LedgerRow, file: string) => row.event === CLAIMS_EVENT && row.file === file && passing(row.verdict);

// A row written before the reviewer field keeps standing. A malformed excerpt map disqualifies a row.
export const isPassingRow = (row: LedgerRow, file: string, hashes: readonly (string | null)[]) =>
  isPassingClaim(row, file) && knownReviewer(row.reviewer, hashes) && (row.excerpts === undefined || isExcerptMap(row.excerpts));

// A unit's verdict ends when an excerpt it rested on is gone, changed or superseded, or its source changed.
export function endedUnits(row: LedgerRow, print: (id: string) => string | null | undefined): Map<string, string[]> {
  const ended = new Map<string, string[]>();
  for (const [unit, held] of Object.entries(isExcerptMap(row.excerpts) ? row.excerpts : {})) {
    const fallen = Object.entries(held).filter(([id, was]) => print(id) !== was).map(([id]) => id);
    if (fallen.length) ended.set(unit, fallen);
  }
  return ended;
}

type PassingRow = { row: LedgerRow; ended: ReadonlyMap<string, string[]> };

function pendingUnitNames(snapshot: GateSnapshot, passingRows: readonly PassingRow[]): string[] {
  const covered = new Set<unknown>();
  // If a unit's own verdict ended, only a standing row of its own can cover it again.
  const standing = new Set<string>(), fallen = new Set<string>();
  const pair = (unit: string, hash: unknown) => `${unit}\0${String(hash)}`;
  for (const { row, ended } of passingRows) {
    const hashes = row.units;
    // A short page passed as one unit keeps that coverage while its bytes are the same.
    if (row.sha256 === snapshot.sha256 && !ended.size && snapshot.acceptsLegacyWholePass && isRecord(hashes) && Object.keys(hashes).join() === 'all') return [];
    // Array values in old rows can also cover a hash.
    if (isRecord(hashes) || Array.isArray(hashes)) {
      for (const [unit, coveredHash] of Object.entries<unknown>(hashes)) {
        if (ended.has(unit)) { fallen.add(pair(unit, coveredHash)); continue; }
        covered.add(coveredHash);
        standing.add(pair(unit, coveredHash));
      }
    }
  }
  const shipped = new Set(snapshot.units.filter(unit => unit.shipped).map(unit => unit.id));
  // Keep the key order of the recorded hash object, including numeric unit names.
  const hashes = Object.fromEntries(snapshot.units.map(({ id, hash }) => [id, hash]));
  const open = (id: string, hash: string) => !covered.has(hash) || (fallen.has(pair(id, hash)) && !standing.has(pair(id, hash)));
  return Object.entries(hashes).filter(([id, hash]) => open(id, hash) && !shipped.has(id)).map(([id]) => id);
}

function standingRows({ file, rows, reviewerHashes, excerptPrints }: GateSnapshot): PassingRow[] {
  return rows.filter(row => isPassingRow(row, file, reviewerHashes))
    .map(row => ({ row, ended: endedUnits(row, id => excerptPrints.get(id)) }));
}

export function contentApproval(snapshot: GateSnapshot, passingRows = standingRows(snapshot)): ContentApproval {
  const { file, sha256, rows, reviewerHashes } = snapshot;
  const hit = passingRows.findLast(({ row, ended }) => row.sha256 === sha256 && !ended.size)?.row;
  const pending = pendingUnitNames(snapshot, passingRows);
  const pendingIds = new Set(pending);
  // A dependency can invalidate the pass even when the draft's own bytes are unchanged.
  const hitUnits = hit?.units;
  if (hit && !snapshot.units.some(({ id, invalidatesExactPass }) => pendingIds.has(id) &&
    (invalidatesExactPass === 'always' || (invalidatesExactPass === 'whenPreviouslyHashed' && isRecord(hitUnits) && hitUnits[id])))) {
    return { verdict: hit.verdict, ts: hit.ts, units: [], pending };
  }
  if (pending.length) {
    const reviewerChanged = rows.some(row => isPassingClaim(row, file) && !knownReviewer(row.reviewer, reviewerHashes));
    const ended = passingRows.flatMap(held => [...held.ended].filter(([unit]) => pendingIds.has(unit)).flatMap(([, ids]) => ids));
    return { verdict: null, ts: null, units: pending, pending, ...(reviewerChanged && { reviewerChanged }), ...(ended.length && { ended: [...new Set(ended)] }) };
  }
  const last = passingRows.findLast(({ row }) => row.units)?.row;
  return { verdict: last ? `${last.verdict} (by unit)` : null, ts: last?.ts ?? null, units: [], pending };
}

export function readPinRecords(value: unknown): PinRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (!isRecord(item)) return [];
    const { id, key, version, evidence } = item;
    return typeof id === 'string' && id && typeof key === 'string' && key &&
      typeof version === 'string' && version && typeof evidence === 'string' && evidence
      ? [{ id, key, version, evidence }] : [];
  });
}

export function pinFreshness({ units, versions }: GateSnapshot, compare: typeof pinProblem): UnfreshPin[] {
  if (versions === null) return [];
  return units.flatMap(({ id: unit, pins }) => (pins ?? []).flatMap(pin => {
    const reason = compare(pin, versions);
    return reason === null ? [] : [{ unit, ...pin, reason }];
  }));
}

export function versionVerification(snapshot: GateSnapshot, passingRows = standingRows(snapshot), charge?: ChargeReplay): UnitPin[] {
  if (!snapshot.units.some(unit => unit.pins?.length)) return [];
  const recorded = new Map<unknown, PinRecord[]>();
  for (const { row, ended } of passingRows) {
    if (!isRecord(row.units) || !isRecord(row.pins)) continue;
    for (const [unit, hash] of Object.entries(row.units)) {
      if (ended.has(unit) || !Object.hasOwn(row.pins, unit)) continue;
      const items = readPinRecords(row.pins[unit]);
      if (!items.length) continue;
      const held = recorded.get(hash);
      if (held) {
        for (const item of items) held.push(item);
      } else recorded.set(hash, items);
    }
  }
  return snapshot.units.flatMap(({ id: unit, hash, pins }) => (pins ?? []).filter(({ id, key, version }) => {
    const print = snapshot.pinEvidence.get(id);
    return print == null || !recorded.get(hash)?.some(item => {
      charge?.(1);
      return item.id === id && item.key === key && item.version === version && item.evidence === print;
    });
  }).map(pin => ({ unit, ...pin })));
}

export function legacyGateDecision(snapshot: GateSnapshot, compare: typeof pinProblem, charge?: ChargeReplay): GateDecision {
  const passingRows = standingRows(snapshot);
  const approval = contentApproval(snapshot, passingRows);
  const freshness = pinFreshness(snapshot, compare);
  const verification = versionVerification(snapshot, passingRows, charge);
  const verdict = freshness.length || verification.length ? null : approval.verdict;
  const units = [...new Set([...approval.pending, ...verification.map(pin => pin.unit)])];
  return { approval, freshness, verification, verdict, units };
}
