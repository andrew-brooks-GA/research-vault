import { citationKey, extractCitations, hasProseLine } from './citations.ts';
import type { EvidenceBasis, GateCut, GateFormatProvider, GateUnit } from './gate-contract.ts';

type UnitStart = { unit: string; start: number };
export type MarkdownUnit = UnitStart & { end: number; row?: true };

const UNIT_SLUG_MAX_CHARS = 40;

export function repeatedUnitName(name: string, counts: Map<string, number>): string {
  const count = counts.get(name) ?? 0;
  counts.set(name, count + 1);
  return name + '#'.repeat(count);
}

// Markdown sections: one unit per ATX heading, `sec:<slug>`, from the heading line to the line before
// the next heading (headings inside fenced code are text); what precedes the first heading is
// `sec:preamble`. A document with no heading has no sections. Line numbers are 1-based.
// Each data row of a table (the `|` lines after a `|---|` separator) is its own unit,
// `sec:<slug>/<first-cell slug>` with `row: true`, listed after its section, so a one-row edit reopens
// that row only; the header and separator stay in the section.
const HEADING_START = /^(#{1,6})(\s+)/;
const INDENTED_HEADING_START = /^\s{0,3}(#{1,6})(\s+)/;
const HEADING_SPACE_GROUP = 2;
const LINE_TERMINATOR = /[\r\n\u2028\u2029]/;

// Preserve the ATX match, including a one-character title made of whitespace or a closing mark.
export function atxHeading(line: string, indented = false) {
  const prefix = (indented ? INDENTED_HEADING_START : HEADING_START).exec(line);
  const marks = prefix?.[1];
  const space = prefix?.[HEADING_SPACE_GROUP];
  if (!prefix || !marks || !space) return undefined;
  const level = marks.length;
  const start = prefix[0].length;
  if (start === line.length) {
    for (let i = start - 1; i > start - space.length; i -= 1) {
      const title = line.charAt(i);
      if (!LINE_TERMINATOR.test(title)) return { level, title };
    }
    return undefined;
  }
  const rest = line.slice(start).trimEnd();
  let end = rest.length;
  while (end > 1 && rest[end - 1] === '#') end -= 1;
  const title = rest.slice(0, end).trimEnd();
  return LINE_TERMINATOR.test(title) ? undefined : { level, title };
}
export const TABLE_SEP_RE: RegExp = /^\s*\|[\s:|-]*-[\s:|-]*$/;
export const slugOf = (text: string) => text.toLowerCase().replace(/`/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, UNIT_SLUG_MAX_CHARS) || 'untitled';
export function mdUnits(text: string): MarkdownUnit[] {
  return scanMarkdown(text);
}

type MarkdownTables = { headers: Map<number, string>; counts: Map<string, number> };

function scanMarkdown(text: string, tables?: MarkdownTables): MarkdownUnit[] {
  const lines = text.split(/\r?\n/);
  const out: MarkdownUnit[] = [];
  let fence = false, table = false, cur: UnitStart | null = null, rows: MarkdownUnit[] = [];
  let header = '';
  const unitCounts = new Map<string, number>();
  const close = (end: number) => {
    // Trailing blank lines belong to no section.
    while (cur && end >= cur.start) {
      const line = lines[end - 1];
      if (line === undefined) throw new Error('mdUnits: expected a section line');
      if (line.trim()) break;
      end--;
    }
    if (cur && end >= cur.start) {
      if (!unitCounts.has(cur.unit)) unitCounts.set(cur.unit, 1); // The synthetic preamble.
      out.push({ ...cur, end });
    }
    for (const row of rows) out.push(row);
    cur = null; rows = [];
  };
  lines.forEach((line: string, lineIndex: number) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const headingMatch = !fence && atxHeading(line);
    if (!headingMatch) {
      if (!cur) cur = { unit: 'sec:preamble', start: lineIndex + 1 };
      const pipe = !fence && /^\s*\|/.test(line);
      if (pipe && table) {
        const cell = line.split(/(?<!\\)\|/)[1];
        if (cell === undefined) throw new Error('mdUnits: expected a table cell');
        tables?.headers.set(lineIndex + 1, header);
        rows.push({ unit: repeatedUnitName(`${cur.unit}/${slugOf(cell)}`, unitCounts), start: lineIndex + 1, end: lineIndex + 1, row: true });
      }
      else {
        const previous = lines[lineIndex - 1] ?? '';
        table = pipe && TABLE_SEP_RE.test(line) && /^\s*\|/.test(previous);
        if (table && tables) {
          header = previous.trim();
          tables.counts.set(cur.unit, (tables.counts.get(cur.unit) ?? 0) + 1);
        }
      }
      return;
    }
    close(lineIndex);
    table = false;
    const heading = headingMatch.title;
    cur = { unit: repeatedUnitName(`sec:${slugOf(heading)}`, unitCounts), start: lineIndex + 1 };
  });
  close(lines.length);
  return out.some((markdownUnit: MarkdownUnit) => markdownUnit.unit !== 'sec:preamble' && !markdownUnit.row) ? out : [];
}

export function proseHashInputs(text: string, ranges: readonly MarkdownUnit[]): GateUnit[] {
  const lines = text.split(/\r?\n/);
  const rowLines = new Set(ranges.filter(range => range.row).map(row => row.start));
  // A section hashes without its table rows, so a row edit leaves the section's hash as it was.
  return ranges.map(range => ({
    id: range.unit,
    hashInput: lines.slice(range.start - 1, range.end)
      .filter((_, lineOffset) => range.row || !rowLines.has(range.start + lineOffset)).join('\n'),
    invalidatesExactPass: 'never',
  }));
}

type Citation = ReturnType<typeof extractCitations>[number];
export type Basis = { basis: EvidenceBasis; from?: string };

const WHOLE_DRAFT_MARKER = '<!-- evidence: all -->';
export type UnitSelection = Basis & { unit: string; section: string; row: boolean; text: string; citations: readonly Citation[] };
export function markdownEvidence(cut: GateCut, all: readonly Citation[]): UnitSelection[] {
  const ranges = new Map(cut.ranges.map(range => [range.unit, range]));
  const parents: { unit: string; level: number; citations: readonly Citation[] }[] = [];
  let section: UnitSelection | undefined;
  return cut.units.map(({ id: unit, hashInput, earlier }) => {
    const text = (earlier?.hashInput ?? hashInput).toString();
    const own = extractCitations(text);
    if (ranges.get(unit)?.row && section) {
      const row = { unit, section: section.unit, row: true, text };
      if (own.length) return { ...row, basis: 'own', citations: own };
      if (section.basis === 'none') return { ...row, basis: 'none', citations: [] };
      return { ...row, basis: 'section', from: section.unit, citations: section.citations };
    }
    const level = atxHeading(text.split('\n', 1)[0] ?? '')?.level;
    while (level !== undefined && (parents.at(-1)?.level ?? 0) >= level) parents.pop();
    const parent = level === undefined ? undefined : parents.findLast(candidate => candidate.citations.length > 0);
    const fields = { unit, section: unit, row: false, text };
    const whole = text.includes(WHOLE_DRAFT_MARKER) && hasProseLine(text, WHOLE_DRAFT_MARKER);
    if (whole) section = { ...fields, basis: 'whole-draft', citations: all };
    else if (own.length) section = { ...fields, basis: 'own', citations: own };
    else if (parent) section = { ...fields, basis: 'parent', from: parent.unit, citations: parent.citations };
    else section = { ...fields, basis: 'none', citations: [] };
    if (level !== undefined) parents.push({ unit, level, citations: whole ? [] : own });
    return section;
  });
}

type IdentityEvidence = {
  unit: string;
  basis: string;
  citations: readonly Citation[];
};

function encodeCitations(citations: readonly Citation[]): string {
  return JSON.stringify([...new Set(citations.map(citationKey))].sort());
}

// Build the next identity alongside the existing provider. The resolver supplies the citations
// so the identity and the eventual evidence list use the same inheritance rules.
export function markdownIdentities(text: string, evidence: readonly IdentityEvidence[]): GateUnit[] {
  const tables: MarkdownTables = { headers: new Map(), counts: new Map() };
  const ranges = scanMarkdown(text, tables);
  const inputs = proseHashInputs(text, ranges);
  const selected = new Map(evidence.map(unit => [unit.unit, unit]));
  const parents: { name: string; heading: string; level: number }[] = [];
  const encodedCitations = new Map<IdentityEvidence['citations'], string>();
  let section = '';
  let enclosing: readonly string[] = [];
  return inputs.map((unit, index) => {
    const range = ranges[index];
    if (!range || typeof unit.hashInput !== 'string') throw new Error('expected a Markdown unit');
    const { id, hashInput } = unit;
    if (!range.row) {
      section = id;
      const line = hashInput.split('\n', 1)[0] ?? '';
      const mark = atxHeading(line);
      const level = mark?.level ?? 0;
      while ((parents.at(-1)?.level ?? 0) >= level && parents.length) parents.pop();
      enclosing = parents.map(parent => parent.name);
      if (mark) parents.push({ name: id, heading: mark.title, level });
    }
    const path = (range.row || parents.at(-1)?.name !== id ? parents : parents.slice(0, -1)).map(parent => parent.heading);
    const selection = selected.get(id);
    let inherited = '[]';
    if (selection && selection.basis !== 'own' && selection.citations.length) {
      const citations = selection.citations;
      const encoded = encodedCitations.get(citations) ?? encodeCitations(citations);
      encodedCitations.set(citations, encoded);
      inherited = encoded;
    }
    const header = tables.headers.get(range.start) ?? '';
    const prefix = JSON.stringify(['markdown-2', range.row ? 'row' : 'section', path, header, hashInput]).slice(0, -1);
    const withList = (list: string) => `${prefix},${list}]`;
    return {
      ...unit,
      hashInput: withList(inherited),
      ...((selection?.basis === 'section' || selection?.basis === 'parent') && selection.citations.length && {
        withEarlierCitations: (keys: ReadonlySet<string>) => {
          const earlier = selection.citations.filter(citation => citation.type === 'url' || keys.has(citationKey(citation)));
          return earlier.length < selection.citations.length ? withList(encodeCitations(earlier)) : undefined;
        },
      }),
      earlier: { hashInput, section, enclosing, tables: tables.counts.get(section) ?? 0 },
    };
  });
}

export const markdownProvider: GateFormatProvider = ({ text }) => {
  const ranges = mdUnits(text);
  if (!ranges.length) return undefined;
  const cut: GateCut = { units: proseHashInputs(text, ranges), ranges, markdown: true };
  return { ...cut, units: markdownIdentities(text, markdownEvidence(cut, extractCitations(text))) };
};

export type UnitRange = Readonly<MarkdownUnit>;
