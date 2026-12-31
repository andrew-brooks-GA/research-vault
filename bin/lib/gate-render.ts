import { replyInstructions } from './gate-reply.ts';
import type { ReplyForm } from './gate-reply.ts';
import type { PlannedRound } from './gate-round.ts';
import type { EvidenceImage, EvidenceUnit } from './gate-evidence.ts';
import { screenName, screenText } from './screen.ts';

type RenderEvidenceInput = {
  entries: readonly { id: unknown; type: unknown; status: unknown; stale: unknown; noBody: unknown }[];
  uncovered: readonly { value: unknown; type?: unknown }[];
  images?: readonly Pick<EvidenceImage, 'path' | 'sha256'>[] | undefined;
};

// Keep uncovered citation values readable at their usual lengths.
const DISPLAY_MAX = 4096;

// S-11: screen entry values and uncovered citations. Gate evidence has already screened the image paths.
export function renderEvidence({ entries, uncovered, images = [] }: RenderEvidenceInput): string {
  const lines = entries.map((entry: RenderEvidenceInput['entries'][number]) =>
    `${screenText(entry.id)} [${[entry.type, entry.status, entry.stale && 'STALE', entry.noBody && 'no-body'].filter(Boolean).map((label: unknown) => screenText(label)).join(', ')}]`);
  for (const citation of uncovered) lines.push(`uncovered: ${screenText(citation.value, DISPLAY_MAX)}`);
  for (const image of images) lines.push(`image: ${image.path} sha256:${image.sha256}`);
  return lines.length ? lines.join('\n') + '\n' : '';
}

export function renderVerification(units: readonly EvidenceUnit[] = []): string {
  return units.flatMap(({ unit, verify }) => (verify ?? []).map(({ id, key, version }) =>
    `verify ${screenName(unit)} ${screenName(id)}@${screenName(key)}=${screenText(version, DISPLAY_MAX)}\n`)).join('');
}

export function renderChangedUnits(ledgerKey: () => string, changed: readonly string[], units?: readonly EvidenceUnit[]): string {
  let out = `changed units: ${changed.map(screenName).join(', ') || 'none'}\n`;
  for (const evidenceUnit of units ?? []) {
    if (!changed.includes(evidenceUnit.unit)) continue;
    const basis = evidenceUnit.from ?? evidenceUnit.basis;
    const source = basis ? ` evidence:${screenName(basis)}` : '';
    out += `unit ${screenName(evidenceUnit.unit)} ${screenName(ledgerKey())}:${evidenceUnit.start}-${evidenceUnit.end} ${screenText(evidenceUnit.status, DISPLAY_MAX)}${source}\n`;
    out += renderVerification([evidenceUnit]);
  }
  return out;
}

export function renderRound(file: string, round: PlannedRound, form: ReplyForm = 'fenced'): string {
  const { asked, evidence, reply } = round;
  let text = renderEvidence(evidence);
  if (round.changed) text += `changed units: ${asked.map(screenName).join(', ') || 'none'}\n`;
  for (const item of reply.units) {
    const range = evidence.units?.find(unit => unit.unit === item.unit);
    const location = range ? ` ${screenName(file)}:${range.start}-${range.end} ${screenText(range.status, DISPLAY_MAX)}` : '';
    // The files that a draft names count for each unit, so a unit without citations rests on them and not on nothing.
    const source = reply.repositoryFiles && item.basis === 'none' ? [...reply.extra].map(screenName).join(', ') : screenName(range?.from ?? item.basis);
    text += `unit ${screenName(item.unit)}${location} ${item.handle} evidence:${source}\n`;
    for (const { id, claim, verdict } of item.compare ?? []) text += `open finding ${screenName(item.unit)} ${id}: [${verdict}] ${claim}\n`;
    text += item.verify.map(pin => `verify ${screenName(item.unit)} ${pin}\n`).join('');
  }
  if (!reply.markdown && reply.other.size) {
    text += `other units: ${[...reply.other].map(([handle, unit]) => `${handle}=${screenName(unit)}`).join(', ')}\n`;
  }
  if (round.scripts.length) text += `controller reads: ${round.scripts.map(screenName).join(', ')}\n`;
  if (round.needsDecision.length) text += `decision needed: ${round.needsDecision.map(screenName).join(', ')}\n`;
  if (reply.part) {
    text += 'contradiction only: entries of the other parts, one id on a line\n';
    for (const id of reply.part.contradictionOnly) text += `${screenText(id)}\n`;
  }
  return text + (asked.length ? replyInstructions(reply, form) + '\n' : 'no unit to review\n');
}

export function roundUnits(round: PlannedRound) {
  const units = new Map<string, Omit<EvidenceUnit, 'from'> & { handle: string | null; from: string | null }>((round.evidence.units ?? []).map(unit => [unit.unit, { ...unit, handle: null, from: unit.from ?? null }]));
  const missing = [];
  for (const item of round.reply.units) {
    const range = units.get(item.unit);
    if (range) range.handle = item.handle;
    else missing.push({ unit: item.unit, handle: item.handle, basis: item.basis, from: null });
  }
  return [...units.values(), ...missing];
}
