import { ID_RE, maskCodeAndComments } from './citations.ts';
import type { GateRange } from './gate-contract.ts';
import { atxHeading } from './gate-markdown.ts';

const DATE = /\b\d{4}-\d{2}-\d{2}(?!\d)/g;
const EVIDENCE_LABEL = /\brepository-file-\d+\b|\bsha256:[a-f\d]{64}\b/gi;
// Bound a possible URL scheme so runs of hyphenated words do not rescan the line at each word.
const ADDRESS = /\b(?:[a-z][a-z\d+.-]{0,63}:\/\/|mailto:|www\.)[^\s<>\]"']+|(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]+\b/gi;
const LINK_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[^\n]*/gm;
const TARGET = /(?:\((?:\\[^\r\n]|<[^<>\r\n]*>|\([^()\r\n]*\)|[^()\\<\r\n])*\)|\[[^\]\r\n]*\])/;
const IMAGE_LABEL = /!\[[^\]\r\n]*\]/;
const HTML_TAG = /<\/?(?:a|img)\b(?:[^<>]|<(?!\/?(?:a|img)\b))*>/i;
const LINK_MARKUP = new RegExp([LINK_DEFINITION.source, `${IMAGE_LABEL.source}${TARGET.source}?`, `\\]${TARGET.source}`,
  HTML_TAG.source, ADDRESS.source].join('|'), 'gim');

const HEADING_NUMBER = /^\d+(?:(?:\.\d+)*\.|\.\d+)(?=\s|$)/;
const LIST_NUMBER = /^\s*\d+[.)](?=\s|$)/;
const PLACE = /(?:#|\b(?:issues?|sections?|steps?|phases?|rows?|lines?|pages?|chapters?|parts?|points?|items?|rounds?|specs?|tables?|figures?|notes?|drafts?|tests?|stages?|options?)\s+\#?)$/i;
const PLACE_JOIN = /^(?:[a-z])?\s*(?:,(?:\s*(?:and|or)\b)?|\b(?:and|or|to)\b|[-–—])\s*#?$/i;
const MEASUREMENT_UNIT = /^\s*(?:%|(?:ns|[uµ]s|ms|s|min|h|bytes|(?:[kKMG]i?)?B|mm|cm|m|km|[kKMG]?Hz|seconds|minutes|hours)\b)/;

const TOKEN = /(?<version>\d+(?:\.\d+){2,})|(?<mantissa>(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?)(?:e(?<exponent>[+-]?\d+))?/gi;
const BLOCKED_PREFIX = /(?<=[\p{L}\p{M}\p{N}_.]|[\p{L}\p{M}_][\p{L}\p{M}\p{N}_.]*-)/uy;
const VERSION_PREFIX = /(?<=(?<![\p{L}\p{M}\p{N}_.-])v)/iuy;
const BLOCKED_SUFFIX = /[\p{L}\p{M}]+\d/uy;
const MULTIPLIER = /^(?:\s+)(?<word>thousand|million|billion|trillion)\b/i;
const DECIMAL_BASE = 10;
const HALF = 0.5;
const RELATIVE_TOLERANCE = Number.EPSILON;
const THOUSAND_POWER = 3;
const MILLION_POWER = 6;
const BILLION_POWER = 9;
const TRILLION_POWER = 12;
const WORD_POWERS = new Map([
  ['thousand', THOUSAND_POWER], ['million', MILLION_POWER],
  ['billion', BILLION_POWER], ['trillion', TRILLION_POWER],
]);
const SCALE_FACTORS = [THOUSAND_POWER, -THOUSAND_POWER, MILLION_POWER, -MILLION_POWER]
  .map(power => DECIMAL_BASE ** power);
const MAX_VALUES = 3;

type Version = { version: string; text: string };
type Quantity = { amount: number; lastDigit: number; text: string };
type Value = Version | Quantity;
type NumberResult = { result: 'occurs' | 'none' } | { result: 'rounded' | 'scaled'; evidence: string[] };
type Finding = NumberResult & { unit: string; line: number; number: string };
type EvidenceText = { id: string; text: string };

function withoutDatesAndIds(text: string): string {
  return text.replace(ID_RE, ' ').replace(DATE, ' ');
}

function draftProse(text: string): string {
  return withoutDatesAndIds(maskCodeAndComments(text).replace(LINK_MARKUP,
    match => match.replace(/[^\r\n]+/g, match.startsWith(']') ? '] ' : ' '),
  ));
}

function at(pattern: RegExp, line: string, index: number): boolean {
  pattern.lastIndex = index;
  return pattern.test(line);
}

function readValue(token: RegExpMatchArray, multiplier: RegExpExecArray | null): Value {
  const { version, mantissa = '', exponent = '0' } = token.groups ?? {};
  if (version !== undefined) return { version, text: version };
  const [, fraction = ''] = mantissa.split('.');
  const word = multiplier?.groups?.word;
  const power = Number(exponent) + (WORD_POWERS.get(word?.toLowerCase() ?? '') ?? 0);
  const amount = Number(`${mantissa.replaceAll(',', '')}e${power}`);
  const lastDigit = DECIMAL_BASE ** (power - fraction.length);
  return { amount, lastDigit, text: token[0] + (word ? ` ${word}` : '') };
}

function readNumbers(line: string, draft: boolean): Value[] {
  const numbers: Value[] = [];
  let previousEnd = 0;
  let placeList = false;
  for (const token of line.matchAll(TOKEN)) {
    const start = token.index;
    const end = start + token[0].length;
    const before = line.slice(previousEnd, start);
    const after = line.slice(end);
    const multiplier = token.groups?.version ? null : MULTIPLIER.exec(after);
    const suffixEnd = end + (multiplier?.[0].length ?? 0);
    if (start < previousEnd) continue;
    previousEnd = suffixEnd;

    if (draft) {
      const prefixedVersion = token.groups?.version && at(VERSION_PREFIX, line, start);
      if ((!prefixedVersion && at(BLOCKED_PREFIX, line, start)) || at(BLOCKED_SUFFIX, line, end)) {
        placeList = false;
        continue;
      }
      placeList = !multiplier && !MEASUREMENT_UNIT.test(after) && (PLACE.test(before) || (placeList && PLACE_JOIN.test(before)));
      if (placeList) continue;
    }
    numbers.push(readValue(token, multiplier));
  }
  return numbers;
}

function proseNumbers(line: string): Value[] {
  const heading = atxHeading(line);
  return readNumbers(heading ? heading.title.replace(HEADING_NUMBER, '') : line.replace(LIST_NUMBER, ''), true);
}

function evidenceValues(text: string): Value[] {
  return readNumbers(withoutDatesAndIds(text.replace(EVIDENCE_LABEL, ' ')), false);
}

function matchingValues(values: readonly Quantity[], matches: (amount: number) => boolean): string[] {
  const labels = new Set<string>();
  for (const value of values) {
    if (matches(value.amount)) labels.add(value.text);
    if (labels.size === MAX_VALUES) break;
  }
  return [...labels];
}

function compareNumber(draft: Value, evidence: ReturnType<typeof indexValues>): NumberResult {
  if ('version' in draft) return { result: evidence.versions.has(draft.version) ? 'occurs' : 'none' };
  const { amount, lastDigit } = draft;
  if (!Number.isFinite(amount)) return { result: 'none' };
  if (evidence.exact.has(amount)) return { result: 'occurs' };

  const within = (candidate: number) => Number.isFinite(candidate) &&
    Math.abs(candidate - amount) <= HALF * lastDigit + RELATIVE_TOLERANCE * Math.max(amount, candidate);
  const rounded = matchingValues(evidence.quantities, within);
  if (rounded.length) return { result: 'rounded', evidence: rounded };

  const scaled = matchingValues(evidence.quantities, value => SCALE_FACTORS.some(factor => within(value * factor)));
  return scaled.length ? { result: 'scaled', evidence: scaled } : { result: 'none' };
}

function indexValues(values: readonly Value[]) {
  const versions = new Set<string>();
  const exact = new Set<number>();
  const quantities: Quantity[] = [];
  for (const value of values) {
    if ('version' in value) versions.add(value.version);
    else {
      exact.add(value.amount);
      quantities.push(value);
    }
  }
  return { versions, exact, quantities };
}

export function checkNumbers(text: string, ranges: readonly GateRange[], evidenceByUnit: ReadonlyMap<string, readonly EvidenceText[]>) {
  const lines = text.split(/\r?\n/);
  const prose = draftProse(text).split(/\r?\n/);
  const rowLines = new Set(ranges.filter(range => range.row).map(range => range.start));
  const byEntry = new Map<string, Value[]>();
  const counts = { checked: 0, units: ranges.length, occurs: 0, rounded: 0, scaled: 0, none: 0 };
  const numbers: Finding[] = [];
  const withoutEvidence: { unit: string; count: number }[] = [];
  for (const { unit, row, start, end } of ranges) {
    const entries = evidenceByUnit.get(unit) ?? [];
    const evidence = indexValues(entries.flatMap(entry => {
      let values = byEntry.get(entry.id);
      if (!values) {
        values = evidenceValues(entry.text);
        byEntry.set(entry.id, values);
      }
      return values;
    }));
    let count = 0;
    for (let line = start; line <= end; line++) {
      if (!row && rowLines.has(line)) continue;
      for (const value of proseNumbers(prose[line - 1] ?? '')) {
        const finding = compareNumber(value, evidence);
        numbers.push({ unit, line, number: value.text, ...finding });
        counts[finding.result]++;
        count++;
      }
    }
    counts.checked += count;
    if (!entries.length && count) withoutEvidence.push({ unit, count });
  }
  return { lines, counts, numbers, withoutEvidence };
}
