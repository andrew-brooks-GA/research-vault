// Replay approvals, support and findings against a supplied draft and evidence snapshot.
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIM_VERDICTS, FAIL_AS_SENT, FINDING_ID_SOURCE, MERIT, PASS, ROUND_LIMIT, ROW_FORMAT } from './gate-contract.ts';
import { contentApproval, endedUnits, isPassingRow, legacyGateDecision, passing, pinFreshness, readPinRecords, versionVerification } from './gate-decision.ts';
import type { pinProblem } from './codelinks.ts';
import type { GateDecision, GateSnapshot } from './gate-decision.ts';
import { contentHash } from './gate-format.ts';
import type { GateCut, GatePin, GateUnit } from './gate-contract.ts';
import { screenText } from './screen.ts';
import { isRecord } from './unknowns.ts';

type Row = Readonly<Record<string, unknown>>;
type EntryPrint = Readonly<{ id: string; print: string | null }>;
export type EvidencePrints = Readonly<{
  entries: readonly EntryPrint[];
  uncovered: readonly string[];
  pins: readonly Readonly<GatePin & { evidence: string | null }>[];
}>;

type GateStateInput = Omit<GateSnapshot, 'units'> & Readonly<{
  cut: GateCut;
  reviewer: string | null;
  entryPrints: ReadonlyMap<string, string | null>;
  basis: ReadonlyMap<string, string>;
  evidence: (unit: string, extra: readonly string[]) => EvidencePrints;
}>;

type Judgment = { row: Row; hash: string; evidence: EvidencePrints };
type Finding = {
  id: string;
  unit: string;
  verdict: (typeof CLAIM_VERDICTS)[number];
  claim: string;
  fix: string;
};
type OpenFinding = { finding: Finding; judgment: Judgment | undefined };
type Approval = { row: Row; order: number };
type History = {
  approvals: Map<string, Approval[]>;
  support: Judgment | undefined;
  inheritedFindings: ReadonlyMap<string, OpenFinding>;
  findings: Map<string, OpenFinding>;
  failedRounds: number;
  lastFinding: number;
};
type UnitState = {
  approval: Row | undefined;
  support: Judgment | undefined;
  findings: (Finding & { unchanged: boolean })[];
  failedRounds: number;
  needs: 'nothing' | 'controller' | 'decision' | 'review';
};

const noFindings: ReadonlyMap<string, OpenFinding> = new Map();
const blankHistory = (inheritedFindings = noFindings, failedRounds = 0, lastFinding = -1): History => ({
  approvals: new Map(), support: undefined, inheritedFindings, findings: new Map(), failedRounds, lastFinding,
});

function combinedFindings(histories: readonly History[]) {
  const findings = new Map<string, OpenFinding>();
  let start = 0;
  while (start < histories.length) {
    const inherited = histories[start]?.inheritedFindings ?? noFindings;
    let end = start + 1;
    while (histories[end]?.inheritedFindings === inherited) end += 1;
    for (const [id, finding] of inherited) findings.set(id, finding);
    // Each history's inherited entries overwrite earlier versions of those IDs.
    // Across consecutive histories sharing a base, only the last override can stand.
    for (let i = start; i < end; i += 1) {
      for (const [id, finding] of histories[i]?.findings ?? noFindings) {
        if (i + 1 === end || !inherited.has(id)) findings.set(id, finding);
      }
    }
    start = end;
  }
  return findings;
}

function* openFindings(history: History) {
  for (const [id, inherited] of history.inheritedFindings) yield history.findings.get(id) ?? inherited;
  for (const [id, finding] of history.findings) {
    if (!history.inheritedFindings.has(id)) yield finding;
  }
}

function closeFindings(history: History) {
  history.inheritedFindings = noFindings;
  history.findings.clear();
}
const strings = (value: unknown): string[] => Array.isArray(value) ?
  value.filter((item: unknown): item is string => typeof item === 'string') : [];
const hashList = (value: unknown) => new Map(isRecord(value) ?
  Object.entries(value).flatMap(([name, hash]) => typeof hash === 'string' ? [[name, hash]] : []) : []);

const FINDING_ID = new RegExp(`^${FINDING_ID_SOURCE}$`);

function readFinding(value: unknown): Finding | undefined {
  if (!isRecord(value)) return undefined;
  const { id, unit, claim, fix } = value;
  const verdict = CLAIM_VERDICTS.find(candidate => candidate === value.verdict);
  if (typeof id === 'string' && FINDING_ID.test(id) && typeof unit === 'string' && typeof claim === 'string' &&
      typeof fix === 'string' && verdict) return { id, unit, claim: screenText(claim), fix: screenText(fix), verdict };
  return undefined;
}

function readJudgment(row: Row, name: string): Judgment | undefined {
  const held = isRecord(row.judged) && Object.hasOwn(row.judged, name) ? row.judged[name] : undefined;
  if (!isRecord(held) || typeof held.hash !== 'string' || !Array.isArray(held.entries) ||
      !Array.isArray(held.uncovered) || !Array.isArray(held.pins)) return undefined;
  const entries = held.entries.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.id === 'string' && typeof entry.print === 'string'
      ? [{ id: entry.id, print: entry.print }] : []);
  const uncovered = strings(held.uncovered);
  const pins = readPinRecords(held.pins);
  if (entries.length !== held.entries.length || uncovered.length !== held.uncovered.length ||
      pins.length !== held.pins.length) return undefined;
  return { row, hash: held.hash, evidence: { entries, uncovered, pins } };
}

function samePins(present: EvidencePrints['pins'], judged: EvidencePrints['pins']): boolean {
  return present.length === judged.length && present.every(pin => judged.some(held =>
    held.id === pin.id && held.key === pin.key && held.version === pin.version && held.evidence === pin.evidence));
}

function sameEvidence(present: EvidencePrints, judged: EvidencePrints, exact: boolean): boolean {
  if (exact && (present.entries.length !== judged.entries.length || present.uncovered.length !== judged.uncovered.length)) return false;
  const prints = new Map(judged.entries.map(entry => [entry.id, entry.print]));
  return present.entries.every(entry => entry.print !== null && prints.get(entry.id) === entry.print) &&
    present.uncovered.every(value => judged.uncovered.includes(value)) && samePins(present.pins, judged.pins);
}

function continuingSupport(input: GateStateInput, name: string, hash: string, support: Judgment | undefined) {
  if (!support || support.row.reviewer !== input.reviewer || support.hash !== hash) return undefined;
  if (support.evidence.entries.some(({ id, print }) => input.entryPrints.get(id) !== print || input.excerptPrints.get(id) === null)) return undefined;
  return sameEvidence(input.evidence(name, strings(support.row.extra)), support.evidence, false) ? support : undefined;
}

function matchesByHashAndName(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>) {
  const matches = new Map<string, string>();
  const used = new Set<string>();
  for (const [name, hash] of after) {
    if (before.get(name) !== hash) continue;
    matches.set(name, name);
    used.add(name);
  }
  const byHash = Map.groupBy([...before].filter(([name]) => !used.has(name)).reverse(), ([, hash]) => hash);
  for (const [name, hash] of after) {
    if (matches.has(name)) continue;
    const previous = byHash.get(hash)?.pop()?.[0];
    if (previous !== undefined) {
      matches.set(name, previous);
      used.add(previous);
    }
  }
  for (const name of after.keys()) {
    if (!matches.has(name) && before.has(name) && !used.has(name)) matches.set(name, name);
  }
  return matches;
}

// Identify gaps by the two matches that bound them. A moved or inserted neighbour can change that pair.
function gaps(names: Iterable<string>, survivors: ReadonlyMap<string, string>) {
  const result = new Map<string, string[]>();
  let left: string | null = null;
  let missing: string[] = [];
  for (const name of names) {
    const right = survivors.get(name);
    if (right === undefined) {
      missing.push(name);
      continue;
    }
    if (missing.length) result.set(JSON.stringify([left, right]), missing);
    left = right;
    missing = [];
  }
  if (missing.length) result.set(JSON.stringify([left, null]), missing);
  return result;
}

function continueHistory(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, histories: ReadonlyMap<string, History>) {
  const matches = matchesByHashAndName(before, after);
  const next = new Map<string, History>();
  for (const [name, previous] of matches) next.set(name, histories.get(previous) ?? blankHistory());
  const oldGaps = gaps(before.keys(), new Map([...matches.values()].map(name => [name, name])));
  for (const [place, names] of gaps(after.keys(), matches)) {
    const vanished = (oldGaps.get(place) ?? []).flatMap(name => histories.get(name) ?? []);
    const inherited = combinedFindings(vanished);
    let failedRounds = 0;
    let lastFinding = -1;
    for (const previous of vanished) {
      failedRounds = Math.max(failedRounds, previous.failedRounds);
      lastFinding = Math.max(lastFinding, previous.lastFinding);
    }
    for (const name of names) next.set(name, blankHistory(inherited, failedRounds, lastFinding));
  }
  return next;
}

function markdownCoverage(input: GateStateInput, row: Row) {
  const old = hashList(row.units);
  const units = input.cut.units;
  if (row.sha256 === input.sha256) {
    const whole = row.units === undefined || (old.size === 1 && old.has('all'));
    return units.filter(({ id }) => whole || old.has(id));
  }

  const sections = units.filter(unit => unit.id === unit.earlier?.section).map(unit => unit.id);
  const oldSections = [...old.keys()].filter(name => name.startsWith('sec:') && !name.includes('/'));
  const oldPositions = new Map(oldSections.map((name, index) => [name, index]));
  const positions = new Map(sections.map((name, index) => [name, index]));
  const earlier = new Map(units.flatMap(unit => unit.earlier ? [[unit.id, contentHash(unit.earlier.hashInput)]] : []));
  return units.filter(({ id, earlier: context }) => {
    if (!context) return false;
    const { section, enclosing, tables } = context;
    const basis = input.basis.get(id);
    if (basis === 'whole-draft' || (basis === 'section' && input.basis.get(section) === 'whole-draft')) return false;
    if (section !== id && tables !== 1) return false;
    const chain = [...enclosing, section];
    const agrees = (name: string) => old.has(name) && old.get(name) === earlier.get(name);
    if (!agrees(id) || !chain.every(agrees)) return false;
    const indices = chain.map(name => oldPositions.get(name) ?? -1);
    if (indices.some((index, offset) => index <= (indices[offset - 1] ?? -1))) return false;
    const parent = enclosing.at(-1) ?? '';
    const between = new Set(sections.slice((positions.get(parent) ?? -1) + 1, positions.get(section)));
    return oldSections.slice((oldPositions.get(parent) ?? -1) + 1, oldPositions.get(section))
      .every(name => between.has(name));
  });
}

function oldCoverage(input: GateStateInput, row: Row, ended: ReadonlyMap<string, string[]>, units: GateSnapshot['units']) {
  if (input.cut.markdown) return markdownCoverage(input, row).filter(unit => !ended.has('all') && !ended.has(unit.id));
  const whole = row.sha256 === input.sha256 && !ended.size && input.acceptsLegacyWholePass &&
    isRecord(row.units) && Object.keys(row.units).join() === 'all';
  const recorded: [string, unknown][] = isRecord(row.units) || Array.isArray(row.units) ? Object.entries(row.units) : [];
  const covered = new Set(recorded.filter(([id]) => !ended.has(id)).map(([, hash]) => hash));
  return units.filter(({ hash }) => whole || covered.has(hash));
}

function clearFindings(history: History) {
  history.failedRounds = 0;
  closeFindings(history);
}

function verdictForUnit(approval: Approval | undefined, legacy: Approval | undefined, history: History) {
  if (legacy && legacy.order > history.lastFinding && (!approval || approval.order < legacy.order)) return legacy.row;
  return approval?.row;
}

function pinsRecorded(input: GateStateInput, unit: Pick<GateUnit, 'id' | 'pins'>, row: Row | undefined) {
  if (!unit.pins?.length) return true;
  const records = isRecord(row?.pins) && Object.hasOwn(row.pins, unit.id) ? readPinRecords(row.pins[unit.id]) : [];
  return unit.pins.every(pin => records.some(record => record.id === pin.id && record.key === pin.key &&
    record.version === pin.version && record.evidence === input.pinEvidence.get(pin.id)));
}

function unitNeeds(unit: Pick<GateUnit, 'id'> & { shipped: boolean }, approved: boolean, final: boolean, history: History, support: Judgment | undefined): UnitState['needs'] {
  if (unit.shipped || approved) return 'nothing';
  if (unit.id.startsWith('script:')) return 'controller';
  if (final || history.failedRounds >= ROUND_LIMIT) return 'decision';
  if (support && !history.findings.size && !history.inheritedFindings.size) return 'nothing';
  return 'review';
}

export function reduceGate(input: GateStateInput) {
  const current = input.cut.units.map(unit => ({
    ...unit, hash: contentHash(unit.hashInput), shipped: unit.shipped === true,
  }));
  const hashes = new Map(current.map(({ id, hash }) => [id, hash]));
  const legacy = new Map<string, Approval>();
  const legacyRows: { row: Row; order: number; ended: ReadonlyMap<string, string[]> }[] = [];
  let previous = hashes;
  let histories = new Map(current.map(({ id }) => [id, blankHistory()]));
  const endedApprovals = new Map<string, Set<string>>();
  let reviewerChanged = false;
  let final = false;

  for (const [order, row] of input.rows.entries()) {
    if (row.file !== input.file || (row.event !== CLAIMS_EVENT && row.event !== CLAIMS_PROVISIONAL)) continue;
    const pass = row.event === CLAIMS_EVENT && passing(row.verdict);
    const installed = pass && isPassingRow(row, input.file, input.reviewerHashes) &&
      (row.format !== ROW_FORMAT || typeof row.reviewer === 'string');
    if (pass && row.format === ROW_FORMAT && typeof row.reviewer === 'string' &&
        !input.reviewerHashes.includes(row.reviewer)) reviewerChanged = true;
    const ended = installed ? endedUnits(row, id => input.excerptPrints.get(id)) : new Map<string, string[]>();
    if (row.format !== ROW_FORMAT) {
      if (!pass || (row.format !== undefined && row.format !== 1)) continue;
      // A legacy map can omit units. It supplies coverage, never a draft list for continuity.
      if (installed) legacyRows.push({ row, order, ended });
      const related = matchesByHashAndName(previous, hashes);
      for (const { id } of oldCoverage(input, row, new Map(), current)) {
        const history = histories.get(related.get(id) ?? '');
        if (history) clearFindings(history);
      }
      if (installed) {
        for (const { id } of oldCoverage(input, row, ended, current)) legacy.set(id, { row, order });
      }
      final = false;
      continue;
    }
    if (!pass && row.event !== CLAIMS_PROVISIONAL && row.verdict !== FAIL_AS_SENT) continue;

    const listed = hashList(row.units);
    // A row without a list gives no evidence of a changed draft.
    if (listed.size) {
      histories = continueHistory(previous, listed, histories);
      previous = listed;
    }
    if (row.final === true) final = true;
    if (pass) {
      final = false;
      for (const name of strings(row.covers)) {
        const hash = previous.get(name), history = histories.get(name);
        if (hash === undefined || !history || !listed.has(name)) continue;
        clearFindings(history);
        const fallen = ended.get(name);
        if (fallen && hashes.get(name) === hash) {
          const ids = endedApprovals.get(name) ?? new Set<string>();
          for (const id of fallen) ids.add(id);
          endedApprovals.set(name, ids);
        }
        if (installed && !fallen) {
          const standing = history.approvals.get(hash);
          if (standing) standing.push({ row, order });
          else history.approvals.set(hash, [{ row, order }]);
        }
      }
      continue;
    }

    const judged = isRecord(row.judged) ? row.judged : {};
    for (const name of new Set(strings(row.asked))) {
      const history = histories.get(name);
      const value = Object.hasOwn(judged, name) ? judged[name] : undefined;
      if (history && isRecord(value) && value.state === 'failing') history.failedRounds += 1;
    }
    const judgments = new Map<string, Judgment | undefined>();
    for (const value of Array.isArray(row.findings) ? row.findings : []) {
      const finding = readFinding(value);
      if (!finding) continue;
      const history = histories.get(finding.unit);
      if (!history) continue;
      history.lastFinding = order;
      history.approvals.clear();
      history.support = undefined;
      if (!judgments.has(finding.unit)) judgments.set(finding.unit, readJudgment(row, finding.unit));
      history.findings.set(finding.id, { finding, judgment: judgments.get(finding.unit) });
    }
    for (const [name, value] of Object.entries(judged)) {
      const history = histories.get(name);
      if (!history || !isRecord(value) || value.state !== 'answered') continue;
      closeFindings(history);
      if (row.mode !== 'packet') history.support = readJudgment(row, name);
    }
  }

  const snapshot = { ...input, units: current, rows: legacyRows.map(({ row }) => row) };
  const legacyDecision = input.cut.markdown ? undefined : contentApproval(snapshot, legacyRows);
  const legacyPending = new Set(legacyDecision?.pending);
  const unrecorded = new Set(versionVerification(snapshot, legacyRows).map(pin => pin.unit));
  const present = continueHistory(previous, hashes, histories);
  const units = new Map<string, UnitState>();
  for (const unit of current) {
    const { id, hash } = unit;
    const history = present.get(id) ?? blankHistory();
    const legacyApproval = legacyPending.has(id) ? undefined : legacy.get(id);
    const standing = history.approvals.get(hash) ?? [];
    const approval = verdictForUnit(standing.at(-1), legacyApproval, history);
    const support = continuingSupport(input, id, hash, history.support);
    const unchanged = new Map<Judgment, boolean>();
    const findings = Array.from(openFindings(history), ({ finding, judgment }) => {
      if (judgment?.hash !== hash) return { ...finding, unchanged: false };
      const same = unchanged.get(judgment) ??
        sameEvidence(input.evidence(id, strings(judgment.row.extra)), judgment.evidence, true);
      unchanged.set(judgment, same);
      return { ...finding, unchanged: same };
    });
    const legacyRecorded = history.lastFinding < 0 ? !unrecorded.has(id) :
      legacyApproval !== undefined && legacyApproval.order > history.lastFinding && pinsRecorded(input, unit, legacyApproval.row);
    const recorded = legacyRecorded || standing.some(({ row }) => pinsRecorded(input, unit, row));
    const needs = unitNeeds(unit, approval !== undefined && recorded, final, history, support);
    units.set(id, { approval, support, findings, failedRounds: history.failedRounds, needs });
  }

  const approvals = new Set([...units.values()].flatMap(unit => unit.approval ? [unit.approval] : []));
  const allApproved = current.every(({ id, shipped }) => shipped || units.get(id)?.approval !== undefined);
  // The legacy exact-file rule includes rows that omit lesson rest. A subsequent finding
  // defeats that fallback until a later exact row or complete per-unit coverage.
  const exact = passing(legacyDecision?.verdict)
    ? legacyRows.findLast(({ row, ended }) => row.sha256 === input.sha256 && !ended.size) : undefined;
  const exactLegacy = exact && [...present.values()].every(history => history.lastFinding < exact.order) ? exact.row : undefined;
  const legacyOnly = [...present.values()].every(history => history.lastFinding < 0) &&
    [...approvals].every(row => row.format !== ROW_FORMAT);
  if (exactLegacy && (!allApproved || legacyOnly)) approvals.add(exactLegacy);
  const manual = [...approvals].some(row => row.manual === true);
  const verdict = legacyOnly && legacyDecision?.verdict ? String(legacyDecision.verdict) :
    (allApproved || exactLegacy) && approvals.size ?
      ([...approvals].some(row => row.verdict === MERIT) ? MERIT : PASS) +
        (approvals.size > 1 ? ' (by unit)' : '') : null;
  return { units, final, verdict: verdict && manual ? `${verdict} (manual)` : verdict, manual, reviewerChanged, endedApprovals };
}

export function gateDecision(snapshot: GateSnapshot, input: GateStateInput, compare: typeof pinProblem) {
  const reduced = reduceGate(input);
  const legacy = legacyGateDecision({ ...snapshot, rows: snapshot.rows.filter(row => row.format !== ROW_FORMAT) }, compare);
  const pending = snapshot.units.filter(({ id, shipped }) => !shipped && !reduced.units.get(id)?.approval).map(({ id }) => id);
  const freshness = pinFreshness(snapshot, compare);
  const verification = versionVerification(snapshot);
  const ended = [...new Set([...(legacy.approval.ended ?? []), ...pending.flatMap(unit => [...(reduced.endedApprovals.get(unit) ?? [])])])];
  const approval: GateDecision['approval'] = {
    verdict: reduced.verdict,
    pending,
    units: pending,
    ts: [...reduced.units.values()].findLast(unit => unit.approval)?.approval?.ts ?? legacy.approval.ts,
    ...(!reduced.verdict && (reduced.reviewerChanged || legacy.approval.reviewerChanged) && { reviewerChanged: true }),
    ...(!reduced.verdict && ended.length && { ended }),
  };
  const verdict = freshness.length || verification.length ? null : reduced.verdict;
  const units = [...new Set([...pending, ...verification.map(pin => pin.unit)])];
  return { reduced, decision: { approval, freshness, verification, verdict, units } };
}
