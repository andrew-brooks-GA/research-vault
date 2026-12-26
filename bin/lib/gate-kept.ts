// What a failed claims round still settles: the units whose every row in the reviewer's table is supported keep that,
// so the next round is asked only about the rest. It narrows the reviewer's worklist and nothing else: gate status,
// gate staged, publish, serve, export and a protected run read passing rows only, and never this.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ID_RE } from './citations.ts';
import { readVersions } from './codelinks.ts';
import { excerptPrints, excerptProblem, isExcerpt } from './excerpt.ts';
import { contentHash, installedReviewerHashes, ledgerRows, reviewerHash } from './gate.ts';
import { readPinRecords, endedUnits, isPassingRow } from './gate-decision.ts';
import type { PinRecord, UnitPins } from './gate-decision.ts';
import type { CodeLanguage, GatePin, GateUnit } from './gate-format.ts';
import type { createGate, KeptSupport, RoundFields, UnitEvidence, UnitExcerpts, UnitRange } from './gate.ts';
import { pinEvidencePrints } from './pin-evidence.ts';
import type { PinEvidencePrints } from './pin-evidence.ts';
import { isPlainName } from './screen.ts';
import { isRecord } from './unknowns.ts';

type Gate = ReturnType<typeof createGate>;

type LedgerRow = ReturnType<typeof ledgerRows>[number];
type Kept = Record<string, KeptSupport>;
// What `gate evidence --changed` asks a reviewer about, and the units left out because a failed round keeps them.
export type Worklist = { changed: string[]; kept: Kept };
type TableRow = { units: string[]; supported: boolean; failing: boolean; evidence: string };
type ReadReply = { supported: string[]; doubted: string[]; rows: TableRow[] } | { problem: string };

export const PACKET_EVENT = 'packet';
const FAILED = 'FAIL-as-sent';
const FAILING = /^(?:exceeds-evidence|unsupported|contradicted)\b/;
// The reviewer's columns, which it sometimes numbers.
const HEADER = /^(?:(?:#|no\.?)\|)?claim\|location\|verdict\|evidence$/;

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
    if (row.event !== 'claims' || row.file !== file || row.verdict !== FAILED) continue;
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

// The start of a location cell part that names a unit, as `sec:slug`, `sec:slug (heading)` or `sec:slug p2`; the
// longest name wins, and a name that goes on (`sec:slug/row`, `sec:slug#`) is another one.
function unitAt(part: string, names: readonly string[]): string | undefined {
  return names.find((name: string) => part.startsWith(name) && !/^(?:[\w#/-]|[:.]\w)/.test(part.slice(name.length)));
}

const POSITION = /^(?:h1|title|headings?|p\d*|para(?:graph)?s?|details|summary|answers?|figure|caption|list|items?|bullets?|table|rows?|cells?|sentences?|text|commands?|outputs?|blocks?|first|second|third|last|the|of|in)$/i;
const LINES = /^(?:(?:lines?|code)\s*|l)?(\d+)(?:\s*[-\u2013]\s*(\d+))?$/i;

// The unit that holds each line of the draft, by line number; a table row's line is the row's and not its section's,
// and a line that two units share is neither's.
function lineOwners(ranges: readonly UnitRange[]): Map<number, string | null> {
  const owners = new Map<number, string | null>();
  for (const { unit, start, end, row } of [...ranges].sort((left: UnitRange, right: UnitRange) => Number(left.row ?? false) - Number(right.row ?? false))) {
    for (let line = start; line <= end; line++) owners.set(line, row || !owners.has(line) ? unit : null);
  }
  return owners;
}

// The units that hold the lines `from` to `to`; none when one of the lines is not in exactly one unit.
function unitsOnLines(from: number, to: number, owners: ReadonlyMap<number, string | null>): string[] {
  const units = new Set<string>();
  for (let line = from; line <= to; line++) {
    const unit = owners.get(line);
    if (!unit) return [];
    units.add(unit);
  }
  return [...units];
}

// The units a location cell gives: those it names in full, or those that hold the lines it gives (the reviewer has
// each unit's lines, and shortens names). null when that leaves a doubt: neither is there; the names and the lines are
// not of the same units; a unit is not among those asked about; for a supported claim, lines of several units and no
// name; for a failing one, any further words that are neither a place in a unit nor the start of a given unit's name.
function unitsGiven(location: string, asked: readonly string[], owners: ReadonlyMap<number, string | null>, supported: boolean): string[] | null {
  const parts = location.replace(/[`*]/g, '').replace(/"[^"]*"|\u201c[^\u201c\u201d]*\u201d/g, ' ').split(/[,;+&]|\band\b/).map((part: string) => part.trim()).filter(Boolean);
  const named = new Set<string>();
  const onLines = new Set<string>();
  const words: string[] = [];
  for (const part of parts) {
    const unit = unitAt(part, asked);
    if (unit !== undefined) named.add(unit);
    const rest = unit === undefined ? part : part.slice(unit.length).trim();
    const [whole, from, to = from] = LINES.exec(rest.replace(/^[:(]\s*|\)$/g, '')) ?? [];
    if (whole === undefined) { if (rest) words.push(rest); continue; }
    const units = unitsOnLines(Number(from), Number(to), owners);
    if (!units.length) return null;
    for (const held of units) onLines.add(held);
  }
  if (named.size && onLines.size && (named.size !== onLines.size || [...named].some((unit: string) => !onLines.has(unit)))) return null;
  const units = [...(named.size ? named : onLines)];
  if (!units.length || units.some((unit: string) => !asked.includes(unit)) || (supported && !named.size && units.length > 1)) return null;
  // A shortened name must be the start of one unit's name, and of a unit the cell gives.
  const starts = (word: string): string[] => [...new Set(owners.values())].filter((unit: string | null) => unit !== null).filter((unit: string) => `${unit.replace(/^sec:/, '')}-`.startsWith(`${word.replace(/^sec:/, '')}-`));
  for (const phrase of words) {
    if (/\blines?\s*\d/i.test(phrase)) return null; // Lines in a form not read above.
    if (phrase === 'same' && onLines.size) continue;
    const shortened = phrase.includes('-') ? starts(phrase) : [];
    if (shortened.length ? !shortened.every((unit: string) => units.includes(unit)) : !supported && !phrase.replace(/[()]/g, '').split(/\s+/).every((word: string) => POSITION.test(word))) return null;
  }
  return units;
}

// The unit names that stand in a text as whole words.
function mentions(text: string, names: readonly string[]): string[] {
  return names.filter((name: string) => {
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
      if (!/[\w:/#-]$/.test(text.slice(0, at)) && unitAt(text.slice(at), [name])) return true;
    }
    return false;
  });
}

const cellsOf = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((cell: string) => cell.trim());
const plain = (cell: string): string => cell.replace(/[*`_]/g, '').trim().toLowerCase();
// Whether another unit has the same name but for the suffix of a repeated name (`sec:a##`, `sec:a#/row`, `note#2`).
const bareName = (unit: string): string => unit.replace(/#\d*/g, '');
const isRepeated = (unit: string, drafted: readonly string[]): boolean => drafted.filter((other: string) => bareName(other) === bareName(unit)).length > 1;
const related = (left: string, right: string): boolean => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

// Reads the reviewer's reply: one table with the columns claim, location, verdict and evidence, then one line
// `VERDICT: FAIL-as-sent` and the findings. The units of `asked` it supports are those that have a row, whose rows
// all say exactly `supported`, that no other row or finding touches, and whose name no other unit of the draft
// shares. `doubted` are the units its findings name, by name or by line, whether asked about or not. A reply that
// leaves a doubt about any row supports none; `problem` says why.
export function readReply(reply: string, asked: readonly string[], drafted: readonly string[], ranges: readonly UnitRange[]): ReadReply {
  const lines = reply.split(/\r?\n/);
  const isRow = (line: string | undefined): boolean => line !== undefined && /^\s*\|/.test(line);
  const first = lines.findIndex(isRow);
  if (first < 0) return { problem: 'the reply has no table' };
  const length = lines.slice(first).findIndex((line: string) => !isRow(line));
  const end = length < 0 ? lines.length : first + length;
  const outside = [...lines.slice(0, first), ...lines.slice(end)];
  if (outside.some((line: string) => cellsOf(line).length > 1 || isRow(line))) return { problem: 'the reply has a table row outside its one table' };
  const [head = '', separator = '', ...body] = lines.slice(first, end);
  const header = cellsOf(head).map(plain);
  const at = (name: string): number => header.indexOf(name);
  const rules = cellsOf(separator);
  if (!HEADER.test(header.join('|')) || rules.length !== header.length || !rules.every((cell: string) => /^:?-+:?$/.test(cell))) return { problem: 'the table does not have the columns claim, location, verdict and evidence' };
  const verdicts = outside.map((line: string) => plain(line)).filter((line: string) => line.startsWith('verdict:'));
  if (verdicts.length !== 1 || !/^verdict: fail-as-sent[.:]?$/.test(verdicts[0] ?? '') || lines.slice(0, end).some((line: string) => plain(line).startsWith('verdict:'))) return { problem: 'the reply does not end in one line VERDICT: FAIL-as-sent' };

  const longestFirst = (units: readonly string[]): string[] => [...units].sort((left: string, right: string) => right.length - left.length);
  const names = longestFirst(asked);
  const owners = lineOwners(ranges);
  const rows: TableRow[] = [];
  for (const [index, line] of body.entries()) {
    const cells = cellsOf(line);
    if (cells.length !== header.length) return { problem: `row ${index + 1} of the table does not have its columns` };
    const location = cells[at('location')] ?? '';
    const verdict = plain(cells[at('verdict')] ?? '');
    const supported = verdict === 'supported';
    const units = unitsGiven(location, names, owners, supported);
    if (!units) return { problem: `the location in row ${index + 1} of the table does not give its unit without doubt` };
    rows.push({ units, supported, failing: FAILING.test(verdict), evidence: cells[at('evidence')] ?? '' });
  }
  const failing = rows.filter((row: TableRow) => row.failing);
  if (!failing.length) return { problem: 'the table has no failing claim, and the verdict is FAIL-as-sent' };
  // A list item under another one is a choice of fixes and not a finding.
  const indents = outside.flatMap((line: string) => /^(\s*)(?:\d+[.)]|[-*+])\s/.exec(line)?.[1]?.length ?? []);
  if (indents.filter((indent: number) => indent === Math.min(...indents)).length > failing.length) return { problem: 'the reply names more findings than the table has failing claims' };

  const said = outside.join('\n');
  // Every number of `lines 3-9, 12 and 20`, and every unit one of the lines touches.
  const saidLines = [...said.matchAll(/\blines?\s+(?:[\d\s,&\u2013-]|and\b|or\b)+/gi)].flatMap(([list]: RegExpExecArray) => [...list.matchAll(/(\d+)(?:\s*[-\u2013]\s*(\d+))?/g)]);
  const doubted = [...mentions(said, longestFirst(drafted)), ...saidLines.flatMap(([, from, to = from]: RegExpExecArray) => ranges.filter(({ start, end: last }: UnitRange) => start <= Number(to) && Number(from) <= last).map(({ unit }: UnitRange) => unit))];
  const touched = [...rows.filter((row: TableRow) => !row.supported).flatMap(({ units }: TableRow) => units), ...doubted];
  const supported = asked.filter((unit: string) => isPlainName(unit) && !unit.startsWith('script:')
    && rows.some(({ units }: TableRow) => units.includes(unit))
    && !touched.some((other: string) => related(unit, other))
    && !isRepeated(unit, drafted));
  return { supported, doubted: drafted.filter((unit: string) => doubted.some((other: string) => related(unit, other))), rows };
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
    const cited = read.rows.filter((row: TableRow) => row.units.includes(unit)).map(({ evidence }: TableRow): string[] => evidence.match(ID_RE) ?? []);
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
  const language = gate.codeLang(repoRoot, abs);
  const code = language && { lang: language.lang, versions: readVersions(language.cfg, repoRoot) };
  const review = code && gate.draftReview(repoRoot, abs, { code, vaultPath }, printPin);
  const state = review ? review.state : gate.draftState(repoRoot, abs);
  const print = excerptPrints(vaultPath);
  let codeEvidence: ReturnType<Gate['evidenceFor']> | undefined;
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
