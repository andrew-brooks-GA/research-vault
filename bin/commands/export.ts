import { writeFileSync } from 'node:fs';
import { buildExport, toJsonl } from '../lib/exportjsonl.ts';
import { resolveVault } from '../lib/resolve.ts';
import { mayBeInside } from '../lib/containment.ts';
import { csvList, textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const format = textFlag(args, 'format');
  if (format && format !== 'jsonl') { process.stderr.write(`unsupported --format: ${format} (only jsonl)\n`); return EXIT_FAIL; }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  let records;
  try {
    const scope = textFlag(args, 'scope');
    records = buildExport(vaultPath, {
      scope: scope ? csvList(scope) : null,
      includeBodies: !!args['include-bodies'],
      ackDataEgress: !!args['ack-data-egress'],
      chunk: textFlag(args, 'chunk'), overlap: textFlag(args, 'overlap'), freshOnly: !!args['fresh-only'],
      minAuthority: textFlag(args, 'min-authority'), now: textFlag(args, 'now') || isoDay(now),
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    process.stderr.write(`export refused: ${error.message}\n`); return EXIT_FAIL;
  }
  const out = toJsonl(records);
  const bytes = Buffer.byteLength(out, 'utf8');
  // Keyed by entry types, so a Map: `__proto__` or `constructor` is counted as any other type (S-13).
  const counts = new Map<unknown, number>();
  for (const record of records) counts.set(record.meta.type, (counts.get(record.meta.type) ?? 0) + 1);
  const typeCounts: unknown = Object.fromEntries(counts);
  const outPath = textFlag(args, 'out');
  if (outPath) {
    if (mayBeInside(vaultPath, outPath)) { process.stderr.write(`export refused: --out must be outside the vault (got ${outPath})\n`); return EXIT_FAIL; }
    writeFileSync(outPath, out, 'utf8'); process.stdout.write(`wrote ${records.length} records (${bytes} bytes) to ${outPath} — ${JSON.stringify(typeCounts)}\n`);
  }
  else { process.stdout.write(out); process.stderr.write(`# ${records.length} records, ${bytes} bytes, ${JSON.stringify(typeCounts)}\n`); }
  return EXIT_OK;
}
