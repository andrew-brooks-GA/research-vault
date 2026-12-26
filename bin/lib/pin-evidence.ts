import { basename } from 'node:path';
import { excerptProblem, IDENTITY } from './excerpt.ts';
import { readEntry, walkEntries } from './fsutil.ts';
import { sha256Hex } from './hash.ts';
import { isRecord } from './unknowns.ts';

type PinEvidenceEntry = { id: string; data: Readonly<Record<string, unknown>>; body: string };
const SOURCE_FIELDS = IDENTITY.filter((field: string) => field !== 'type' && field !== 'subject');

export function pinEvidencePrint({ id, data, body }: PinEvidenceEntry): string {
  const subject = isRecord(data.subject) ? data.subject : {};
  return sha256Hex(JSON.stringify([
    id, data.type ?? null, subject.name ?? null, subject.version ?? null,
    ...SOURCE_FIELDS.map((field: string) => data[field] ?? null),
    data.provider ?? null, data.model_id ?? null, data.date_run ?? null, data.outcome ?? null,
    data.sources ?? null, data.contributing_ids ?? null, body,
  ]));
}

export type PinEvidencePrints = (id: string) => string | null;

export function pinEvidencePrints(vaultPath: string): PinEvidencePrints {
  let files: string[] | undefined;
  const known = new Map<string, string | null>();
  return (id: string) => {
    const seen = known.get(id);
    if (seen !== undefined) return seen;
    files ??= walkEntries(vaultPath);
    const file = files.find((path: string) => basename(path, '.md') === id);
    const entry = file === undefined ? null : readEntry(file, { vaultPath });
    const print = entry === null || entry.data.status === 'superseded'
      || (entry.data.excerpt_of && excerptProblem(vaultPath, id, entry) !== null) ? null : pinEvidencePrint(entry);
    known.set(id, print);
    return print;
  };
}
