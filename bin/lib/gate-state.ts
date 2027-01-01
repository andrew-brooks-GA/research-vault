// Replay approvals, support and findings against a supplied draft and evidence snapshot.
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIM_VERDICTS, FAIL_AS_SENT, FINDING_ID_SOURCE, MERIT, PASS, ROUND_LIMIT, ROW_FORMAT } from './gate-contract.ts';
import { citationKey } from './citations.ts';
import { contentApproval, endedUnits, isPassingRow, passing, pinFreshness, readPinRecords, versionVerification } from './gate-decision.ts';
import type { pinProblem } from './codelinks.ts';
import type { GateDecision, GateSnapshot } from './gate-decision.ts';
import { contentHash } from './gate-format.ts';
import type { GateCut, GatePin, GateUnit } from './gate-contract.ts';
import { chargeReplayRows, replayBudget, REPLAY_LIMIT, textItems } from './gate-work.ts';
import type { ChargeReplay, ReplayBudget } from './gate-work.ts';
import { screenName, screenText } from './screen.ts';
import { isRecord } from './unknowns.ts';

type Row = Readonly<Record<string, unknown>>;
type EntryPrint = Readonly<{ id: string; print: string | null }>;
export type EvidencePrints = Readonly<{
  entries: readonly EntryPrint[];
  uncovered: readonly string[];
  pins: readonly Readonly<GatePin & { evidence: string | null }>[];
}>;

type GateStateInput = GateSnapshot & Readonly<{
  cut: GateCut;
  reviewer: string | null;
  entryPrints: ReadonlyMap<string, string | null>;
  basis: ReadonlyMap<string, string>;
  evidence: (unit: string, extra: readonly string[], charge?: ChargeReplay) => EvidencePrints;
  checkDeferral?: boolean;
  supersededBasis?: (unit: string, charge: ChargeReplay) => readonly string[];
  supersededSince?: (id: string, print: string | null | undefined, charge: ChargeReplay) => boolean;
}>;

export function snapshotUnits(units: GateCut['units'], charge?: ChargeReplay): GateSnapshot['units'] {
  return units.map(({ id, hashInput, invalidatesExactPass, shipped, pins }) => {
    charge?.(textItems(hashInput));
    return { id, hash: contentHash(hashInput), invalidatesExactPass, shipped: shipped === true, ...(pins && { pins }) };
  });
}

type Judgment = { row: Row; hash: string; evidence: EvidencePrints; against: boolean; used?: readonly string[] };
type Finding = {
  id: string;
  unit: string;
  verdict: (typeof CLAIM_VERDICTS)[number];
  claim: string;
  fix: string;
  compare?: true;
};
export function findingLine({ id, unit, verdict, claim, fix }: { id: string; unit: string; verdict: string; claim: string; fix: string }): string {
  return `${id} ${screenName(unit)}: [${verdict}] ${claim} ${fix}`.trimEnd();
}

type OpenFinding = { finding: Finding; judgment: Judgment | undefined };
type Approval = { row: Row; order: number; unit: string; judgment?: Judgment };
type History = {
  recorded: Map<string, Approval[]>;
  support: Judgment | undefined;
  lastSupport: Judgment | undefined;
  lastPass: Row | undefined;
  replacedSupport: boolean;
  inheritedFindings: ReadonlyMap<string, OpenFinding>;
  findings: Map<string, OpenFinding>;
  failedRounds: number;
  inheritedJudgments: ReadonlyMap<string, readonly Judgment[]>;
  judgments: readonly Judgment[];
  final: boolean;
  lastFinding: number;
};
type UnitState = {
  approval: Row | undefined;
  support: Judgment | undefined;
  inheritedListGrew?: true;
  findings: (Finding & { unchanged: boolean })[];
  failedRounds: number;
  mayDecide: boolean;
  missingPins: readonly GatePin[];
  unreviewed: boolean;
  needs: 'nothing' | 'controller' | 'decision' | 'review';
};

const noFindings: ReadonlyMap<string, OpenFinding> = new Map();
const noJudgments: History['inheritedJudgments'] = new Map();
const blankHistory = ({
  inheritedFindings = noFindings, failedRounds = 0, lastFinding = -1, inheritedJudgments = noJudgments, judgments = [], final = false,
  replacedSupport = false,
}: Partial<History> = {}): History => ({
  recorded: new Map(), support: undefined, lastSupport: undefined, lastPass: undefined, replacedSupport,
  inheritedFindings, findings: new Map(), failedRounds, lastFinding, inheritedJudgments, judgments, final,
});

function combinedFindings(histories: readonly History[], charge: ChargeReplay) {
  const findings = new Map<string, OpenFinding>();
  let start = 0;
  while (start < histories.length) {
    const inherited = histories[start]?.inheritedFindings ?? noFindings;
    let end = start + 1;
    while (histories[end]?.inheritedFindings === inherited) end += 1;
    charge(inherited.size);
    for (const [id, finding] of inherited) findings.set(id, finding);
    // Each history's inherited entries overwrite earlier versions of those IDs.
    // Across consecutive histories sharing a base, only the last override can stand.
    for (let i = start; i < end; i += 1) {
      const overrides = histories[i]?.findings ?? noFindings;
      charge(overrides.size);
      for (const [id, finding] of overrides) {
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

function closeComparisons(history: History, charge: ChargeReplay) {
  charge(history.findings.size + history.inheritedFindings.size);
  const kept = new Map<string, OpenFinding>();
  for (const item of openFindings(history)) {
    if (!item.finding.compare) kept.set(item.finding.id, item);
  }
  history.inheritedFindings = noFindings;
  history.findings = kept;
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
      typeof fix === 'string' && verdict) return { id, unit, claim: screenText(claim), fix: screenText(fix), verdict, ...(value.compare === true && { compare: true }) };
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
  const used = strings(held.used);
  return { row, hash: held.hash, evidence: { entries, uncovered, pins }, against: held.state === 'failing' || held.state === 'outside',
    ...(Array.isArray(held.used) && used.length === held.used.length && { used }) };
}

function samePins(present: EvidencePrints['pins'], judged: EvidencePrints['pins'], charge: ChargeReplay): boolean {
  return present.length === judged.length && present.every(pin => judged.some(held => {
    charge(1);
    return held.id === pin.id && held.key === pin.key && held.version === pin.version && held.evidence === pin.evidence;
  }));
}

function sameEvidence(present: EvidencePrints, judged: EvidencePrints, exact: boolean, charge: ChargeReplay): boolean {
  if (exact && (present.entries.length !== judged.entries.length || present.uncovered.length !== judged.uncovered.length)) return false;
  charge(judged.entries.length + present.entries.length + judged.uncovered.length + present.uncovered.length);
  const prints = new Map(judged.entries.map(entry => [entry.id, entry.print]));
  const uncovered = new Set(judged.uncovered);
  return present.entries.every(entry => entry.print !== null && prints.get(entry.id) === entry.print) &&
    present.uncovered.every(value => uncovered.has(value)) && samePins(present.pins, judged.pins, charge);
}

function continuingSupport(input: GateStateInput, name: string, hash: string, support: Judgment | undefined, charge: ChargeReplay) {
  return support && support.row.reviewer === input.reviewer && judgmentStands(input, name, hash, support, charge) ? support : undefined;
}

function judgmentStands(input: GateStateInput, name: string, hash: string, judgment: Judgment, charge: ChargeReplay): boolean {
  if (judgment.hash !== hash) return false;
  return sameEntries(input, judgment, charge) && sameEvidence(currentEvidence(input, name, judgment, charge), judgment.evidence, false, charge);
}

function sameEntries(input: GateStateInput, judgment: Judgment, charge: ChargeReplay): boolean {
  charge(judgment.evidence.entries.length);
  return judgment.evidence.entries.every(({ id, print }) => input.entryPrints.get(id) === print && input.excerptPrints.get(id) !== null);
}

function inheritedListGrew(input: GateStateInput, unit: GateUnit | undefined, hash: string, judgment: Judgment | undefined, charge: ChargeReplay): boolean {
  if (!unit?.withEarlierCitations || !judgment || judgment.hash === hash || judgment.row.reviewer !== input.reviewer) return false;
  const { entries, uncovered } = judgment.evidence;
  charge(textItems(unit.earlier?.hashInput ?? unit.hashInput) + entries.length + uncovered.length);
  // A judgment also holds note sources. The old hash checks the inferred list.
  const earlier = unit.withEarlierCitations(new Set([...entries.map(({ id }) => citationKey({ type: 'id', value: id })), ...uncovered]));
  return earlier !== undefined && contentHash(earlier) === judgment.hash && sameEntries(input, judgment, charge);
}

function currentEvidence(input: GateStateInput, name: string, judgment: Judgment, charge: ChargeReplay) {
  const extra = judgment.row.extra;
  charge(1 + (Array.isArray(extra) ? extra.length : 0));
  return input.evidence(name, strings(extra), charge);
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

function continueHistory(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, histories: ReadonlyMap<string, History>, charge: ReplayBudget) {
  charge(before.size + after.size);
  const matches = matchesByHashAndName(before, after);
  const next = new Map<string, History>();
  for (const [name, previous] of matches) next.set(name, histories.get(previous) ?? blankHistory());
  const oldGaps = gaps(before.keys(), new Map([...matches.values()].map(name => [name, name])));
  for (const [place, names] of gaps(after.keys(), matches)) {
    const vanished = (oldGaps.get(place) ?? []).flatMap(name => histories.get(name) ?? []);
    const inherited = combinedFindings(vanished, charge.repeated);
    let failedRounds = 0;
    let lastFinding = -1;
    let final = false;
    let replacedSupport = false;
    const visited = new Set<History['inheritedJudgments']>();
    const judgments = new Set<Judgment>();
    for (const previous of vanished) {
      // Each gap shares its inherited judgments. Visit that history once.
      if (!visited.has(previous.inheritedJudgments)) {
        visited.add(previous.inheritedJudgments);
        for (const group of previous.inheritedJudgments.values()) {
          charge.repeated(group.length);
          for (const judgment of group) judgments.add(judgment);
        }
      }
      charge.repeated(previous.judgments.length);
      for (const judgment of previous.judgments) judgments.add(judgment);
      final ||= previous.final;
      // A replacement inherits the right to decide and any review still due.
      replacedSupport ||= previous.replacedSupport || previous.lastSupport !== undefined || previous.lastPass !== undefined;
      failedRounds = Math.max(failedRounds, previous.failedRounds);
      lastFinding = Math.max(lastFinding, previous.lastFinding);
    }
    const inheritedJudgments = Map.groupBy(judgments, judgment => judgment.hash);
    for (const name of names) next.set(name, blankHistory({ inheritedFindings: inherited, failedRounds, lastFinding, inheritedJudgments, final, replacedSupport }));
  }
  return next;
}

function earlierMarkdown(units: GateCut['units'], charge: ChargeReplay) {
  charge(units.length);
  const hashes = new Map<string, string>();
  const sections = new Map<string, { position: number; enclosing: readonly string[] }>();
  for (const { id, earlier } of units) {
    if (!earlier) continue;
    charge(textItems(earlier.hashInput));
    hashes.set(id, contentHash(earlier.hashInput));
    if (earlier.section === id) sections.set(id, { position: sections.size, enclosing: earlier.enclosing });
  }
  return { hashes, sections };
}

function coveredSections(old: ReadonlyMap<string, string>, { hashes, sections }: ReturnType<typeof earlierMarkdown>, charge: ChargeReplay) {
  charge(old.size);
  const oldSections = [...old.keys()].filter(name => name.startsWith('sec:') && !name.includes('/'));
  const oldPositions = new Map(oldSections.map((name, index) => [name, index]));
  const covered = new Set<string>();
  const spans = new Map<number, { end: number; low: number; high: number }>();
  // In ledger order, each parent's span only grows. The extrema test whether every old
  // section in the span still stands between the parent and the candidate in the draft.
  for (const [end, name] of oldSections.entries()) {
    const section = sections.get(name);
    if (!section || old.get(name) !== hashes.get(name)) continue;
    let parent = -1;
    charge(section.enclosing.length);
    const ordered = section.enclosing.every(ancestor => {
      const index = oldPositions.get(ancestor);
      if (index === undefined || index <= parent || index >= end || old.get(ancestor) !== hashes.get(ancestor)) return false;
      parent = index;
      return true;
    });
    if (!ordered) continue;
    const currentParent = sections.get(section.enclosing.at(-1) ?? '')?.position ?? -1;
    const span = spans.get(parent) ?? { end: parent + 1, low: Infinity, high: -1 };
    charge(end - span.end);
    for (; span.end < end; span.end += 1) {
      const position = sections.get(oldSections[span.end] ?? '')?.position ?? Infinity;
      span.low = Math.min(span.low, position);
      span.high = Math.max(span.high, position);
    }
    spans.set(parent, span);
    if (span.low > currentParent && span.high < section.position) covered.add(name);
  }
  return covered;
}

function markdownCoverage(input: GateStateInput, charge: ChargeReplay) {
  const units = input.cut.units;
  let earlier: ReturnType<typeof earlierMarkdown> | undefined;
  return (row: Row) => {
    const old = hashList(row.units);
    charge(units.length);
    if (row.sha256 === input.sha256) {
      const whole = row.units === undefined || (old.size === 1 && old.has('all'));
      return units.filter(({ id }) => whole || old.has(id));
    }

    earlier ??= earlierMarkdown(units, charge);
    const { hashes } = earlier;
    const covered = coveredSections(old, earlier, charge);
    return units.filter(({ id, earlier: context }) => {
      if (!context || !covered.has(context.section) || !old.has(id) || old.get(id) !== hashes.get(id)) return false;
      const basis = input.basis.get(id);
      if (basis === 'whole-draft' || (basis === 'section' && input.basis.get(context.section) === 'whole-draft')) return false;
      return context.section === id || context.tables === 1;
    });
  };
}

function oldWholePass(input: GateStateInput, row: Row, ended: ReadonlyMap<string, string[]>) {
  return row.sha256 === input.sha256 && !ended.size && input.acceptsLegacyWholePass &&
    isRecord(row.units) && Object.keys(row.units).join() === 'all';
}

function oldCoverage(input: GateStateInput, row: Row, ended: ReadonlyMap<string, string[]>, units: GateSnapshot['units'], charge: ChargeReplay) {
  charge(units.length);
  const whole = oldWholePass(input, row, ended);
  const recorded: [string, unknown][] = isRecord(row.units) || Array.isArray(row.units) ? Object.entries(row.units) : [];
  const covered = new Set(recorded.filter(([id]) => !ended.has(id)).map(([, hash]) => hash));
  return units.filter(({ hash }) => whole || covered.has(hash));
}

function clearFindings(history: History) {
  history.failedRounds = 0;
  history.inheritedJudgments = noJudgments;
  history.judgments = [];
  history.final = false;
  closeFindings(history);
}

function setLastSupport(history: History, judgment: Judgment | undefined, pass?: Row) {
  history.lastSupport = judgment;
  history.lastPass = pass;
  history.replacedSupport = false;
}

function verdictForUnit(approval: Approval | undefined, legacy: Approval | undefined, history: History) {
  if (legacy && legacy.order > history.lastFinding && (!approval || approval.order < legacy.order)) return legacy.row;
  return approval?.row;
}

function pinsWithoutRecord(input: GateStateInput, pins: readonly GatePin[], approvals: readonly Approval[], charge: ChargeReplay) {
  if (!pins.length) return pins;
  const records = approvals.flatMap(({ row, unit }) => {
    const held = isRecord(row.pins) && Object.hasOwn(row.pins, unit) ? row.pins[unit] : undefined;
    charge(1 + (Array.isArray(held) ? held.length : 0));
    return readPinRecords(held);
  });
  return pins.filter(pin => !records.some(record => {
    charge(1);
    return record.id === pin.id && record.key === pin.key && record.version === pin.version &&
      record.evidence === input.pinEvidence.get(pin.id);
  }));
}

function unitNeeds(unit: Pick<GateUnit, 'id'> & { shipped: boolean }, approved: boolean, settled: boolean, history: History, support: Judgment | undefined): UnitState['needs'] {
  if (unit.shipped || approved) return 'nothing';
  if (unit.id.startsWith('script:')) return 'controller';
  if (settled) return 'decision';
  if (support && !history.findings.size && !history.inheritedFindings.size) return 'nothing';
  return 'review';
}

function replayGate(input: GateStateInput, charge: ReplayBudget) {
  const current = input.units;
  charge(current.length);
  const markdown = input.cut.markdown ? markdownCoverage(input, charge) : undefined;
  const hashes = new Map(current.map(({ id, hash }) => [id, hash]));
  const legacy = new Map<string, Approval[]>();
  const legacyRows: { row: Row; order: number; ended: ReadonlyMap<string, string[]> }[] = [];
  const legacyPasses = new Map<string, Row>();
  const partialWholePasses = new Set<Row>();
  let previous = hashes;
  let histories = new Map(current.map(({ id }) => [id, blankHistory()]));
  const endedApprovals = new Map<string, Set<string>>();
  const supersededApprovals = new Map<string, Set<string>>();
  const meritEntries = new Map<Row, ReadonlySet<string>>();
  const supersededUnder = (unit: string, row: Row, judgment?: Judgment) => {
    if (!input.supersededSince || unit.startsWith('script:')) return false;
    const basis = judgment?.used ?? input.supersededBasis?.(unit, charge) ?? [];
    if (!basis.length) return false;
    let accepted = meritEntries.get(row);
    if (!accepted && row.verdict === MERIT && Array.isArray(row.superseded)) {
      charge(row.superseded.length);
      accepted = new Set(strings(row.superseded));
      meritEntries.set(row, accepted);
    }
    const entries = judgment?.evidence.entries ?? [];
    charge(basis.length + entries.length);
    const prints = new Map(entries.map(({ id, print }) => [id, print]));
    const ids = basis.filter(id => !accepted?.has(id) && input.supersededSince?.(id, prints.get(id), charge));
    if (ids.length) {
      const seen = supersededApprovals.get(unit) ?? new Set<string>();
      for (const id of ids) seen.add(id);
      supersededApprovals.set(unit, seen);
    }
    return ids.length > 0;
  };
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
      // A legacy PASS can name a unit even after its old hash no longer matches.
      if (row.verdict === PASS) {
        const listed = hashList(row.units);
        charge(listed.size);
        for (const name of listed.keys()) {
          const history = histories.get(name);
          if (history) setLastSupport(history, undefined, row);
          else legacyPasses.set(name, row);
        }
      }
      // An old approval cannot show which repository files it saw.
      if (input.cut.evidenceFiles) continue;
      let related: ReturnType<typeof matchesByHashAndName> | undefined;
      if (previous !== hashes) {
        charge(previous.size + hashes.size);
        related = matchesByHashAndName(previous, hashes);
      }
      const covered = markdown ? markdown(row) : oldCoverage(input, row, new Map(), current, charge);
      for (const { id } of covered) {
        const history = histories.get(related ? related.get(id) ?? '' : id);
        if (!history) continue;
        clearFindings(history);
        if (row.verdict === PASS) setLastSupport(history, undefined, row);
      }
      if (installed) {
        const standing = !markdown && ended.size ? oldCoverage(input, row, ended, current, charge) : covered;
        // An exact legacy row may omit units. Its whole-file verdict also rests on their citations.
        const affected = row.sha256 === input.sha256 ? current : standing;
        const blocked = new Set<string>();
        const blockedHashes = new Set<string>();
        charge(affected.length);
        for (const { id } of affected) {
          if (!supersededUnder(id, row, readJudgment(row, id))) continue;
          blocked.add(id);
          const hash = hashes.get(id);
          if (hash !== undefined) blockedHashes.add(hash);
        }
        for (const { id } of standing) {
          if (markdown && (ended.has('all') || ended.has(id))) continue;
          if (blocked.has(id)) continue;
          const approval = { row, order, unit: id };
          const approvals = legacy.get(id);
          if (approvals) approvals.push(approval);
          else legacy.set(id, [approval]);
        }
        if (blocked.size) {
          if (oldWholePass(input, row, ended)) partialWholePasses.add(row);
          // The old aggregate verdict and its pin scan also use the ledger's original unit keys.
          for (const id of blocked) if (!ended.has(id)) ended.set(id, []);
          const recordedHashes = hashList(row.units);
          charge(recordedHashes.size);
          for (const [name, hash] of recordedHashes) {
            if (blockedHashes.has(hash) && !ended.has(name)) ended.set(name, []);
          }
        }
        legacyRows.push({ row, order, ended });
      }
      final = false;
      continue;
    }
    if (!pass && row.event !== CLAIMS_PROVISIONAL && row.verdict !== FAIL_AS_SENT) continue;

    const listed = hashList(row.units);
    // A row without a list gives no evidence of a changed draft.
    if (listed.size) {
      histories = continueHistory(previous, listed, histories, charge);
      previous = listed;
      // The next recorded unit list can identify names absent from today's draft.
      charge(legacyPasses.size);
      for (const [name, pass] of legacyPasses) {
        const history = histories.get(name);
        if (history) setLastSupport(history, undefined, pass);
      }
      legacyPasses.clear();
    }
    if (row.final === true && !pass) {
      final = true;
      charge(histories.size);
      for (const history of histories.values()) history.final = true;
    }
    if (pass) {
      final = false;
      const kept = new Set(strings(row.kept));
      for (const name of strings(row.covers)) {
        const hash = previous.get(name), history = histories.get(name);
        if (hash === undefined || !history || !listed.has(name)) continue;
        clearFindings(history);
        const fallen = ended.get(name);
        if (fallen && hashes.get(name) === hash) {
          const ids = endedApprovals.get(name) ?? new Set<string>();
          charge(fallen.length);
          for (const id of fallen) ids.add(id);
          endedApprovals.set(name, ids);
        }
        const judgment = row.verdict === PASS && typeof row.run !== 'string'
          ? kept.has(name) ? history.support : readJudgment(row, name) : undefined;
        if (judgment?.hash === hash && !judgment.against) setLastSupport(history, judgment);
        if (row.verdict === PASS && typeof row.run === 'string') setLastSupport(history, undefined, row);
        if (installed && !fallen) {
          const recorded = history.recorded.get(hash);
          const approval = { row, order, unit: name, ...(judgment?.hash === hash && { judgment }) };
          if (recorded) recorded.push(approval);
          else history.recorded.set(hash, [approval]);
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
    const judgmentFor = (name: string) => {
      if (!judgments.has(name)) judgments.set(name, readJudgment(row, name));
      return judgments.get(name);
    };
    for (const [name, value] of Object.entries(judged)) {
      const history = histories.get(name);
      if (!history || !isRecord(value)) continue;
      const packet = row.mode === 'packet';
      const answered = value.state === 'answered';
      if (value.state === 'failing') {
        history.support = undefined;
        setLastSupport(history, undefined);
        history.lastFinding = order;
        history.recorded.clear();
      }
      if (value.state === 'failing' || value.state === 'outside' || (answered && row.final === true && !packet)) {
        const judgment = judgmentFor(name);
        if (judgment) {
          charge.repeated(history.judgments.length + 1);
          history.judgments = [...history.judgments, judgment];
        }
      }
    }
    for (const value of Array.isArray(row.findings) ? row.findings : []) {
      const finding = readFinding(value);
      if (!finding) continue;
      const history = histories.get(finding.unit);
      if (!history) continue;
      history.lastFinding = order;
      history.recorded.clear();
      history.support = undefined;
      setLastSupport(history, undefined);
      history.findings.set(finding.id, { finding, judgment: judgmentFor(finding.unit) });
    }
    for (const [name, value] of Object.entries(judged)) {
      const history = histories.get(name);
      if (!history || !isRecord(value) || value.state !== 'answered') continue;
      if (row.mode === 'packet') closeComparisons(history, charge.repeated);
      else {
        closeFindings(history);
        history.support = judgmentFor(name);
        setLastSupport(history, history.support);
      }
    }
  }

  const snapshot = { ...input, units: current, rows: legacyRows.map(({ row }) => row) };
  const legacyDecision = input.cut.markdown ? undefined : contentApproval(snapshot, legacyRows);
  const legacyPending = new Set(legacyDecision?.pending);
  const legacyMissing = Map.groupBy(versionVerification(snapshot, legacyRows, charge), pin => pin.unit);
  const present = continueHistory(previous, hashes, histories, charge);
  const cutUnits = input.checkDeferral ? new Map(input.cut.units.map(unit => [unit.id, unit])) : undefined;
  const units = new Map<string, UnitState>();
  for (const unit of current) {
    const { id, hash } = unit;
    const history = present.get(id) ?? blankHistory();
    const legacyCoverage = legacy.get(id) ?? [];
    const legacyStanding = legacyPending.has(id) ? legacyCoverage.filter(({ row }) => partialWholePasses.has(row)) : legacyCoverage;
    const legacyApproval = legacyStanding.at(-1);
    // Check the recorded basis after replay has matched moved units to the current draft.
    const recordedApprovals = history.recorded.get(hash) ?? [];
    charge(recordedApprovals.length);
    const standing = recordedApprovals.filter(({ row, judgment }) => !supersededUnder(id, row, judgment));
    const approval = verdictForUnit(standing.at(-1), legacyApproval, history);
    const support = continuingSupport(input, id, hash, history.support, charge.repeated);
    const unchanged = new Map<Judgment, boolean>();
    charge.repeated(history.inheritedFindings.size + history.findings.size);
    const findings = Array.from(openFindings(history), ({ finding, judgment }) => {
      charge.repeated(textItems(finding.unit) + textItems(finding.claim) + textItems(finding.fix));
      if (judgment?.hash !== hash) return { ...finding, unchanged: false };
      const same = unchanged.get(judgment) ??
        sameEvidence(currentEvidence(input, id, judgment, charge.repeated), judgment.evidence, true, charge.repeated);
      unchanged.set(judgment, same);
      return { ...finding, unchanged: same };
    });
    const pins = history.lastFinding < 0 ? legacyMissing.get(id) ?? [] : unit.pins ?? [];
    const pinApprovals = pins.length && history.lastFinding >= 0
      ? [...standing, ...legacyStanding.filter(({ order }) => {
        charge(1);
        return order > history.lastFinding;
      })]
      : standing;
    const missingPins = pinsWithoutRecord(input, pins, pinApprovals, charge);
    const recorded = !missingPins.length;
    const atLimit = history.failedRounds >= ROUND_LIMIT;
    const decisionDue = atLimit || (final && history.final);
    const stalePass = history.lastPass !== undefined && (approval !== history.lastPass || !recorded);
    const staleSupport = decisionDue && (stalePass || history.replacedSupport || (history.lastSupport !== undefined &&
      history.lastSupport !== support && !continuingSupport(input, id, hash, history.lastSupport, charge.repeated)));
    const mayDecide = decisionDue && !staleSupport;
    let fits = false;
    let against = false;
    let finalFit = false;
    if (mayDecide && !(approval && recorded) && !unit.shipped && !id.startsWith('script:')) {
      for (const judgment of [...(history.inheritedJudgments.get(hash) ?? []), ...history.judgments]) {
        charge.repeated(1);
        if (!judgmentStands(input, id, hash, judgment, charge.repeated)) continue;
        fits = true;
        against ||= judgment.against;
        finalFit ||= judgment.row.final === true;
        if (against && (atLimit || finalFit)) break;
      }
    }
    const settled = against && (atLimit || finalFit);
    const needs = unitNeeds(unit, approval !== undefined && recorded, settled, history, support);
    units.set(id, { approval, support, findings, failedRounds: history.failedRounds, needs, mayDecide, missingPins,
      ...(cutUnits && needs === 'review' && !findings.length && history.support === history.lastSupport &&
        inheritedListGrew(input, cutUnits.get(id), hash, history.support, charge.repeated) && { inheritedListGrew: true }),
      unreviewed: mayDecide && needs === 'review' && !fits });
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
  return { units, final, verdict: verdict && manual ? `${verdict} (manual)` : verdict, manual, reviewerChanged, endedApprovals,
    supersededApprovals: new Map([...supersededApprovals].filter(([id]) => !units.get(id)?.approval)) };
}

export function noReplay(units: GateSnapshot['units']) {
  const pending = units.filter(unit => !unit.shipped).map(unit => unit.id);
  const reduced = {
    units: new Map<string, UnitState>(), final: false, verdict: null, manual: false, reviewerChanged: false,
    endedApprovals: new Map<string, Set<string>>(),
    supersededApprovals: new Map<string, Set<string>>(),
  };
  const decision: GateDecision = {
    approval: { verdict: null, pending, units: pending, ts: null },
    verdict: null, units: pending, freshness: [], verification: [],
  };
  return { reduced, decision, replayLimited: true };
}

export function reduceGate(input: Omit<GateStateInput, 'units'>) {
  const charge = replayBudget();
  try {
    chargeReplayRows(input.rows, charge);
    return replayGate({ ...input, units: snapshotUnits(input.cut.units, charge) }, charge);
  } catch (error) {
    if (error !== REPLAY_LIMIT) throw error;
    return { ...noReplay([]).reduced, replayLimited: true };
  }
}

export function gateDecision(snapshot: GateStateInput, compare: typeof pinProblem, charge: ReplayBudget) {
  const reduced = replayGate(snapshot, charge);
  const legacy = contentApproval({ ...snapshot, rows: snapshot.rows.filter(row => row.format !== ROW_FORMAT) });
  const pending = snapshot.units.filter(({ id, shipped }) => !shipped && !reduced.units.get(id)?.approval).map(({ id }) => id);
  const freshness = pinFreshness(snapshot, compare);
  const verification = snapshot.units.flatMap(({ id }) => (reduced.units.get(id)?.missingPins ?? []).map(pin => ({ unit: id, ...pin })));
  const ended = new Set(legacy.ended);
  for (const unit of pending) {
    const ids = reduced.endedApprovals.get(unit);
    if (ids) for (const id of ids) ended.add(id);
  }
  const approval: GateDecision['approval'] = {
    verdict: reduced.verdict,
    pending,
    units: pending,
    ts: [...reduced.units.values()].findLast(unit => unit.approval)?.approval?.ts ?? legacy.ts,
    ...(!reduced.verdict && (reduced.reviewerChanged || legacy.reviewerChanged) && { reviewerChanged: true }),
    ...(!reduced.verdict && ended.size && { ended: [...ended] }),
  };
  const verdict = freshness.length || verification.length ? null : reduced.verdict;
  const units = [...new Set([...pending, ...verification.map(pin => pin.unit)])];
  return { reduced, decision: { approval, freshness, verification, verdict, units }, replayLimited: false };
}
