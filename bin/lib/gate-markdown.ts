import type { GateFormatProvider, GateUnit } from './gate-format.ts';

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
export const HEADING_RE: RegExp = /^#{1,6}\s+(.+?)\s*#*\s*$/;
export const TABLE_SEP_RE: RegExp = /^\s*\|[\s:|-]*-[\s:|-]*$/;
export const slugOf = (text: string) => text.toLowerCase().replace(/`/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, UNIT_SLUG_MAX_CHARS) || 'untitled';
export function mdUnits(text: string): MarkdownUnit[] {
  const lines = text.split(/\r?\n/);
  const out: MarkdownUnit[] = [];
  let fence = false, table = false, cur: UnitStart | null = null, rows: MarkdownUnit[] = [];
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
    out.push(...rows);
    cur = null; rows = [];
  };
  lines.forEach((line: string, lineIndex: number) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const headingMatch = !fence && HEADING_RE.exec(line);
    if (!headingMatch) {
      if (!cur) cur = { unit: 'sec:preamble', start: lineIndex + 1 };
      const pipe = !fence && /^\s*\|/.test(line);
      if (pipe && table) {
        const cell = line.split(/(?<!\\)\|/)[1];
        if (cell === undefined) throw new Error('mdUnits: expected a table cell');
        rows.push({ unit: repeatedUnitName(`${cur.unit}/${slugOf(cell)}`, unitCounts), start: lineIndex + 1, end: lineIndex + 1, row: true });
      }
      else table = pipe && TABLE_SEP_RE.test(line) && /^\s*\|/.test(lines[lineIndex - 1] ?? '');
      return;
    }
    close(lineIndex);
    table = false;
    const heading = headingMatch[1];
    if (heading === undefined) throw new Error('mdUnits: expected a heading capture');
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

export const markdownProvider: GateFormatProvider = ({ text }) => {
  const ranges = mdUnits(text);
  if (!ranges.length) return undefined;
  return { units: proseHashInputs(text, ranges), ranges, markdown: true };
};

export type UnitRange = Readonly<MarkdownUnit>;
