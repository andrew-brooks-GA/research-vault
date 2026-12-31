import { compareText } from './ordering.ts';
import { screenName } from './screen.ts';

export type EvidenceSize = {
  units: number; entries: number; bytes: number;
  behindNotes: { entries: number; bytes: number };
  wholeFileUnits: readonly string[];
  uncitedUnits: readonly string[];
};

type SizedEvidence = {
  entries: readonly { bytes: number; behindNote?: true }[];
  wholeFileUnits?: readonly string[];
  uncitedUnits?: readonly string[];
};
type EntrySizes = { entries: readonly { id: string; bytes: number }[] };

export const LARGE_EVIDENCE_BYTES = 1_000_000;
const MAX_NAMED_UNITS = 5;
const MAX_LARGEST_ENTRIES = 3;

export function evidenceSize(evidence: SizedEvidence, asked: readonly string[]): EvidenceSize {
  let bytes = 0;
  const behindNotes = { entries: 0, bytes: 0 };
  for (const entry of evidence.entries) {
    bytes += entry.bytes;
    if (entry.behindNote) {
      behindNotes.entries++;
      behindNotes.bytes += entry.bytes;
    }
  }
  return {
    units: asked.length, entries: evidence.entries.length, bytes, behindNotes,
    wholeFileUnits: evidence.wholeFileUnits ?? [], uncitedUnits: evidence.uncitedUnits ?? [],
  };
}

export function largestEntries(evidence: EntrySizes) {
  return evidence.entries.toSorted((left, right) => right.bytes - left.bytes || compareText(left.id, right.id))
    .slice(0, MAX_LARGEST_ENTRIES);
}

export function renderLargestEntries(evidence: EntrySizes, part?: number): string {
  const entries = largestEntries(evidence).map(({ id, bytes }) => `${screenName(id)} (${bytes} bytes)`).join(', ');
  return entries && `gate: ${part === undefined ? '' : `part ${part}, `}largest entries: ${entries}\n`;
}

const unitCount = (count: number) => `${count} ${count === 1 ? 'unit' : 'units'}`;
const entryCount = (count: number) => `${count} ${count === 1 ? 'entry' : 'entries'}`;

function unitNames(units: readonly string[]): string {
  const names = units.slice(0, MAX_NAMED_UNITS).map(screenName).join(', ');
  const remaining = units.length - MAX_NAMED_UNITS;
  return names + (remaining > 0 ? ` and ${remaining} more` : '');
}

export function renderEvidenceSize({ units, entries, bytes, behindNotes, wholeFileUnits, uncitedUnits }: EvidenceSize): string {
  let line = `gate: evidence size: ${unitCount(units)}, ${entryCount(entries)}, ${bytes} bytes`;
  if (behindNotes.entries) line += `; ${entryCount(behindNotes.entries)} and ${behindNotes.bytes} bytes only behind notes`;
  if (wholeFileUnits.length) {
    line += `; ${unitCount(wholeFileUnits.length)} took the whole file's evidence: ${unitNames(wholeFileUnits)}`;
  }
  if (uncitedUnits.length) {
    const verb = uncitedUnits.length === 1 ? 'has' : 'have';
    line += `; ${unitCount(uncitedUnits.length)} ${verb} no evidence: ${unitNames(uncitedUnits)}`;
  }
  if (bytes > LARGE_EVIDENCE_BYTES) line += `; over ${LARGE_EVIDENCE_BYTES} bytes, see "A large list" in the research-claims-gate skill`;
  return line;
}
