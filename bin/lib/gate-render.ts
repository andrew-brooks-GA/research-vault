import type { EvidenceImage, EvidenceUnit } from './gate-evidence.ts';
import { screenName, screenText } from './screen.ts';

type RenderEvidenceInput = {
  entries: readonly { id: unknown; type: unknown; status: unknown; stale: unknown; noBody: unknown }[];
  uncovered: readonly { value: unknown; type?: unknown }[];
  images?: readonly EvidenceImage[] | undefined;
};

// Keep uncovered citation values readable at their usual lengths.
const DISPLAY_MAX = 4096;

// S-11: screen entry values and uncovered citations, and list images only when screening leaves their paths unchanged.
export function renderEvidence({ entries, uncovered, images = [] }: RenderEvidenceInput): string {
  const lines = entries.map((entry: RenderEvidenceInput['entries'][number]) =>
    `${screenText(entry.id)} [${[entry.type, entry.status, entry.stale && 'STALE', entry.noBody && 'no-body'].filter(Boolean).map((label: unknown) => screenText(label)).join(', ')}]`);
  for (const citation of uncovered) lines.push(`uncovered: ${screenText(citation.value, DISPLAY_MAX)}`);
  for (const image of images) {
    if (screenText(image.path, DISPLAY_MAX) === image.path) lines.push(`image: ${image.path} sha256:${image.sha256}`);
  }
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
