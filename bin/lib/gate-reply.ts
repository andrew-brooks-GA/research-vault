import { CLAIM_VERDICTS, FAIL_AS_SENT, PASS, QUOTE_RESULTS, REVIEW_VERDICTS, UNIT_RESULTS } from './gate-contract.ts';
import type { UnitRange } from './gate-markdown.ts';
import { isPlainName, screenText } from './screen.ts';
import { isRecord, parseJson } from './unknowns.ts';

type TableRow = { units: string[]; supported: boolean; failing: boolean; evidence: string };
type TableReply = { supported: string[]; doubted: string[]; rows: TableRow[] } | { problem: string };

const [SUPPORTED, EXCEEDS_EVIDENCE, UNSUPPORTED, CONTRADICTED] = CLAIM_VERDICTS;
const failingVerdicts = CLAIM_VERDICTS.slice(1);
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
function readTableReply(reply: string, asked: readonly string[], drafted: readonly string[], ranges: readonly UnitRange[]): TableReply {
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

export const REPLY_MAX_BYTES = 262_144;

const [REVIEWED, NO_CLAIMS, NEEDS_EVIDENCE] = UNIT_RESULTS;

type AskedUnit = Readonly<{ handle: string; unit: string; basis: string; verify: readonly string[] }>;
type OutsidePlaces =
  | Readonly<{ markdown: true; ranges: readonly UnitRange[]; lineCount: number }>
  | Readonly<{ markdown: false; other: ReadonlyMap<string, string> }>;

// The reply reader needs just the printed contract of a round, without the ledger or draft readers.
export type ReplyRound = Readonly<{
  code: string;
  units: readonly AskedUnit[];
  evidence: ReadonlySet<string>;
  extra: ReadonlySet<string>;
}> & OutsidePlaces;

type ReplyEvidence = Readonly<{ id: string; quote: string }>;
export type ReplyClaim<Evidence extends ReplyEvidence = ReplyEvidence> = Readonly<{
  claim: string;
  verdict: (typeof CLAIM_VERDICTS)[number];
  evidence: readonly Evidence[];
  fix?: string;
  pin?: string;
}>;
type UnitAnswer = Readonly<{
  unit: string;
  result: (typeof UNIT_RESULTS)[number];
  claims: readonly ReplyClaim[];
}>;
type OutsideItem = Readonly<{ line?: number; unit?: string; finding: string }>;
type ReplyBody = Readonly<{ round: string; units: readonly UnitAnswer[]; outside: readonly OutsideItem[] }>;

type UnitState =
  | Readonly<{ state: 'answered' | 'failing' }>
  | Readonly<{ state: 'unanswered'; reason: string }>;
type ValidatedUnit<Claim extends ReplyClaim = ReplyClaim> = Readonly<{ unit: string; claims: readonly Claim[] }> & UnitState;
type OutsideFinding = Readonly<{ unit: string; line?: number; finding: string }>;
export type ValidatedReply<Claim extends ReplyClaim = ReplyClaim> = Readonly<{
  round: string;
  units: readonly ValidatedUnit<Claim>[];
  outside: readonly OutsideFinding[];
}>;
type StructuredReply = ValidatedReply | { problem: string };

const stringField = { type: 'string' };
const arrayOf = (items: object) => ({ type: 'array', items });
const objectOf = (properties: Record<string, object>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const evidenceSchema = objectOf({ id: stringField, quote: stringField });
const claimSchema = objectOf({
  claim: stringField,
  verdict: { type: 'string', enum: CLAIM_VERDICTS },
  evidence: arrayOf(evidenceSchema),
  fix: stringField,
  pin: stringField,
});
const answerSchema = objectOf({
  unit: stringField,
  result: { type: 'string', enum: UNIT_RESULTS },
  claims: arrayOf(claimSchema),
});
const outsideSchema = objectOf({ line: { type: 'integer' }, unit: stringField, finding: stringField });

// Codex's schema requires every property. The reader also accepts omitted optional fields.
export const replySchema = objectOf({
  round: stringField,
  units: arrayOf(answerSchema),
  outside: arrayOf(outsideSchema),
});

const hasOnly = (value: Record<string, unknown>, properties: object): boolean =>
  Object.keys(value).every(key => Object.hasOwn(properties, key));
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const optionalText = (value: unknown): boolean => value === undefined || typeof value === 'string';

function isReplyEvidence(value: unknown): value is ReplyEvidence {
  return isRecord(value) && hasOnly(value, evidenceSchema.properties)
    && hasText(value.id) && typeof value.quote === 'string';
}
function isReplyClaim(value: unknown): value is ReplyClaim {
  return isRecord(value) && hasOnly(value, claimSchema.properties)
    && hasText(value.claim) && CLAIM_VERDICTS.some(verdict => verdict === value.verdict)
    && Array.isArray(value.evidence) && value.evidence.every(isReplyEvidence)
    && (value.verdict === SUPPORTED ? optionalText(value.fix) : hasText(value.fix)) && optionalText(value.pin);
}
function isUnitAnswer(value: unknown): value is UnitAnswer {
  return isRecord(value) && hasOnly(value, answerSchema.properties)
    && hasText(value.unit) && UNIT_RESULTS.some(result => result === value.result)
    && Array.isArray(value.claims) && value.claims.every(isReplyClaim);
}
function isOutsideItem(value: unknown): value is OutsideItem {
  return isRecord(value) && hasOnly(value, outsideSchema.properties)
    && hasText(value.finding) && optionalText(value.unit)
    && (value.line === undefined || (typeof value.line === 'number' && Number.isSafeInteger(value.line)));
}
function isReplyBody(value: unknown): value is ReplyBody {
  return isRecord(value) && hasOnly(value, replySchema.properties) && hasText(value.round)
    && Array.isArray(value.units) && value.units.every(isUnitAnswer)
    && Array.isArray(value.outside) && value.outside.every(isOutsideItem);
}

export function replyInstructions(round: ReplyRound): string {
  const outside = round.markdown
    ? { line: 1, finding: '<what a listed entry contradicts there>' }
    : { unit: 'o1', finding: '...' };
  const mark = '```';
  const [first, second] = round.units;
  const exampleUnits: string[] = [];
  const reviewed = second ?? first;
  if (reviewed) {
    if (first && second) {
      exampleUnits.push(`    { "unit": ${JSON.stringify(first.handle)}, "result": "${NO_CLAIMS}", "claims": [] },`);
    }
    exampleUnits.push(
      `    { "unit": ${JSON.stringify(reviewed.handle)}, "result": "${REVIEWED}", "claims": [`,
      `      { "claim": "<the claim>", "verdict": "${SUPPORTED}", "evidence": [{ "id": "<entry id or image path>", "quote": "<its exact words>" }] },`,
      `      { "claim": "<the claim>", "verdict": "${EXCEEDS_EVIDENCE}", "evidence": [], "fix": "<the smallest change that would fix it>" }`,
      '    ] }',
    );
  }
  const lines = [
    'reply format:',
    'A command reads your final message, so it must have this form. This form replaces the claim table, the fix list and what your instructions say about the final message; everything else in them stands. Reply with one fenced json block of this shape, then the VERDICT line, and nothing else:',
    mark + 'json',
    '{',
    `  "round": ${JSON.stringify(round.code)},`,
    ...(exampleUnits.length ? ['  "units": [', ...exampleUnits, '  ],'] : ['  "units": [],']),
    `  "outside": [${JSON.stringify(outside)}]`,
    '}',
    mark,
    `- "units" has each handle above (u1 to u<n>) exactly once. "result" is "${REVIEWED}" when the unit makes factual claims, with one item in "claims" for each; "${NO_CLAIMS}" when it makes none; "${NEEDS_EVIDENCE}" when it makes claims and its line says evidence:none, with those claims as "${UNSUPPORTED}".`,
    `- "verdict" is ${CLAIM_VERDICTS.slice(0, -1).join(', ')} or ${CONTRADICTED}. A supported claim names each entry it rests on by full id with the exact words that state it. Any other claim has a "fix".`,
    round.markdown
      ? '- "outside" is for a statement on a line of no unit above that a listed entry contradicts. Leave it empty when you see none. It is not a review of those lines.'
      : '- "outside" is for a statement in one of the other units above that a listed entry contradicts. Leave it empty when you see none. It is not a review of those units.',
    `- The verdict is ${PASS} only when every claim is supported, no unit needs evidence and "outside" is empty. Otherwise it is ${FAIL_AS_SENT}. Give no table.`,
  ];
  if (round.units.some(unit => unit.verify.length)) {
    lines.push('- Give each verify line a claim of its own under its unit, whatever the unit\'s result, with "pin" set to the text after the unit\'s name.');
  }
  if (round.extra.size && round.units.some(unit => unit.basis === 'none')) {
    lines.push(`- A unit whose line says evidence:none may be "${REVIEWED}" when every claim rests on one of these entries: ${[...round.extra].join(', ')}.`);
  }
  return lines.join('\n');
}

function markdownOwner(line: number, ranges: readonly UnitRange[]): string | undefined {
  const row = ranges.find(range => range.row && range.start <= line && line <= range.end);
  if (row) return row.unit;
  const section = ranges.find(range => range.start <= line && line <= range.end);
  if (section) return section.unit;

  let before: UnitRange | undefined;
  let first: UnitRange | undefined;
  for (const range of ranges) {
    if (!first || range.start < first.start) first = range;
    if (range.end < line && (!before || range.end > before.end || (range.end === before.end && range.row))) before = range;
  }
  return (before ?? first)?.unit;
}

function outsideFinding(item: OutsideItem, round: ReplyRound): OutsideFinding | undefined {
  const { line, unit: handle, finding } = item;
  if (round.markdown) {
    if (handle || line === undefined || line < 1 || line > round.lineCount) return undefined;
    const unit = markdownOwner(line, round.ranges);
    return unit === undefined ? undefined : { unit, line, finding };
  }
  if (!handle || line) return undefined;
  const unit = round.other.get(handle);
  return unit === undefined ? undefined : { unit, finding };
}

const unanswered = (reason: string): UnitState => ({ state: 'unanswered', reason });

function unitState(unit: AskedUnit, answer: UnitAnswer | undefined, outside: ReadonlySet<string>, round: ReplyRound): UnitState {
  if (outside.has(unit.unit) || answer?.result === NEEDS_EVIDENCE
    || answer?.claims.some(claim => claim.verdict !== SUPPORTED)) return { state: 'failing' };
  if (!answer) return unanswered('the reply omits this handle');
  const { claims, result } = answer;
  if (unit.verify.some(pin => claims.filter(claim => claim.pin === pin).length !== 1)) {
    return unanswered('a verification request needs exactly one claim with its pin');
  }
  if (result === NO_CLAIMS && claims.some(claim => !claim.pin)) return unanswered('a no-claims unit has a claim without a pin');
  if (result === REVIEWED && !claims.length) return unanswered('a reviewed unit has no claim');
  for (const claim of claims) {
    if (!claim.evidence.length) return unanswered('a supported claim names no evidence');
    if (claim.evidence.some(item => !round.evidence.has(item.id))) return unanswered('a supported claim names evidence off the round list');
    if (unit.basis === 'none' && result === REVIEWED && claim.evidence.some(item => !round.extra.has(item.id))) {
      return unanswered('a reviewed unit without evidence names an entry outside the extra ids');
    }
  }
  return { state: 'answered' };
}

// Only the fenced form carries a verdict line. Keep other text out of the parsed object.
const FENCED_REPLY = /^```json[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```[^\S\n]*(?:\n[^\S\n]*VERDICT:[^\S\n]*([^\n]+))?$/;

function readStructuredReply(text: string, round: ReplyRound): StructuredReply {
  if (Buffer.byteLength(text) > REPLY_MAX_BYTES) return { problem: `the reply exceeds ${REPLY_MAX_BYTES} bytes` };
  const message = text.trim().replace(/\r\n/g, '\n');
  const [, fenced, stated] = FENCED_REPLY.exec(message) ?? [];
  let body: unknown;
  try { body = parseJson(fenced ?? message); }
  catch {
    return { problem: /^\s*\|/m.test(message)
      ? 'the reply gives a table instead of one JSON object'
      : 'the reply must give one JSON object, bare or in one json fence' };
  }
  if (!isReplyBody(body)) return { problem: 'the reply does not match the reply schema' };
  if (body.round !== round.code) return { problem: 'the reply names a different round' };

  const handles = new Set(round.units.map(unit => unit.handle));
  const answers = new Map<string, UnitAnswer>();
  for (const answer of body.units) {
    if (!handles.has(answer.unit)) return { problem: 'the reply names an unknown handle' };
    if (answers.has(answer.unit)) return { problem: 'the reply repeats a handle' };
    answers.set(answer.unit, answer);
  }
  const outside: OutsideFinding[] = [];
  for (const item of body.outside) {
    const found = outsideFinding(item, round);
    if (!found) return { problem: 'an outside finding has no valid location' };
    outside.push(found);
  }

  const outsideUnits = new Set(outside.map(item => item.unit));
  const units = round.units.map(unit => {
    const answer = answers.get(unit.handle);
    const claims = (answer?.claims ?? []).map(({ fix, pin, ...claim }) => ({
      ...claim, ...(fix ? { fix } : {}), ...(pin ? { pin } : {}),
    }));
    return { unit: unit.unit, ...unitState(unit, answer, outsideUnits, round), claims };
  });
  const failing = outside.length > 0 || units.some(unit => unit.state === 'failing');
  if (stated !== undefined) {
    const verdict = stated.trim();
    if (!REVIEW_VERDICTS.some(word => word === verdict)) return { problem: 'the reply gives an unknown VERDICT' };
    if (verdict === PASS && failing) return { problem: 'the PASS line disagrees with the JSON reply' };
    if (verdict === FAIL_AS_SENT && !failing) return { problem: 'the FAIL-as-sent line disagrees with the JSON reply' };
  }
  return { round: body.round, units, outside };
}

export function readReply(text: string, round: ReplyRound): StructuredReply;
export function readReply(text: string, asked: readonly string[], drafted: readonly string[], ranges: readonly UnitRange[]): TableReply;
export function readReply(text: string, round: ReplyRound | readonly string[], drafted: readonly string[] = [], ranges: readonly UnitRange[] = []): StructuredReply | TableReply {
  return 'code' in round ? readStructuredReply(text, round) : readTableReply(text, round, drafted, ranges);
}

const [EXACT, NORMALISED, OTHER_ENTRY, MISSING, UNCHECKED] = QUOTE_RESULTS;
type QuoteResult = (typeof QUOTE_RESULTS)[number];
type CheckedEvidence = ReplyEvidence & { result?: QuoteResult };
type CheckedReply = ValidatedReply<ReplyClaim<CheckedEvidence>>;
type EvidenceText = Readonly<{ text: string } | { image: true }>;
const MIN_QUOTE_PIECE = 12;

const normaliseQuote = (text: string): string => text
  .replace(/(`+|\*{1,3}|(?<!\w)_{1,3})(?=\S)(.+?)(?<=\S)\1/g, '$2')
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\p{Dash}/gu, '-')
  .toLowerCase().replace(/\s+/g, ' ').trim();

function quotePieces(quote: string): string[] {
  const parts = quote.split(/\.{3}|…/);
  return parts.length === 1 ? parts.filter(Boolean) : parts.map(part => part.trim()).filter(part => part.length >= MIN_QUOTE_PIECE);
}

function hasQuotePieces(text: string, pieces: readonly string[]): boolean {
  let offset = 0;
  return pieces.length > 0 && pieces.every(piece => {
    const found = text.indexOf(piece, offset);
    if (found < 0) return false;
    offset = found + piece.length;
    return true;
  });
}

export function checkQuotes(reply: ValidatedReply, texts: ReadonlyMap<string, EvidenceText>): CheckedReply {
  const normalised = new Map<string, string>();
  const matches = (id: string, text: string, pieces: readonly string[]): boolean => {
    const body = normalised.get(id) ?? normaliseQuote(text);
    normalised.set(id, body);
    return hasQuotePieces(body, pieces);
  };
  function resultFor({ id, quote }: ReplyEvidence): QuoteResult {
    const source = texts.get(id);
    if (!quote.trim() || (source && 'image' in source)) return UNCHECKED;
    if (source?.text.includes(quote)) return EXACT;
    const pieces = quotePieces(normaliseQuote(quote));
    if (source && matches(id, source.text, pieces)) return NORMALISED;
    for (const [otherId, other] of texts) {
      if (otherId !== id && 'text' in other && (other.text.includes(quote) || matches(otherId, other.text, pieces))) return OTHER_ENTRY;
    }
    return MISSING;
  }
  return {
    ...reply,
    units: reply.units.map(unit => ({
      ...unit,
      claims: unit.claims.map(claim => claim.verdict === SUPPORTED
        ? { ...claim, evidence: claim.evidence.map(item => ({ ...item, result: resultFor(item) })) }
        : claim),
    })),
  };
}

const tableCell = (text: string): string => screenText(text).replace(/[\\|`*_\[\]<>]/g, '\\$&');

export function claimsTable(reply: ValidatedReply, round: ReplyRound): string {
  const lines = ['| Claim | Location | Verdict | Evidence |', '| --- | --- | --- | --- |'];
  const row = (...cells: string[]): string => `| ${cells.map(tableCell).join(' | ')} |`;
  for (const unit of reply.units) {
    for (const claim of unit.claims) {
      lines.push(row(claim.claim, unit.unit, claim.verdict, claim.evidence.map(item => item.id).join(', ')));
    }
  }
  for (const item of reply.outside) {
    const location = round.markdown && item.line !== undefined ? `${item.unit} (line ${item.line})` : item.unit;
    lines.push(row(item.finding, location, CONTRADICTED, ''));
  }
  return lines.join('\n');
}
