import { CLAIM_VERDICTS, FAIL_AS_SENT } from './gate-contract.ts';
import type { UnitRange } from './gate-markdown.ts';
import { isPlainName } from './screen.ts';

type TableRow = { units: string[]; supported: boolean; failing: boolean; evidence: string };
type ReadReply = { supported: string[]; doubted: string[]; rows: TableRow[] } | { problem: string };

const [SUPPORTED, ...failingVerdicts] = CLAIM_VERDICTS;
const FAILING = new RegExp(`^(?:${failingVerdicts.join('|')})\\b`);
const FAILED_LINE = new RegExp(`^verdict: ${FAIL_AS_SENT.toLowerCase()}[.:]?$`);
// The reviewer's columns, which it sometimes numbers.
const HEADER = /^(?:(?:#|no\.?)\|)?claim\|location\|verdict\|evidence$/;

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
export const isRepeated = (unit: string, drafted: readonly string[]): boolean => drafted.filter((other: string) => bareName(other) === bareName(unit)).length > 1;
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
  if (verdicts.length !== 1 || !FAILED_LINE.test(verdicts[0] ?? '') || lines.slice(0, end).some((line: string) => plain(line).startsWith('verdict:'))) return { problem: 'the reply does not end in one line VERDICT: FAIL-as-sent' };

  const longestFirst = (units: readonly string[]): string[] => [...units].sort((left: string, right: string) => right.length - left.length);
  const names = longestFirst(asked);
  const owners = lineOwners(ranges);
  const rows: TableRow[] = [];
  for (const [index, line] of body.entries()) {
    const cells = cellsOf(line);
    if (cells.length !== header.length) return { problem: `row ${index + 1} of the table does not have its columns` };
    const location = cells[at('location')] ?? '';
    const verdict = plain(cells[at('verdict')] ?? '');
    const supported = verdict === SUPPORTED;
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
