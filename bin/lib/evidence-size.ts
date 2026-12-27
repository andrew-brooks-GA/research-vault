import { screenName } from './screen.ts';

export type EvidenceSize = {
  units: number; entries: number; bytes: number;
  behindNotes: { entries: number; bytes: number };
  wholeFileUnits: readonly string[];
};

type SizedEvidence = {
  entries: readonly { bytes: number; behindNote?: true }[];
  wholeFileUnits?: readonly string[];
};

export const LARGE_EVIDENCE_BYTES = 1_000_000;
const MAX_NAMED_UNITS = 5;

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
  return { units: asked.length, entries: evidence.entries.length, bytes, behindNotes, wholeFileUnits: evidence.wholeFileUnits ?? [] };
}

const unitCount = (count: number) => `${count} ${count === 1 ? 'unit' : 'units'}`;
const entryCount = (count: number) => `${count} ${count === 1 ? 'entry' : 'entries'}`;

export function renderEvidenceSize({ units, entries, bytes, behindNotes, wholeFileUnits }: EvidenceSize): string {
  let line = `gate: evidence size: ${unitCount(units)}, ${entryCount(entries)}, ${bytes} bytes`;
  if (behindNotes.entries) line += `; ${entryCount(behindNotes.entries)} and ${behindNotes.bytes} bytes only behind notes`;
  if (wholeFileUnits.length) {
    const names = wholeFileUnits.slice(0, MAX_NAMED_UNITS).map(screenName).join(', ');
    const remaining = wholeFileUnits.length - MAX_NAMED_UNITS;
    line += `; ${unitCount(wholeFileUnits.length)} with no citation took the whole file's evidence: ${names}`;
    if (remaining > 0) line += ` and ${remaining} more`;
  }
  if (bytes > LARGE_EVIDENCE_BYTES) line += `; over ${LARGE_EVIDENCE_BYTES} bytes, see "A large list" in the research-claims-gate skill`;
  return line;
}
